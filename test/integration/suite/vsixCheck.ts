import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('z-code.z-code');
  assert.ok(ext, 'Installed VSIX extension z-code.z-code must be present in clean extension host');
  assert.ok(
    !ext.extensionPath.toLowerCase().includes('codebase\\z code'),
    `Expected extension to load from clean VSIX extensions-dir, not dev folder: ${ext.extensionPath}`
  );

  await ext.activate();
  assert.equal(ext.isActive, true, 'Installed VSIX extension must activate cleanly without dev dependencies');

  // Open sidebar via registered command
  await vscode.commands.executeCommand('zCode.open');

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('zCode.open'));
  assert.ok(commands.includes('zCode.configureProvider'));
  assert.ok(commands.includes('zCode.testConnection'));
  console.log('VSIX_CLEAN_INSTALL_VERIFIED:', ext.extensionPath);
}
