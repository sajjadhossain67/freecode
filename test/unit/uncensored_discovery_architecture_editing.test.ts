import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OllamaAdapter } from '../../src/providers/ollama';
import { OpenAICompatibleAdapter } from '../../src/providers/openai';
import { classifyHttpError } from '../../src/providers/base';
import { parseInlineXmlToolCalls } from '../../src/agent/structuredFallback';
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
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-uncensored-'));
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
          '```zcode-proposal',
          JSON.stringify({
            zcode_proposal: {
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
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-arch-'));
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
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-edit-'));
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
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-or-fallback-'));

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
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-qwen-ablit-'));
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
