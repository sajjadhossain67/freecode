import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as vscode from 'vscode';

interface FreeCodeApi {
  sidebar: {
    dispatcher: {
      execute: (call: unknown, settings: unknown, budgets: unknown) => Promise<{ ok: boolean; content: string; metadata?: Record<string, unknown> }>;
      acceptProposal: (id: string) => Promise<{ ok: boolean; message: string }>;
      getProposal: (id: string) => { status: string } | undefined;
    };
    getBudgets: () => unknown;
    getPermissionSettings: (mode: 'ask' | 'plan' | 'agent') => unknown;
    testActiveConnection: () => Promise<{ ok: boolean; host: string; modelId: string; protocol: string } | undefined>;
  };
  store: {
    saveProfile: (profile: unknown, secrets?: { apiKey?: string }) => Promise<{ id: string }>;
    setActiveProfileId: (id: string) => Promise<void>;
    listProfiles: () => unknown[];
  };
  secrets: {
    redact: (text: string) => string;
  };
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<FreeCodeApi>('SajjadHossain19397.free-code');
  assert.ok(ext, 'Free Code extension must be discoverable in Extension Host');
  const api = await ext.activate();
  assert.ok(api, 'Free Code extension activate() must return API');

  // 1. Verify all freeCode.* commands are registered
  const allCommands = await vscode.commands.getCommands(true);
  const expectedCommands = [
    'freeCode.open',
    'freeCode.newChat',
    'freeCode.configureProvider',
    'freeCode.testConnection',
    'freeCode.explainSelection',
    'freeCode.editSelection',
    'freeCode.reviewDiff',
    'freeCode.undoLastEdit',
    'freeCode.toggleLocalOnly',
  ];
  for (const cmd of expectedCommands) {
    assert.ok(allCommands.includes(cmd), `Expected command ${cmd} to be registered`);
  }

  // 2. Open sidebar via freeCode.open command
  await vscode.commands.executeCommand('freeCode.open');

  // 3. Toggle local-only mode on via command
  const localOnlyState = await vscode.commands.executeCommand<boolean>('freeCode.toggleLocalOnly', true);
  assert.equal(localOnlyState, true, 'freeCode.toggleLocalOnly(true) should enable local-only mode');

  // 4. Spin up mock local Ollama server and test connection via freeCode.testConnection
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'local-int-model:latest' }] }));
      return;
    }
    if (req.url === '/api/chat') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop' }) + '\n');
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
    const saved = await api.store.saveProfile(
      {
        id: 'int-ollama',
        name: 'Integration Ollama',
        kind: 'local',
        protocol: 'ollama',
        baseUrl: `http://127.0.0.1:${port}`,
        modelId: 'local-int-model:latest',
        hasApiKey: false,
        sensitiveHeaderNames: [],
        capabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
      },
      { apiKey: 'sk-int-secret-never-leak-999' }
    );
    await api.store.setActiveProfileId(saved.id);

    // Ensure secret never leaked into globalState profile JSON
    assert.ok(!JSON.stringify(api.store.listProfiles()).includes('sk-int-secret-never-leak-999'));

    const connRes = await vscode.commands.executeCommand<{ ok: boolean; host: string; modelId: string; protocol: string }>(
      'freeCode.testConnection'
    );
    assert.ok(connRes && connRes.ok, 'freeCode.testConnection should succeed against local mock Ollama');
    assert.equal(connRes.host, `127.0.0.1:${port}`);
    assert.equal(connRes.modelId, 'local-int-model:latest');
    assert.equal(connRes.protocol, 'ollama');

    // 5. Verify Ask mode blocks write/command tools inside live VS Code host
    const askPerms = api.sidebar.getPermissionSettings('ask');
    const budgets = api.sidebar.getBudgets();
    const blockedWrite = await api.sidebar.dispatcher.execute(
      { id: 'w1', name: 'apply_edit', arguments: { path: 'calc.js', search: 'a + b', replace: 'a * b' } },
      askPerms,
      budgets
    );
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.metadata?.blocked, true);

    // 6. Verify real VS Code WorkspaceEdit, stale conflict detection, run_command, and scoped undo
    const agentPerms = {
      ...(api.sidebar.getPermissionSettings('agent') as Record<string, unknown>),
      autoApproveReadOnly: true,
      autoApproveEdits: true,
      autoApproveCommands: true,
    };

    const readRes = await api.sidebar.dispatcher.execute(
      { id: 'r1', name: 'read_file', arguments: { path: 'calc.js' } },
      agentPerms,
      budgets
    );
    assert.equal(readRes.ok, true);
    assert.ok(readRes.content.includes('return a + b;'));

    // Propose edit
    const propRes = await api.sidebar.dispatcher.execute(
      {
        id: 'p1',
        name: 'propose_edit',
        arguments: { path: 'calc.js', search: 'return a + b;', replace: 'return a * b;', summary: 'Fix multiply' },
      },
      agentPerms,
      budgets
    );
    assert.equal(propRes.ok, true);
    const propId = String(propRes.metadata?.proposalId);

    // Apply via VS Code WorkspaceEdit
    const applyRes = await api.sidebar.dispatcher.acceptProposal(propId);
    assert.equal(applyRes.ok, true, applyRes.message);

    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(wsRoot);
    assert.ok(fs.readFileSync(path.join(wsRoot, 'calc.js'), 'utf8').includes('return a * b;'));

    // Run real node test inside workspace with spaces in folder name
    const cmdRes = await api.sidebar.dispatcher.execute(
      { id: 'cmd1', name: 'run_command', arguments: { command: 'node calc.test.js' } },
      agentPerms,
      budgets
    );
    assert.equal(cmdRes.ok, true, cmdRes.content);
    assert.ok(cmdRes.content.includes('INTEGRATION_TEST_OK'));

    // Test VS Code diagnostics integration
    const diagCol = vscode.languages.createDiagnosticCollection('freecode-int-test');
    const calcUri = vscode.Uri.file(path.join(wsRoot, 'calc.js'));
    diagCol.set(calcUri, [
      new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Synthetic test warning', vscode.DiagnosticSeverity.Warning),
    ]);
    try {
      const diagRes = await api.sidebar.dispatcher.execute(
        { id: 'd1', name: 'read_diagnostics', arguments: { path: 'calc.js' } },
        agentPerms,
        budgets
      );
      assert.equal(diagRes.ok, true);
      assert.ok(diagRes.content.includes('Synthetic test warning'));
    } finally {
      diagCol.dispose();
    }

    // Undo last edit via freeCode.undoLastEdit command
    await vscode.commands.executeCommand('freeCode.undoLastEdit');
    assert.ok(
      fs.readFileSync(path.join(wsRoot, 'calc.js'), 'utf8').includes('return a + b;'),
      'freeCode.undoLastEdit must restore original content'
    );
  } finally {
    server.close();
  }

  console.log('ALL VS CODE INTEGRATION CHECKS PASSED');
}
