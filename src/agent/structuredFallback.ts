import * as crypto from 'node:crypto';
import { AgentMode, ToolCall } from '../types';

/**
 * Mode-aware strict JSON schema instructions for text-only models
 * (when native tool calling is unsupported or disabled).
 * Never executes prose or fenced code blocks as shell commands.
 */
export function getTextOnlySchemaDoc(mode: AgentMode): string {
  const readOnly = mode === 'ask' || mode === 'plan';
  const baseReadDoc = `
Native tool calling is disabled for this endpoint. To inspect workspace files or directories, emit one or more explicit \`<tool_call>\` JSON blocks and wait for the \`[Tool Result]\` response:

Example — read a file (pass exact relative path; use startLine/endLine for large files):
<tool_call>
{"name": "read_file", "arguments": {"path": "README.md"}}
</tool_call>

Example — list files or search across repositories:
<tool_call>
{"name": "list_files", "arguments": {"path": ".", "maxDepth": 2}}
</tool_call>
<tool_call>
{"name": "search_text", "arguments": {"query": "login"}}
</tool_call>
`.trim();

  if (readOnly) {
    return `${baseReadDoc}

Available read-only tools in ${mode.toUpperCase()} mode: read_architecture, list_files, search_text, read_file, read_diagnostics, inspect_git_changes.
Rules:
- Read files using \`read_file\` before answering questions about their contents.
- For large files, pass \`startLine\` and \`endLine\` to read specific sections.
- "path" must be a non-empty relative path inside the workspace (no ".." traversal).
- Do NOT emit propose_edit, apply_edit, create_file, or run_command in ${mode.toUpperCase()} mode.
- Ordinary prose and code blocks are never executed as commands or edits.`;
  }

  return `${baseReadDoc}

After reading the target file, propose or apply edits using either \`<tool_call>\` (with \`apply_edit\` / \`propose_edit\` / \`create_file\`) OR a \`freecode-proposal\` JSON block:
\`\`\`freecode-proposal
{
  "freecode_proposal": {
    "action": "propose_edit",
    "path": "relative/path/to/file.ts",
    "search": "exact existing text to replace",
    "replace": "replacement text",
    "summary": "short description of the edit"
  }
}
\`\`\`
Available tools in AGENT mode: read_architecture, list_files, search_text, read_file, read_diagnostics, inspect_git_changes, propose_edit, apply_edit, apply_multi_edit, create_file.
Rules:
- Always call \`read_file\` on a file before editing it so your \`search\` text matches exact lines.
- For large files, pass \`startLine\` and \`endLine\` to \`read_file\`.
- "path" must be a non-empty relative path inside the workspace (no ".." traversal).
- For edits, provide ("search" AND "replace"), "edits", ("startLine" + "endLine" + "replace"), or "newContent".
- Ordinary prose and code blocks are never executed as commands or edits.`;
}

export const TEXT_ONLY_PROPOSAL_SCHEMA_DOC = getTextOnlySchemaDoc('agent');

export interface ParsedTextProposalResult {
  found: boolean;
  valid: boolean;
  toolCall?: ToolCall;
  error?: string;
  correctionPrompt?: string;
}

/**
 * Extracts and strictly validates a `freecode-proposal` JSON block from a text-only model response.
 * Malformed JSON, unknown actions, invalid paths, or missing arguments NEVER trigger a write;
 * instead they return a clear recoverable error and correction prompt.
 */
export function parseTextOnlyEditProposal(responseText: string): ParsedTextProposalResult {
  const blockRegex = /```(?:freecode|zcode)-proposal\s*([\s\S]*?)```/gi;
  const matches = Array.from(responseText.matchAll(blockRegex));

  // Also check if model output raw JSON containing "freecode_proposal" (or legacy key) without fence
  let rawJson: string | undefined;
  if (matches.length > 0) {
    rawJson = matches[0][1].trim();
  } else if (responseText.includes('"freecode_proposal"') || responseText.includes('"zcode_proposal"')) {
    const start = responseText.indexOf('{');
    const end = responseText.lastIndexOf('}');
    if (start !== -1 && end > start) {
      rawJson = responseText.slice(start, end + 1).trim();
    } else {
      return {
        found: true,
        valid: false,
        error: 'Malformed freecode_proposal JSON block: missing closing brace.',
        correctionPrompt:
          'Your edit proposal was malformed JSON. No files were modified. Please re-emit a valid ```freecode-proposal JSON block with action="propose_edit", path, and search/replace (or newContent).',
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
      correctionPrompt: `Your edit proposal could not be parsed as JSON (${detail}). No files were modified. Return valid JSON inside a \`\`\`freecode-proposal fence.`,
    };
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (!('freecode_proposal' in parsed) && !('zcode_proposal' in parsed))
  ) {
    return {
      found: true,
      valid: false,
      error: 'Edit proposal JSON must have a top-level "freecode_proposal" object.',
      correctionPrompt:
        'Your edit proposal is missing the top-level "freecode_proposal" key. No files were modified. Please fix the JSON structure.',
    };
  }

  const parsedRecord = parsed as Record<string, unknown>;
  const inner = parsedRecord.freecode_proposal ?? parsedRecord.zcode_proposal;
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
    return {
      found: true,
      valid: false,
      error: '"freecode_proposal" must be a JSON object.',
      correctionPrompt: '"freecode_proposal" must be a JSON object. No files were modified.',
    };
  }

  const obj = inner as Record<string, unknown>;
  if (obj.action !== 'propose_edit' && obj.action !== 'apply_edit' && obj.action !== 'create_file') {
    return {
      found: true,
      valid: false,
      error: `Unsupported or unknown proposal action "${String(obj.action)}". Only "propose_edit", "apply_edit", and "create_file" are permitted in text-only proposal mode.`,
      correctionPrompt: `Action "${String(obj.action)}" is not permitted. Only "propose_edit", "apply_edit", or "create_file" is allowed. No files were modified or commands run.`,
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
      name: obj.action === 'apply_edit' ? 'apply_edit' : 'propose_edit',
      arguments: args,
      rawArguments: JSON.stringify(args),
    },
  };
}

const KNOWN_TOOL_NAMES = new Set([
  'read_architecture',
  'list_files',
  'search_text',
  'read_file',
  'read_diagnostics',
  'inspect_git_changes',
  'read_command_result',
  'propose_edit',
  'apply_edit',
  'apply_multi_edit',
  'create_file',
  'rename_file',
  'delete_file',
  'run_command',
]);

/**
 * Extracts balanced top-level JSON objects `{ ... }` from a string (handling multiple
 * consecutive JSON objects inside one fenced block, e.g. Qwen2.5-Coder output).
 */
function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      } else if (depth < 0) {
        depth = 0;
        start = -1;
      }
    }
  }
  return results;
}

/**
 * Extracts explicit `<tool_call>{"name": "...", "arguments": {...}}</tool_call>` XML blocks
 * OR ` ```json ` fenced tool-call JSON objects whose `"name"` matches a known Free Code tool
 * (emitted by local GGUF / abliterated models like Qwen2.5-Coder when Ollama does not
 * parse them into structured `message.tool_calls`).
 * Strictly requires valid JSON with a known tool `name` and object `arguments`;
 * never executes prose or non-JSON code fences (e.g. bash/sh/js/py).
 */
export function parseInlineXmlToolCalls(responseText: string): {
  calls: ToolCall[];
  errors: Array<{ id: string; name: string; error: string }>;
} {
  const calls: ToolCall[] = [];
  const errors: Array<{ id: string; name: string; error: string }> = [];

  const tryAcceptObject = (raw: string, strictXml: boolean) => {
    const id = `inline_call_${crypto.randomBytes(4).toString('hex')}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (strictXml) {
        errors.push({
          id,
          name: '(malformed)',
          error: `Invalid JSON inside <tool_call>: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (strictXml) {
        errors.push({ id, name: '(invalid)', error: '<tool_call> body must be a JSON object.' });
      }
      return;
    }
    const obj = parsed as Record<string, unknown>;
    // Support both {"name": ..., "arguments": ...} and {"function": {"name": ..., "arguments": ...}}
    const fnObj =
      obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)
        ? (obj.function as Record<string, unknown>)
        : obj;
    const name = typeof fnObj.name === 'string' ? fnObj.name.trim() : '';
    const rawArgs = fnObj.arguments ?? fnObj.parameters ?? fnObj.args;

    if (!name) {
      if (strictXml) {
        errors.push({ id, name: '(missing)', error: '<tool_call> is missing a "name" string.' });
      }
      return;
    }
    // For fenced JSON (non-XML), ONLY accept exact known Free Code tool names with explicit arguments object
    if (!strictXml && (!KNOWN_TOOL_NAMES.has(name) || rawArgs === undefined)) {
      return;
    }

    let argsObj: Record<string, unknown> = {};
    if (typeof rawArgs === 'string') {
      try {
        const parsedArgs = JSON.parse(rawArgs);
        if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
          errors.push({ id, name, error: `Tool arguments for "${name}" must be a JSON object.` });
          return;
        }
        argsObj = parsedArgs as Record<string, unknown>;
      } catch (err) {
        errors.push({
          id,
          name,
          error: `Malformed JSON arguments for "${name}": ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    } else if (rawArgs !== undefined) {
      if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        errors.push({ id, name, error: `Tool arguments for "${name}" must be a JSON object.` });
        return;
      }
      argsObj = rawArgs as Record<string, unknown>;
    }

    calls.push({
      id,
      name,
      arguments: argsObj,
      rawArguments: JSON.stringify(argsObj),
    });
  };

  // Strip <think>...</think> chain-of-thought reasoning emitted by abliterated reasoning models
  // (e.g. Qwen3-abliterated, DeepSeek-R1-abliterated) so reasoning text never triggers spurious tool calls.
  const withoutThinking = responseText.replace(/<think>[\s\S]*?<\/think>/gi, '');

  // 1. Explicit <tool_call>...</tool_call> or <function_call>...</function_call> blocks
  // Also tolerates an unclosed trailing <tool_call>{...} when local GGUF models hit EOS right after `}`
  const xmlRegex = /<(?:tool_call|function_call)>\s*([\s\S]*?)(?:\s*<\/(?:tool_call|function_call)>|$)/gi;
  for (const m of withoutThinking.matchAll(xmlRegex)) {
    const inner = m[1].trim();
    if (!inner) continue;
    const objs = extractBalancedJsonObjects(inner);
    if (objs.length > 0) {
      for (const o of objs) tryAcceptObject(o, true);
    } else {
      tryAcceptObject(inner, true);
    }
  }

  // 2. Fallback: ```json / ```tool_call fenced blocks containing known Free Code tool call JSON objects
  if (calls.length === 0 && errors.length === 0) {
    const jsonFenceRegex = /```(?:json|tool_call)?\s*\r?\n([\s\S]*?)```/gi;
    for (const m of withoutThinking.matchAll(jsonFenceRegex)) {
      const fenceHeader = m[0].slice(0, m[0].indexOf('\n')).trim().toLowerCase();
      // Never parse non-JSON code fences like ```bash, ```sh, ```ts, ```js, ```py
      if (fenceHeader !== '```' && fenceHeader !== '```json' && fenceHeader !== '```tool_call') {
        continue;
      }
      const objs = extractBalancedJsonObjects(m[1]);
      for (const o of objs) {
        tryAcceptObject(o, false);
      }
    }
  }

  // 3. Fallback: bare top-level JSON tool call objects (outside any code fence, no XML tags)
  // matching exact known Free Code tool names. Strip all fenced blocks first so non-JSON fences
  // (e.g. ```bash, ```ts, ```py) can never be extracted as tool calls.
  const hasArgKey = (s: string) =>
    s.includes('"arguments"') || s.includes('"parameters"') || s.includes('"args"');
  if (calls.length === 0 && errors.length === 0 && withoutThinking.includes('"name"') && hasArgKey(withoutThinking)) {
    const unfencedText = withoutThinking.replace(/```[\s\S]*?```/g, '');
    if (unfencedText.includes('"name"') && hasArgKey(unfencedText)) {
      const objs = extractBalancedJsonObjects(unfencedText);
      for (const o of objs) {
        tryAcceptObject(o, false);
      }
    }
  }

  return { calls, errors };
}
