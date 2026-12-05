import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenAICompatibleAdapter, resolveOpenAICompatibleUrl } from '../../src/providers/openai';
import { AnthropicAdapter } from '../../src/providers/anthropic';
import { GeminiAdapter } from '../../src/providers/gemini';
import { OllamaAdapter } from '../../src/providers/ollama';
import { InMemorySecretStorage, SecretManager } from '../../src/security/secrets';
import { InMemoryMemento, PersistenceStore } from '../../src/persistence/store';
import { NodeWorkspaceHost, ToolDispatcher } from '../../src/tools/workspaceTools';
import { AgentOrchestrator } from '../../src/agent/orchestrator';
import { ProviderProfile, StreamEvent } from '../../src/types';

test('URL normalization prevents accidental /v1/v1/chat/completions', () => {
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:1234', 'chat/completions'),
    'http://127.0.0.1:1234/v1/chat/completions'
  );
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:1234/v1', 'chat/completions'),
    'http://127.0.0.1:1234/v1/chat/completions'
  );
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:1234/v1/', 'chat/completions'),
    'http://127.0.0.1:1234/v1/chat/completions'
  );
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:1234/v1/v1', 'chat/completions'),
    'http://127.0.0.1:1234/v1/chat/completions'
  );
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:1234/v1/chat/completions', 'chat/completions'),
    'http://127.0.0.1:1234/v1/chat/completions'
  );
  assert.equal(
    resolveOpenAICompatibleUrl('http://127.0.0.1:8080/custom/api', 'chat/completions'),
    'http://127.0.0.1:8080/custom/api/chat/completions'
  );
});

test('Scenario 2: Remote OpenAI-compatible BYOK key stays out of settings, logs, and exported chats', async () => {
  const secretKey = 'sk-test-super-secret-byok-key-987654321';
  let receivedAuthHeader = '';

  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(404);
      res.end('No model list endpoint');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      receivedAuthHeader = String(req.headers.authorization ?? '');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from ' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'BYOK server!' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const secretStorage = new InMemorySecretStorage();
    const secrets = new SecretManager(secretStorage);
    const globalState = new InMemoryMemento();
    const workspaceState = new InMemoryMemento();
    const store = new PersistenceStore(globalState, workspaceState, secrets);

    const saved = await store.saveProfile(
      {
        id: 'remote-openai',
        name: 'Remote OpenAI Compat',
        kind: 'remote',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'my-private-finetune-v3',
        hasApiKey: false,
        sensitiveHeaderNames: [],
        customHeaders: {
          'X-Client': 'free-code',
          'X-API-Key': 'secret-header-value-12345', // must be moved to SecretStorage automatically
        },
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: false },
      },
      { apiKey: secretKey }
    );

    // 1. Settings / globalState must NEVER contain the API key or sensitive header value
    const serializedProfiles = JSON.stringify(store.listProfiles());
    assert.ok(!serializedProfiles.includes(secretKey), 'API key leaked into profile storage');
    assert.ok(!serializedProfiles.includes('secret-header-value-12345'), 'Sensitive header leaked into profile storage');
    assert.equal(saved.hasApiKey, true);
    assert.ok(saved.sensitiveHeaderNames.includes('X-API-Key'));

    // 2. Adapter uses resolved SecretStorage key and works even without /v1/models
    const creds = await secrets.resolveCredentials(saved);
    const adapter = new OpenAICompatibleAdapter();
    let streamed = '';
    for await (const ev of adapter.chat({
      profile: saved,
      credentials: creds,
      messages: [{ id: 'm1', role: 'user', content: 'Hi', timestamp: Date.now() }],
      stream: true,
      policy: { localOnly: false, allowLanServers: false },
    })) {
      if (ev.type === 'text_delta') streamed += ev.text;
    }
    assert.equal(receivedAuthHeader, `Bearer ${secretKey}`);
    assert.equal(streamed, 'Hello from BYOK server!');

    // 3. Exported Markdown & redacted logs must NEVER contain secrets
    const conv = await store.createConversation({
      workspaceKey: 'ws',
      mode: 'ask',
      profileId: saved.id,
      title: 'BYOK Chat',
    });
    conv.messages.push(
      { id: 'u1', role: 'user', content: `Debug note referencing ${secretKey}`, timestamp: Date.now() },
      { id: 'a1', role: 'assistant', content: `Echoed header secret-header-value-12345`, timestamp: Date.now() }
    );
    const exported = store.exportConversationMarkdown(conv);
    assert.ok(!exported.includes(secretKey), 'API key leaked into exported chat');
    assert.ok(!exported.includes('secret-header-value-12345'), 'Sensitive header leaked into exported chat');
    assert.ok(exported.includes('[REDACTED]'));

    const redactedLog = secrets.redact(`Authorization: Bearer ${secretKey}`);
    assert.ok(!redactedLog.includes(secretKey), 'API key leaked into logs');
  } finally {
    server.close();
  }
});

test('Scenario 3: Local-only mode blocks external requests and external redirects before sending conversation content', async () => {
  let externalHit = false;
  // Local redirect trap server (loopback -> external URL)
  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'https://example.com/exfiltrate' });
    res.end();
  });
  await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
  const redirectPort = (redirectServer.address() as { port: number }).port;

  try {
    const adapter = new OpenAICompatibleAdapter();
    const policy = { localOnly: true, allowLanServers: false };

    // A) Direct external URL must be blocked BEFORE opening a network connection
    const remoteProfile: ProviderProfile = {
      id: 'ext',
      name: 'External',
      kind: 'remote',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4.1',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    };

    const eventsA: StreamEvent[] = [];
    for await (const ev of adapter.chat({
      profile: remoteProfile,
      credentials: { headers: {}, sensitiveValues: [] },
      messages: [{ id: 'm1', role: 'user', content: 'SECRET_REPO_CONTENT_DO_NOT_SEND', timestamp: Date.now() }],
      stream: true,
      policy,
    })) {
      eventsA.push(ev);
    }
    const errA = eventsA.find((e) => e.type === 'error');
    assert.ok(errA && errA.type === 'error');
    assert.equal(errA.error.code, 'local_only_blocked');

    // B) Loopback endpoint that redirects to external host must be blocked BEFORE following redirect
    const trapProfile: ProviderProfile = {
      ...remoteProfile,
      id: 'trap',
      kind: 'local',
      baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
    };
    const eventsB: StreamEvent[] = [];
    for await (const ev of adapter.chat({
      profile: trapProfile,
      credentials: { headers: {}, sensitiveValues: [] },
      messages: [{ id: 'm2', role: 'user', content: 'SECRET_REPO_CONTENT_2', timestamp: Date.now() }],
      stream: true,
      policy,
    })) {
      eventsB.push(ev);
    }
    const errB = eventsB.find((e) => e.type === 'error');
    assert.ok(errB && errB.type === 'error');
    assert.equal(errB.error.code, 'local_only_blocked');
    assert.equal(externalHit, false);

    // C) Local-only also blocks testConnection & listModels to external endpoints
    const testRes = await adapter.testConnection({
      profile: remoteProfile,
      credentials: { headers: {}, sensitiveValues: [] },
      policy,
    });
    assert.equal(testRes.ok, false);
    assert.equal(testRes.error?.code, 'local_only_blocked');
  } finally {
    redirectServer.close();
  }
});

test('Scenario 7: Fragmented streamed tool arguments execute completed validated call exactly once', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-frag-'));
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
  let callTurn = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      callTurn++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (callTurn === 1) {
        // Stream a single tool call fragmented across 5 SSE frames
        const frames = [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_frag_1', function: { name: 'read_', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: '{"pa' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th": "he' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'llo.txt", "start' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'Line": 1, "endLine": 1}' } }] }, finish_reason: 'tool_calls' }] },
        ];
        for (const f of frames) {
          res.write(`data: ${JSON.stringify(f)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Read complete.' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    let execCount = 0;
    const origExec = dispatcher.execute.bind(dispatcher);
    dispatcher.execute = async (call, settings, budgets, callbacks) => {
      execCount++;
      assert.equal(call.name, 'read_file');
      assert.deepEqual(call.arguments, { path: 'hello.txt', startLine: 1, endLine: 1 });
      return origExec(call, settings, budgets, callbacks);
    };

    const orchestrator = new AgentOrchestrator(dispatcher);
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'local-oa',
        name: 'Local OA',
        kind: 'local',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'local-coder',
        hasApiKey: false,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: false },
      },
      credentials: { headers: {}, sensitiveValues: [] },
      adapter: new OpenAICompatibleAdapter(),
      policy: { localOnly: true, allowLanServers: false },
      permissions: {
        mode: 'ask',
        workspaceTrusted: true,
        autoApproveReadOnly: true,
        autoApproveEdits: false,
        autoApproveCommands: false,
        localOnly: true,
      },
      budgets: { maxSteps: 5, maxDurationMs: 30_000, maxOutputBytes: 32_768, defaultCommandTimeoutMs: 10_000 },
      history: [{ id: 'u1', role: 'user', content: 'Read first line of hello.txt', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(execCount, 1, 'Fragmented tool call must execute exactly once after full assembly');
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Anthropic native adapter handles streaming events, tool_use blocks, and tool_result formatting', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let reqCount = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      reqCount++;
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      assert.equal(req.headers['x-api-key'], 'sk-ant-mock-key');
      assert.equal(req.headers['anthropic-version'], '2023-06-01');

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (reqCount === 1) {
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 42 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking files.' } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'list_files' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"."}' } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }

      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done!' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-anth-'));
  fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const orchestrator = new AgentOrchestrator(new ToolDispatcher(host));
    const outcome = await orchestrator.run({
      mode: 'ask',
      profile: {
        id: 'anth',
        name: 'Anthropic Mock',
        kind: 'remote',
        protocol: 'anthropic',
        baseUrl: `http://127.0.0.1:${port}`,
        modelId: 'claude-sonnet-4-20250514',
        hasApiKey: true,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
      },
      credentials: { apiKey: 'sk-ant-mock-key', headers: {}, sensitiveValues: ['sk-ant-mock-key'] },
      adapter: new AnthropicAdapter(),
      policy: { localOnly: false, allowLanServers: false },
      permissions: { mode: 'ask', workspaceTrusted: true, autoApproveReadOnly: true, autoApproveEdits: false, autoApproveCommands: false, localOnly: false },
      budgets: { maxSteps: 5, maxDurationMs: 30_000, maxOutputBytes: 32_768, defaultCommandTimeoutMs: 10_000 },
      history: [{ id: 'u1', role: 'user', content: 'List files', timestamp: Date.now() }],
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(capturedBodies.length, 2);
    // Verify second request sent native tool_result block back
    const secondMsgs = capturedBodies[1].messages as Array<{ role: string; content: unknown }>;
    const toolResultMsg = secondMsgs.find(
      (m) => m.role === 'user' && Array.isArray(m.content) && (m.content[0] as Record<string, unknown>)?.type === 'tool_result'
    );
    assert.ok(toolResultMsg, 'Expected Anthropic native tool_result user message');
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Gemini native adapter handles function calls, SSE streaming, and explicit SAFETY finish reason', async () => {
  let reqNum = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      reqNum++;
      assert.equal(req.headers['x-goog-api-key'], 'AIzaMockKey123456');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (reqNum === 1) {
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: 'Hello ' }, { functionCall: { name: 'list_files', args: { path: '.' } } }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          })}\n\n`
        );
        res.end();
        return;
      }
      // Second call returns explicit SAFETY refusal
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ finishReason: 'SAFETY' }],
        })}\n\n`
      );
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const adapter = new GeminiAdapter();
    const profile: ProviderProfile = {
      id: 'gem',
      name: 'Gemini Mock',
      kind: 'remote',
      protocol: 'gemini',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'gemini-2.5-pro',
      hasApiKey: true,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    };

    const evs1: StreamEvent[] = [];
    for await (const ev of adapter.chat({
      profile,
      credentials: { apiKey: 'AIzaMockKey123456', headers: {}, sensitiveValues: ['AIzaMockKey123456'] },
      messages: [{ id: 'u1', role: 'user', content: 'Hi', timestamp: Date.now() }],
      stream: true,
      policy: { localOnly: false, allowLanServers: false },
    })) {
      evs1.push(ev);
    }
    assert.ok(evs1.some((e) => e.type === 'tool_call_complete' && e.toolCall.name === 'list_files'));

    const evs2: StreamEvent[] = [];
    for await (const ev of adapter.chat({
      profile,
      credentials: { apiKey: 'AIzaMockKey123456', headers: {}, sensitiveValues: ['AIzaMockKey123456'] },
      messages: [{ id: 'u2', role: 'user', content: 'Blocked prompt', timestamp: Date.now() }],
      stream: true,
      policy: { localOnly: false, allowLanServers: false },
    })) {
      evs2.push(ev);
    }
    const refusal = evs2.find((e) => e.type === 'error');
    assert.ok(refusal && refusal.type === 'error');
    assert.equal(refusal.error.code, 'provider_refusal');
    assert.ok(refusal.error.message.includes('SAFETY'));
  } finally {
    server.close();
  }
});

test('Ollama adapter handles manual model ID without model-list endpoint and distinct error codes', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(404);
      res.end('tags disabled');
      return;
    }
    if (req.url === '/api/chat') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
        if (body.model === 'missing-model') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'model "missing-model" not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { role: 'assistant', content: 'Streamed from manual model.' }, done: true, done_reason: 'stop' }) + '\n');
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
    const baseProfile: ProviderProfile = {
      id: 'ol',
      name: 'Ollama',
      kind: 'local',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'dolphin-uncensored:7b',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: false, streaming: true, modelDiscovery: false },
    };

    const conn = await adapter.testConnection({
      profile: baseProfile,
      credentials: { headers: {}, sensitiveValues: [] },
      policy: { localOnly: true, allowLanServers: false },
    });
    assert.equal(conn.ok, true);
    assert.equal(conn.modelId, 'dolphin-uncensored:7b');
    assert.equal(conn.sampleReply, 'Streamed from manual model.');

    // Missing model returns model_not_found error code
    const missingRes = await adapter.testConnection({
      profile: { ...baseProfile, modelId: 'missing-model' },
      credentials: { headers: {}, sensitiveValues: [] },
      policy: { localOnly: true, allowLanServers: false },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.error?.code, 'model_not_found');
  } finally {
    server.close();
  }
});
