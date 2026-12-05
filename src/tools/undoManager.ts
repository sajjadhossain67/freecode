import { sha256 } from '../security/pathGuard';

export interface UndoEntry {
  id: string;
  kind: 'edit' | 'create' | 'rename' | 'delete';
  absolutePath: string;
  relativePath: string;
  targetAbsolutePath?: string;
  targetRelativePath?: string;
  beforeContent?: string;
  afterContent?: string;
  beforeHash?: string;
  afterHash?: string;
  timestamp: number;
  summary: string;
}

export interface UndoOutcome {
  ok: boolean;
  conflict?: boolean;
  message: string;
  entry?: UndoEntry;
  currentContent?: string;
  expectedContent?: string;
  restoreContent?: string;
}

export interface UndoFileIO {
  exists(absolutePath: string): Promise<boolean>;
  readText(absolutePath: string): Promise<string>;
  writeText(absolutePath: string, content: string): Promise<void>;
  deleteFile(absolutePath: string): Promise<void>;
  renameFile(fromPath: string, toPath: string): Promise<void>;
}

/**
 * Tracks Free Code-scoped file operations so Undo reverts ONLY changes made by Free Code,
 * preserving unrelated user edits in dirty Git workspaces and surfacing conflicts
 * if the user edited the same file afterward.
 */
export class ScopedUndoManager {
  private readonly stack: UndoEntry[] = [];
  private readonly modifiedPaths = new Set<string>();

  public record(entry: UndoEntry): void {
    this.stack.push(entry);
    this.modifiedPaths.add(entry.absolutePath);
    if (entry.targetAbsolutePath) {
      this.modifiedPaths.add(entry.targetAbsolutePath);
    }
  }

  public getModifiedPaths(): string[] {
    return Array.from(this.modifiedPaths);
  }

  public listEntries(): UndoEntry[] {
    return [...this.stack];
  }

  public peek(): UndoEntry | undefined {
    return this.stack[this.stack.length - 1];
  }

  public async undoById(id: string, io: UndoFileIO): Promise<UndoOutcome> {
    const idx = this.stack.findIndex((e) => e.id === id);
    if (idx === -1) {
      return { ok: false, message: `No Free Code undo record found for "${id}".` };
    }
    const entry = this.stack[idx];
    const outcome = await this.revertEntry(entry, io);
    if (outcome.ok) {
      this.stack.splice(idx, 1);
    }
    return outcome;
  }

  public async undoLast(io: UndoFileIO): Promise<UndoOutcome> {
    const entry = this.stack[this.stack.length - 1];
    if (!entry) {
      return { ok: false, message: 'No Free Code edits available to undo.' };
    }
    const outcome = await this.revertEntry(entry, io);
    if (outcome.ok) {
      this.stack.pop();
    }
    return outcome;
  }

  private async revertEntry(entry: UndoEntry, io: UndoFileIO): Promise<UndoOutcome> {
    if (entry.kind === 'edit') {
      const exists = await io.exists(entry.absolutePath);
      if (!exists) {
        return {
          ok: false,
          conflict: true,
          entry,
          message: `Cannot safely undo edit to ${entry.relativePath}: file no longer exists.`,
        };
      }
      const current = await io.readText(entry.absolutePath);
      const currentHash = sha256(current);
      if (entry.afterHash && currentHash !== entry.afterHash) {
        return {
          ok: false,
          conflict: true,
          entry,
          currentContent: current,
          expectedContent: entry.afterContent,
          restoreContent: entry.beforeContent,
          message: `Conflict undoing ${entry.relativePath}: the file was modified after Free Code applied its edit. Inspect the diff before reverting so your changes are not lost.`,
        };
      }
      await io.writeText(entry.absolutePath, entry.beforeContent ?? '');
      return {
        ok: true,
        entry,
        message: `Reverted Free Code edit to ${entry.relativePath}.`,
      };
    }

    if (entry.kind === 'create') {
      const exists = await io.exists(entry.absolutePath);
      if (!exists) {
        return {
          ok: true,
          entry,
          message: `File ${entry.relativePath} was already removed.`,
        };
      }
      const current = await io.readText(entry.absolutePath);
      const currentHash = sha256(current);
      if (entry.afterHash && currentHash !== entry.afterHash) {
        return {
          ok: false,
          conflict: true,
          entry,
          currentContent: current,
          expectedContent: entry.afterContent,
          message: `Conflict undoing creation of ${entry.relativePath}: the file was edited after Free Code created it.`,
        };
      }
      await io.deleteFile(entry.absolutePath);
      return {
        ok: true,
        entry,
        message: `Removed Free Code-created file ${entry.relativePath}.`,
      };
    }

    if (entry.kind === 'delete') {
      const exists = await io.exists(entry.absolutePath);
      if (exists) {
        return {
          ok: false,
          conflict: true,
          entry,
          message: `Conflict undoing delete of ${entry.relativePath}: a file already exists at that path.`,
        };
      }
      await io.writeText(entry.absolutePath, entry.beforeContent ?? '');
      return {
        ok: true,
        entry,
        message: `Restored deleted file ${entry.relativePath}.`,
      };
    }

    if (entry.kind === 'rename' && entry.targetAbsolutePath) {
      const targetExists = await io.exists(entry.targetAbsolutePath);
      const origExists = await io.exists(entry.absolutePath);
      if (!targetExists || origExists) {
        return {
          ok: false,
          conflict: true,
          entry,
          message: `Conflict undoing rename ${entry.relativePath} -> ${entry.targetRelativePath}: filesystem state changed.`,
        };
      }
      await io.renameFile(entry.targetAbsolutePath, entry.absolutePath);
      return {
        ok: true,
        entry,
        message: `Reverted rename ${entry.targetRelativePath} back to ${entry.relativePath}.`,
      };
    }

    return { ok: false, entry, message: `Unsupported undo entry kind: ${entry.kind}` };
  }
}
