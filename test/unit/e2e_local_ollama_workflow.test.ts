import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OllamaAdapter } from '../../src/providers/ollama';
import { NodeWorkspaceHost, ToolDispatcher } from '../../src/tools/workspaceTools';
import { AgentOrchestrator } from '../../src/agent/orchestrator';
import { ProviderProfile } from '../../src/types';

function createTempRepo(prefix = 'freecode-e2e-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(
    path.join(dir, 'math.js'),
    'function add(a, b) {\n  return a - b; // bug\n}\nmodule.exports = { add };\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'math.test.js'),
    'const assert = require("node:assert/strict");\nconst { add } = require("./math");\nassert.equal(add(2, 3), 5);\nconsole.log("ALL_TESTS_PASSED");\n',
    'utf8'
  );
  return dir;
}

test('First E2E workflow: Ollama custom port -> stream reply -> read file -> propose edit -> apply edit -> run test', async () => {
  const repoDir = createTempRepo();
  let turn = 0;
  let capturedTestRequestBody = '';

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'my-custom-unfiltered:latest' }] }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/chat') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(bodyStr) as { model: string; messages: Array<{ role: string; content: string }> };

        // Connection test has no tools and asks "Reply with OK."
        const isConnTest = body.messages.length === 1 && body.messages[0].content === 'Reply with OK.';
        if (isConnTest) {
          capturedTestRequestBody = bodyStr;
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(JSON.stringify({ message: { role: 'assistant', content: 'OK' }, done: false }) + '\n');
          res.write(JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 1 }) + '\n');
          res.end();
          return;
        }

        turn++;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

        if (turn === 1) {
          // Step 1: stream thought + call read_file
          res.write(JSON.stringify({ message: { role: 'assistant', content: 'Inspecting ' }, done: false }) + '\n');
          res.write(JSON.stringify({ message: { role: 'assistant', content: 'math.js first.' }, done: false }) + '\n');
          res.write(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ function: { name: 'read_file', arguments: { path: 'math.js' } } }],
              },
              done: true,
              done_reason: 'stop',
            }) + '\n'
          );
          res.end();
          return;
        }

        if (turn === 2) {
          // Step 2: propose edit
          res.write(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: 'Found bug in add(). Proposing fix.',
                tool_calls: [
                  {
                    function: {
                      name: 'propose_edit',
                      arguments: {
                        path: 'math.js',
                        search: 'return a - b; // bug',
                        replace: 'return a + b;',
                        summary: 'Fix subtraction bug in add()',
                      },
                    },
                  },
                ],
              },
              done: true,
              done_reason: 'stop',
            }) + '\n'
          );
          res.end();
          return;
        }

        if (turn === 3) {
          // Extract proposalId from previous tool message
          const lastTool = [...body.messages].reverse().find((m) => m.role === 'tool');
          const match = lastTool?.content.match(/prop_[a-f0-9]+/);
          assert.ok(match, `Expected proposalId in tool result, got: ${lastTool?.content}`);
          res.write(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: 'Applying approved edit.',
                tool_calls: [{ function: { name: 'apply_edit', arguments: { proposalId: match[0] } } }],
              },
              done: true,
              done_reason: 'stop',
            }) + '\n'
          );
          res.end();
          return;
        }

        if (turn === 4) {
          // Step 4: run test command
          res.write(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: 'Running unit test to verify.',
                tool_calls: [{ function: { name: 'run_command', arguments: { command: 'node math.test.js' } } }],
              },
              done: true,
              done_reason: 'stop',
            }) + '\n'
          );
          res.end();
          return;
        }

        // Step 5: final answer reporting actual test result
        const lastTool = [...body.messages].reverse().find((m) => m.role === 'tool');
        const passed = lastTool?.content.includes('ALL_TESTS_PASSED') && lastTool?.content.includes('Exit code: 0');
        res.write(
          JSON.stringify({
            message: {
              role: 'assistant',
              content: passed ? 'Fixed math.js and verified node math.test.js passed (ALL_TESTS_PASSED).' : 'Test failed.',
            },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 120,
            eval_count: 18,
          }) + '\n'
        );
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  try {
    const adapter = new OllamaAdapter();
    const profile: ProviderProfile = {
      id: 'local-ollama-custom',
      name: 'Local Ollama Custom Port',
      kind: 'local',
      protocol: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      modelId: 'manual-private-model:q4',
      hasApiKey: false,
      sensitiveHeaderNames: [],
      capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    };

    const policy = { localOnly: true, allowLanServers: false };

    // 1. Test connection: verify host/model/protocol reported and no repo content sent
    const connResult = await adapter.testConnection({
      profile,
      credentials: { headers: {}, sensitiveValues: [] },
      policy,
    });
    assert.equal(connResult.ok, true);
    assert.equal(connResult.host, `127.0.0.1:${port}`);
    assert.equal(connResult.modelId, 'manual-private-model:q4');
    assert.equal(connResult.protocol, 'ollama');
    assert.equal(connResult.sampleReply, 'OK');
    assert.ok(!capturedTestRequestBody.includes('math.js'), 'Connection test must never send repository content');

    // 2. Run full Agent loop: read -> propose -> apply -> run test -> report
    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);
    const orchestrator = new AgentOrchestrator(dispatcher);

    const streamedDeltas: string[] = [];
    const approvedTools: string[] = [];
    const proposalsSeen: string[] = [];

    const outcome = await orchestrator.run(
      {
        mode: 'agent',
        profile,
        credentials: { headers: {}, sensitiveValues: [] },
        adapter,
        policy,
        permissions: {
          mode: 'agent',
          workspaceTrusted: true,
          autoApproveReadOnly: true,
          autoApproveEdits: false,
          autoApproveCommands: false,
          localOnly: true,
        },
        budgets: {
          maxSteps: 10,
          maxDurationMs: 60_000,
          maxOutputBytes: 32_768,
          defaultCommandTimeoutMs: 15_000,
        },
        history: [{ id: 'u1', role: 'user', content: 'Fix add() in math.js and verify with math.test.js', timestamp: Date.now() }],
      },
      {
        onTextDelta: (_id, delta) => streamedDeltas.push(delta),
        onProposalCreated: (p) => proposalsSeen.push(p.diffText),
        onApprovalRequest: async (req) => {
          approvedTools.push(req.toolName);
          return { approved: true };
        },
      }
    );

    assert.equal(outcome.status, 'completed');
    assert.ok(streamedDeltas.length >= 2, 'Expected streamed text deltas');
    assert.equal(proposalsSeen.length, 1, 'Expected one edit proposal diff preview');
    assert.ok(proposalsSeen[0].includes('-  return a - b; // bug'));
    assert.ok(proposalsSeen[0].includes('+  return a + b;'));
    assert.deepEqual(approvedTools, ['apply_edit', 'run_command']);

    const updatedFile = fs.readFileSync(path.join(repoDir, 'math.js'), 'utf8');
    assert.ok(updatedFile.includes('return a + b;'));
    const finalAssistant = [...outcome.newMessages].reverse().find((m) => m.role === 'assistant');
    assert.ok(finalAssistant?.content.includes('ALL_TESTS_PASSED'));
  } finally {
    server.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
