import test from 'node:test';
import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeWorkspaceHost, ToolDispatcher } from '../../src/tools/workspaceTools';
import { buildSystemPrompt, extractMarkdownOutline, formatAttachmentsMessage } from '../../src/agent/orchestrator';
import { ContextAttachment } from '../../src/types';

const BUDGETS = {
  maxSteps: 0,
  maxDurationMs: 0,
  maxOutputBytes: 262_144,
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

function git(cwd: string, args: string[]): void {
  childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('Multi-repo read_architecture, cross-repo search_text, list_files, inspect_git_changes, and cross-repo edits', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-multirepo-'));
  const frontendDir = path.join(base, 'frontend');
  const backendDir = path.join(base, 'backend');
  fs.mkdirSync(path.join(frontendDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(frontendDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(backendDir, 'app'), { recursive: true });

  // Seed frontend repo (Next.js + PRD)
  fs.writeFileSync(
    path.join(frontendDir, 'package.json'),
    JSON.stringify({ name: 'shop-web', dependencies: { next: '15.0.0', react: '19.0.0' }, scripts: { build: 'next build', test: 'vitest' } }),
    'utf8'
  );
  fs.writeFileSync(path.join(frontendDir, 'docs', 'PRD.md'), '# Checkout PRD\n## Requirements\n- Add couponCode\n', 'utf8');
  fs.writeFileSync(path.join(frontendDir, 'src', 'checkout.ts'), 'export interface CheckoutPayload { total: number; }\n', 'utf8');

  // Seed backend repo (Python / FastAPI)
  fs.writeFileSync(path.join(backendDir, 'requirements.txt'), 'fastapi\nuvicorn\n', 'utf8');
  fs.writeFileSync(path.join(backendDir, 'app', 'checkout.py'), 'class CheckoutPayload:\n    total: float\n', 'utf8');

  // Initialize git in both repos
  for (const dir of [frontendDir, backendDir]) {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'dev@example.com']);
    git(dir, ['config', 'user.name', 'Dev']);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
  }

  try {
    const host = new NodeWorkspaceHost([
      { name: 'frontend', fsPath: frontendDir },
      { name: 'backend', fsPath: backendDir },
    ]);
    const dispatcher = new ToolDispatcher(host);

    // 1. read_architecture maps BOTH repos, detects stacks & PRD doc in a single call
    const archRes = await dispatcher.execute(
      { id: 'arch1', name: 'read_architecture', arguments: {} },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(archRes.ok, true);
    assert.ok(archRes.content.includes('Repo "frontend"'));
    assert.ok(archRes.content.includes('Repo "backend"'));
    assert.ok(archRes.content.includes('next'));
    assert.ok(archRes.content.includes('Python'));
    assert.ok(archRes.content.includes('docs/PRD.md'));

    // 2. list_files without root lists BOTH repos with rootName: prefix
    const listRes = await dispatcher.execute(
      { id: 'list1', name: 'list_files', arguments: {} },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(listRes.ok, true);
    assert.ok(listRes.content.includes('frontend:src/checkout.ts'));
    assert.ok(listRes.content.includes('backend:app/checkout.py'));

    // 3. search_text without root searches ACROSS BOTH repos
    const searchRes = await dispatcher.execute(
      { id: 'srch1', name: 'search_text', arguments: { query: 'CheckoutPayload' } },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.content.includes('frontend:src/checkout.ts:1:'));
    assert.ok(searchRes.content.includes('backend:app/checkout.py:1:'));

    // 4. Edit files across BOTH repos using rootName:path and rootName/path syntax
    const editFe = await dispatcher.execute(
      {
        id: 'ed1',
        name: 'apply_edit',
        arguments: {
          path: 'frontend:src/checkout.ts',
          search: 'total: number;',
          replace: 'total: number; couponCode?: string;',
          summary: 'Add couponCode to frontend payload',
        },
      },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(editFe.ok, true, editFe.content);

    const editBe = await dispatcher.execute(
      {
        id: 'ed2',
        name: 'apply_edit',
        arguments: {
          path: 'backend/app/checkout.py',
          search: '    total: float',
          replace: '    total: float\n    coupon_code: str | None = None',
          summary: 'Add coupon_code to backend payload',
        },
      },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(editBe.ok, true, editBe.content);

    // 5. inspect_git_changes without root reports BOTH repos with [free-code] tags
    const gitRes = await dispatcher.execute(
      { id: 'git1', name: 'inspect_git_changes', arguments: {} },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(gitRes.ok, true, gitRes.content);
    assert.ok(gitRes.content.includes('Git Status (frontend'));
    assert.ok(gitRes.content.includes('Git Status (backend'));
    assert.ok(gitRes.content.includes('src/checkout.ts  [free-code]'));
    assert.ok(gitRes.content.includes('app/checkout.py  [free-code]'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PRD attachment injects PRD workflow prompt, extracts Markdown outline, and prioritizes PRD first', () => {
  const prdContent = [
    '# Billing v2 PRD',
    '## Goals',
    '- Support multi-currency invoices',
    '### API Contract',
    '- POST /v2/invoices',
    '## Acceptance Criteria',
    '- Unit tests pass across frontend and backend',
  ].join('\n');

  const outline = extractMarkdownOutline(prdContent);
  assert.deepEqual(outline, [
    '- Billing v2 PRD',
    '  - Goals',
    '    - API Contract',
    '  - Acceptance Criteria',
  ]);

  const attachments: ContextAttachment[] = [
    {
      id: 'att1',
      kind: 'file',
      label: 'helper.ts',
      relativePath: 'src/helper.ts',
      content: 'export const x = 1;',
      estimatedTokens: 6,
    },
    {
      id: 'att2',
      kind: 'prd',
      label: 'PRD: billing-v2.md',
      rootName: 'frontend',
      relativePath: 'docs/billing-v2.md',
      content: prdContent,
      estimatedTokens: 40,
    },
  ];

  const formatted = formatAttachmentsMessage(attachments);
  const prdPos = formatted.indexOf('=== AUTHORITATIVE PRD / SPECIFICATION: PRD: billing-v2.md (frontend:docs/billing-v2.md) ===');
  const filePos = formatted.indexOf('--- Attached file: helper.ts');
  assert.ok(prdPos !== -1, 'Expected authoritative PRD header');
  assert.ok(filePos !== -1 && prdPos < filePos, 'PRD must appear before regular file attachments');
  assert.ok(formatted.includes('PRD Outline:'));

  const sysPrompt = buildSystemPrompt({
    mode: 'agent',
    nativeTools: true,
    hasPrd: true,
  });
  assert.ok(sysPrompt.includes('PRD / Specification Workflow Active'));
  assert.ok(sysPrompt.includes('ALL open repositories'));
});

test('Single parent folder with nested Git sub-repos, root-prefixed paths, parameter aliases, and inline <tool_call> edits', async () => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-kraken-'));
  const feDir = path.join(parentDir, 'frontend');
  const beDir = path.join(parentDir, 'backend');
  fs.mkdirSync(feDir, { recursive: true });
  fs.mkdirSync(beDir, { recursive: true });

  fs.writeFileSync(path.join(parentDir, 'README.md'), '# Kraken\n', 'utf8');
  fs.writeFileSync(path.join(feDir, 'package.json'), JSON.stringify({ name: 'kraken-fe', dependencies: { next: '15.0.0' } }), 'utf8');
  fs.writeFileSync(path.join(feDir, 'README.md'), '# Frontend\n', 'utf8');
  fs.writeFileSync(path.join(beDir, 'requirements.txt'), 'fastapi\n', 'utf8');
  fs.writeFileSync(path.join(beDir, 'README.md'), '# Backend\n', 'utf8');

  for (const dir of [feDir, beDir]) {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'dev@example.com']);
    git(dir, ['config', 'user.name', 'Dev']);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
  }

  try {
    // Open ONLY the parent folder "kraken" (no .git at top level, two nested .git repos inside!)
    const host = new NodeWorkspaceHost([{ name: 'kraken', fsPath: parentDir }]);
    const dispatcher = new ToolDispatcher(host);

    // 1. read_architecture discovers nested sub-repos & their stacks
    const arch = await dispatcher.execute({ id: 'a1', name: 'read_architecture', arguments: {} }, AGENT_PERMS, BUDGETS);
    assert.equal(arch.ok, true);
    assert.ok(arch.content.includes('Sub-Repositories / Packages:'));
    assert.ok(arch.content.includes('frontend/ [git repo]'));
    assert.ok(arch.content.includes('backend/ [git repo]'));

    // 2. Single-root workspace strips redundant "kraken/" or "kraken:" prefix cleanly AND accepts parameter aliases (file_path, old_text, new_text)!
    const editRootReadme = await dispatcher.execute(
      {
        id: 'e1',
        name: 'apply_edit',
        arguments: {
          file_path: 'kraken/README.md',
          old_text: '# Kraken',
          new_text: '# Kraken\nOwner: Webbly Media',
        },
      },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(editRootReadme.ok, true, editRootReadme.content);
    assert.ok(fs.readFileSync(path.join(parentDir, 'README.md'), 'utf8').includes('Owner: Webbly Media'));

    // 3. Edit nested sub-repo using content alias (file_path + content -> newContent)
    const editFeReadme = await dispatcher.execute(
      {
        id: 'e2',
        name: 'apply_edit',
        arguments: {
          file_path: 'kraken:frontend/README.md',
          content: '# Frontend\nOwner: Webbly Media\n',
        },
      },
      AGENT_PERMS,
      BUDGETS
    );
    assert.equal(editFeReadme.ok, true, editFeReadme.content);
    assert.ok(fs.readFileSync(path.join(feDir, 'README.md'), 'utf8').includes('Owner: Webbly Media'));

    // 4. inspect_git_changes automatically finds nested .git repos inside non-git parent folder!
    const gitRes = await dispatcher.execute({ id: 'g1', name: 'inspect_git_changes', arguments: {} }, AGENT_PERMS, BUDGETS);
    assert.equal(gitRes.ok, true, gitRes.content);
    assert.ok(gitRes.content.includes('Git Status (kraken/frontend'));
    assert.ok(gitRes.content.includes('Git Status (kraken/backend'));
    assert.ok(gitRes.content.includes('README.md  [free-code]'));
  } finally {
    fs.rmSync(parentDir, { recursive: true, force: true });
  }
});
