import * as crypto from 'node:crypto';
import { ToolCall } from '../types';

/**
 * Documented strict JSON schema for text-only models (when native tool calling is unsupported or disabled).
 * Never executes prose or fenced code blocks as shell commands.
 */
export const TEXT_ONLY_PROPOSAL_SCHEMA_DOC = `
When proposing a file edit without native tool calling, output a single fenced block labeled \`zcode-proposal\` containing strict JSON matching this schema:
\`\`\`zcode-proposal
{
  "zcode_proposal": {
    "action": "propose_edit",
    "path": "relative/path/to/file.ts",
    "search": "exact existing text to replace",
    "replace": "replacement text",
    "summary": "short description of the edit"
  }
}
\`\`\`
Rules:
- Only "propose_edit" is accepted in text-only proposal mode.
- "path" must be a non-empty relative path inside the workspace (no ".." traversal).
- Provide either ("search" AND "replace") or "newContent" (string).
- Ordinary prose and code blocks are never executed as commands or edits.
`.trim();

export interface ParsedTextProposalResult {
  found: boolean;
  valid: boolean;
  toolCall?: ToolCall;
  error?: string;
  correctionPrompt?: string;
}

/**
 * Extracts and strictly validates a `zcode-proposal` JSON block from a text-only model response.
 * Malformed JSON, unknown actions, invalid paths, or missing arguments NEVER trigger a write;
 * instead they return a clear recoverable error and correction prompt.
 */
export function parseTextOnlyEditProposal(responseText: string): ParsedTextProposalResult {
  const blockRegex = /```zcode-proposal\s*([\s\S]*?)```/gi;
  const matches = Array.from(responseText.matchAll(blockRegex));

  // Also check if model output raw JSON containing "zcode_proposal" without fence
  let rawJson: string | undefined;
  if (matches.length > 0) {
    rawJson = matches[0][1].trim();
  } else if (responseText.includes('"zcode_proposal"')) {
    const start = responseText.indexOf('{');
    const end = responseText.lastIndexOf('}');
    if (start !== -1 && end > start) {
      rawJson = responseText.slice(start, end + 1).trim();
    } else {
      return {
        found: true,
        valid: false,
        error: 'Malformed zcode_proposal JSON block: missing closing brace.',
        correctionPrompt:
          'Your edit proposal was malformed JSON. No files were modified. Please re-emit a valid ```zcode-proposal JSON block with action="propose_edit", path, and search/replace (or newContent).',
      };
    }
  } else {
    return { found: false, valid: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      found: true,
      valid: false,
      error: `Invalid JSON in edit proposal: ${detail}`,
      correctionPrompt: `Your edit proposal could not be parsed as JSON (${detail}). No files were modified. Return valid JSON inside a \`\`\`zcode-proposal fence.`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || !('zcode_proposal' in parsed)) {
    return {
      found: true,
      valid: false,
      error: 'Edit proposal JSON must have a top-level "zcode_proposal" object.',
      correctionPrompt:
        'Your edit proposal is missing the top-level "zcode_proposal" key. No files were modified. Please fix the JSON structure.',
    };
  }

  const inner = (parsed as { zcode_proposal: unknown }).zcode_proposal;
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
    return {
      found: true,
      valid: false,
      error: '"zcode_proposal" must be a JSON object.',
      correctionPrompt: '"zcode_proposal" must be a JSON object. No files were modified.',
    };
  }

  const obj = inner as Record<string, unknown>;
  if (obj.action !== 'propose_edit' && obj.action !== 'create_file') {
    return {
      found: true,
      valid: false,
      error: `Unsupported or unknown proposal action "${String(obj.action)}". Only "propose_edit" and "create_file" are permitted in text-only proposal mode.`,
      correctionPrompt: `Action "${String(obj.action)}" is not permitted. Only "propose_edit" or "create_file" is allowed. No files were modified or commands run.`,
    };
  }

  if (typeof obj.path !== 'string' || !obj.path.trim()) {
    return {
      found: true,
      valid: false,
      error: 'Edit proposal is missing a valid non-empty "path" string.',
      correctionPrompt: 'Your edit proposal is missing a valid "path". No files were modified.',
    };
  }

  const p = obj.path.trim();
  if (p.includes('\0') || p.startsWith('\\\\') || p.startsWith('//') || /(^|[\\/])\.\.([\\/]|$)/.test(p)) {
    return {
      found: true,
      valid: false,
      error: `Invalid path "${p}" in edit proposal (path traversal or network paths are not allowed).`,
      correctionPrompt: `Path "${p}" is invalid. Use a relative path inside the workspace. No files were modified.`,
    };
  }

  if (obj.action === 'create_file') {
    if (typeof obj.content !== 'string') {
      return {
        found: true,
        valid: false,
        error: 'create_file proposal must include a string "content".',
        correctionPrompt: 'Your create_file proposal is missing string "content". No files were modified.',
      };
    }
    const args: Record<string, unknown> = {
      path: p,
      content: obj.content,
      ...(typeof obj.root === 'string' ? { root: obj.root } : {}),
      ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
    };
    return {
      found: true,
      valid: true,
      toolCall: {
        id: `text_prop_${crypto.randomBytes(4).toString('hex')}`,
        name: 'create_file',
        arguments: args,
        rawArguments: JSON.stringify(args),
      },
    };
  }

  const hasSearchReplace = typeof obj.search === 'string' && obj.search.length > 0 && typeof obj.replace === 'string';
  const hasNewContent = typeof obj.newContent === 'string';
  const hasEditsArray = Array.isArray(obj.edits) && obj.edits.length > 0;
  if (!hasSearchReplace && !hasNewContent && !hasEditsArray) {
    return {
      found: true,
      valid: false,
      error: 'Edit proposal must include ("search" + "replace"), "edits" array, or "newContent".',
      correctionPrompt:
        'Your edit proposal is missing required edit fields ("search" and "replace", "edits", or "newContent"). No files were modified.',
    };
  }

  const args: Record<string, unknown> = {
    path: p,
    ...(typeof obj.root === 'string' ? { root: obj.root } : {}),
    ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
    ...(hasSearchReplace
      ? { search: obj.search, replace: obj.replace }
      : hasEditsArray
      ? { edits: obj.edits }
      : { newContent: obj.newContent }),
  };

  return {
    found: true,
    valid: true,
    toolCall: {
      id: `text_prop_${crypto.randomBytes(4).toString('hex')}`,
      name: 'propose_edit',
      arguments: args,
      rawArguments: JSON.stringify(args),
    },
  };
}

/**
 * Extracts explicit `<tool_call>{"name": "...", "arguments": {...}}</tool_call>` XML blocks
 * emitted in plain text by local GGUF / abliterated models (e.g. Qwen2.5-Coder / Qwen3 / Hermes)
 * when the runtime's chat template does not parse them into structured `message.tool_calls`.
 * Strictly requires valid JSON with string `name` and object `arguments` (never executes prose or bash fences).
 */
export function parseInlineXmlToolCalls(responseText: string): {
  calls: ToolCall[];
  errors: Array<{ id: string; name: string; error: string }>;
} {
  const calls: ToolCall[] = [];
  const errors: Array<{ id: string; name: string; error: string }> = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  const matches = Array.from(responseText.matchAll(regex));

  for (const m of matches) {
    const raw = m[1].trim();
    const id = `xml_call_${crypto.randomBytes(4).toString('hex')}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push({
        id,
        name: '(malformed)',
        error: `Invalid JSON inside <tool_call>: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ id, name: '(invalid)', error: '<tool_call> body must be a JSON object.' });
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const rawArgs = obj.arguments ?? obj.parameters ?? obj.args ?? {};
    if (!name) {
      errors.push({ id, name: '(missing)', error: '<tool_call> is missing a "name" string.' });
      continue;
    }
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      errors.push({ id, name, error: `<tool_call> arguments for "${name}" must be a JSON object.` });
      continue;
    }
    calls.push({
      id,
      name,
      arguments: rawArgs as Record<string, unknown>,
      rawArguments: JSON.stringify(rawArgs),
    });
  }

  return { calls, errors };
}
