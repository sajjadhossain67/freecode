import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeWorkspaceHost, ToolDispatcher } from '../../src/tools/workspaceTools';
import { AgentOrchestrator } from '../../src/agent/orchestrator';
import { OpenAICompatibleAdapter } from '../../src/providers/openai';
import { OllamaAdapter } from '../../src/providers/ollama';
import { compactHistoryForBudget } from '../../src/context/contextManager';
import { ChatMessage, ProviderProfile } from '../../src/types';

const DEFAULT_BUDGETS = {
  maxSteps: 10,
  maxDurationMs: 60_000,
  maxOutputBytes: 32_768,
  defaultCommandTimeoutMs: 15_000,
};

test('Scenario 4: Ask and Plan modes reject write and command tool calls even when requested directly', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-modes-'));
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf8');

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);

    const forbiddenTools = [
      { id: 'c1', name: 'propose_edit', arguments: { path: 'app.ts', search: '1', replace: '2' } },
      { id: 'c2', name: 'apply_edit', arguments: { path: 'app.ts', search: '1', replace: '2' } },
      { id: 'c3', name: 'create_file', arguments: { path: 'new.ts', content: 'hi' } },
      { id: 'c4', name: 'rename_file', arguments: { fromPath: 'app.ts', toPath: 'app2.ts' } },
      { id: 'c5', name: 'delete_file', arguments: { path: 'app.ts' } },
      { id: 'c6', name: 'run_command', arguments: { command: 'echo should-not-run' } },
    ];

    for (const mode of ['ask', 'plan'] as const) {
      for (const call of forbiddenTools) {
        const res = await dispatcher.execute(
          call,
          {
            mode,
            workspaceTrusted: true,
            autoApproveReadOnly: true,
            autoApproveEdits: true, // Even if autoApproveEdits/Commands are true, mode MUST block!
            autoApproveCommands: true,
            localOnly: true,
          },
          DEFAULT_BUDGETS
        );
        assert.equal(res.ok, false, `Expected ${call.name} to be blocked in ${mode} mode`);
        assert.equal(res.metadata?.blocked, true);
      }
    }

    // Untrusted workspace also blocks writes and commands in Agent mode
    const untrustedRes = await dispatcher.execute(
      { id: 'c7', name: 'run_command', arguments: { command: 'echo blocked' } },
      {
        mode: 'agent',
        workspaceTrusted: false,
        autoApproveReadOnly: true,
        autoApproveEdits: true,
        autoApproveCommands: true,
        localOnly: true,
      },
      DEFAULT_BUDGETS
    );
    assert.equal(untrustedRes.ok, false);
    assert.equal(untrustedRes.metadata?.blocked, true);

    // Original file untouched
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8'), 'export const x = 1;\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'new.ts')), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Scenario 6: File changes after proposal generated -> Free Code detects conflict and preserves newer edit', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-conflict-'));
  const filePath = path.join(repoDir, 'service.ts');
  fs.writeFileSync(filePath, 'export const version = 1;\n', 'utf8');

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const perms = {
      mode: 'agent' as const,
      workspaceTrusted: true,
      autoApproveReadOnly: true,
      autoApproveEdits: true,
      autoApproveCommands: false,
      localOnly: true,
    };

    // 1. Model reads file
    const readRes = await dispatcher.execute(
      { id: 'r1', name: 'read_file', arguments: { path: 'service.ts' } },
      perms,
      DEFAULT_BUDGETS
    );
    assert.equal(readRes.ok, true);

    // 2. Model proposes edit against version 1
    const propRes = await dispatcher.execute(
      {
        id: 'p1',
        name: 'propose_edit',
        arguments: { path: 'service.ts', search: 'version = 1', replace: 'version = 2' },
      },
      perms,
      DEFAULT_BUDGETS
    );
    assert.equal(propRes.ok, true);
    const proposalId = String(propRes.metadata?.proposalId);
    assert.ok(proposalId);

    // 3. Meanwhile, the user edits the file externally!
    fs.writeFileSync(filePath, 'export const version = 99; // user edit\n', 'utf8');

    // 4. Attempting to apply the stale proposal MUST detect conflict and preserve user's edit
    const applyRes = await dispatcher.execute(
      { id: 'a1', name: 'apply_edit', arguments: { proposalId } },
      perms,
      DEFAULT_BUDGETS
    );
    assert.equal(applyRes.ok, false);
    assert.equal(applyRes.metadata?.conflict, true);
    assert.equal(dispatcher.getProposal(proposalId)?.status, 'conflict');
    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      'export const version = 99; // user edit\n',
      'Newer user edit must be preserved'
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Scenario 8: Text-only model returning invalid edit proposal performs no write and returns recoverable error', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-textonly-'));
  const filePath = path.join(repoDir, 'config.ts');
  fs.writeFileSync(filePath, 'export const debug = false;\n', 'utf8');

  const responses = [
    // 1) Malformed JSON inside freecode-proposal
    'Here is my fix:\n```freecode-proposal\n{ "freecode_proposal": { "action": "propose_edit", "path": "config.ts" BROKEN\n```',
    // 2) Disallowed action (trying to execute a command via text-only proposal)
    '```freecode-proposal\n{"freecode_proposal": {"action": "run_command", "command": "echo hacked"}}\n```',
    // 3) Path traversal attempt
    '```freecode-proposal\n{"freecode_proposal": {"action": "propose_edit", "path": "../../outside.txt", "newContent": "bad"}}\n```',
    // 4) Ordinary fenced bash code block (must NEVER be executed as a command)
    'You can run:\n```bash\necho should_not_execute > pwned.txt\n```',
  ];
  let idx = 0;

  const server = http.createServer((_req, res) => {
    const reply = responses[idx++] ?? '';
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop' }) + '\n');
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const orchestrator = new AgentOrchestrator(dispatcher);
    const profile: ProviderProfile = {
      id: 'small-text-only',
      name: 'Small Text-Only Model',
      kind: 'local',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'tiny-coder:3b',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: false, streaming: true, modelDiscovery: false },
    };
    const perms = {
      mode: 'agent' as const,
      workspaceTrusted: true,
      autoApproveReadOnly: true,
      autoApproveEdits: true,
      autoApproveCommands: true,
      localOnly: true,
    };

    // Cases 1, 2, 3 must return recoverable error and perform zero writes
    for (let i = 0; i < 3; i++) {
      const outcome = await orchestrator.run({
        mode: 'agent',
        profile,
        credentials: { headers: {}, sensitiveValues: [] },
        adapter: new OllamaAdapter(),
        policy: { localOnly: true, allowLanServers: false },
        permissions: perms,
        budgets: DEFAULT_BUDGETS,
        history: [{ id: `u${i}`, role: 'user', content: 'Edit config.ts', timestamp: Date.now() }],
      });
      assert.equal(outcome.status, 'error', `Case ${i + 1} should return error`);
      assert.equal(outcome.error?.retryable, true);
      assert.ok(outcome.error?.message.includes('No files were modified'));
    }

    // Case 4: fenced bash block completes as plain text without running anything
    const outcome4 = await orchestrator.run({
      mode: 'agent',
      profile,
      credentials: { headers: {}, sensitiveValues: [] },
      adapter: new OllamaAdapter(),
      policy: { localOnly: true, allowLanServers: false },
      permissions: perms,
      budgets: DEFAULT_BUDGETS,
      history: [{ id: 'u4', role: 'user', content: 'Show command', timestamp: Date.now() }],
    });
    assert.equal(outcome4.status, 'completed');
    assert.equal(fs.existsSync(path.join(repoDir, 'pwned.txt')), false, 'Fenced bash code must never execute');
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'export const debug = false;\n');
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Scenario 9: Stop during streaming inference AND during running command reports actual outcome', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-stop-'));

  // Part A: Stop during slow streaming inference
  const slowServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Starting slow stream...' }, finish_reason: null }] })}\n\n`);
    const interval = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(interval);
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' chunk' }, finish_reason: null }] })}\n\n`);
    }, 100);
    res.on('close', () => clearInterval(interval));
  });
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', r));
  const slowPort = (slowServer.address() as { port: number }).port;

  // Part B: Stop during a long-running command
  const cmdServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_sleep',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({
                      command: process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30',
                    }),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\n`
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((r) => cmdServer.listen(0, '127.0.0.1', r));
  const cmdPort = (cmdServer.address() as { port: number }).port;

  try {
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const orchestrator = new AgentOrchestrator(dispatcher);

    // Part A: Abort during inference
    let receivedFirstDelta = false;
    const outcomeStream = await orchestrator.run(
      {
        mode: 'ask',
        profile: {
          id: 'slow',
          name: 'Slow',
          kind: 'local',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${slowPort}/v1`,
          modelId: 'slow-local',
          hasApiKey: false,
          sensitiveHeaderNames: [],
          capabilities: { nativeTools: true, streaming: true, modelDiscovery: false },
        },
        credentials: { headers: {}, sensitiveValues: [] },
        adapter: new OpenAICompatibleAdapter(),
        policy: { localOnly: true, allowLanServers: false },
        permissions: { mode: 'ask', workspaceTrusted: true, autoApproveReadOnly: true, autoApproveEdits: false, autoApproveCommands: false, localOnly: true },
        budgets: DEFAULT_BUDGETS,
        history: [{ id: 'u1', role: 'user', content: 'Stream forever', timestamp: Date.now() }],
      },
      {
        onTextDelta: () => {
          if (!receivedFirstDelta) {
            receivedFirstDelta = true;
            void orchestrator.stop();
          }
        },
      }
    );

    assert.equal(outcomeStream.status, 'stopped');
    assert.equal(outcomeStream.stopDetails?.streamAborted, true);

    // Part B: Abort while a shell command is running
    let stopTriggered = false;
    const stopPromiseHolder: { p?: Promise<{ streamAborted: boolean; terminatedCommands: Array<{ id: string; terminated: boolean; command: string }> }> } = {};

    const outcomeCmd = await orchestrator.run(
      {
        mode: 'agent',
        profile: {
          id: 'cmd',
          name: 'Cmd',
          kind: 'local',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${cmdPort}/v1`,
          modelId: 'local',
          hasApiKey: false,
          sensitiveHeaderNames: [],
          capabilities: { nativeTools: true, streaming: true, modelDiscovery: false },
        },
        credentials: { headers: {}, sensitiveValues: [] },
        adapter: new OpenAICompatibleAdapter(),
        policy: { localOnly: true, allowLanServers: false },
        permissions: { mode: 'agent', workspaceTrusted: true, autoApproveReadOnly: true, autoApproveEdits: false, autoApproveCommands: true, localOnly: true },
        budgets: DEFAULT_BUDGETS,
        history: [{ id: 'u2', role: 'user', content: 'Run long command', timestamp: Date.now() }],
      },
      {
        onToolActivity: (act) => {
          if (act.toolName === 'run_command' && act.status === 'running' && !stopTriggered) {
            stopTriggered = true;
            setTimeout(() => {
              stopPromiseHolder.p = orchestrator.stop();
            }, 350);
          }
        },
      }
    );

    assert.equal(outcomeCmd.status, 'stopped');
    assert.ok(stopPromiseHolder.p, 'Expected stop() to have been invoked while command was running');
    const stopResult = await stopPromiseHolder.p;
    assert.equal(stopResult.terminatedCommands.length, 1);
    assert.equal(stopResult.terminatedCommands[0].terminated, true, 'Command termination must be confirmed');
    assert.equal(dispatcher.commandRunner.hasRunningCommands(), false);
  } finally {
    slowServer.close();
    cmdServer.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Context compaction preserves current request and recent tool results while summarizing older turns', () => {
  const longText = 'x'.repeat(3000);
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 8; i++) {
    messages.push({ id: `u${i}`, role: 'user', content: `Task ${i}: ${longText}`, timestamp: i });
    messages.push({ id: `a${i}`, role: 'assistant', content: `Reply ${i}: ${longText}`, timestamp: i + 1 });
  }
  const profile: ProviderProfile = {
    id: 'small-ctx',
    name: 'Small',
    kind: 'local',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    modelId: 'small',
    hasApiKey: false,
    sensitiveHeaderNames: [],
    contextWindowTokens: 6000,
    responseBudgetTokens: 1024,
    capabilities: { nativeTools: true, streaming: true, modelDiscovery: true, contextWindow: 6000 },
  };

  const result = compactHistoryForBudget(messages, [], profile);
  assert.ok(result.compactedCount > 0, 'Expected older turns to be compacted');
  assert.ok(result.summaryText && result.summaryText.includes('Task 0:'));
  assert.equal(result.messages[result.messages.length - 1].id, 'a7', 'Latest turn must be preserved verbatim');
});
