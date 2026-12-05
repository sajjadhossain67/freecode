import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
  AgentBudgets,
  AgentMode,
  CommandExecutionRecord,
  EditProposal,
  FileOpProposal,
  PermissionSettings,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../types';
import {
  detectLineEnding,
  isProbablyBinary,
  normalizeLineEndings,
  PathScopeError,
  resolveScopedPath,
  sha256,
  WorkspaceRoot,
} from '../security/pathGuard';
import { createUnifiedDiff } from './diff';
import { CommandRunner, resolveDefaultShell } from './commandRunner';
import { ApprovalHandler, PermissionManager } from '../permissions/permissionManager';
import { ScopedUndoManager, UndoFileIO, UndoOutcome } from './undoManager';

export interface DiagnosticItem {
  filePath: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
}

export interface OpenDocumentInfo {
  content: string;
  isDirty: boolean;
}

/**
 * Host abstraction so VS Code APIs (WorkspaceEdit, open unsaved buffers, diagnostics, native diff UI)
 * are used in the extension while deterministic Node tests can run against real temp repositories.
 */
export interface WorkspaceHost {
  getWorkspaceRoots(): WorkspaceRoot[];
  isWorkspaceTrusted(): boolean;
  readOpenDocument(absolutePath: string): Promise<OpenDocumentInfo | undefined>;
  applyTextEdit(absolutePath: string, newContent: string): Promise<void>;
  createFile(absolutePath: string, content: string): Promise<void>;
  renameFile(fromPath: string, toPath: string): Promise<void>;
  deleteFile(absolutePath: string): Promise<void>;
  getDiagnostics(absolutePath?: string): Promise<DiagnosticItem[]>;
  showDiffPreview?(proposal: EditProposal): Promise<void>;
}

export class NodeWorkspaceHost implements WorkspaceHost {
  constructor(
    private readonly roots: WorkspaceRoot[],
    private trusted = true,
    private readonly openDocs = new Map<string, OpenDocumentInfo>(),
    private readonly diagnostics: DiagnosticItem[] = []
  ) {}

  public setTrusted(trusted: boolean): void {
    this.trusted = trusted;
  }

  public setOpenDocument(absolutePath: string, content: string, isDirty = true): void {
    this.openDocs.set(path.resolve(absolutePath), { content, isDirty });
  }

  public clearOpenDocument(absolutePath: string): void {
    this.openDocs.delete(path.resolve(absolutePath));
  }

  public setDiagnostics(items: DiagnosticItem[]): void {
    this.diagnostics.splice(0, this.diagnostics.length, ...items);
  }

  public getWorkspaceRoots(): WorkspaceRoot[] {
    return this.roots;
  }

  public isWorkspaceTrusted(): boolean {
    return this.trusted;
  }

  public async readOpenDocument(absolutePath: string): Promise<OpenDocumentInfo | undefined> {
    return this.openDocs.get(path.resolve(absolutePath));
  }

  public async applyTextEdit(absolutePath: string, newContent: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.promises.writeFile(absolutePath, newContent, 'utf8');
    if (this.openDocs.has(path.resolve(absolutePath))) {
      this.openDocs.set(path.resolve(absolutePath), { content: newContent, isDirty: false });
    }
  }

  public async createFile(absolutePath: string, content: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.promises.writeFile(absolutePath, content, { encoding: 'utf8', flag: 'wx' });
  }

  public async renameFile(fromPath: string, toPath: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(toPath), { recursive: true });
    await fs.promises.rename(fromPath, toPath);
    const key = path.resolve(fromPath);
    if (this.openDocs.has(key)) {
      const doc = this.openDocs.get(key)!;
      this.openDocs.delete(key);
      this.openDocs.set(path.resolve(toPath), doc);
    }
  }

  public async deleteFile(absolutePath: string): Promise<void> {
    await fs.promises.unlink(absolutePath);
    this.openDocs.delete(path.resolve(absolutePath));
  }

  public async getDiagnostics(absolutePath?: string): Promise<DiagnosticItem[]> {
    if (!absolutePath) return [...this.diagnostics];
    const target = path.resolve(absolutePath).toLowerCase();
    return this.diagnostics.filter((d) => path.resolve(d.filePath).toLowerCase() === target);
  }
}

const DEFAULT_IGNORES = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.vscode-test',
  '__pycache__',
  '.next',
  '.nuxt',
  'target',
  'build',
  'coverage',
]);

/**
 * Concise tool catalog designed for both frontier and smaller local models.
 */
export function getToolDefinitions(mode: AgentMode, workspaceTrusted: boolean): ToolDefinition[] {
  const readTools: ToolDefinition[] = [
    {
      name: 'read_architecture',
      description: 'Read a structured architectural map of one or all open repositories (stack, scripts, PRD/spec docs, and directory tree).',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'Optional workspace root name; omit to inspect all open repositories.' },
          maxDepth: { type: 'number', description: 'Directory depth per repo (default 2, max 4).' },
        },
      },
    },
    {
      name: 'list_files',
      description: 'List files breadth-first in a workspace directory (ideal for reading project architecture; respects ignores, maxDepth, and maxResults).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path (default ".").' },
          root: { type: 'string', description: 'Optional workspace root name for multi-root workspaces.' },
          maxDepth: { type: 'number', description: 'Optional max directory depth (1 = immediate children, 2 = two levels, omit for full BFS).' },
          maxResults: { type: 'number', description: 'Max entries to return (default 200, max 2000).' },
        },
      },
    },
    {
      name: 'search_text',
      description: 'Search text across workspace files, returning relative paths and 1-based line numbers.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Exact text or regex pattern to search for.' },
          path: { type: 'string', description: 'Optional relative directory or file to scope search.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          regex: { type: 'boolean', description: 'Treat query as regular expression (default false).' },
          maxResults: { type: 'number', description: 'Max matches to return (default 50, max 200).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'read_file',
      description: 'Read a workspace file (including unsaved editor buffer) with optional line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          startLine: { type: 'number', description: '1-based start line (inclusive).' },
          endLine: { type: 'number', description: '1-based end line (inclusive).' },
        },
        required: ['path'],
      },
    },
    {
      name: 'read_diagnostics',
      description: 'Read VS Code compiler/linter diagnostics for a file or workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative file path.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
        },
      },
    },
    {
      name: 'inspect_git_changes',
      description: 'Inspect git status and diff, distinguishing pre-existing user changes from Free Code edits.',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: 'Optional workspace root name.' },
          path: { type: 'string', description: 'Optional relative path to narrow diff.' },
        },
      },
    },
    {
      name: 'read_command_result',
      description: 'Read bounded output, exit status, timeout, and cancellation state of a command.',
      parameters: {
        type: 'object',
        properties: {
          commandId: { type: 'string', description: 'Command ID returned by run_command.' },
        },
        required: ['commandId'],
      },
    },
  ];

  if (mode === 'ask' || mode === 'plan' || !workspaceTrusted) {
    return readTools;
  }

  const writeAndCommandTools: ToolDefinition[] = [
    {
      name: 'propose_edit',
      description: 'Propose an exact diff edit against the version of the file you read. Supports search+replace, edits:[{search,replace}], startLine+endLine+replace, or newContent.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file to edit.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          search: { type: 'string', description: 'Exact existing text snippet to replace (must match uniquely).' },
          replace: { type: 'string', description: 'Replacement text for search or line range.' },
          edits: { type: 'array', description: 'List of {search, replace} objects to apply atomically.', items: { type: 'object' } },
          startLine: { type: 'number', description: '1-based inclusive start line when replacing by line range.' },
          endLine: { type: 'number', description: '1-based inclusive end line when replacing by line range.' },
          newContent: { type: 'string', description: 'Full new file content (alternative to search/replace).' },
          summary: { type: 'string', description: 'Short explanation of the change.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'apply_edit',
      description: 'Apply a previously proposed edit by proposalId (or directly with path + search/replace, edits, startLine/endLine/replace, patch, or newContent). Rejects stale edits if file changed.',
      parameters: {
        type: 'object',
        properties: {
          proposalId: { type: 'string', description: 'Proposal ID returned by propose_edit.' },
          path: { type: 'string', description: 'Relative path (if applying directly without proposalId).' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          search: { type: 'string', description: 'Exact text to replace (if applying directly).' },
          replace: { type: 'string', description: 'Replacement text (if applying directly).' },
          edits: { type: 'array', description: 'List of {search, replace} objects to apply atomically.', items: { type: 'object' } },
          patch: { type: 'string', description: 'Optional <<<<<<< SEARCH / ======= / >>>>>>> REPLACE patch block(s).' },
          startLine: { type: 'number', description: '1-based inclusive start line when replacing by line range.' },
          endLine: { type: 'number', description: '1-based inclusive end line when replacing by line range.' },
          newContent: { type: 'string', description: 'Full file content (if applying directly).' },
          summary: { type: 'string', description: 'Short explanation of the change.' },
        },
      },
    },
    {
      name: 'apply_multi_edit',
      description: 'Apply coordinated edits across multiple files and/or multiple repositories in one atomic step (validates all diffs first, requests a single combined approval, writes all files cleanly, and returns post-edit diagnostics).',
      parameters: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            description: 'Ordered list of per-file edits across any open repositories (each item: { path, root?, search?, replace?, edits?, patch?, startLine?, endLine?, newContent?, summary? }).',
            items: { type: 'object' },
          },
          summary: { type: 'string', description: 'Overall summary of the multi-file / multi-repo change.' },
        },
        required: ['changes'],
      },
    },
    {
      name: 'create_file',
      description: 'Create a new file in the workspace. Fails if the target path already exists.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path for the new file.' },
          content: { type: 'string', description: 'File contents.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          summary: { type: 'string', description: 'Short reason for creating this file.' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'rename_file',
      description: 'Rename or move a file within the workspace. Checks collisions and unsaved buffers.',
      parameters: {
        type: 'object',
        properties: {
          fromPath: { type: 'string', description: 'Current relative path.' },
          toPath: { type: 'string', description: 'Destination relative path.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
        },
        required: ['fromPath', 'toPath'],
      },
    },
    {
      name: 'delete_file',
      description: 'Delete a file within the workspace. Refuses to delete files with unsaved changes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path of file to delete.' },
          root: { type: 'string', description: 'Optional workspace root name.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'run_command',
      description: 'Run a shell command in the workspace root (requires user approval unless auto-approved).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Exact command line to execute.' },
          cwd: { type: 'string', description: 'Optional relative working directory (default ".").' },
          root: { type: 'string', description: 'Optional workspace root name.' },
          shell: { type: 'string', description: 'Optional shell override.' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' },
        },
        required: ['command'],
      },
    },
  ];

  return [...readTools, ...writeAndCommandTools];
}

interface ReadSnapshot {
  hash: string;
  content: string;
  readAt: number;
}

export interface ToolDispatchCallbacks {
  onApprovalRequest?: ApprovalHandler;
  onProposalCreated?: (proposal: EditProposal) => void;
  onProposalUpdated?: (proposal: EditProposal) => void;
  onCommandUpdate?: (record: CommandExecutionRecord) => void;
  redact?: (text: string) => string;
}

export class ToolDispatcher {
  private readonly permissions = new PermissionManager();
  private readonly readSnapshots = new Map<string, ReadSnapshot>();
  private readonly proposals = new Map<string, EditProposal>();
  private readonly fileOps = new Map<string, FileOpProposal>();
  private readonly preExistingDirtyByRoot = new Map<string, Set<string>>();
  public readonly undoManager = new ScopedUndoManager();
  public readonly commandRunner = new CommandRunner();

  constructor(private readonly host: WorkspaceHost) {}

  public getProposal(id: string): EditProposal | undefined {
    return this.proposals.get(id);
  }

  public listProposals(): EditProposal[] {
    return Array.from(this.proposals.values());
  }

  public getPendingProposals(): EditProposal[] {
    return Array.from(this.proposals.values()).filter((p) => p.status === 'pending');
  }

  /**
   * Captures baseline git dirty paths once per workspace root so inspect_git_changes
   * can distinguish pre-existing user changes from agent edits.
   */
  public async captureGitBaseline(rootPath: string): Promise<void> {
    if (this.preExistingDirtyByRoot.has(rootPath)) return;
    const dirty = await this.getGitDirtyFiles(rootPath);
    this.preExistingDirtyByRoot.set(rootPath, dirty);
  }

  public async execute(
    call: ToolCall,
    settings: PermissionSettings,
    budgets: AgentBudgets,
    callbacks: ToolDispatchCallbacks = {}
  ): Promise<ToolResult> {
    const decision = this.permissions.evaluate(call.name, settings);
    if (!decision.allowed) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: decision.reason ?? `Tool "${call.name}" is not allowed.`,
        error: decision.reason ?? `Tool "${call.name}" is not allowed.`,
        metadata: { blocked: true, category: decision.category },
      };
    }

    const normalizedCall: ToolCall = {
      ...call,
      arguments: normalizeToolArguments(call.name, call.arguments),
    };

    try {
      switch (normalizedCall.name) {
        case 'read_architecture':
          return await this.handleReadArchitecture(normalizedCall, decision.requiresApproval, callbacks);
        case 'list_files':
          return await this.handleListFiles(normalizedCall, decision.requiresApproval, callbacks);
        case 'search_text':
          return await this.handleSearchText(normalizedCall, decision.requiresApproval, callbacks);
        case 'read_file':
          return await this.handleReadFile(normalizedCall, decision.requiresApproval, budgets, callbacks);
        case 'read_diagnostics':
          return await this.handleReadDiagnostics(normalizedCall, decision.requiresApproval, callbacks);
        case 'inspect_git_changes':
          return await this.handleInspectGitChanges(normalizedCall, decision.requiresApproval, budgets, callbacks);
        case 'read_command_result':
          return this.handleReadCommandResult(normalizedCall);
        case 'propose_edit':
          return await this.handleProposeEdit(normalizedCall, callbacks);
        case 'apply_edit':
          return await this.handleApplyEdit(normalizedCall, decision.requiresApproval, callbacks);
        case 'apply_multi_edit':
          return await this.handleApplyMultiEdit(normalizedCall, decision.requiresApproval, callbacks);
        case 'create_file':
          return await this.handleCreateFile(normalizedCall, decision.requiresApproval, callbacks);
        case 'rename_file':
          return await this.handleRenameFile(normalizedCall, decision.requiresApproval, callbacks);
        case 'delete_file':
          return await this.handleDeleteFile(normalizedCall, decision.requiresApproval, callbacks);
        case 'run_command':
          return await this.handleRunCommand(normalizedCall, settings, decision.requiresApproval, budgets, callbacks);
        default:
          return {
            toolCallId: call.id,
            toolName: call.name,
            ok: false,
            content: `Unknown tool "${call.name}".`,
            error: `Unknown tool "${call.name}".`,
          };
      }
    } catch (err) {
      const message =
        err instanceof PathScopeError
          ? err.message
          : err instanceof Error
          ? err.message
          : String(err);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: `Error executing ${call.name}: ${message}`,
        error: message,
      };
    }
  }

  /**
   * Applies a pending edit proposal directly from the UI (e.g. user clicked "Accept" in native diff view).
   */
  public async acceptProposal(proposalId: string, callbacks: ToolDispatchCallbacks = {}): Promise<{ ok: boolean; message: string; proposal?: EditProposal }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, message: `Proposal "${proposalId}" not found.` };
    }
    if (proposal.status !== 'pending') {
      return { ok: false, message: `Proposal "${proposalId}" is already ${proposal.status}.`, proposal };
    }

    await this.captureGitBaseline(findContainingGitRoot(proposal.absolutePath, proposal.rootPath));
    const current = await this.readCurrentText(proposal.absolutePath);
    const currentHash = sha256(current);
    if (currentHash !== proposal.originalHash) {
      proposal.status = 'conflict';
      proposal.conflictMessage = `File "${proposal.relativePath}" changed after the edit proposal was created. Newer edits were preserved; please re-read the file before editing again.`;
      callbacks.onProposalUpdated?.({ ...proposal });
      return { ok: false, message: proposal.conflictMessage, proposal };
    }

    await this.host.applyTextEdit(proposal.absolutePath, proposal.proposedContent);
    const afterHash = sha256(proposal.proposedContent);
    proposal.status = 'applied';
    this.readSnapshots.set(path.resolve(proposal.absolutePath), {
      hash: afterHash,
      content: proposal.proposedContent,
      readAt: Date.now(),
    });
    this.undoManager.record({
      id: `undo_${proposal.id}`,
      kind: 'edit',
      absolutePath: proposal.absolutePath,
      relativePath: proposal.relativePath,
      beforeContent: proposal.originalContent,
      afterContent: proposal.proposedContent,
      beforeHash: proposal.originalHash,
      afterHash,
      timestamp: Date.now(),
      summary: proposal.summary,
    });
    callbacks.onProposalUpdated?.({ ...proposal });
    return { ok: true, message: `Applied edit to ${proposal.relativePath}.`, proposal };
  }

  public rejectProposal(proposalId: string, callbacks: ToolDispatchCallbacks = {}): { ok: boolean; message: string } {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, message: `Proposal "${proposalId}" not found.` };
    }
    proposal.status = 'rejected';
    callbacks.onProposalUpdated?.({ ...proposal });
    return { ok: true, message: `Rejected edit proposal for ${proposal.relativePath}.` };
  }

  public async undoLastEdit(): Promise<UndoOutcome> {
    return this.undoManager.undoLast(this.createUndoIO());
  }

  public async undoEditById(undoId: string): Promise<UndoOutcome> {
    return this.undoManager.undoById(undoId, this.createUndoIO());
  }

  /**
   * Fast workspace file search powering composer `@file` mention autocomplete across all open roots.
   */
  public async searchWorkspaceFilesForMention(query: string, maxItems = 25): Promise<Array<{ label: string; path: string; rootName?: string }>> {
    const allRoots = this.host.getWorkspaceRoots();
    const isMultiRoot = allRoots.length > 1;
    const q = query.trim().toLowerCase();
    const results: Array<{ label: string; path: string; rootName?: string; score: number }> = [];

    for (const root of allRoots) {
      const { entries } = await this.bfsListDirectory(root, root.fsPath, 800, 6);
      for (const entry of entries) {
        if (entry.endsWith('/')) continue;
        const lower = entry.toLowerCase();
        const base = path.posix.basename(lower);
        let score = 0;
        if (!q) {
          score = 1;
        } else if (base === q) {
          score = 100;
        } else if (base.startsWith(q)) {
          score = 80;
        } else if (base.includes(q)) {
          score = 60;
        } else if (lower.includes(q)) {
          score = 40;
        } else {
          continue;
        }
        const displayPath = isMultiRoot ? `${root.name}:${entry}` : entry;
        results.push({
          label: path.posix.basename(entry),
          path: displayPath,
          rootName: isMultiRoot ? root.name : undefined,
          score,
        });
      }
    }

    results.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
    return results.slice(0, maxItems).map(({ label, path: p, rootName }) => ({ label, path: p, rootName }));
  }

  private createUndoIO(): UndoFileIO {
    return {
      exists: async (p) => {
        const open = await this.host.readOpenDocument(p);
        if (open) return true;
        return fs.existsSync(p);
      },
      readText: (p) => this.readCurrentText(p),
      writeText: (p, content) => this.host.applyTextEdit(p, content),
      deleteFile: (p) => this.host.deleteFile(p),
      renameFile: (a, b) => this.host.renameFile(a, b),
    };
  }

  private async readCurrentText(absolutePath: string): Promise<string> {
    const open = await this.host.readOpenDocument(absolutePath);
    if (open) {
      return open.content;
    }
    return fs.promises.readFile(absolutePath, 'utf8');
  }

  private async requestApproval(
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks,
    req: Parameters<ApprovalHandler>[0]
  ): Promise<{ approved: boolean; reason?: string }> {
    if (!requiresApproval) {
      return { approved: true };
    }
    if (!callbacks.onApprovalRequest) {
      return {
        approved: false,
        reason: `Tool "${req.toolName}" requires explicit user approval, but no approval handler is connected.`,
      };
    }
    return callbacks.onApprovalRequest(req);
  }

  private loadGitIgnoreNames(rootPath: string): Set<string> {
    const ignored = new Set(DEFAULT_IGNORES);
    const gitignorePath = path.join(rootPath, '.gitignore');
    try {
      if (fs.existsSync(gitignorePath)) {
        const lines = fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
          const simple = trimmed.replace(/^\/+|\/+$/g, '');
          if (simple && !simple.includes('*') && !simple.includes('/')) {
            ignored.add(simple);
          }
        }
      }
    } catch {
      // ignore read errors on .gitignore
    }
    return ignored;
  }

  private async handleReadArchitecture(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const allRoots = this.host.getWorkspaceRoots();
    if (allRoots.length === 0) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'No workspace folder is open.', error: 'No workspace' };
    }
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const targets = rootName
      ? allRoots.filter((r) => r.name === rootName)
      : allRoots;
    if (targets.length === 0) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Unknown workspace root "${rootName}".`, error: 'Unknown root' };
    }

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `Read architecture for ${targets.map((r) => r.name).join(', ')}`,
      affectedPaths: targets.map((r) => r.name),
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected read_architecture.', error: approval.reason };
    }

    const maxDepth = Math.min(Math.max(Number(call.arguments.maxDepth) || 2, 1), 4);
    const summary = await summarizeWorkspaceArchitecture(targets, 120, maxDepth);
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: summary,
      metadata: { roots: targets.map((r) => r.name), maxDepth },
    };
  }

  private async handleListFiles(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const rel = typeof call.arguments.path === 'string' ? call.arguments.path : '.';
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const maxResults = Math.min(Math.max(Number(call.arguments.maxResults) || 200, 1), 2000);
    const maxDepthRaw = call.arguments.maxDepth !== undefined ? Number(call.arguments.maxDepth) : undefined;
    const maxDepth = maxDepthRaw && Number.isFinite(maxDepthRaw) && maxDepthRaw > 0 ? Math.floor(maxDepthRaw) : Infinity;

    const allRoots = this.host.getWorkspaceRoots();
    const isMultiRootAll = allRoots.length > 1 && !rootName && (rel === '.' || rel === '' || rel === './');

    if (isMultiRootAll) {
      const approval = await this.requestApproval(requiresApproval, callbacks, {
        toolName: call.name,
        category: 'read',
        summary: `List files across ${allRoots.length} repositories`,
        affectedPaths: allRoots.map((r) => r.name),
      });
      if (!approval.approved) {
        return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected list_files.', error: approval.reason };
      }

      const perRootLimit = Math.max(20, Math.floor(maxResults / allRoots.length));
      const blocks: string[] = [];
      let totalCount = 0;
      let anyTruncated = false;

      for (const root of allRoots) {
        const res = await this.bfsListDirectory(root, root.fsPath, perRootLimit, maxDepth);
        totalCount += res.entries.length;
        if (res.truncated) anyTruncated = true;
        blocks.push(
          `=== Root: ${root.name} (${res.entries.length} items${res.truncated ? ', truncated' : ''}) ===\n${
            res.entries.map((e) => `${root.name}:${e}`).join('\n') || '(empty)'
          }`
        );
      }

      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        content: blocks.join('\n\n'),
        metadata: { count: totalCount, truncated: anyTruncated, roots: allRoots.map((r) => r.name) },
      };
    }

    const resolved = resolveScopedPath(allRoots, rel, rootName);
    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `List files in ${resolved.root.name}:${resolved.relativePath}`,
      affectedPaths: [allRoots.length > 1 ? `${resolved.root.name}:${resolved.relativePath}` : resolved.relativePath],
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected list_files.', error: approval.reason };
    }

    const stat = await fs.promises.stat(resolved.absolutePath);
    if (!stat.isDirectory()) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        content: resolved.relativePath,
        metadata: { count: 1, truncated: false },
      };
    }

    const { entries, truncated } = await this.bfsListDirectory(resolved.root, resolved.absolutePath, maxResults, maxDepth);
    const header = `Root: ${resolved.root.name} (${entries.length} items, BFS${maxDepth < Infinity ? `, maxDepth=${maxDepth}` : ''}${truncated ? ', truncated' : ''})`;
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `${header}\n${entries.join('\n')}`,
      metadata: { count: entries.length, truncated, root: resolved.root.name },
    };
  }

  private async bfsListDirectory(
    root: WorkspaceRoot,
    startDir: string,
    maxResults: number,
    maxDepth: number
  ): Promise<{ entries: string[]; truncated: boolean }> {
    const ignored = this.loadGitIgnoreNames(root.fsPath);
    const entries: string[] = [];
    let truncated = false;

    const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 1 }];
    while (queue.length > 0 && entries.length < maxResults) {
      const current = queue.shift()!;
      const dirEntries = await fs.promises.readdir(current.dir, { withFileTypes: true });
      dirEntries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (const dirent of dirEntries) {
        if (entries.length >= maxResults) {
          truncated = true;
          break;
        }
        if (ignored.has(dirent.name)) continue;
        const full = path.join(current.dir, dirent.name);
        try {
          resolveScopedPath([root], full, root.name);
        } catch {
          continue;
        }
        const relOut = path.relative(root.fsPath, full).replace(/\\/g, '/');
        if (dirent.isDirectory()) {
          entries.push(`${relOut}/`);
          if (current.depth < maxDepth) {
            queue.push({ dir: full, depth: current.depth + 1 });
          }
        } else {
          entries.push(relOut);
        }
      }
    }

    if (queue.length > 0 && entries.length >= maxResults) {
      truncated = true;
    }
    return { entries, truncated };
  }

  private async handleSearchText(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const query = typeof call.arguments.query === 'string' ? call.arguments.query : '';
    if (!query) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required argument "query".', error: 'Missing required argument "query".' };
    }
    const rel = typeof call.arguments.path === 'string' ? call.arguments.path : '.';
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const isRegex = Boolean(call.arguments.regex);
    const maxResults = Math.min(Math.max(Number(call.arguments.maxResults) || 50, 1), 200);

    const allRoots = this.host.getWorkspaceRoots();
    const searchAllRoots = allRoots.length > 1 && !rootName && (rel === '.' || rel === '' || rel === './');
    const targets: Array<{ root: WorkspaceRoot; startAbs: string; label: string }> = searchAllRoots
      ? allRoots.map((r) => ({ root: r, startAbs: r.fsPath, label: r.name }))
      : (() => {
          const resolved = resolveScopedPath(allRoots, rel, rootName);
          return [{ root: resolved.root, startAbs: resolved.absolutePath, label: resolved.relativePath }];
        })();

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `Search "${query}" in ${searchAllRoots ? `all ${allRoots.length} repositories` : targets[0].label}`,
      affectedPaths: targets.map((t) => t.label),
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected search_text.', error: approval.reason };
    }

    let regex: RegExp;
    try {
      regex = isRegex ? new RegExp(query, 'i') : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch (err) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: `Invalid regex "${query}": ${err instanceof Error ? err.message : String(err)}`,
        error: 'Invalid regex',
      };
    }

    const matches: string[] = [];
    let truncated = false;
    const prefixRoot = allRoots.length > 1;

    for (const target of targets) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const ignored = this.loadGitIgnoreNames(target.root.fsPath);

      const searchFile = async (absFile: string) => {
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        const stat = await fs.promises.stat(absFile);
        if (stat.size > 1024 * 1024) return;
        const buf = await fs.promises.readFile(absFile);
        if (isProbablyBinary(buf)) return;
        const open = await this.host.readOpenDocument(absFile);
        const text = open ? open.content : buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        const relFile = path.relative(target.root.fsPath, absFile).replace(/\\/g, '/');
        const displayPath = prefixRoot ? `${target.root.name}:${relFile}` : relFile;
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            const preview = lines[i].length > 200 ? lines[i].slice(0, 200) + '…' : lines[i];
            matches.push(`${displayPath}:${i + 1}: ${preview}`);
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
          }
        }
      };

      const walk = async (curPath: string): Promise<void> => {
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        const stat = await fs.promises.stat(curPath);
        if (stat.isFile()) {
          await searchFile(curPath);
          return;
        }
        const dirents = await fs.promises.readdir(curPath, { withFileTypes: true });
        for (const d of dirents) {
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
          if (ignored.has(d.name)) continue;
          const child = path.join(curPath, d.name);
          try {
            resolveScopedPath([target.root], child, target.root.name);
          } catch {
            continue;
          }
          if (d.isDirectory()) {
            await walk(child);
          } else if (d.isFile()) {
            await searchFile(child);
          }
        }
      };

      await walk(target.startAbs);
    }

    const scopeLabel = searchAllRoots ? `all ${allRoots.length} repositories` : targets[0].label;
    const content =
      matches.length === 0
        ? `No matches found for "${query}" in ${scopeLabel}.`
        : `Matches (${matches.length}${truncated ? ', truncated' : ''}):\n${matches.join('\n')}`;

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content,
      metadata: { count: matches.length, truncated },
    };
  }

  private async findMatchingWorkspaceFiles(
    requestedPath: string,
    rootName?: string
  ): Promise<{ exactCaseInsensitive?: { root: WorkspaceRoot; relativePath: string }; suggestions: string[] }> {
    const allRoots = this.host.getWorkspaceRoots();
    const roots = rootName ? allRoots.filter((r) => r.name === rootName) : allRoots;
    const normalizedReq = requestedPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
    const reqBase = path.posix.basename(normalizedReq);
    const isMultiRoot = allRoots.length > 1;

    const exactMatches: Array<{ root: WorkspaceRoot; relativePath: string }> = [];
    const suffixMatches: string[] = [];
    const baseMatches: string[] = [];

    for (const root of roots) {
      const { entries } = await this.bfsListDirectory(root, root.fsPath, 1500, 6);
      for (const entry of entries) {
        if (entry.endsWith('/')) continue;
        const lower = entry.toLowerCase();
        const display = isMultiRoot ? `${root.name}:${entry}` : entry;
        if (lower === normalizedReq) {
          exactMatches.push({ root, relativePath: entry });
        } else if (lower.endsWith(`/${normalizedReq}`)) {
          suffixMatches.push(display);
        } else if (path.posix.basename(lower) === reqBase) {
          baseMatches.push(display);
        }
      }
    }

    const suggestions = Array.from(new Set([...suffixMatches, ...baseMatches])).slice(0, 12);
    return {
      exactCaseInsensitive: exactMatches.length === 1 ? exactMatches[0] : undefined,
      suggestions,
    };
  }

  private async readLargeFileRange(
    absolutePath: string,
    startLine: number,
    requestedEndLine: number | undefined,
    maxBytes: number
  ): Promise<{
    selectedLines: string[];
    actualEndLine: number;
    totalLines: number;
    truncated: boolean;
    binary: boolean;
    sizeBytes: number;
  }> {
    const stat = await fs.promises.stat(absolutePath);
    // Sniff first 8 KB for binary bytes
    const fd = await fs.promises.open(absolutePath, 'r');
    try {
      const sample = Buffer.alloc(Math.min(8192, stat.size));
      const { bytesRead } = await fd.read(sample, 0, sample.length, 0);
      if (isProbablyBinary(sample.subarray(0, bytesRead))) {
        return {
          selectedLines: [],
          actualEndLine: startLine - 1,
          totalLines: 0,
          truncated: false,
          binary: true,
          sizeBytes: stat.size,
        };
      }
    } finally {
      await fd.close();
    }

    const targetEnd = requestedEndLine ? Math.max(startLine, requestedEndLine) : startLine + 499;
    const selectedLines: string[] = [];
    let currentLine = 0;
    let accumulatedBytes = 0;
    let actualEndLine = startLine - 1;
    let truncated = false;

    const stream = fs.createReadStream(absolutePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        currentLine++;
        if (currentLine < startLine) continue;
        if (currentLine <= targetEnd && !truncated) {
          const formatted = `${currentLine}: ${line}`;
          const lineBytes = Buffer.byteLength(formatted, 'utf8') + (selectedLines.length > 0 ? 1 : 0);
          if (selectedLines.length > 0 && accumulatedBytes + lineBytes > maxBytes) {
            truncated = true;
          } else {
            selectedLines.push(formatted);
            accumulatedBytes += lineBytes;
            actualEndLine = currentLine;
          }
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    if (actualEndLine < currentLine && !requestedEndLine) {
      truncated = true;
    }

    return {
      selectedLines,
      actualEndLine,
      totalLines: currentLine,
      truncated,
      binary: false,
      sizeBytes: stat.size,
    };
  }

  private async handleReadFile(
    call: ToolCall,
    requiresApproval: boolean,
    budgets: AgentBudgets,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const filePath = typeof call.arguments.path === 'string' ? call.arguments.path : '';
    if (!filePath) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required argument "path".', error: 'Missing required argument "path".' };
    }
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    let resolved = resolveScopedPath(this.host.getWorkspaceRoots(), filePath, rootName);

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `Read file ${resolved.relativePath}`,
      affectedPaths: [resolved.relativePath],
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected read_file.', error: approval.reason };
    }

    let open = await this.host.readOpenDocument(resolved.absolutePath);
    if (!open && !fs.existsSync(resolved.absolutePath)) {
      // Smart recovery for casing mismatches or nested sub-repo filenames (e.g. README.md -> kraken pay Frontend/README.md)
      const lookup = await this.findMatchingWorkspaceFiles(filePath, rootName);
      if (lookup.exactCaseInsensitive) {
        resolved = resolveScopedPath(
          this.host.getWorkspaceRoots(),
          lookup.exactCaseInsensitive.relativePath,
          lookup.exactCaseInsensitive.root.name
        );
        open = await this.host.readOpenDocument(resolved.absolutePath);
      } else if (lookup.suggestions.length > 0) {
        const hint = `File "${resolved.relativePath}" not found. Matching files in workspace:\n${lookup.suggestions
          .map((s) => `- ${s}`)
          .join('\n')}\nCall read_file with one of these exact paths.`;
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: hint,
          error: 'File not found',
          metadata: { suggestions: lookup.suggestions },
        };
      } else {
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `File "${resolved.relativePath}" does not exist. Use list_files or search_text to find the exact path.`,
          error: 'File not found',
        };
      }
    }

    const startLine = Math.max(1, Math.floor(Number(call.arguments.startLine) || 1));
    const requestedEndLine =
      call.arguments.endLine !== undefined && Number(call.arguments.endLine) > 0
        ? Math.floor(Number(call.arguments.endLine))
        : undefined;
    const maxBytes = Math.max(budgets.maxOutputBytes, 16_384);

    let fullText: string;
    let unsaved = false;

    if (open) {
      fullText = open.content;
      unsaved = open.isDirty;
    } else {
      const stat = await fs.promises.stat(resolved.absolutePath);
      if (stat.isDirectory()) {
        const { entries, truncated: dirTrunc } = await this.bfsListDirectory(resolved.root, resolved.absolutePath, 40, 2);
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `"${resolved.relativePath}" is a directory, not a file. Contents (${entries.length}${dirTrunc ? ', truncated' : ''}):\n${entries.join('\n')}\nCall read_file on a specific file path.`,
          error: 'Not a file',
        };
      }
      if (stat.size > 50 * 1024 * 1024) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `File "${resolved.relativePath}" is ${(stat.size / (1024 * 1024)).toFixed(2)} MB, which exceeds the 50 MB read safety limit.`,
          error: 'File too large',
        };
      }
      // Large text files (5 MB – 50 MB): stream cleanly by line range instead of hard-failing
      if (stat.size > 5 * 1024 * 1024) {
        const chunk = await this.readLargeFileRange(resolved.absolutePath, startLine, requestedEndLine, maxBytes);
        if (chunk.binary) {
          return {
            toolCallId: call.id,
            toolName: call.name,
            ok: false,
            content: `File "${resolved.relativePath}" appears to be a binary file (${chunk.sizeBytes} bytes) and cannot be read as text.`,
            error: 'Binary file',
            metadata: { binary: true, sizeBytes: chunk.sizeBytes },
          };
        }
        const footer =
          chunk.actualEndLine < chunk.totalLines
            ? `\n...[showing lines ${startLine}-${chunk.actualEndLine} of ${chunk.totalLines} (${(chunk.sizeBytes / (1024 * 1024)).toFixed(2)} MB file); call read_file with startLine=${chunk.actualEndLine + 1} to continue reading]`
            : '';
        const header = `File: ${resolved.relativePath} (lines ${startLine}-${chunk.actualEndLine} of ${chunk.totalLines}, large-file chunk)`;
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: true,
          content: `${header}\n${chunk.selectedLines.join('\n')}${footer}`,
          metadata: {
            relativePath: resolved.relativePath,
            startLine,
            endLine: chunk.actualEndLine,
            totalLines: chunk.totalLines,
            unsaved: false,
            truncated: chunk.truncated || chunk.actualEndLine < chunk.totalLines,
          },
        };
      }
      const buf = await fs.promises.readFile(resolved.absolutePath);
      if (isProbablyBinary(buf)) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `File "${resolved.relativePath}" appears to be a binary file (${buf.byteLength} bytes) and cannot be read as text.`,
          error: 'Binary file',
          metadata: { binary: true, sizeBytes: buf.byteLength },
        };
      }
      fullText = buf.toString('utf8');
    }

    const fileHash = sha256(fullText);
    this.readSnapshots.set(path.resolve(resolved.absolutePath), {
      hash: fileHash,
      content: fullText,
      readAt: Date.now(),
    });

    const lines = fullText.split(/\r?\n/);
    const boundedStart = Math.min(startLine, Math.max(1, lines.length));
    const endLine = Math.min(lines.length, requestedEndLine ?? lines.length);

    // Slice cleanly on line boundaries (never corrupts multi-byte UTF-8 or splits lines mid-way)
    const outLines: string[] = [];
    let usedBytes = 0;
    let actualEndLine = boundedStart - 1;
    let truncated = false;

    for (let lineNo = boundedStart; lineNo <= endLine; lineNo++) {
      const formatted = `${lineNo}: ${lines[lineNo - 1]}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
      if (outLines.length > 0 && usedBytes + lineBytes > maxBytes) {
        truncated = true;
        break;
      }
      if (outLines.length === 0 && lineBytes > maxBytes) {
        // Single extremely long minified line: cap safely by char slice
        outLines.push(formatted.slice(0, Math.floor(maxBytes / 2)) + '…[long line truncated]');
        actualEndLine = lineNo;
        truncated = true;
        break;
      }
      outLines.push(formatted);
      usedBytes += lineBytes;
      actualEndLine = lineNo;
    }

    const body =
      outLines.join('\n') +
      (truncated
        ? `\n...[file output truncated at line ${actualEndLine} of ${lines.length}; call read_file with startLine=${actualEndLine + 1} to read the next chunk]`
        : '');

    const header = `File: ${resolved.relativePath} (lines ${boundedStart}-${actualEndLine} of ${lines.length}, hash=${fileHash.slice(0, 12)}${unsaved ? ', unsaved-buffer' : ''})`;
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `${header}\n${body}`,
      metadata: {
        relativePath: resolved.relativePath,
        hash: fileHash,
        startLine: boundedStart,
        endLine: actualEndLine,
        totalLines: lines.length,
        unsaved,
        truncated,
      },
    };
  }

  private async handleReadDiagnostics(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const filePath = typeof call.arguments.path === 'string' ? call.arguments.path : undefined;
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;

    let absPath: string | undefined;
    let label = 'workspace';
    if (filePath) {
      const resolved = resolveScopedPath(this.host.getWorkspaceRoots(), filePath, rootName);
      absPath = resolved.absolutePath;
      label = resolved.relativePath;
    }

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `Read diagnostics for ${label}`,
      affectedPaths: filePath ? [label] : [],
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected read_diagnostics.', error: approval.reason };
    }

    const items = await this.host.getDiagnostics(absPath);
    if (items.length === 0) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        content: `No diagnostics reported for ${label}.`,
        metadata: { count: 0 },
      };
    }

    const formatted = items
      .slice(0, 100)
      .map((d) => `[${d.severity.toUpperCase()}] ${d.filePath}:${d.line}:${d.column} ${d.source ? `(${d.source}) ` : ''}${d.message}`)
      .join('\n');

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `Diagnostics (${items.length}):\n${formatted}`,
      metadata: { count: items.length },
    };
  }

  private async getGitDirtyFiles(rootPath: string): Promise<Set<string>> {
    try {
      const out = await this.execGit(rootPath, ['status', '--porcelain']);
      const set = new Set<string>();
      for (const line of out.split(/\r?\n/)) {
        if (line.length > 3) {
          set.add(line.slice(3).trim().replace(/\\/g, '/'));
        }
      }
      return set;
    } catch {
      return new Set();
    }
  }

  private execGit(cwd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      childProcess.execFile('git', args, { cwd, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.trim() || err.message));
          return;
        }
        resolve(stdout);
      });
    });
  }

  private async handleInspectGitChanges(
    call: ToolCall,
    requiresApproval: boolean,
    budgets: AgentBudgets,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const relPath = typeof call.arguments.path === 'string' ? call.arguments.path : undefined;
    const allRoots = this.host.getWorkspaceRoots();
    const inspectAllRoots = !rootName && !relPath;

    const rawTargets: Array<{ root: WorkspaceRoot; rel?: string }> = inspectAllRoots
      ? allRoots.map((r) => ({ root: r }))
      : (() => {
          const resolved = resolveScopedPath(allRoots, relPath ?? '.', rootName);
          return [{ root: resolved.root, rel: relPath ? resolved.relativePath : undefined }];
        })();

    // Expand parent workspace folders that contain nested Git repositories (e.g. kraken/frontend/.git, kraken/backend/.git)
    const targets: Array<{ label: string; gitDir: string; rel?: string }> = [];
    for (const t of rawTargets) {
      if (t.rel || fs.existsSync(path.join(t.root.fsPath, '.git'))) {
        targets.push({ label: t.root.name, gitDir: t.root.fsPath, rel: t.rel });
      } else {
        const nested = await discoverNestedGitRepos(t.root.fsPath);
        if (nested.length > 0) {
          for (const sub of nested) {
            targets.push({
              label: `${t.root.name}/${sub.relPath}`,
              gitDir: sub.fsPath,
            });
          }
        } else {
          targets.push({ label: t.root.name, gitDir: t.root.fsPath });
        }
      }
    }

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'read',
      summary: `Inspect Git changes in ${targets.map((t) => t.label).join(', ')}`,
      affectedPaths: targets.map((t) => (t.rel ? `${t.label}:${t.rel}` : t.label)),
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? 'User rejected inspect_git_changes.', error: approval.reason };
    }

    const sections: string[] = [];
    let totalPreExisting = 0;
    let totalAgentModified = 0;
    let anySucceeded = false;

    for (const target of targets) {
      await this.captureGitBaseline(target.gitDir);
      const baseline = this.preExistingDirtyByRoot.get(target.gitDir) ?? new Set<string>();
      const agentEditedRel = new Set(
        this.undoManager
          .getModifiedPaths()
          .map((abs) => path.relative(target.gitDir, abs).replace(/\\/g, '/'))
          .filter((r) => !r.startsWith('..'))
      );
      totalPreExisting += baseline.size;
      totalAgentModified += agentEditedRel.size;

      try {
        let branch = '';
        try {
          branch = (await this.execGit(target.gitDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        } catch {
          branch = '';
        }
        const statusOut = await this.execGit(target.gitDir, ['status', '--porcelain']);
        const diffArgs = ['diff'];
        if (target.rel && target.rel !== '.') {
          diffArgs.push('--', target.rel);
        }
        const diffOut = await this.execGit(target.gitDir, diffArgs);
        anySucceeded = true;

        const statusLines = statusOut
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .map((line) => {
            const file = line.slice(3).trim().replace(/\\/g, '/');
            const wasPreExisting = baseline.has(file);
            const touchedByAgent = agentEditedRel.has(file);
            const tag =
              touchedByAgent && wasPreExisting
                ? '[pre-existing + free-code]'
                : touchedByAgent
                ? '[free-code]'
                : '[pre-existing user change]';
            return `${line}  ${tag}`;
          });

        sections.push(
          `Git Status (${target.label}${branch ? ` @ ${branch}` : ''}):\n${
            statusLines.length > 0 ? statusLines.join('\n') : '(clean working tree)'
          }\n\nGit Diff (${target.label}):\n${diffOut.trim() || '(no unstaged diff)'}`
        );
      } catch (err) {
        sections.push(
          `Git inspection unavailable in "${target.label}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (!anySucceeded) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: sections.join('\n\n'),
        error: 'Git unavailable',
      };
    }

    let combined = sections.join('\n\n---\n\n');
    if (Buffer.byteLength(combined, 'utf8') > budgets.maxOutputBytes) {
      combined = Buffer.from(combined, 'utf8').subarray(0, budgets.maxOutputBytes).toString('utf8') + '\n...[diff truncated]';
    }

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: combined,
      metadata: {
        preExistingCount: totalPreExisting,
        agentModifiedCount: totalAgentModified,
      },
    };
  }

  private handleReadCommandResult(call: ToolCall): ToolResult {
    const commandId = typeof call.arguments.commandId === 'string' ? call.arguments.commandId : '';
    if (!commandId) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required argument "commandId".', error: 'Missing commandId' };
    }
    const rec = this.commandRunner.getRecord(commandId);
    if (!rec) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `No command found with id "${commandId}".`, error: 'Not found' };
    }
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: formatCommandSummary(rec),
      metadata: { record: rec },
    };
  }

  private applySingleSearchReplace(
    content: string,
    search: string,
    replace: string,
    eol: '\r\n' | '\n'
  ): { ok: true; updated: string } | { ok: false; error: string } {
    if (search.length === 0) {
      return { ok: false, error: '"search" must be a non-empty string.' };
    }
    // 1. Exact match
    const exactMatches = countOccurrences(content, search);
    if (exactMatches === 1) {
      const replacement = normalizeLineEndings(replace, eol);
      return { ok: true, updated: content.replace(search, replacement) };
    }
    if (exactMatches > 1) {
      return {
        ok: false,
        error: `"search" matched ${exactMatches} places in the file. Provide more surrounding lines so the match is unique.`,
      };
    }

    // 2. Line-ending normalized match
    const normOriginal = content.replace(/\r\n/g, '\n');
    const normSearch = search.replace(/\r\n/g, '\n');
    const normMatches = countOccurrences(normOriginal, normSearch);
    if (normMatches === 1) {
      const normReplace = replace.replace(/\r\n/g, '\n');
      const updated = normOriginal.replace(normSearch, normReplace);
      return { ok: true, updated: normalizeLineEndings(updated, eol) };
    }
    if (normMatches > 1) {
      return {
        ok: false,
        error: `"search" matched ${normMatches} places in the file. Provide more surrounding lines so the match is unique.`,
      };
    }

    // 3. Trailing-whitespace-tolerant unique line-sequence match
    const origLines = normOriginal.split('\n');
    const searchLines = normSearch.split('\n');
    const matchStarts: number[] = [];
    for (let i = 0; i <= origLines.length - searchLines.length; i++) {
      let allMatch = true;
      for (let j = 0; j < searchLines.length; j++) {
        if (origLines[i + j].trimEnd() !== searchLines[j].trimEnd()) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matchStarts.push(i);
      }
    }
    if (matchStarts.length === 1) {
      const start = matchStarts[0];
      const replaceLines = replace.replace(/\r\n/g, '\n').split('\n');
      const nextLines = [
        ...origLines.slice(0, start),
        ...replaceLines,
        ...origLines.slice(start + searchLines.length),
      ];
      return { ok: true, updated: normalizeLineEndings(nextLines.join('\n'), eol) };
    }
    if (matchStarts.length > 1) {
      return {
        ok: false,
        error: `"search" matched ${matchStarts.length} places (ignoring trailing whitespace). Provide more surrounding lines so the match is unique.`,
      };
    }

    // 4. Indentation-flexible unique block match (handles 2-vs-4 space or tab mismatch from any LLM
    // while preserving the original file's exact indentation delta!)
    const nonEmptySearch = searchLines.filter((l) => l.trim().length > 0);
    if (nonEmptySearch.length > 0) {
      const trimmedStarts: number[] = [];
      for (let i = 0; i <= origLines.length - searchLines.length; i++) {
        let allMatch = true;
        for (let j = 0; j < searchLines.length; j++) {
          if (origLines[i + j].trim() !== searchLines[j].trim()) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          trimmedStarts.push(i);
        }
      }
      if (trimmedStarts.length === 1) {
        const start = trimmedStarts[0];
        const firstIdx = searchLines.findIndex((l) => l.trim().length > 0);
        const origIndent = (origLines[start + firstIdx].match(/^\s*/) ?? [''])[0];
        const searchIndent = (searchLines[firstIdx].match(/^\s*/) ?? [''])[0];
        const replaceLines = replace.replace(/\r\n/g, '\n').split('\n').map((line) => {
          if (!line.trim()) return '';
          if (searchIndent && line.startsWith(searchIndent)) {
            return origIndent + line.slice(searchIndent.length);
          }
          if (!searchIndent && origIndent) {
            return origIndent + line;
          }
          return line;
        });
        const nextLines = [
          ...origLines.slice(0, start),
          ...replaceLines,
          ...origLines.slice(start + searchLines.length),
        ];
        return { ok: true, updated: normalizeLineEndings(nextLines.join('\n'), eol) };
      }
      if (trimmedStarts.length > 1) {
        return {
          ok: false,
          error: `"search" matched ${trimmedStarts.length} places (ignoring indentation). Provide more surrounding lines so the match is unique.`,
        };
      }
    }

    return {
      ok: false,
      error: 'The "search" snippet was not found in the file. Re-read the file to get exact lines or use startLine/endLine + replace.',
    };
  }

  private buildProposedContent(
    originalContent: string,
    args: Record<string, unknown>
  ): { ok: true; proposedContent: string } | { ok: false; error: string } {
    const eol = detectLineEnding(originalContent);

    // SEARCH/REPLACE conflict-marker patch blocks (Aider / Cline / Codex / Claude style):
    // <<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE
    const rawPatch =
      typeof args.patch === 'string'
        ? args.patch
        : typeof args.diff === 'string'
        ? args.diff
        : typeof args.newContent === 'string' &&
          args.newContent.includes('<<<<<<< SEARCH') &&
          args.newContent.includes('>>>>>>> REPLACE')
        ? args.newContent
        : undefined;
    if (rawPatch) {
      const blocks = parseSearchReplaceBlocks(rawPatch);
      if (blocks.length > 0) {
        let current = originalContent;
        for (let i = 0; i < blocks.length; i++) {
          const step = this.applySingleSearchReplace(current, blocks[i].search, blocks[i].replace, eol);
          if (!step.ok) {
            return { ok: false, error: `patch block ${i + 1} failed: ${step.error}` };
          }
          current = step.updated;
        }
        return { ok: true, proposedContent: current };
      }
    }

    // Multi-hunk atomic edits: [{ search, replace }, ...]
    if (Array.isArray(args.edits) && args.edits.length > 0) {
      let current = originalContent;
      for (let i = 0; i < args.edits.length; i++) {
        const item = args.edits[i] as Record<string, unknown>;
        if (!item || typeof item.search !== 'string' || typeof item.replace !== 'string') {
          return { ok: false, error: `edits[${i}] must have string "search" and "replace" fields.` };
        }
        const step = this.applySingleSearchReplace(current, item.search, item.replace, eol);
        if (!step.ok) {
          return { ok: false, error: `edits[${i}] failed: ${step.error}` };
        }
        current = step.updated;
      }
      return { ok: true, proposedContent: current };
    }

    // Single targeted search/replace
    if (typeof args.search === 'string' && typeof args.replace === 'string') {
      const step = this.applySingleSearchReplace(originalContent, args.search, args.replace, eol);
      if (!step.ok) return step;
      return { ok: true, proposedContent: step.updated };
    }

    // Line-range replacement (1-based inclusive startLine..endLine)
    if (
      typeof args.startLine === 'number' &&
      typeof args.endLine === 'number' &&
      typeof args.replace === 'string'
    ) {
      const normOriginal = originalContent.replace(/\r\n/g, '\n');
      const lines = normOriginal.split('\n');
      const start = Math.floor(args.startLine);
      const end = Math.floor(args.endLine);
      if (start < 1 || end < start || end > lines.length) {
        return {
          ok: false,
          error: `Invalid line range ${start}-${end} for file with ${lines.length} lines.`,
        };
      }
      const replaceLines = args.replace.replace(/\r\n/g, '\n').split('\n');
      const nextLines = [...lines.slice(0, start - 1), ...replaceLines, ...lines.slice(end)];
      return { ok: true, proposedContent: normalizeLineEndings(nextLines.join('\n'), eol) };
    }

    // Full-file replacement
    if (typeof args.newContent === 'string') {
      return { ok: true, proposedContent: normalizeLineEndings(args.newContent, eol) };
    }

    return {
      ok: false,
      error: 'Provide ("search" + "replace"), "edits" array, ("startLine" + "endLine" + "replace"), or "newContent".',
    };
  }

  private async createEditProposal(
    args: Record<string, unknown>,
    callbacks: ToolDispatchCallbacks
  ): Promise<{ ok: true; proposal: EditProposal } | { ok: false; error: string; conflict?: boolean }> {
    const filePath = typeof args.path === 'string' ? args.path : '';
    if (!filePath) {
      return { ok: false, error: 'Missing required argument "path".' };
    }
    const rootName = typeof args.root === 'string' ? args.root : undefined;
    let resolved = resolveScopedPath(this.host.getWorkspaceRoots(), filePath, rootName);

    let open = await this.host.readOpenDocument(resolved.absolutePath);
    if (!open && !fs.existsSync(resolved.absolutePath)) {
      const lookup = await this.findMatchingWorkspaceFiles(filePath, rootName);
      if (lookup.exactCaseInsensitive) {
        resolved = resolveScopedPath(
          this.host.getWorkspaceRoots(),
          lookup.exactCaseInsensitive.relativePath,
          lookup.exactCaseInsensitive.root.name
        );
        open = await this.host.readOpenDocument(resolved.absolutePath);
      } else if (lookup.suggestions.length > 0) {
        return {
          ok: false,
          error: `File "${resolved.relativePath}" does not exist. Did you mean one of these?\n${lookup.suggestions
            .map((s) => `- ${s}`)
            .join('\n')}`,
        };
      } else {
        return { ok: false, error: `File "${resolved.relativePath}" does not exist. Use create_file to create a new file.` };
      }
    }

    const currentContent = await this.readCurrentText(resolved.absolutePath);
    const currentHash = sha256(currentContent);

    // Check against the version the model previously read (if any)
    const snapshot = this.readSnapshots.get(path.resolve(resolved.absolutePath));
    if (snapshot && snapshot.hash !== currentHash) {
      return {
        ok: false,
        conflict: true,
        error: `Stale edit conflict: "${resolved.relativePath}" changed since it was last read (expected hash ${snapshot.hash.slice(0, 12)}, current hash ${currentHash.slice(0, 12)}). Re-read the file before proposing an edit.`,
      };
    }

    const baseContent = snapshot ? snapshot.content : currentContent;
    const baseHash = snapshot ? snapshot.hash : currentHash;
    const built = this.buildProposedContent(baseContent, args);
    if (!built.ok) {
      // Help ALL models recover in 1 turn by showing numbered current lines around the target
      if (built.error.includes('not found')) {
        this.readSnapshots.set(path.resolve(resolved.absolutePath), {
          hash: baseHash,
          content: baseContent,
          readAt: Date.now(),
        });
        const allLines = baseContent.split(/\r?\n/);
        if (baseContent.length <= 8192) {
          const numbered = allLines.map((l, idx) => `${idx + 1}: ${l}`).join('\n');
          return {
            ok: false,
            error: `${built.error}\nCurrent contents of ${resolved.relativePath}:\n${numbered}\nCall apply_edit with exact search/replace, startLine/endLine+replace, or newContent.`,
          };
        }
        // For large files, locate closest matching anchor line and return a 30-line numbered window
        const searchStr =
          typeof args.search === 'string'
            ? args.search
            : Array.isArray(args.edits) && typeof (args.edits[0] as { search?: unknown })?.search === 'string'
            ? String((args.edits[0] as { search: string }).search)
            : '';
        const anchor = searchStr
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 4)
          .sort((a, b) => b.length - a.length)[0];
        if (anchor) {
          const anchorLower = anchor.toLowerCase();
          const hitIdx = allLines.findIndex((l) => l.toLowerCase().includes(anchorLower));
          if (hitIdx >= 0) {
            const winStart = Math.max(0, hitIdx - 10);
            const winEnd = Math.min(allLines.length, hitIdx + 20);
            const snippet = allLines
              .slice(winStart, winEnd)
              .map((l, idx) => `${winStart + idx + 1}: ${l}`)
              .join('\n');
            return {
              ok: false,
              error: `${built.error}\nClosest matching region in ${resolved.relativePath} (lines ${winStart + 1}-${winEnd} of ${allLines.length}):\n${snippet}\nUse exact search/replace or startLine/endLine+replace.`,
            };
          }
        }
      }
      return { ok: false, error: built.error };
    }

    const diffText = createUnifiedDiff(resolved.relativePath, baseContent, built.proposedContent);
    const summary = typeof args.summary === 'string' && args.summary.trim()
      ? args.summary.trim()
      : `Edit ${resolved.relativePath}`;

    const proposal: EditProposal = {
      id: `prop_${crypto.randomBytes(5).toString('hex')}`,
      rootName: resolved.root.name,
      rootPath: resolved.root.fsPath,
      relativePath: resolved.relativePath,
      absolutePath: resolved.absolutePath,
      originalHash: baseHash,
      originalContent: baseContent,
      proposedContent: built.proposedContent,
      diffText,
      summary,
      status: 'pending',
      createdAt: Date.now(),
    };

    this.proposals.set(proposal.id, proposal);
    callbacks.onProposalCreated?.({ ...proposal });
    return { ok: true, proposal };
  }

  private async handleProposeEdit(
    call: ToolCall,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const created = await this.createEditProposal(call.arguments, callbacks);
    if (!created.ok) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: created.error,
        error: created.error,
        metadata: { conflict: Boolean(created.conflict) },
      };
    }
    const { proposal } = created;
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `Created edit proposal ${proposal.id} for ${proposal.relativePath}:\n${proposal.diffText}`,
      metadata: {
        proposalId: proposal.id,
        relativePath: proposal.relativePath,
        diffText: proposal.diffText,
      },
    };
  }

  private async handleApplyEdit(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    let proposal: EditProposal | undefined;

    if (typeof call.arguments.proposalId === 'string' && call.arguments.proposalId.trim()) {
      proposal = this.proposals.get(call.arguments.proposalId.trim());
      if (!proposal) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `Edit proposal "${call.arguments.proposalId}" not found.`,
          error: 'Proposal not found',
        };
      }
    } else {
      const created = await this.createEditProposal(call.arguments, callbacks);
      if (!created.ok) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: created.error,
          error: created.error,
          metadata: { conflict: Boolean(created.conflict) },
        };
      }
      proposal = created.proposal;
    }

    if (proposal.status !== 'pending') {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: `Proposal ${proposal.id} is already "${proposal.status}".`,
        error: `Proposal already ${proposal.status}`,
      };
    }

    // Check staleness BEFORE prompting approval too, and AGAIN inside acceptProposal after approval
    const currentBeforeApproval = await this.readCurrentText(proposal.absolutePath);
    if (sha256(currentBeforeApproval) !== proposal.originalHash) {
      proposal.status = 'conflict';
      proposal.conflictMessage = `Stale edit conflict: "${proposal.relativePath}" changed after proposal ${proposal.id} was created. Newer edits were preserved.`;
      callbacks.onProposalUpdated?.({ ...proposal });
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: proposal.conflictMessage,
        error: proposal.conflictMessage,
        metadata: { conflict: true, proposalId: proposal.id },
      };
    }

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'write',
      summary: proposal.summary,
      affectedPaths: [proposal.relativePath],
      proposalId: proposal.id,
      diffText: proposal.diffText,
    });
    if (!approval.approved) {
      this.rejectProposal(proposal.id, callbacks);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: approval.reason ?? `User rejected edit proposal ${proposal.id} for ${proposal.relativePath}.`,
        error: approval.reason ?? 'Rejected by user',
        metadata: { rejected: true, proposalId: proposal.id },
      };
    }

    const applied = await this.acceptProposal(proposal.id, callbacks);
    let contentMsg = applied.message;
    if (applied.ok) {
      try {
        const diags = (await this.host.getDiagnostics(proposal.absolutePath)).filter(
          (d) => d.severity === 'error' || d.severity === 'warning'
        );
        if (diags.length > 0) {
          const diagSummary = diags
            .slice(0, 15)
            .map((d) => `  [${d.severity.toUpperCase()}] L${d.line}:${d.column} ${d.message}`)
            .join('\n');
          contentMsg += `\n\nDiagnostics in ${proposal.relativePath} (${diags.length}):\n${diagSummary}`;
        }
      } catch {
        // ignore diagnostic lookup failures
      }
    }
    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: applied.ok,
      content: contentMsg,
      error: applied.ok ? undefined : applied.message,
      metadata: {
        proposalId: proposal.id,
        relativePath: proposal.relativePath,
        undoId: applied.ok ? `undo_${proposal.id}` : undefined,
        conflict: applied.proposal?.status === 'conflict',
      },
    };
  }

  private async handleApplyMultiEdit(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const rawChanges = Array.isArray(call.arguments.changes) ? call.arguments.changes : [];
    if (rawChanges.length === 0) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: 'Missing required non-empty "changes" array for apply_multi_edit.',
        error: 'Missing changes',
      };
    }

    // Phase 1: Stage & validate ALL file proposals atomically before mutating anything on disk
    const staged: EditProposal[] = [];
    for (let i = 0; i < rawChanges.length; i++) {
      const entry = rawChanges[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        for (const p of staged) this.rejectProposal(p.id, callbacks);
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `changes[${i}] must be an object with "path" and edit fields.`,
          error: 'Invalid change entry',
        };
      }
      const normArgs = normalizeToolArguments('apply_edit', entry as Record<string, unknown>);
      const created = await this.createEditProposal(normArgs, callbacks);
      if (!created.ok) {
        for (const p of staged) this.rejectProposal(p.id, callbacks);
        return {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          content: `Multi-edit validation failed on changes[${i}] (${String(normArgs.path ?? 'unknown')}): ${created.error}\nNo files were modified.`,
          error: created.error,
          metadata: { conflict: Boolean(created.conflict), failedIndex: i },
        };
      }
      staged.push(created.proposal);
    }

    const multiRoot = this.host.getWorkspaceRoots().length > 1;
    const affectedPaths = staged.map((p) => (multiRoot ? `${p.rootName}:${p.relativePath}` : p.relativePath));
    const combinedDiff = staged
      .map((p) => `=== ${multiRoot ? `${p.rootName}:` : ''}${p.relativePath} ===\n${p.diffText}`)
      .join('\n\n');
    const summary =
      typeof call.arguments.summary === 'string' && call.arguments.summary.trim()
        ? call.arguments.summary.trim()
        : `Apply coordinated edits across ${staged.length} file(s)`;

    // Phase 2: Single coordinated approval gate for all staged multi-repo diffs
    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'write',
      summary,
      affectedPaths,
      proposalId: staged[0]?.id,
      diffText: combinedDiff,
    });
    if (!approval.approved) {
      for (const p of staged) this.rejectProposal(p.id, callbacks);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: approval.reason ?? `User rejected multi-file edit (${affectedPaths.join(', ')}).`,
        error: approval.reason ?? 'Rejected by user',
        metadata: { rejected: true, count: staged.length },
      };
    }

    // Phase 3: Apply each validated proposal & gather per-file post-edit diagnostics
    const appliedLabels: string[] = [];
    const failedLabels: string[] = [];
    const diagBlocks: string[] = [];
    const undoIds: string[] = [];

    for (const p of staged) {
      const res = await this.acceptProposal(p.id, callbacks);
      const label = multiRoot ? `${p.rootName}:${p.relativePath}` : p.relativePath;
      if (res.ok) {
        appliedLabels.push(label);
        undoIds.push(`undo_${p.id}`);
        try {
          const diags = (await this.host.getDiagnostics(p.absolutePath)).filter(
            (d) => d.severity === 'error' || d.severity === 'warning'
          );
          if (diags.length > 0) {
            diagBlocks.push(
              `Diagnostics in ${label} (${diags.length}):\n` +
                diags
                  .slice(0, 10)
                  .map((d) => `  [${d.severity.toUpperCase()}] L${d.line}:${d.column} ${d.message}`)
                  .join('\n')
            );
          }
        } catch {
          // ignore diagnostic lookup failures
        }
      } else {
        failedLabels.push(`${label}: ${res.message}`);
      }
    }

    const ok = failedLabels.length === 0;
    const lines = [
      `Applied multi-file edits to ${appliedLabels.length}/${staged.length} file(s): ${appliedLabels.join(', ')}`,
    ];
    if (failedLabels.length > 0) {
      lines.push(`Failed:\n- ${failedLabels.join('\n- ')}`);
    }
    if (diagBlocks.length > 0) {
      lines.push('', ...diagBlocks);
    }

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok,
      content: lines.join('\n'),
      error: ok ? undefined : failedLabels.join('; '),
      metadata: {
        appliedCount: appliedLabels.length,
        totalCount: staged.length,
        affectedPaths,
        undoId: undoIds[undoIds.length - 1],
      },
    };
  }

  private async handleCreateFile(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const filePath = typeof call.arguments.path === 'string' ? call.arguments.path : '';
    const content = typeof call.arguments.content === 'string' ? call.arguments.content : undefined;
    if (!filePath || content === undefined) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required arguments "path" and "content".', error: 'Missing arguments' };
    }
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const resolved = resolveScopedPath(this.host.getWorkspaceRoots(), filePath, rootName);

    if (fs.existsSync(resolved.absolutePath) || (await this.host.readOpenDocument(resolved.absolutePath))) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: `Collision: "${resolved.relativePath}" already exists. Use propose_edit / apply_edit to modify an existing file.`,
        error: 'File already exists',
      };
    }

    const id = `fop_${crypto.randomBytes(5).toString('hex')}`;
    const summary = typeof call.arguments.summary === 'string' && call.arguments.summary.trim()
      ? call.arguments.summary.trim()
      : `Create ${resolved.relativePath}`;
    const op: FileOpProposal = {
      id,
      operation: 'create',
      rootPath: resolved.root.fsPath,
      relativePath: resolved.relativePath,
      absolutePath: resolved.absolutePath,
      content,
      summary,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.fileOps.set(id, op);

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'write',
      summary,
      affectedPaths: [resolved.relativePath],
      diffText: createUnifiedDiff(resolved.relativePath, '', content),
    });
    if (!approval.approved) {
      op.status = 'rejected';
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? `User rejected creating ${resolved.relativePath}.`, error: 'Rejected by user' };
    }

    if (fs.existsSync(resolved.absolutePath)) {
      op.status = 'conflict';
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Collision: "${resolved.relativePath}" was created before approval completed.`, error: 'Collision' };
    }

    await this.captureGitBaseline(findContainingGitRoot(resolved.absolutePath, resolved.root.fsPath));
    await this.host.createFile(resolved.absolutePath, content);
    op.status = 'applied';
    const afterHash = sha256(content);
    this.readSnapshots.set(path.resolve(resolved.absolutePath), { hash: afterHash, content, readAt: Date.now() });
    this.undoManager.record({
      id: `undo_${id}`,
      kind: 'create',
      absolutePath: resolved.absolutePath,
      relativePath: resolved.relativePath,
      afterContent: content,
      afterHash,
      timestamp: Date.now(),
      summary,
    });

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `Created file ${resolved.relativePath}.`,
      metadata: { relativePath: resolved.relativePath, undoId: `undo_${id}` },
    };
  }

  private async handleRenameFile(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const fromArg = typeof call.arguments.fromPath === 'string' ? call.arguments.fromPath : '';
    const toArg = typeof call.arguments.toPath === 'string' ? call.arguments.toPath : '';
    if (!fromArg || !toArg) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required arguments "fromPath" and "toPath".', error: 'Missing arguments' };
    }
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const fromResolved = resolveScopedPath(this.host.getWorkspaceRoots(), fromArg, rootName);
    const toResolved = resolveScopedPath(this.host.getWorkspaceRoots(), toArg, rootName);

    if (!fs.existsSync(fromResolved.absolutePath)) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Source file "${fromResolved.relativePath}" does not exist.`, error: 'Not found' };
    }
    if (fs.existsSync(toResolved.absolutePath)) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Collision: destination "${toResolved.relativePath}" already exists.`, error: 'Collision' };
    }
    const open = await this.host.readOpenDocument(fromResolved.absolutePath);
    if (open?.isDirty) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Cannot rename "${fromResolved.relativePath}": file has unsaved changes in editor. Save it first.`, error: 'Unsaved buffer' };
    }

    const summary = `Rename ${fromResolved.relativePath} -> ${toResolved.relativePath}`;
    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'write',
      summary,
      affectedPaths: [fromResolved.relativePath, toResolved.relativePath],
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? `User rejected rename.`, error: 'Rejected by user' };
    }

    await this.captureGitBaseline(findContainingGitRoot(fromResolved.absolutePath, fromResolved.root.fsPath));
    await this.host.renameFile(fromResolved.absolutePath, toResolved.absolutePath);
    const undoId = `undo_ren_${crypto.randomBytes(4).toString('hex')}`;
    this.undoManager.record({
      id: undoId,
      kind: 'rename',
      absolutePath: fromResolved.absolutePath,
      relativePath: fromResolved.relativePath,
      targetAbsolutePath: toResolved.absolutePath,
      targetRelativePath: toResolved.relativePath,
      timestamp: Date.now(),
      summary,
    });

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `Renamed ${fromResolved.relativePath} to ${toResolved.relativePath}.`,
      metadata: { undoId },
    };
  }

  private async handleDeleteFile(
    call: ToolCall,
    requiresApproval: boolean,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const filePath = typeof call.arguments.path === 'string' ? call.arguments.path : '';
    if (!filePath) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required argument "path".', error: 'Missing path' };
    }
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const resolved = resolveScopedPath(this.host.getWorkspaceRoots(), filePath, rootName);

    if (!fs.existsSync(resolved.absolutePath)) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `File "${resolved.relativePath}" does not exist.`, error: 'Not found' };
    }
    const open = await this.host.readOpenDocument(resolved.absolutePath);
    if (open?.isDirty) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: `Cannot delete "${resolved.relativePath}": file has unsaved changes in editor.`, error: 'Unsaved buffer' };
    }

    const beforeContent = await fs.promises.readFile(resolved.absolutePath, 'utf8');
    const summary = `Delete ${resolved.relativePath}`;
    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'write',
      summary,
      affectedPaths: [resolved.relativePath],
    });
    if (!approval.approved) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: approval.reason ?? `User rejected deleting ${resolved.relativePath}.`, error: 'Rejected by user' };
    }

    await this.captureGitBaseline(findContainingGitRoot(resolved.absolutePath, resolved.root.fsPath));
    await this.host.deleteFile(resolved.absolutePath);
    const undoId = `undo_del_${crypto.randomBytes(4).toString('hex')}`;
    this.undoManager.record({
      id: undoId,
      kind: 'delete',
      absolutePath: resolved.absolutePath,
      relativePath: resolved.relativePath,
      beforeContent,
      beforeHash: sha256(beforeContent),
      timestamp: Date.now(),
      summary,
    });

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: true,
      content: `Deleted ${resolved.relativePath}.`,
      metadata: { undoId },
    };
  }

  private async handleRunCommand(
    call: ToolCall,
    settings: PermissionSettings,
    requiresApproval: boolean,
    budgets: AgentBudgets,
    callbacks: ToolDispatchCallbacks
  ): Promise<ToolResult> {
    const command = typeof call.arguments.command === 'string' ? call.arguments.command.trim() : '';
    if (!command) {
      return { toolCallId: call.id, toolName: call.name, ok: false, content: 'Missing required argument "command".', error: 'Missing command' };
    }
    const cwdArg = typeof call.arguments.cwd === 'string' ? call.arguments.cwd : '.';
    const rootName = typeof call.arguments.root === 'string' ? call.arguments.root : undefined;
    const shell = typeof call.arguments.shell === 'string' ? call.arguments.shell : undefined;
    const rawTimeout = call.arguments.timeoutMs !== undefined
      ? Number(call.arguments.timeoutMs)
      : budgets.defaultCommandTimeoutMs;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : budgets.defaultCommandTimeoutMs;

    const resolvedCwd = resolveScopedPath(this.host.getWorkspaceRoots(), cwdArg, rootName);
    const shellSpec = resolveDefaultShell(shell);

    const localOnlyNetworkNote = settings.localOnly
      ? 'Local-Only mode restricts Free Code’s own model requests, NOT network calls made by terminal commands you approve.'
      : 'Approved terminal commands run directly on your machine and may access the filesystem or network.';

    const approval = await this.requestApproval(requiresApproval, callbacks, {
      toolName: call.name,
      category: 'command',
      summary: `Run command: ${command}`,
      affectedPaths: [resolvedCwd.relativePath],
      commandDetails: {
        command,
        shell: shellSpec.label,
        cwd: resolvedCwd.absolutePath,
        localOnlyNetworkNote,
      },
    });

    if (!approval.approved) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        content: approval.reason ?? `User rejected running command: ${command}`,
        error: 'Rejected by user',
        metadata: { rejected: true },
      };
    }

    const record = await this.commandRunner.run({
      command,
      cwd: resolvedCwd.absolutePath,
      shell,
      timeoutMs,
      maxOutputBytes: budgets.maxOutputBytes,
      redact: callbacks.redact,
      onOutput: callbacks.onCommandUpdate,
    });

    return {
      toolCallId: call.id,
      toolName: call.name,
      ok: record.status === 'completed',
      content: formatCommandSummary(record),
      error: record.status === 'completed' ? undefined : `Command ${record.status} (exitCode=${record.exitCode})`,
      metadata: {
        commandId: record.id,
        status: record.status,
        exitCode: record.exitCode,
        timedOut: record.timedOut,
        cancelled: record.cancelled,
        terminationConfirmed: record.terminationConfirmed,
      },
    };
  }
}

/**
 * Normalizes common parameter aliases emitted by local/remote LLMs so valid intent
 * (e.g. file_path/old_text/new_text/content) never fails on minor schema naming differences.
 */
export function normalizeToolArguments(toolName: string, raw: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = { ...raw };

  if (args.path === undefined) {
    const alias = args.file_path ?? args.filePath ?? args.file ?? args.filename ?? args.target_file ?? args.directory ?? args.dir;
    if (typeof alias === 'string') args.path = alias;
  }
  if (args.root === undefined) {
    const alias = args.repo ?? args.repository ?? args.workspace;
    if (typeof alias === 'string') args.root = alias;
  }
  const toPosInt = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
      const n = Number(v.trim());
      return Number.isFinite(n) && n > 0 ? n : undefined;
    }
    return undefined;
  };
  if (args.startLine === undefined) {
    const startVal = toPosInt(args.start_line ?? args.from_line ?? args.line_start ?? args.offset);
    if (startVal !== undefined) args.startLine = startVal;
  } else {
    const coerced = toPosInt(args.startLine);
    if (coerced !== undefined) args.startLine = coerced;
  }
  if (args.endLine === undefined) {
    const endVal = toPosInt(args.end_line ?? args.to_line ?? args.line_end);
    if (endVal !== undefined) {
      args.endLine = endVal;
    } else {
      const limitVal = toPosInt(args.limit ?? args.num_lines ?? args.line_count);
      if (limitVal !== undefined) {
        const baseStart = typeof args.startLine === 'number' ? args.startLine : 1;
        args.endLine = baseStart + limitVal - 1;
      }
    }
  } else {
    const coerced = toPosInt(args.endLine);
    if (coerced !== undefined) args.endLine = coerced;
  }

  if (toolName === 'propose_edit' || toolName === 'apply_edit') {
    if (args.proposalId === undefined && typeof args.proposal_id === 'string') {
      args.proposalId = args.proposal_id;
    }
    if (args.search === undefined) {
      const alias = args.old_text ?? args.oldText ?? args.old_string ?? args.oldString ?? args.find ?? args.target;
      if (typeof alias === 'string') args.search = alias;
    }
    if (args.replace === undefined) {
      const alias = args.new_text ?? args.newText ?? args.new_string ?? args.newString ?? args.replacement;
      if (typeof alias === 'string') args.replace = alias;
    }
    if (args.newContent === undefined && args.search === undefined && args.edits === undefined && args.startLine === undefined) {
      const alias = args.new_content ?? args.content ?? args.file_content ?? args.text;
      if (typeof alias === 'string') args.newContent = alias;
    }
    if (Array.isArray(args.edits)) {
      args.edits = args.edits.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const obj = item as Record<string, unknown>;
        return {
          ...obj,
          search: obj.search ?? obj.old_text ?? obj.oldText ?? obj.old_string ?? obj.oldString ?? obj.target,
          replace: obj.replace ?? obj.new_text ?? obj.newText ?? obj.new_string ?? obj.newString ?? obj.replacement,
        };
      });
    }
  } else if (toolName === 'apply_multi_edit') {
    if (!Array.isArray(args.changes)) {
      const alias = args.files ?? args.edits ?? args.patches;
      if (Array.isArray(alias)) args.changes = alias;
    }
  } else if (toolName === 'create_file') {
    if (args.content === undefined) {
      const alias = args.newContent ?? args.new_content ?? args.text ?? args.body;
      if (typeof alias === 'string') args.content = alias;
    }
  } else if (toolName === 'rename_file') {
    if (args.fromPath === undefined) {
      const alias = args.from_path ?? args.old_path ?? args.oldPath ?? args.source ?? args.from;
      if (typeof alias === 'string') args.fromPath = alias;
    }
    if (args.toPath === undefined) {
      const alias = args.to_path ?? args.new_path ?? args.newPath ?? args.destination ?? args.dest ?? args.to;
      if (typeof alias === 'string') args.toPath = alias;
    }
  } else if (toolName === 'search_text') {
    if (args.query === undefined) {
      const alias = args.pattern ?? args.search ?? args.text;
      if (typeof alias === 'string') args.query = alias;
    }
  } else if (toolName === 'run_command') {
    if (args.command === undefined && typeof args.cmd === 'string') {
      args.command = args.cmd;
    }
  } else if (toolName === 'read_command_result') {
    if (args.commandId === undefined && typeof args.command_id === 'string') {
      args.commandId = args.command_id;
    }
  }

  return args;
}

/**
 * Discovers nested Git repositories (depth 1-2) inside a parent workspace directory
 * (e.g. a single VS Code folder "kraken/" containing "kraken/frontend/.git" and "kraken/backend/.git").
 */
function findContainingGitRoot(targetFilePath: string, stopAtRoot: string): string {
  const stopNorm = path.resolve(stopAtRoot).toLowerCase();
  let cur = path.dirname(path.resolve(targetFilePath));
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) {
      return cur;
    }
    if (cur.toLowerCase() === stopNorm) {
      return stopAtRoot;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return stopAtRoot;
    }
    cur = parent;
  }
}

export async function discoverNestedGitRepos(rootFsPath: string, maxDepth = 2): Promise<Array<{ relPath: string; fsPath: string }>> {
  const found: Array<{ relPath: string; fsPath: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootFsPath, depth: 0 }];

  while (queue.length > 0 && found.length < 20) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (!d.isDirectory() || DEFAULT_IGNORES.has(d.name) || d.name.startsWith('.')) continue;
      const child = path.join(cur.dir, d.name);
      if (fs.existsSync(path.join(child, '.git'))) {
        found.push({
          relPath: path.relative(rootFsPath, child).replace(/\\/g, '/'),
          fsPath: child,
        });
      } else if (cur.depth + 1 < maxDepth) {
        queue.push({ dir: child, depth: cur.depth + 1 });
      }
    }
  }
  return found;
}

function parseSearchReplaceBlocks(text: string): Array<{ search: string; replace: string }> {
  const blocks: Array<{ search: string; replace: string }> = [];
  const regex = /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/g;
  for (const m of text.matchAll(regex)) {
    if (m[1].length > 0) {
      blocks.push({ search: m[1], replace: m[2] });
    }
  }
  return blocks;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

export function formatCommandSummary(rec: CommandExecutionRecord): string {
  const lines = [
    `Command ID: ${rec.id}`,
    `Command: ${rec.command}`,
    `Shell: ${rec.shell}`,
    `CWD: ${rec.cwd}`,
    `Status: ${rec.status} | Exit code: ${rec.exitCode ?? 'n/a'} | Timed out: ${rec.timedOut} | Cancelled: ${rec.cancelled}${
      rec.terminationConfirmed !== undefined ? ` | Termination confirmed: ${rec.terminationConfirmed}` : ''
    }`,
    `Output${rec.truncated ? ' (truncated)' : ''}:`,
    rec.output || '(no output)',
  ];
  return lines.join('\n');
}

const SPEC_DOC_PATTERN = /(^|\/)(prd|spec|rfc|architecture|design|readme|requirements|roadmap)[^/]*\.(md|txt|ya?ml|json)$/i;

async function detectRepoStackSummary(rootFsPath: string): Promise<string[]> {
  const notes: string[] = [];

  // Node / TypeScript / JS
  const pkgPath = path.join(rootFsPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const notable = [
        'next', 'react', 'vue', 'angular', '@angular/core', 'svelte', 'astro',
        '@nestjs/core', 'express', 'fastify', 'hono', 'prisma', 'drizzle-orm',
        'typeorm', 'mongoose', 'tailwindcss', 'typescript', 'vite', 'vitest', 'jest', 'playwright',
      ].filter((d) => d in allDeps);
      const scripts = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 8).join(', ') : '';
      notes.push(
        `Node/JS${pkg.name ? ` (${pkg.name})` : ''}${notable.length ? ` | Stack: ${notable.join(', ')}` : ''}${
          scripts ? ` | Scripts: ${scripts}` : ''
        }`
      );
    } catch {
      notes.push('Node/JS (package.json present)');
    }
  }

  // Python
  if (fs.existsSync(path.join(rootFsPath, 'pyproject.toml')) || fs.existsSync(path.join(rootFsPath, 'requirements.txt'))) {
    notes.push('Python (pyproject.toml / requirements.txt)');
  }
  // Rust / Go / Java / .NET / Docker
  if (fs.existsSync(path.join(rootFsPath, 'Cargo.toml'))) notes.push('Rust (Cargo.toml)');
  if (fs.existsSync(path.join(rootFsPath, 'go.mod'))) notes.push('Go (go.mod)');
  if (fs.existsSync(path.join(rootFsPath, 'pom.xml')) || fs.existsSync(path.join(rootFsPath, 'build.gradle'))) {
    notes.push('Java/JVM');
  }
  if (fs.existsSync(path.join(rootFsPath, 'Dockerfile')) || fs.existsSync(path.join(rootFsPath, 'docker-compose.yml')) || fs.existsSync(path.join(rootFsPath, 'docker-compose.yaml'))) {
    notes.push('Docker');
  }
  return notes;
}

/**
 * Builds a structured breadth-first architectural overview of all open workspace roots
 * (detected tech stacks, scripts, PRD/spec/architecture docs, and directory layout)
 * so models understand multi-repo architectures immediately on Turn 1.
 */
export async function summarizeWorkspaceArchitecture(
  roots: WorkspaceRoot[],
  maxEntriesPerRoot = 70,
  maxDepth = 2
): Promise<string> {
  if (roots.length === 0) return 'No workspace folder open.';
  const sections: string[] = [];

  if (roots.length > 1) {
    sections.push(
      `Multi-Repository Workspace (${roots.length} roots: ${roots.map((r) => r.name).join(', ')}). Use "rootName:relative/path" or pass the "root" parameter when reading/editing specific repos; omitting "root" on search_text, list_files, read_architecture, or inspect_git_changes spans all repos.`
    );
  }

  for (const root of roots) {
    const entries: string[] = [];
    const specDocs: string[] = [];
    const stackNotes = await detectRepoStackSummary(root.fsPath);

    try {
      const queue: Array<{ dir: string; depth: number }> = [{ dir: root.fsPath, depth: 1 }];
      while (queue.length > 0 && entries.length < maxEntriesPerRoot) {
        const cur = queue.shift()!;
        const dirents = await fs.promises.readdir(cur.dir, { withFileTypes: true });
        dirents.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        for (const d of dirents) {
          if (entries.length >= maxEntriesPerRoot) break;
          if (DEFAULT_IGNORES.has(d.name)) continue;
          const full = path.join(cur.dir, d.name);
          try {
            resolveScopedPath([root], full, root.name);
          } catch {
            continue;
          }
          const rel = path.relative(root.fsPath, full).replace(/\\/g, '/');
          if (d.isDirectory()) {
            entries.push(`${rel}/`);
            if (cur.depth < maxDepth) {
              queue.push({ dir: full, depth: cur.depth + 1 });
            }
          } else {
            entries.push(rel);
            if (SPEC_DOC_PATTERN.test(rel) && specDocs.length < 10) {
              specDocs.push(rel);
            }
          }
        }
      }
    } catch {
      // ignore unreadable root
    }

    const headerLines = [`=== Repo "${root.name}" (${root.fsPath}) ===`];
    if (stackNotes.length > 0) {
      headerLines.push(`Stack: ${stackNotes.join(' · ')}`);
    }

    // Detect nested sub-repositories / sub-projects inside a parent workspace folder (e.g. kraken/frontend, kraken/backend)
    const nestedRepos: string[] = [];
    try {
      const topDirs = (await fs.promises.readdir(root.fsPath, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && !DEFAULT_IGNORES.has(d.name) && !d.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const d of topDirs.slice(0, 15)) {
        const subPath = path.join(root.fsPath, d.name);
        const isGit = fs.existsSync(path.join(subPath, '.git'));
        const subStack = await detectRepoStackSummary(subPath);
        if (isGit || subStack.length > 0) {
          nestedRepos.push(
            `  - ${d.name}/${isGit ? ' [git repo]' : ''}${subStack.length ? ` — ${subStack.join(' · ')}` : ''}`
          );
        }
      }
    } catch {
      // ignore
    }
    if (nestedRepos.length > 0) {
      headerLines.push(`Sub-Repositories / Packages:\n${nestedRepos.join('\n')}`);
    }

    if (specDocs.length > 0) {
      headerLines.push(`Specs / Docs: ${specDocs.join(', ')}`);
    }
    headerLines.push(
      `Structure:\n${entries.length > 0 ? entries.map((e) => `  ${e}`).join('\n') : '  (empty)'}`
    );
    sections.push(headerLines.join('\n'));
  }
  return sections.join('\n\n');
}
