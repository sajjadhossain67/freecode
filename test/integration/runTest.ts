import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

function findLocalVSCodeExecutable(): string | undefined {
  if (process.env.VSCODE_EXECUTABLE_PATH && fs.existsSync(process.env.VSCODE_EXECUTABLE_PATH)) {
    return process.env.VSCODE_EXECUTABLE_PATH;
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env.ProgramFiles ?? '', 'Microsoft VS Code', 'Code.exe'),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
  }
  return undefined;
}

async function runVSCodeDirect(executablePath: string, args: string[]): Promise<number> {
  const env = { ...process.env };
  // Ensure parent Electron/IDE shells do not force Code.exe into Node mode
  delete env.ELECTRON_RUN_AS_NODE;

  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(executablePath, args, {
      stdio: 'inherit',
      shell: false, // Handles Windows paths containing spaces safely without splitting
      env,
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
  const extensionTestsPath = path.resolve(__dirname, './suite/index');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-vscode-int-'));
  const workspaceDir = path.join(tmpBase, 'Free Code Fixture Repo');
  const userDataDir = path.join(tmpBase, 'user-data');
  const extensionsDir = path.join(tmpBase, 'extensions');

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });

  fs.writeFileSync(
    path.join(workspaceDir, 'calc.js'),
    'function multiply(a, b) {\n  return a + b;\n}\nmodule.exports = { multiply };\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceDir, 'calc.test.js'),
    'const assert = require("node:assert/strict");\nconst { multiply } = require("./calc");\nassert.equal(multiply(3, 4), 12);\nconsole.log("INTEGRATION_TEST_OK");\n',
    'utf8'
  );

  // Pre-seed settings to disable workspace trust prompt during automated integration run
  const userSettingsDir = path.join(userDataDir, 'User');
  fs.mkdirSync(userSettingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(userSettingsDir, 'settings.json'),
    JSON.stringify({ 'security.workspace.trust.enabled': false }, null, 2),
    'utf8'
  );

  try {
    const executable = findLocalVSCodeExecutable() ?? (await downloadAndUnzipVSCode());
    const args = [
      workspaceDir,
      `--extensionDevelopmentPath=${extensionDevelopmentPath}`,
      `--extensionTestsPath=${extensionTestsPath}`,
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--no-sandbox',
    ];
    const exitCode = await runVSCodeDirect(executable, args);
    if (exitCode !== 0) {
      throw new Error(`VS Code Extension Host integration tests exited with code ${exitCode}`);
    }
  } finally {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows Electron child processes may briefly hold temp log locks after exit
    }
  }
}

main().catch((err) => {
  console.error('VS Code integration test failed:', err);
  process.exit(1);
});
