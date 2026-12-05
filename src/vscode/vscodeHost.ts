import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { EditProposal } from '../types';
import { WorkspaceRoot } from '../security/pathGuard';
import { DiagnosticItem, OpenDocumentInfo, WorkspaceHost } from '../tools/workspaceTools';

export const FREECODE_DIFF_SCHEME = 'freecode-diff';

/**
 * Virtual document provider backing native VS Code side-by-side diff previews.
 */
export class FreeCodeDiffContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;

  public setContent(uri: vscode.Uri, text: string): void {
    this.contents.set(uri.toString(), text);
    this.emitter.fire(uri);
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}

function mapSeverity(sev: vscode.DiagnosticSeverity): DiagnosticItem['severity'] {
  switch (sev) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
  }
}

/**
 * VS Code implementation of WorkspaceHost using native WorkspaceEdit, open documents,
 * diagnostics, Workspace Trust, and native vscode.diff previews.
 */
export class VSCodeWorkspaceHost implements WorkspaceHost {
  constructor(private readonly diffProvider: FreeCodeDiffContentProvider) {}

  public getWorkspaceRoots(): WorkspaceRoot[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.map((f) => ({
      name: f.name,
      fsPath: f.uri.fsPath,
    }));
  }

  public isWorkspaceTrusted(): boolean {
    return vscode.workspace.isTrusted;
  }

  public async readOpenDocument(absolutePath: string): Promise<OpenDocumentInfo | undefined> {
    const target = path.resolve(absolutePath).toLowerCase();
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath).toLowerCase() === target
    );
    if (!doc) return undefined;
    return {
      content: doc.getText(),
      isDirty: doc.isDirty,
    };
  }

  public async applyTextEdit(absolutePath: string, newContent: string): Promise<void> {
    const uri = vscode.Uri.file(absolutePath);
    const dir = path.dirname(absolutePath);
    await fs.promises.mkdir(dir, { recursive: true });

    if (!fs.existsSync(absolutePath)) {
      await fs.promises.writeFile(absolutePath, newContent, 'utf8');
      return;
    }

    const doc = await vscode.workspace.openTextDocument(uri);
    const fullRange = new vscode.Range(
      doc.positionAt(0),
      doc.positionAt(doc.getText().length)
    );
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, fullRange, newContent);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      throw new Error(`VS Code failed to apply WorkspaceEdit to ${absolutePath}`);
    }
    await doc.save();
  }

  public async createFile(absolutePath: string, content: string): Promise<void> {
    const uri = vscode.Uri.file(absolutePath);
    await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, { ignoreIfExists: false, overwrite: false });
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      throw new Error(`VS Code could not create file ${absolutePath}`);
    }
    await this.applyTextEdit(absolutePath, content);
  }

  public async renameFile(fromPath: string, toPath: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(toPath), { recursive: true });
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(vscode.Uri.file(fromPath), vscode.Uri.file(toPath), { overwrite: false });
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      throw new Error(`VS Code could not rename ${fromPath} to ${toPath}`);
    }
  }

  public async deleteFile(absolutePath: string): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    edit.deleteFile(vscode.Uri.file(absolutePath), { ignoreIfNotExists: false });
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      throw new Error(`VS Code could not delete ${absolutePath}`);
    }
  }

  public async getDiagnostics(absolutePath?: string): Promise<DiagnosticItem[]> {
    const all = vscode.languages.getDiagnostics();
    const targetLower = absolutePath ? path.resolve(absolutePath).toLowerCase() : undefined;
    const out: DiagnosticItem[] = [];

    for (const [uri, diags] of all) {
      if (uri.scheme !== 'file') continue;
      if (targetLower && path.resolve(uri.fsPath).toLowerCase() !== targetLower) continue;
      for (const d of diags) {
        out.push({
          filePath: uri.fsPath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: mapSeverity(d.severity),
          message: d.message,
          source: d.source,
        });
      }
    }
    return out;
  }

  public async showDiffPreview(proposal: EditProposal): Promise<void> {
    const baseName = path.basename(proposal.relativePath);
    const originalUri = vscode.Uri.parse(
      `${FREECODE_DIFF_SCHEME}:/original/${proposal.id}/${encodeURIComponent(baseName)}`
    );
    const proposedUri = vscode.Uri.parse(
      `${FREECODE_DIFF_SCHEME}:/proposed/${proposal.id}/${encodeURIComponent(baseName)}`
    );
    this.diffProvider.setContent(originalUri, proposal.originalContent);
    this.diffProvider.setContent(proposedUri, proposal.proposedContent);

    const repoLabel = proposal.rootName ? `[${proposal.rootName}] ` : '';
    await vscode.commands.executeCommand(
      'vscode.diff',
      originalUri,
      proposedUri,
      `Free Code Proposal: ${repoLabel}${proposal.relativePath} (${proposal.id})`,
      { preview: true }
    );
  }
}
