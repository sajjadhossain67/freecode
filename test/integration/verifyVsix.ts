import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function findVSCodeExe(): string {
  const candidates = [
    process.env.VSCODE_EXECUTABLE_PATH ?? '',
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    path.join(process.env.ProgramFiles ?? '', 'Microsoft VS Code', 'Code.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('Could not locate Code.exe to verify VSIX installation.');
}

function findVSCodeCli(): string {
  const candidates = [
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(process.env.ProgramFiles ?? '', 'Microsoft VS Code', 'bin', 'code.cmd'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return 'code';
}

function spawnAsync(cmd: string, args: string[], shell = false): Promise<number> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(cmd, args, { stdio: 'inherit', shell, env });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../../../');
  const vsixPath = path.join(repoRoot, 'free-code-0.1.0.vsix');
  if (!fs.existsSync(vsixPath)) {
    throw new Error(`VSIX not found at ${vsixPath}. Run "npm run package" first.`);
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'freecode-vsix-clean-'));
  const userDataDir = path.join(tmpBase, 'user-data');
  const extensionsDir = path.join(tmpBase, 'extensions');
  const workspaceDir = path.join(tmpBase, 'Clean Workspace');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'User', 'settings.json'),
    JSON.stringify({ 'security.workspace.trust.enabled': false }, null, 2),
    'utf8'
  );

  try {
    // 1. Install VSIX into clean isolated extensionsDir using VS Code CLI
    const codeCli = findVSCodeCli();
    const installCode = await new Promise<number>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        FREECODE_CLI: codeCli,
        FREECODE_UD: userDataDir,
        FREECODE_ED: extensionsDir,
        FREECODE_VSIX: vsixPath,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child =
        process.platform === 'win32'
          ? childProcess.spawn(
              'powershell.exe',
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                '& $env:FREECODE_CLI "--user-data-dir=$env:FREECODE_UD" "--extensions-dir=$env:FREECODE_ED" --install-extension $env:FREECODE_VSIX',
              ],
              { stdio: 'inherit', shell: false, env }
            )
          : childProcess.spawn(
              codeCli,
              [`--user-data-dir=${userDataDir}`, `--extensions-dir=${extensionsDir}`, '--install-extension', vsixPath],
              { stdio: 'inherit', shell: false, env }
            );
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
    if (installCode !== 0) {
      throw new Error(`VSIX install failed with exit code ${installCode}`);
    }

    // Verify no node_modules exists inside installed extension directory
    const installedDirs = fs
      .readdirSync(extensionsDir)
      .filter((d) => d.toLowerCase().startsWith('sajjadhossain19397.free-code'));
    if (installedDirs.length === 0) {
      throw new Error(`Installed extension folder not found in ${extensionsDir}`);
    }
    const installedRoot = path.join(extensionsDir, installedDirs[0]);
    if (fs.existsSync(path.join(installedRoot, 'node_modules'))) {
      throw new Error(`VSIX should not include node_modules, found at ${installedRoot}`);
    }
    console.log('Verified clean VSIX directory without node_modules:', installedRoot);

    // 2. Launch clean VS Code Extension Host loading the installed VSIX from extensionsDir
    // VS Code requires --extensionDevelopmentPath to execute --extensionTestsPath; use a minimal empty harness
    // so SajjadHossain19397.free-code is loaded exclusively from the installed VSIX in extensionsDir (zero dev dependencies).
    const dummyHarnessDir = path.join(tmpBase, 'vsix-test-harness');
    fs.mkdirSync(dummyHarnessDir, { recursive: true });
    fs.writeFileSync(
      path.join(dummyHarnessDir, 'package.json'),
      JSON.stringify({ name: 'freecode-vsix-harness', version: '0.0.1', publisher: 'test', engines: { vscode: '^1.85.0' } }),
      'utf8'
    );

    const exe = findVSCodeExe();
    const testEntry = path.resolve(__dirname, './suite/vsixCheck');
    const runCode = await spawnAsync(exe, [
      workspaceDir,
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      `--extensionDevelopmentPath=${dummyHarnessDir}`,
      `--extensionTestsPath=${testEntry}`,
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--no-sandbox',
    ]);
    if (runCode !== 0) {
      throw new Error(`Clean VSIX host verification exited with code ${runCode}`);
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
  console.error(err);
  process.exit(1);
});
