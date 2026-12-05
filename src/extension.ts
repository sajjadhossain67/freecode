import * as vscode from 'vscode';
import { PersistenceStore } from './persistence/store';
import { SecretManager } from './security/secrets';
import { FreeCodeDiffContentProvider, VSCodeWorkspaceHost, FREECODE_DIFF_SCHEME } from './vscode/vscodeHost';
import { FreeCodeSidebarProvider } from './vscode/sidebarProvider';

export interface FreeCodeExtensionApi {
  sidebar: FreeCodeSidebarProvider;
  store: PersistenceStore;
  secrets: SecretManager;
  host: VSCodeWorkspaceHost;
}

export function activate(context: vscode.ExtensionContext): FreeCodeExtensionApi {
  const outputChannel = vscode.window.createOutputChannel('Free Code');
  const secrets = new SecretManager(context.secrets);
  const store = new PersistenceStore(context.globalState, context.workspaceState, secrets);
  const diffProvider = new FreeCodeDiffContentProvider();
  const host = new VSCodeWorkspaceHost(diffProvider);
  const sidebar = new FreeCodeSidebarProvider(context, host, store, secrets, outputChannel);

  context.subscriptions.push(
    outputChannel,
    diffProvider,
    vscode.workspace.registerTextDocumentContentProvider(FREECODE_DIFF_SCHEME, diffProvider),
    vscode.window.registerWebviewViewProvider(FreeCodeSidebarProvider.viewType, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('freeCode')) {
        void sidebar.pushState();
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void sidebar.pushState();
    }),
    vscode.commands.registerCommand('freeCode.open', () => sidebar.reveal()),
    vscode.commands.registerCommand('freeCode.newChat', async () => {
      await sidebar.reveal();
      await sidebar.startNewChat();
    }),
    vscode.commands.registerCommand('freeCode.configureProvider', () => sidebar.openConfigureProvider()),
    vscode.commands.registerCommand('freeCode.testConnection', () => sidebar.testActiveConnection()),
    vscode.commands.registerCommand('freeCode.explainSelection', () =>
      sidebar.attachSelectionAndPrompt('ask', 'Explain the attached selection clearly, including edge cases.')
    ),
    vscode.commands.registerCommand('freeCode.editSelection', () =>
      sidebar.attachSelectionAndPrompt('agent', 'Propose an edit for the attached selection: ')
    ),
    vscode.commands.registerCommand('freeCode.reviewDiff', () => sidebar.reviewPendingDiff()),
    vscode.commands.registerCommand('freeCode.undoLastEdit', () => sidebar.undoLastEdit()),
    vscode.commands.registerCommand('freeCode.toggleLocalOnly', (val?: boolean) => sidebar.toggleLocalOnly(val))
  );

  return { sidebar, store, secrets, host };
}

export function deactivate(): void {
  // All disposables are registered on context.subscriptions
}
