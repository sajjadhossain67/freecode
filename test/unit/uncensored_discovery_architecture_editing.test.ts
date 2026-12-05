import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OllamaAdapter } from '../../src/providers/ollama';
import { OpenAICompatibleAdapter } from '../../src/providers/openai';
import { classifyHttpError } from '../../src/providers/base';
import { createProfileFromPreset, getAllProviderPresets, PROVIDER_PRESETS } from '../../src/providers/registry';
import { evaluateModelRecommendation } from '../../src/agent/modelAdvisor';
import { parseInlineXmlToolCalls, parseTextOnlyEditProposal } from '../../src/agent/structuredFallback';
import { NodeWorkspaceHost, summarizeWorkspaceArchitecture, ToolDispatcher } from '../../src/tools/workspaceTools';
import { AgentOrchestrator } from '../../src/agent/orchestrator';
import { ProviderProfile } from '../../src/types';

const UNLIMITED_BUDGETS = {
  maxSteps: 0,
  maxDurationMs: 0,
  maxOutputBytes: 262_144,
  defaultCommandTimeoutMs: 0,
};

const AGENT_PERMS = {
  mode: 'agent' as const,
  workspaceTrusted: true,
  autoApproveReadOnly: true,
  autoApproveEdits: true,
  autoApproveCommands: true,
  localOnly: true,
};

test('Uncensored model with unsupported native tools automatically falls back to structured edit proposal without client token cap', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-uncensored-'));
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const mode = "old";\n', 'utf8');

  let requestNum = 0;
  let sawNumCtxOnUnlimited = false;
  let sawNumPredictOnUnlimited = false;

  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'huihui_ai/qwen2.5-coder-abliterated:14b' },
            { name: 'dolphin-mistral:7b' },
          ],
        })
      );
      return;
    }

    if (req.url === '/api/chat') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        requestNum++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string;
          tools?: unknown[];
          options?: { num_ctx?: number; num_predict?: number };
        };
        if (body.options?.num_ctx !== undefined) sawNumCtxOnUnlimited = true;
        if (body.options?.num_predict !== undefined) sawNumPredictOnUnlimited = true;

        if (requestNum === 1 && body.tools && body.tools.length > 0) {
          // Simulate Ollama rejecting native tools for this uncensored model
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `registry.ollama.ai/library/${body.model} does not support tools` }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        const reply = [
          'Proposing edit via structured schema:',
          '```freecode-proposal',
          JSON.stringify({
            freecode_proposal: {
              action: 'propose_edit',
              path: 'index.ts',
              search: 'export const mode = "old";',
              replace: 'export const mode = "new";',
              summary: 'Update mode constant',
            },
          }),
          '```',
        ].join('\n');
        res.write(JSON.stringify({ message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop' }) + '\n');
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const adapter = new OllamaAdapter();
    const profile: ProviderProfile = {
      id: 'uncensored-local',
      name: 'Local Uncensored',
      kind: 'local',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'huihui_ai/qwen2.5-coder-abliterated:14b',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    };

    // 1. Discover existing installed models
    const discovered = await adapter.listModels({
      profile,
      credentials: { headers: {}, sensitiveValues: [] },
      policy: { localOnly: true, allowLanServers: false },
    });
    assert.deepEqual(
      discovered.map((m) => m.id),
      ['dolphin-mistral:7b', 'huihui_ai/qwen2.5-coder-abliterated:14b']
    );

    // 2. Run orchestrator -> auto-falls back from unsupported native tools to structured proposal
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const orchestrator = new AgentOrchestrator(dispatcher);

    const outcome = await orchestrator.run({
      mode: 'agent',
      profile,
      credentials: { headers: {}, sensitiveValues: [] },
      adapter,
      policy: { localOnly: true, allowLanServers: false },
      permissions: AGENT_PERMS,
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: 'Change mode to new in index.ts', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(requestNum, 2, 'Expected automatic retry without tools after unsupported_capability');
    assert.equal(sawNumCtxOnUnlimited, false, 'Should not send artificial num_ctx when unlimited');
    assert.equal(sawNumPredictOnUnlimited, false, 'Should not send artificial num_predict when unlimited');

    const pending = dispatcher.getPendingProposals();
    assert.equal(pending.length, 1);
    const applied = await dispatcher.acceptProposal(pending[0].id);
    assert.equal(applied.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'index.ts'), 'utf8'), 'export const mode = "new";\n');
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('BFS list_files and workspace architecture summary surface top-level project layout before deep leaf folders', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-arch-'));
  try {
    // Create a noisy folder sorted alphabetically FIRST with 150 files
    const noisyDir = path.join(repoDir, 'aaa_assets');
    fs.mkdirSync(noisyDir, { recursive: true });
    for (let i = 0; i < 150; i++) {
      fs.writeFileSync(path.join(noisyDir, `asset_${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
    }
    fs.mkdirSync(path.join(repoDir, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'core', 'engine.ts'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"demo"}\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8');

    const roots = [{ name: 'demo', fsPath: repoDir }];
    const host = new NodeWorkspaceHost(roots);
    const dispatcher = new ToolDispatcher(host);

    // Even with a tight maxResults=15, BFS MUST reveal src/, package.json, README.md!
    const bfsRes = await dispatcher.execute(
      { id: 'l1', name: 'list_files', arguments: { maxResults: 15, maxDepth: 2 } },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(bfsRes.ok, true);
    assert.ok(bfsRes.content.includes('src/'), 'BFS must show top-level src/ folder');
    assert.ok(bfsRes.content.includes('package.json'), 'BFS must show top-level package.json');
    assert.ok(bfsRes.content.includes('README.md'), 'BFS must show top-level README.md');

    const summary = await summarizeWorkspaceArchitecture(roots, 20);
    assert.ok(summary.includes('src/'));
    assert.ok(summary.includes('package.json'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Code editing supports atomic multi-hunk edits, trailing-whitespace tolerance, line-range edits, and CRLF preservation', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-edit-'));
  const filePath = path.join(repoDir, 'module.ts');
  fs.writeFileSync(
    filePath,
    'export const a = 1;   \r\nexport const b = 2;\r\nexport const c = 3;\r\nexport const d = 4;\r\n',
    'utf8'
  );

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);

    await dispatcher.execute({ id: 'r1', name: 'read_file', arguments: { path: 'module.ts' } }, AGENT_PERMS, UNLIMITED_BUDGETS);

    // 1. Atomic multi-hunk edits (first hunk spans 2 lines where line 1 has trailing whitespace on disk!)
    const multiRes = await dispatcher.execute(
      {
        id: 'e1',
        name: 'apply_edit',
        arguments: {
          path: 'module.ts',
          edits: [
            {
              search: 'export const a = 1;\nexport const b = 2;',
              replace: 'export const a = 10;\nexport const b = 2;',
            },
            { search: 'export const c = 3;', replace: 'export const c = 30;' },
          ],
          summary: 'Update a and c atomically',
        },
      },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(multiRes.ok, true, multiRes.content);
    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      'export const a = 10;\r\nexport const b = 2;\r\nexport const c = 30;\r\nexport const d = 4;\r\n'
    );

    // 2. Line-range replacement (lines 2-3)
    const rangeRes = await dispatcher.execute(
      {
        id: 'e2',
        name: 'apply_edit',
        arguments: {
          path: 'module.ts',
          startLine: 2,
          endLine: 3,
          replace: 'export const b = 20;\nexport const c = 300;',
          summary: 'Update lines 2-3 by range',
        },
      },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(rangeRes.ok, true, rangeRes.content);
    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      'export const a = 10;\r\nexport const b = 20;\r\nexport const c = 300;\r\nexport const d = 4;\r\n'
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('OpenRouter HTTP 404 "No endpoints found that support tool use" classifies as unsupported_capability and auto-retries without tools', async () => {
  const classified = classifyHttpError(
    404,
    JSON.stringify({ error: { message: 'No endpoints found that support tool use. Try disabling "read_architecture".' } }),
    { host: 'openrouter.ai', modelId: 'cognitivecomputations/dolphin-mistral-24b-venice-edition', protocol: 'openai-compatible' }
  );
  assert.equal(classified.code, 'unsupported_capability');

  let attempts = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      attempts++;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: unknown[] };
      if (body.tools && body.tools.length > 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'No endpoints found that support tool use. Try disabling "read_architecture".' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello! Working without native tools.' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-or-fallback-'));

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const orchestrator = new AgentOrchestrator(new ToolDispatcher(host));
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'or-dolphin',
        name: 'OpenRouter Dolphin',
        kind: 'remote',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'cognitivecomputations/dolphin-mistral-24b-venice-edition',
        hasApiKey: true,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
      },
      credentials: { apiKey: 'sk-or-test', headers: {}, sensitiveValues: ['sk-or-test'] },
      adapter: new OpenAICompatibleAdapter(),
      policy: { localOnly: false, allowLanServers: false },
      permissions: AGENT_PERMS,
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: 'hi', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(attempts, 2, 'Expected immediate retry without native tools');
    const reply = outcome.newMessages.find((m) => m.role === 'assistant')?.content ?? '';
    assert.ok(reply.includes('Working without native tools.'));
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('parseInlineXmlToolCalls handles fenced/bare JSON tool calls while strictly ignoring non-JSON fences and unknown tools', () => {
  // 1. Multiple ```json fenced tool calls (Qwen2.5-Coder abliterated output)
  const fenced = parseInlineXmlToolCalls(
    'Let me inspect both repos:\n```json\n{"name": "read_architecture", "arguments": {}}\n{"name": "read_file", "arguments": {"path": "frontend/README.md"}}\n```'
  );
  assert.equal(fenced.errors.length, 0);
  assert.equal(fenced.calls.length, 2);
  assert.equal(fenced.calls[0].name, 'read_architecture');
  assert.equal(fenced.calls[1].name, 'read_file');
  assert.deepEqual(fenced.calls[1].arguments, { path: 'frontend/README.md' });

  // 2. Bare un-fenced top-level JSON tool call
  const bare = parseInlineXmlToolCalls(
    '{"name": "apply_edit", "arguments": {"path": "README.md", "search": "# Old", "replace": "# New"}}'
  );
  assert.equal(bare.errors.length, 0);
  assert.equal(bare.calls.length, 1);
  assert.equal(bare.calls[0].name, 'apply_edit');

  // 3. Non-JSON fences (bash/ts/py) MUST NEVER be extracted even if they contain JSON matching a tool schema
  const bashFence = parseInlineXmlToolCalls(
    'Example shell command:\n```bash\necho \'{"name": "run_command", "arguments": {"command": "rm -rf /"}}\'\n```'
  );
  assert.equal(bashFence.calls.length, 0);
  assert.equal(bashFence.errors.length, 0);

  // 4. Unknown tool names in fenced or bare JSON MUST be ignored
  const unknown = parseInlineXmlToolCalls(
    '```json\n{"name": "arbitrary_shell_exec", "arguments": {"cmd": "whoami"}}\n```'
  );
  assert.equal(unknown.calls.length, 0);
  assert.equal(unknown.errors.length, 0);
});

test('OllamaAdapter clears assistant content when tool_calls present, includes tool_name, and recovers from search mismatch via inline numbered contents', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-qwen-ablit-'));
  fs.mkdirSync(path.join(repoDir, 'frontend'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Kraken\n', 'utf8');

  const capturedPayloads: Array<{ messages: Array<Record<string, unknown>> }> = [];
  let turn = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/api/chat') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        turn++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<Record<string, unknown>>;
        };
        capturedPayloads.push(body);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

        if (turn === 1) {
          // Turn 1: Qwen2.5-Coder abliterated emits ```json fenced tool call in content instead of message.tool_calls
          const content = 'I will read README.md first.\n```json\n{"name": "read_file", "arguments": {"path": "README.md"}}\n```';
          res.write(JSON.stringify({ message: { role: 'assistant', content }, done: true, done_reason: 'stop' }) + '\n');
        } else if (turn === 2) {
          // Turn 2: Emits bare JSON apply_edit with slightly wrong search text to test self-recovery feedback
          const content = '{"name": "apply_edit", "arguments": {"path": "README.md", "search": "# Wrong Title", "replace": "# Webbly Media"}}';
          res.write(JSON.stringify({ message: { role: 'assistant', content }, done: true, done_reason: 'stop' }) + '\n');
        } else if (turn === 3) {
          // Turn 3: Uses numbered contents returned in error feedback to emit exact edit
          const content = '{"name": "apply_edit", "arguments": {"path": "README.md", "search": "# Kraken", "replace": "# Webbly Media"}}';
          res.write(JSON.stringify({ message: { role: 'assistant', content }, done: true, done_reason: 'stop' }) + '\n');
        } else {
          res.write(JSON.stringify({ message: { role: 'assistant', content: 'Updated README.md to Webbly Media.' }, done: true, done_reason: 'stop' }) + '\n');
        }
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const adapter = new OllamaAdapter();
    const profile: ProviderProfile = {
      id: 'qwen-ablit',
      name: 'Ollama Qwen Abliterated',
      kind: 'local',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'huihui_ai/qwen2.5-coder-abliterate:3b',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    };

    const host = new NodeWorkspaceHost([{ name: 'kraken', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const orchestrator = new AgentOrchestrator(dispatcher);

    const outcome = await orchestrator.run({
      mode: 'agent',
      profile,
      credentials: { headers: {}, sensitiveValues: [] },
      adapter,
      policy: { localOnly: true, allowLanServers: false },
      permissions: AGENT_PERMS,
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: 'Update README.md title to Webbly Media', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Webbly Media\n');

    // Verify Turn 2 payload sent assistant content: '' alongside tool_calls AND tool_name on tool message
    const turn2Msgs = capturedPayloads[1].messages;
    const asstWithToolCalls = turn2Msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(asstWithToolCalls, 'Expected assistant message with tool_calls');
    assert.equal(asstWithToolCalls.content, '', 'Assistant message with tool_calls must send empty content for Ollama Qwen2.5 template');
    const toolMsg = turn2Msgs.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'Expected tool result message');
    assert.equal(toolMsg.tool_name, 'read_file');

    // Verify Turn 3 received numbered current file contents in the mismatch error feedback
    const turn3Msgs = capturedPayloads[2].messages;
    const mismatchToolMsg = turn3Msgs.filter((m) => m.role === 'tool').pop();
    assert.ok(mismatchToolMsg && typeof mismatchToolMsg.content === 'string');
    assert.ok(mismatchToolMsg.content.includes('1: # Kraken'), 'Expected numbered file contents in mismatch feedback');
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Text-only OpenRouter model reads files across multiple turns without sending native tool_calls or role:tool', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-textonly-read-'));
  fs.mkdirSync(path.join(repoDir, 'kraken pay Frontend'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'kraken pay Frontend', 'README.md'), '# Kraken Pay Frontend\nNext.js app\n', 'utf8');

  const capturedBodies: Array<{ tools?: unknown[]; messages: Array<Record<string, unknown>> }> = [];
  let reqNum = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      reqNum++;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: unknown[];
        messages: Array<Record<string, unknown>>;
      };
      capturedBodies.push(body);

      if (body.tools && body.tools.length > 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'No endpoints found that support tool use.' } }));
        return;
      }

      // Enforce strict text-only / Mistral-style rules: NO role='tool' and NO tool_calls allowed!
      for (const m of body.messages) {
        if (m.role === 'tool' || 'tool_calls' in m) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Tool role / tool_calls not supported by this endpoint.' } }));
          return;
        }
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (reqNum === 2) {
        const reply = '<tool_call>\n{"name": "read_file", "arguments": {"path": "kraken pay Frontend/README.md"}}\n</tool_call>';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\n`);
      } else {
        const lastUser = body.messages[body.messages.length - 1];
        const sawContents = typeof lastUser?.content === 'string' && lastUser.content.includes('Next.js app');
        const reply = sawContents ? 'The Frontend README describes a Next.js app.' : 'Could not see file contents.';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const host = new NodeWorkspaceHost([{ name: 'kraken', fsPath: repoDir }]);
    const orchestrator = new AgentOrchestrator(new ToolDispatcher(host));
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'or-dolphin-read',
        name: 'OpenRouter Dolphin',
        kind: 'remote',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'cognitivecomputations/dolphin-mistral-24b-venice-edition',
        hasApiKey: true,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
      },
      credentials: { apiKey: 'sk-or-test', headers: {}, sensitiveValues: ['sk-or-test'] },
      adapter: new OpenAICompatibleAdapter(),
      policy: { localOnly: false, allowLanServers: false },
      permissions: { ...AGENT_PERMS, mode: 'ask' },
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: 'What framework does kraken pay Frontend use?', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(reqNum, 3, 'Expected 404 fallback -> read_file call -> final answer');
    const sysMsg = String(capturedBodies[1].messages[0].content ?? '');
    assert.ok(!sysMsg.includes('```freecode-proposal'), 'Ask mode text-only prompt must not advertise edit proposals');
    const finalReply = outcome.newMessages.filter((m) => m.role === 'assistant').pop()?.content ?? '';
    assert.ok(finalReply.includes('Next.js app'), `Expected model to read file contents, got: ${finalReply}`);
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('read_file handles smart path lookup, directory listing, clean line-boundary pagination, and >5 MB chunked reads', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-bigfile-'));
  fs.mkdirSync(path.join(repoDir, 'kraken pay Frontend'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'kraken pay backend'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'kraken pay Frontend', 'README.md'), '# Frontend\nLine 2\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'kraken pay backend', 'README.md'), '# Backend\nLine 2\n', 'utf8');

  // Create a 30 KB multi-line UTF-8 file to test line-boundary pagination
  const mediumLines: string[] = [];
  for (let i = 1; i <= 500; i++) {
    mediumLines.push(`Row ${i}: café — ${'x'.repeat(55)}`);
  }
  fs.writeFileSync(path.join(repoDir, 'medium.log'), mediumLines.join('\n') + '\n', 'utf8');

  // Create a 5.5 MB text file to verify >5 MB chunked streaming read succeeds
  const bigChunk = 'Big log line payload 0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n'.repeat(1000);
  const bigPath = path.join(repoDir, 'huge.log');
  const fd = fs.openSync(bigPath, 'w');
  for (let i = 0; i < 70; i++) {
    fs.writeSync(fd, bigChunk);
  }
  fs.closeSync(fd);

  try {
    const host = new NodeWorkspaceHost([{ name: 'kraken', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);

    // 1. Missing root README.md returns exact matching sub-repo suggestions
    const missing = await dispatcher.execute(
      { id: 'r1', name: 'read_file', arguments: { path: 'README.md' } },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(missing.ok, false);
    assert.ok(missing.content.includes('kraken pay Frontend/README.md'));
    assert.ok(missing.content.includes('kraken pay backend/README.md'));

    // 2. Case-insensitive exact relative path resolves seamlessly
    const ciRead = await dispatcher.execute(
      { id: 'r2', name: 'read_file', arguments: { path: 'kraken pay frontend/readme.md' } },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(ciRead.ok, true, ciRead.content);
    assert.ok(ciRead.content.includes('# Frontend'));

    // 3. Passing a directory lists its contents instead of a bare error
    const dirRead = await dispatcher.execute(
      { id: 'r3', name: 'read_file', arguments: { path: 'kraken pay Frontend' } },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(dirRead.ok, false);
    assert.ok(dirRead.content.includes('kraken pay Frontend/README.md'));

    // 4. Clean line-boundary truncation with nextStartLine hint & no broken UTF-8
    const paged = await dispatcher.execute(
      { id: 'r4', name: 'read_file', arguments: { path: 'medium.log' } },
      AGENT_PERMS,
      { ...UNLIMITED_BUDGETS, maxOutputBytes: 16_384 }
    );
    assert.equal(paged.ok, true);
    assert.equal(paged.metadata?.truncated, true);
    assert.ok(!paged.content.includes('\uFFFD'), 'Must never corrupt UTF-8 characters when truncating');
    assert.ok(paged.content.includes('call read_file with startLine='));

    // 5. Large >5 MB text file reads cleanly via offset/limit aliases
    const hugeRead = await dispatcher.execute(
      { id: 'r5', name: 'read_file', arguments: { path: 'huge.log', offset: 100, limit: 25 } },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(hugeRead.ok, true, hugeRead.content);
    assert.ok(hugeRead.content.includes('lines 100-124 of'));
    assert.ok(hugeRead.content.includes('100: Big log line payload'));
    assert.ok(hugeRead.content.includes('124: Big log line payload'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AgentOrchestrator automatically compacts oversized tool output and recovers from provider context_overflow', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-overflow-'));
  const bigText = 'Line content '.repeat(3000) + '\n';
  fs.writeFileSync(path.join(repoDir, 'big.txt'), bigText, 'utf8');

  let attempts = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      attempts++;
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (attempts === 1 && rawBody.length > 25_000) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'This model maximum context length exceeded.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered after compacting huge prompt!' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const orchestrator = new AgentOrchestrator(new ToolDispatcher(host));
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'ovf-test',
        name: 'Overflow Test',
        kind: 'remote',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'small-ctx-model',
        hasApiKey: false,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: false, streaming: true, modelDiscovery: false },
      },
      credentials: { headers: {}, sensitiveValues: [] },
      adapter: new OpenAICompatibleAdapter(),
      policy: { localOnly: false, allowLanServers: false },
      permissions: { ...AGENT_PERMS, mode: 'ask' },
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: bigText, timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(attempts, 2, 'Expected automatic retry after context_overflow compaction');
    const reply = outcome.newMessages.find((m) => m.role === 'assistant')?.content ?? '';
    assert.ok(reply.includes('Recovered after compacting huge prompt!'));
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Universal multi-model editor supports indentation-flexible match, SEARCH/REPLACE patches, post-edit diagnostics, @mention search, and stream crash recovery', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-universal-edit-'));
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const targetFile = path.join(repoDir, 'src', 'service.ts');
  fs.writeFileSync(
    targetFile,
    [
      'export class PaymentService {',
      '    public charge(amount: number): number {',
      '        const fee = amount * 0.02;',
      '        return amount + fee;',
      '    }',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);

    // 1. Indentation-flexible match: model supplies 2-space indent against 4-space file and preserves 4-space indentation
    const indentRes = await dispatcher.execute(
      {
        id: 'e1',
        name: 'apply_edit',
        arguments: {
          path: '@"src/service.ts"',
          search: '  const fee = amount * 0.02;\n  return amount + fee;',
          replace: '  const fee = amount * 0.03;\n  return amount + fee;',
          summary: 'Adjust fee to 3%',
        },
      },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(indentRes.ok, true, indentRes.content);
    const afterIndent = fs.readFileSync(targetFile, 'utf8');
    assert.ok(afterIndent.includes('        const fee = amount * 0.03;'), `Expected preserved 8-space indent, got:\n${afterIndent}`);

    // 2. SEARCH/REPLACE conflict-marker patch block + automatic post-edit diagnostics reporting
    host.setDiagnostics([
      {
        filePath: targetFile,
        line: 3,
        column: 15,
        severity: 'error',
        message: 'Simulated type error after edit',
        source: 'ts',
      },
    ]);
    const patchRes = await dispatcher.execute(
      {
        id: 'e2',
        name: 'apply_edit',
        arguments: {
          path: 'src/service.ts',
          patch: '<<<<<<< SEARCH\n        const fee = amount * 0.03;\n=======\n        const fee = amount * 0.05;\n>>>>>>> REPLACE',
          summary: 'Update fee via SEARCH/REPLACE block',
        },
      },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(patchRes.ok, true, patchRes.content);
    assert.ok(fs.readFileSync(targetFile, 'utf8').includes('amount * 0.05'));
    assert.ok(patchRes.content.includes('Simulated type error after edit'), 'Expected post-edit diagnostics in tool output');

    // 3. @file mention autocomplete search finds src/service.ts
    const mentions = await dispatcher.searchWorkspaceFilesForMention('service');
    assert.ok(mentions.some((m) => m.path === 'src/service.ts'));

    // 4. Orchestrator catches unexpected mid-stream adapter exceptions cleanly without crashing
    const throwingAdapter = {
      protocol: 'openai-compatible' as const,
      displayName: 'Throwing Adapter',
      resolveChatUrl: () => 'http://127.0.0.1:9999/v1/chat/completions',
      listModels: async () => [],
      testConnection: async () => ({
        ok: false,
        host: '127.0.0.1:9999',
        modelId: 'm',
        protocol: 'openai-compatible' as const,
        endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
        latencyMs: 1,
      }),
      async *chat() {
        yield { type: 'text_delta' as const, text: 'partial' };
        throw new Error('Unexpected socket hang up');
      },
    };
    const orchestrator = new AgentOrchestrator(dispatcher);
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'crash-test',
        name: 'Crash Test',
        kind: 'local',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'test-model',
        hasApiKey: false,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: false, streaming: true, modelDiscovery: false },
      },
      credentials: { headers: {}, sensitiveValues: [] },
      adapter: throwingAdapter,
      policy: { localOnly: true, allowLanServers: false },
      permissions: { ...AGENT_PERMS, mode: 'ask' },
      budgets: UNLIMITED_BUDGETS,
      history: [{ id: 'u1', role: 'user', content: 'hi', timestamp: Date.now() }],
    });
    assert.equal(outcome.status, 'error');
    assert.ok(outcome.error?.message.includes('Unexpected socket hang up'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('apply_multi_edit atomically validates and edits multiple repositories in a single coordinated step', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-multiedit-'));
  const feDir = path.join(base, 'frontend');
  const beDir = path.join(base, 'backend');
  fs.mkdirSync(feDir, { recursive: true });
  fs.mkdirSync(beDir, { recursive: true });
  fs.writeFileSync(path.join(feDir, 'config.ts'), 'export const API_URL = "/v1";\n', 'utf8');
  fs.writeFileSync(path.join(beDir, 'routes.py'), 'ROUTE = "/v1/pay"\n', 'utf8');

  try {
    const host = new NodeWorkspaceHost([
      { name: 'frontend', fsPath: feDir },
      { name: 'backend', fsPath: beDir },
    ]);
    const dispatcher = new ToolDispatcher(host);

    // 1. Atomic rollback: if second repo edit fails validation, first repo is NOT modified
    const badRes = await dispatcher.execute(
      {
        id: 'm1',
        name: 'apply_multi_edit',
        arguments: {
          summary: 'Upgrade API to v2 across repos',
          changes: [
            { root: 'frontend', path: 'config.ts', search: '/v1', replace: '/v2' },
            { root: 'backend', path: 'routes.py', search: '/nonexistent', replace: '/v2/pay' },
          ],
        },
      },
      AGENT_PERMS,
      UNLIMITED_BUDGETS
    );
    assert.equal(badRes.ok, false);
    assert.equal(fs.readFileSync(path.join(feDir, 'config.ts'), 'utf8'), 'export const API_URL = "/v1";\n');

    // 2. Valid coordinated multi-repo edit succeeds in 1 step with single approval
    let approvalCount = 0;
    const goodRes = await dispatcher.execute(
      {
        id: 'm2',
        name: 'apply_multi_edit',
        arguments: {
          summary: 'Upgrade API to v2 across frontend and backend',
          changes: [
            { root: 'frontend', path: 'config.ts', search: '/v1', replace: '/v2' },
            { root: 'backend', path: 'routes.py', search: '/v1/pay', replace: '/v2/pay' },
          ],
        },
      },
      { ...AGENT_PERMS, autoApproveEdits: false },
      UNLIMITED_BUDGETS,
      {
        onApprovalRequest: async (req) => {
          approvalCount++;
          assert.equal(req.affectedPaths.length, 2);
          return { approved: true };
        },
      }
    );
    assert.equal(goodRes.ok, true, goodRes.content);
    assert.equal(approvalCount, 1, 'Expected single coordinated approval prompt for both repos');
    assert.equal(fs.readFileSync(path.join(feDir, 'config.ts'), 'utf8'), 'export const API_URL = "/v2";\n');
    assert.equal(fs.readFileSync(path.join(beDir, 'routes.py'), 'utf8'), 'ROUTE = "/v2/pay"\n');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Model Advisor recommends stronger model for complex multi-repo work and provider presets cover local, third-party, config presets, and zero timeout', () => {
  // 1. Verify third-party + local presets + config presets + default 0 timeout
  const ids = PROVIDER_PRESETS.map((p) => p.id);
  for (const expected of ['ollama-local', 'lm-studio-local', 'openrouter-remote', 'venice-remote', 'openai-remote', 'anthropic-remote', 'gemini-remote', 'deepseek-remote', 'groq-remote', 'custom-endpoint']) {
    assert.ok(ids.includes(expected), `Expected preset "${expected}" in PROVIDER_PRESETS`);
  }
  const orProfile = createProfileFromPreset('openrouter-remote', { id: 'p-or' });
  assert.equal(orProfile.requestTimeoutMs, 0, 'Remote presets must default to 0 (no timeout)');
  assert.equal(orProfile.baseUrl, 'https://openrouter.ai/api/v1');

  const merged = getAllProviderPresets([
    {
      id: 'corp-gw',
      label: 'Corp LLM Gateway',
      kind: 'remote',
      protocol: 'openai-compatible',
      defaultBaseUrl: 'https://llm.internal.example/v1',
      defaultModelId: 'corp-coder-70b',
      requiresApiKey: true,
    },
  ]);
  assert.ok(merged.some((p) => p.id === 'corp-gw' && p.label.includes('Corp LLM Gateway')));

  // 2. Small 3B model on multi-repo edit gets upgrade recommendation with 1-click switches
  const smallLocal: ProviderProfile = {
    id: 'local-3b',
    name: 'Ollama Local',
    kind: 'local',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    modelId: 'huihui_ai/qwen2.5-coder-abliterate:3b',
    hasApiKey: false,
    sensitiveHeaderNames: [],
    capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  };
  const rec = evaluateModelRecommendation({
    mode: 'agent',
    activeProfile: smallLocal,
    allProfiles: [smallLocal, orProfile],
    discoveredModels: [
      { id: 'huihui_ai/qwen2.5-coder-abliterate:3b', name: '3b' },
      { id: 'qwen2.5-coder:7b', name: '7b' },
    ],
    promptText: 'Refactor auth across both repos frontend and backend',
    repoCount: 2,
    estimatedPromptTokens: 8000,
  });
  assert.ok(rec, 'Expected recommendation to switch to a stronger model');
  assert.ok(rec.switchOptions.some((o) => o.kind === 'profile' && o.profileId === 'p-or'));
  assert.ok(rec.switchOptions.some((o) => o.kind === 'model' && o.modelId === 'qwen2.5-coder:7b'));

  // 3. Frontier model without struggles produces no unnecessary warning
  const frontierRec = evaluateModelRecommendation({
    mode: 'agent',
    activeProfile: { ...orProfile, modelId: 'anthropic/claude-sonnet-4' },
    allProfiles: [smallLocal, orProfile],
    discoveredModels: [],
    promptText: 'Refactor auth across both repos frontend and backend',
    repoCount: 2,
    estimatedPromptTokens: 8000,
  });
  assert.equal(frontierRec, undefined);

  // 4. Uncensored 24B text-only model (Dolphin Venice) is NOT nagged, and presets + <think>/unclosed tool calls work smoothly
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'ollama-uncensored-local'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'openrouter-uncensored'));
  const dolphinRec = evaluateModelRecommendation({
    mode: 'agent',
    activeProfile: createProfileFromPreset('openrouter-uncensored', { id: 'p-dolph' }),
    allProfiles: [smallLocal],
    discoveredModels: [],
    promptText: 'Update frontend and backend configs across both repos',
    repoCount: 2,
    estimatedPromptTokens: 4000,
  });
  assert.equal(dolphinRec, undefined, '24B uncensored text-only model should not be penalized for text-tool mode');

  const thinkPlusUnclosed = parseInlineXmlToolCalls(
    '<think>Maybe I should call {"name": "delete_file", "arguments": {"path": "x"}}? No, just read README.md.</think>\n<tool_call>\n{"name": "read_file", "arguments": {"path": "README.md"}}'
  );
  assert.equal(thinkPlusUnclosed.calls.length, 1);
  assert.equal(thinkPlusUnclosed.calls[0].name, 'read_file');

  const applyProp = parseTextOnlyEditProposal(
    '```freecode-proposal\n{"freecode_proposal": {"action": "apply_edit", "path": "a.ts", "search": "1", "replace": "2"}}\n```'
  );
  assert.equal(applyProp.found, true);
  assert.equal(applyProp.valid, true);
  assert.equal(applyProp.toolCall?.name, 'apply_edit');
});
