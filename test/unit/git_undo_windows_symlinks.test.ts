import test from 'node:test';
import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeWorkspaceHost, ToolDispatcher } from '../../src/tools/workspaceTools';
import { PathScopeError, resolveScopedPath } from '../../src/security/pathGuard';

const DEFAULT_BUDGETS = {
  maxSteps: 10,
  maxDurationMs: 60_000,
  maxOutputBytes: 32_768,
  defaultCommandTimeoutMs: 15_000,
};

const AGENT_PERMS = {
  mode: 'agent' as const,
  workspaceTrusted: true,
  autoApproveReadOnly: true,
  autoApproveEdits: true,
  autoApproveCommands: true,
  localOnly: true,
};

function git(cwd: string, args: string[]): string {
  return childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('Scenario 10: Dirty Git workspace retains unrelated user changes after agent edit and scoped undo, and detects post-edit undo conflicts', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-git-dirty-'));
  try {
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.email', 'dev@example.com']);
    git(repoDir, ['config', 'user.name', 'Dev']);

    fs.writeFileSync(path.join(repoDir, 'user_work.txt'), 'original user file\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'agent_target.txt'), 'const val = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);

    // User makes an unrelated dirty edit before Free Code starts
    fs.writeFileSync(path.join(repoDir, 'user_work.txt'), 'USER UNCOMMITTED WORK — DO NOT LOSE\n', 'utf8');

    const host = new NodeWorkspaceHost([{ name: 'repo', fsPath: repoDir }]);
    const dispatcher = new ToolDispatcher(host);

    // Inspect git changes before agent edit
    const gitBefore = await dispatcher.execute(
      { id: 'g1', name: 'inspect_git_changes', arguments: {} },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(gitBefore.ok, true);
    assert.ok(gitBefore.content.includes('[pre-existing user change]'));

    // Agent reads and edits agent_target.txt
    await dispatcher.execute({ id: 'r1', name: 'read_file', arguments: { path: 'agent_target.txt' } }, AGENT_PERMS, DEFAULT_BUDGETS);
    const applyRes = await dispatcher.execute(
      { id: 'a1', name: 'apply_edit', arguments: { path: 'agent_target.txt', search: 'val = 1', replace: 'val = 2' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(applyRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'agent_target.txt'), 'utf8'), 'const val = 2;\n');

    // Inspect git changes now distinguishes user_work.txt vs agent_target.txt
    const gitAfter = await dispatcher.execute(
      { id: 'g2', name: 'inspect_git_changes', arguments: {} },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.ok(gitAfter.content.includes('user_work.txt  [pre-existing user change]'));
    assert.ok(gitAfter.content.includes('agent_target.txt  [free-code]'));

    // Scoped undo reverts ONLY agent_target.txt while preserving user_work.txt!
    const undoRes = await dispatcher.undoLastEdit();
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'agent_target.txt'), 'utf8'), 'const val = 1;\n');
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'user_work.txt'), 'utf8'),
      'USER UNCOMMITTED WORK — DO NOT LOSE\n',
      'Unrelated dirty user changes MUST be retained after agent undo'
    );

    // Now test undo conflict detection: agent edits again, then user modifies same file -> undo must report conflict
    await dispatcher.execute({ id: 'r2', name: 'read_file', arguments: { path: 'agent_target.txt' } }, AGENT_PERMS, DEFAULT_BUDGETS);
    await dispatcher.execute(
      { id: 'a2', name: 'apply_edit', arguments: { path: 'agent_target.txt', search: 'val = 1', replace: 'val = 3' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    fs.writeFileSync(path.join(repoDir, 'agent_target.txt'), 'const val = 300; // user tweak\n', 'utf8');

    const conflictUndo = await dispatcher.undoLastEdit();
    assert.equal(conflictUndo.ok, false);
    assert.equal(conflictUndo.conflict, true);
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'agent_target.txt'), 'utf8'),
      'const val = 300; // user tweak\n',
      'Conflicting undo must not overwrite user edits'
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Scenario 11: Windows path with spaces, CRLF, non-ASCII filename, and symlink escape prevention', async () => {
  const baseTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode space test '));
  const workspaceDir = path.join(baseTemp, 'My Project With Spaces');
  const outsideDir = path.join(baseTemp, 'Outside Secret Dir');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_WORKSPACE', 'utf8');

  // CRLF file with non-ASCII name inside path with spaces
  const nonAsciiName = 'café_日本語.txt';
  const nonAsciiPath = path.join(workspaceDir, nonAsciiName);
  fs.writeFileSync(nonAsciiPath, 'first line\r\nsecond line\r\n', 'utf8');

  // Binary file
  fs.writeFileSync(path.join(workspaceDir, 'sample.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  // Create directory junction/symlink pointing outside workspace (junction works on Windows without admin elevation!)
  const linkDirPath = path.join(workspaceDir, 'escaped-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideDir, linkDirPath, linkType);

  try {
    const roots = [{ name: 'My Project With Spaces', fsPath: workspaceDir }];
    const host = new NodeWorkspaceHost(roots);
    const dispatcher = new ToolDispatcher(host);

    // 1. Read non-ASCII CRLF file in path with spaces
    const readRes = await dispatcher.execute(
      { id: 'r1', name: 'read_file', arguments: { path: nonAsciiName } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(readRes.ok, true);
    assert.ok(readRes.content.includes('first line'));

    // 2. Edit preserves CRLF line endings
    const editRes = await dispatcher.execute(
      { id: 'e1', name: 'apply_edit', arguments: { path: nonAsciiName, search: 'second line', replace: 'updated line' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(editRes.ok, true);
    assert.equal(fs.readFileSync(nonAsciiPath, 'utf8'), 'first line\r\nupdated line\r\n', 'CRLF endings must be preserved');

    // 3. Binary file handled cleanly
    const binRes = await dispatcher.execute(
      { id: 'b1', name: 'read_file', arguments: { path: 'sample.bin' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(binRes.ok, false);
    assert.equal(binRes.metadata?.binary, true);

    // 4. Command execution works in workspace path containing spaces on Windows PowerShell
    const cmdRes = await dispatcher.execute(
      { id: 'cmd1', name: 'run_command', arguments: { command: 'node -e "console.log(process.cwd())"' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(cmdRes.ok, true, `Command failed: ${cmdRes.content}`);
    assert.ok(cmdRes.content.includes('My Project With Spaces'));

    // 5. Symlink/junction pointing outside root MUST NOT bypass scope checks (both read and create!)
    assert.throws(
      () => resolveScopedPath(roots, 'escaped-link/secret.txt'),
      PathScopeError,
      'Symlink escape on existing file must throw PathScopeError'
    );
    assert.throws(
      () => resolveScopedPath(roots, 'escaped-link/brand-new-file.txt'),
      PathScopeError,
      'Symlink escape on not-yet-existing file must throw PathScopeError'
    );
    const readEscape = await dispatcher.execute(
      { id: 'esc1', name: 'read_file', arguments: { path: 'escaped-link/secret.txt' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(readEscape.ok, false);
    assert.ok(readEscape.content.includes('symlink outside workspace root'));

    const createEscape = await dispatcher.execute(
      { id: 'esc2', name: 'create_file', arguments: { path: 'escaped-link/pwn.txt', content: 'nope' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(createEscape.ok, false);
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false);

    // 6. Traversal with .. blocked too
    assert.throws(() => resolveScopedPath(roots, '../Outside Secret Dir/secret.txt'), PathScopeError);
  } finally {
    fs.rmSync(baseTemp, { recursive: true, force: true });
  }
});

test('Multi-root workspace resolution and open unsaved document reading', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-rootA-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-rootB-'));
  fs.writeFileSync(path.join(rootA, 'fileA.txt'), 'disk content A', 'utf8');
  fs.writeFileSync(path.join(rootB, 'fileB.txt'), 'disk content B', 'utf8');

  try {
    const host = new NodeWorkspaceHost([
      { name: 'frontend', fsPath: rootA },
      { name: 'backend', fsPath: rootB },
    ]);
    // Unsaved editor buffer overrides disk content for read_file
    host.setOpenDocument(path.join(rootA, 'fileA.txt'), 'UNSAVED BUFFER A', true);

    const dispatcher = new ToolDispatcher(host);
    const readA = await dispatcher.execute(
      { id: 'ra', name: 'read_file', arguments: { root: 'frontend', path: 'fileA.txt' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(readA.ok, true);
    assert.ok(readA.content.includes('UNSAVED BUFFER A'));
    assert.equal(readA.metadata?.unsaved, true);

    const readB = await dispatcher.execute(
      { id: 'rb', name: 'read_file', arguments: { root: 'backend', path: 'fileB.txt' } },
      AGENT_PERMS,
      DEFAULT_BUDGETS
    );
    assert.equal(readB.ok, true);
    assert.ok(readB.content.includes('disk content B'));
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});
