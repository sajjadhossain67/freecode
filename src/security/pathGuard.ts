import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WorkspaceRoot {
  name: string;
  fsPath: string;
}

export interface ResolvedWorkspacePath {
  root: WorkspaceRoot;
  absolutePath: string;
  relativePath: string;
}

export class PathScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathScopeError';
  }
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeForCompare(candidatePath);
  const normRoot = normalizeForCompare(rootPath);
  if (normCandidate === normRoot) {
    return true;
  }
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(rootWithSep);
}

/**
 * Resolves the canonical real path of an existing path, or for a not-yet-existing path,
 * resolves the nearest existing ancestor via realpathSync and appends the remaining segments.
 * This prevents symlink escapes even when creating new files under a symlinked directory.
 */
function resolveRealPathSafe(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = abs;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailingSegments.length > 0
        ? path.join(real, ...trailingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Selects the workspace root and resolves a user/model-supplied path safely inside that root.
 * Blocks path traversal, UNC paths, cross-drive paths, null bytes, and symlinks pointing outside the root.
 */
export function resolveScopedPath(
  roots: WorkspaceRoot[],
  inputPath: string,
  preferredRootName?: string
): ResolvedWorkspacePath {
  if (roots.length === 0) {
    throw new PathScopeError('No workspace folder is open.');
  }
  if (typeof inputPath !== 'string') {
    throw new PathScopeError('Path must be a string.');
  }
  if (inputPath.includes('\0')) {
    throw new PathScopeError('Path contains an invalid null byte.');
  }

  let selectedRoot = roots[0];
  let cleanedInput = inputPath.trim();
  // Strip accidental leading @ mention token and/or surrounding quotes/backticks from LLM tool calls
  if (cleanedInput.startsWith('@') && !fs.existsSync(path.join(selectedRoot.fsPath, cleanedInput))) {
    cleanedInput = cleanedInput.slice(1).trim();
  }
  if (
    cleanedInput.length >= 2 &&
    ((cleanedInput.startsWith('"') && cleanedInput.endsWith('"')) ||
      (cleanedInput.startsWith("'") && cleanedInput.endsWith("'")) ||
      (cleanedInput.startsWith('`') && cleanedInput.endsWith('`')))
  ) {
    cleanedInput = cleanedInput.slice(1, -1).trim();
  }
  if (cleanedInput.startsWith('@') && !fs.existsSync(path.join(selectedRoot.fsPath, cleanedInput))) {
    cleanedInput = cleanedInput.slice(1).trim();
  }

  if (preferredRootName) {
    const found = roots.find(
      (r) =>
        r.name === preferredRootName ||
        normalizeForCompare(r.fsPath) === normalizeForCompare(preferredRootName)
    );
    if (!found) {
      throw new PathScopeError(`Unknown workspace root "${preferredRootName}".`);
    }
    selectedRoot = found;
  }

  // Support "rootName:path" OR "rootName/path" prefix for BOTH single-root and multi-root workspaces
  if (!path.isAbsolute(cleanedInput)) {
    const colonIdx = cleanedInput.indexOf(':');
    if (colonIdx > 1) {
      const maybeRoot = cleanedInput.slice(0, colonIdx);
      const found = roots.find((r) => r.name === maybeRoot);
      if (found) {
        selectedRoot = found;
        cleanedInput = cleanedInput.slice(colonIdx + 1).replace(/^[/\\]+/, '');
      }
    } else {
      const slashMatch = cleanedInput.match(/^([^/\\]+)[/\\](.*)$/);
      if (slashMatch) {
        const found = roots.find((r) => r.name === slashMatch[1]);
        // Only treat leading segment as root name if it doesn't collide with an actual folder inside selectedRoot
        if (found && !fs.existsSync(path.join(selectedRoot.fsPath, slashMatch[1]))) {
          selectedRoot = found;
          cleanedInput = slashMatch[2];
        }
      } else {
        const exactRoot = roots.find((r) => r.name === cleanedInput);
        if (exactRoot && !fs.existsSync(path.join(selectedRoot.fsPath, cleanedInput))) {
          selectedRoot = exactRoot;
          cleanedInput = '.';
        }
      }
    }
  }

  // Reject UNC paths
  if (cleanedInput.startsWith('\\\\') || cleanedInput.startsWith('//')) {
    throw new PathScopeError(`UNC or network path "${inputPath}" is outside workspace scope.`);
  }

  let candidateAbs: string;
  if (path.isAbsolute(cleanedInput)) {
    // If an absolute path was passed, see if it belongs to one of the authorized roots
    const matchingRoot = preferredRootName
      ? selectedRoot
      : roots.find((r) => isInsideRoot(cleanedInput, r.fsPath));
    if (!matchingRoot || !isInsideRoot(cleanedInput, matchingRoot.fsPath)) {
      throw new PathScopeError(`Absolute path "${inputPath}" is outside authorized workspace roots.`);
    }
    selectedRoot = matchingRoot;
    candidateAbs = path.resolve(cleanedInput);
  } else {
    candidateAbs = path.resolve(selectedRoot.fsPath, cleanedInput || '.');
  }

  // Lexical scope check
  if (!isInsideRoot(candidateAbs, selectedRoot.fsPath)) {
    throw new PathScopeError(`Path "${inputPath}" traverses outside workspace root "${selectedRoot.name}".`);
  }

  // Realpath symlink escape check
  const realRoot = resolveRealPathSafe(selectedRoot.fsPath);
  const realCandidate = resolveRealPathSafe(candidateAbs);
  if (!isInsideRoot(realCandidate, realRoot)) {
    throw new PathScopeError(
      `Path "${inputPath}" resolves through a symlink outside workspace root "${selectedRoot.name}".`
    );
  }

  const relativePath = path.relative(selectedRoot.fsPath, candidateAbs).replace(/\\/g, '/');
  return {
    root: selectedRoot,
    absolutePath: candidateAbs,
    relativePath: relativePath || '.',
  };
}

export function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function isProbablyBinary(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.byteLength, 8192);
  let nonPrintable = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buffer[i];
    if (byte === 0) {
      return true;
    }
    if (byte < 7 || (byte > 14 && byte < 32)) {
      nonPrintable++;
    }
  }
  return sampleLen > 0 && nonPrintable / sampleLen > 0.3;
}

export function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

export function normalizeLineEndings(text: string, eol: '\r\n' | '\n'): string {
  const unified = text.replace(/\r\n/g, '\n');
  return eol === '\r\n' ? unified.replace(/\n/g, '\r\n') : unified;
}
