/**
 * Lightweight unified diff generator with zero external dependencies.
 * Preserves clear line-level context for edit proposals and conflict display.
 */

interface DiffOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

function computeLineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Fast prefix/suffix trim to keep DP table small on large files
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'equal', line: oldLines[i] });
  }

  const midOld = oldLines.slice(start, oldEnd + 1);
  const midNew = newLines.slice(start, newEnd + 1);

  // Guard against huge O(N*M) DP tables on massive rewrites
  if (midOld.length * midNew.length > 250_000) {
    for (const line of midOld) ops.push({ type: 'delete', line });
    for (const line of midNew) ops.push({ type: 'insert', line });
  } else {
    const m = midOld.length;
    const n = midNew.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'equal', line: midOld[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'delete', line: midOld[i] });
        i++;
      } else {
        ops.push({ type: 'insert', line: midNew[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', line: midOld[i++] });
    }
    while (j < n) {
      ops.push({ type: 'insert', line: midNew[j++] });
    }
  }

  for (let i = oldEnd + 1; i < oldLines.length; i++) {
    ops.push({ type: 'equal', line: oldLines[i] });
  }

  return ops;
}

export function createUnifiedDiff(
  relativePath: string,
  originalText: string,
  proposedText: string,
  contextLines = 3
): string {
  const oldLines = splitLines(originalText);
  const newLines = splitLines(proposedText);
  const ops = computeLineDiff(oldLines, newLines);

  const hasChanges = ops.some((o) => o.type !== 'equal');
  if (!hasChanges) {
    return `--- a/${relativePath}\n+++ b/${relativePath}\n(no changes)`;
  }

  // Group into hunks with contextLines
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== 'equal') {
      changeIndices.push(i);
    }
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const hunkStart = Math.max(0, idx - contextLines);
    const hunkEnd = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && hunkStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hunkEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
    }
  }

  const out: string[] = [`--- a/${relativePath}`, `+++ b/${relativePath}`];

  for (const hunk of hunks) {
    let oldLineNo = 1;
    let newLineNo = 1;
    for (let i = 0; i < hunk.start; i++) {
      if (ops[i].type !== 'insert') oldLineNo++;
      if (ops[i].type !== 'delete') newLineNo++;
    }

    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i];
      if (op.type === 'equal') {
        oldCount++;
        newCount++;
        hunkBody.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount++;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount++;
        hunkBody.push(`+${op.line}`);
      }
    }

    out.push(`@@ -${oldLineNo},${oldCount} +${newLineNo},${newCount} @@`);
    out.push(...hunkBody);
  }

  return out.join('\n');
}
