import * as vscode from 'vscode';
import { PersistenceStore } from './persistence/store';
import { SecretManager } from './security/secrets';
import { ZCodeDiffContentProvider, VSCodeWorkspaceHost, ZCODE_DIFF_SCHEME } from './vscode/vscodeHost';
import { ZCodeSidebarProvider } from './vscode/sidebarProvider';

export interface ZCodeExtensionApi {
  sidebar: ZCodeSidebarProvider;
  store: PersistenceStore;
  secrets: SecretManager;
  host: VSCodeWorkspaceHost;
}

export function activate(context: vscode.ExtensionContext): ZCodeExtensionApi {
  const outputChannel = vscode.window.createOutputChannel('Z Code');
  const secrets = new SecretManager(context.secrets);
  const store = new PersistenceStore(context.globalState, context.workspaceState, secrets);
  const diffProvider = new ZCodeDiffContentProvider();
  const host = new VSCodeWorkspaceHost(diffProvider);
  const sidebar = new ZCodeSidebarProvider(context, host, store, secrets, outputChannel);

  context.subscriptions.push(
    outputChannel,
    diffProvider,
    vscode.workspace.registerTextDocumentContentProvider(ZCODE_DIFF_SCHEME, diffProvider),
    vscode.window.registerWebviewViewProvider(ZCodeSidebarProvider.viewType, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('zCode')) {
        void sidebar.pushState();
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void sidebar.pushState();
    }),
    vscode.commands.registerCommand('zCode.open', () => sidebar.reveal()),
    vscode.commands.registerCommand('zCode.newChat', async () => {
      await sidebar.reveal();
      await sidebar.startNewChat();
    }),
    vscode.commands.registerCommand('zCode.configureProvider', () => sidebar.openConfigureProvider()),
    vscode.commands.registerCommand('zCode.testConnection', () => sidebar.testActiveConnection()),
    vscode.commands.registerCommand('zCode.explainSelection', () =>
      sidebar.attachSelectionAndPrompt('ask', 'Explain the attached selection clearly, including edge cases.')
    ),
    vscode.commands.registerCommand('zCode.editSelection', () =>
      sidebar.attachSelectionAndPrompt('agent', 'Propose an edit for the attached selection: ')
    ),
    vscode.commands.registerCommand('zCode.reviewDiff', () => sidebar.reviewPendingDiff()),
    vscode.commands.registerCommand('zCode.undoLastEdit', () => sidebar.undoLastEdit()),
    vscode.commands.registerCommand('zCode.toggleLocalOnly', (val?: boolean) => sidebar.toggleLocalOnly(val))
  );

  return { sidebar, store, secrets, host };
}

export function deactivate(): void {
  // All disposables are registered on context.subscriptions
}
