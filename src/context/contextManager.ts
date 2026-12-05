import {
  ChatMessage,
  ContextAttachment,
  ContextInspection,
  ProviderProfile,
} from '../types';
import { getEffectiveCapabilities } from '../providers/base';

/**
 * Rough token count estimate (~4 UTF-8 chars per token). Always marked as an estimate
 * unless the provider returns an authoritative prompt token count.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let chars = msg.content.length;
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + (tc.rawArguments?.length ?? JSON.stringify(tc.arguments).length);
    }
  }
  return Math.ceil(chars / 4) + 6;
}

export interface CompactedHistoryResult {
  messages: ChatMessage[];
  summaryText?: string;
  compactedCount: number;
  estimatedTokens: number;
}

/**
 * Prepares conversation history against the configured profile context budget.
 * Free Code imposes no hard global token limit; compaction only engages when a profile has
 * a configured contextWindowTokens and the conversation exceeds ~80% of that window.
 * Preserves:
 * - current user request
 * - approved plan (passed separately in system prompt)
 * - recent tool calls & tool results (kept intact as pairs)
 * Summarizes older turns into an inspectable summary string.
 */
export function compactHistoryForBudget(
  messages: ChatMessage[],
  attachments: ContextAttachment[],
  profile: ProviderProfile,
  existingSummary?: string
): CompactedHistoryResult {
  const caps = getEffectiveCapabilities(profile);
  const windowBudget = profile.contextWindowTokens ?? caps.contextWindow ?? 0;
  const responseReserve = profile.responseBudgetTokens ?? profile.sampling?.maxTokens ?? 2048;

  const attachmentTokens = attachments.reduce((sum, a) => sum + a.estimatedTokens, 0);
  const totalMsgTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

  // If no budget is configured or we fit comfortably inside it, keep everything verbatim
  if (windowBudget <= 0 || totalMsgTokens + attachmentTokens + responseReserve <= Math.floor(windowBudget * 0.85)) {
    return {
      messages: [...messages],
      summaryText: existingSummary,
      compactedCount: 0,
      estimatedTokens: totalMsgTokens + attachmentTokens + estimateTokens(existingSummary ?? ''),
    };
  }

  const targetHistoryTokens = Math.max(1024, Math.floor(windowBudget * 0.75) - attachmentTokens - responseReserve);

  // Always preserve at least the latest user turn and any trailing assistant/tool interactions
  const kept: ChatMessage[] = [];
  let keptTokens = 0;
  let splitIndex = messages.length;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const t = estimateMessageTokens(msg);
    const mustKeep = kept.length < 4 || msg.role === 'tool';
    if (!mustKeep && keptTokens + t > targetHistoryTokens) {
      break;
    }
    kept.unshift(msg);
    keptTokens += t;
    splitIndex = i;
  }

  // Ensure we don't orphan a tool message from its preceding assistant tool-call message
  while (splitIndex > 0 && kept[0]?.role === 'tool') {
    splitIndex--;
    kept.unshift(messages[splitIndex]);
    keptTokens += estimateMessageTokens(messages[splitIndex]);
  }

  const older = messages.slice(0, splitIndex);
  if (older.length === 0) {
    return {
      messages: kept,
      summaryText: existingSummary,
      compactedCount: 0,
      estimatedTokens: keptTokens + attachmentTokens + estimateTokens(existingSummary ?? ''),
    };
  }

  const summaryLines: string[] = [];
  if (existingSummary) {
    summaryLines.push(existingSummary.trim());
  }
  for (const m of older) {
    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    if (m.role === 'user') {
      summaryLines.push(`- User asked: ${snippet}${m.content.length > 180 ? '…' : ''}`);
    } else if (m.role === 'assistant') {
      const toolsStr = m.toolCalls?.length
        ? ` [tools: ${m.toolCalls.map((tc) => tc.name).join(', ')}]`
        : '';
      summaryLines.push(`- Assistant${toolsStr}: ${snippet}${m.content.length > 180 ? '…' : ''}`);
    } else if (m.role === 'tool') {
      summaryLines.push(`- Tool ${m.toolName ?? ''}: ${snippet.slice(0, 120)}${m.content.length > 120 ? '…' : ''}`);
    }
  }

  // Bound inspectable summary size
  let summaryText = summaryLines.join('\n');
  if (summaryText.length > 6000) {
    summaryText = summaryText.slice(summaryText.length - 6000);
  }

  return {
    messages: kept,
    summaryText,
    compactedCount: older.length,
    estimatedTokens: keptTokens + attachmentTokens + estimateTokens(summaryText),
  };
}

export function buildContextInspection(
  messages: ChatMessage[],
  attachments: ContextAttachment[],
  profile: ProviderProfile,
  summaryText?: string
): ContextInspection {
  const caps = getEffectiveCapabilities(profile);
  const budget = profile.contextWindowTokens ?? caps.contextWindow ?? 0;

  const items = attachments.map((att) => ({
    kind: att.kind,
    label: att.label,
    path: att.relativePath,
    range: att.startLine && att.endLine ? `L${att.startLine}-L${att.endLine}` : undefined,
    estimatedTokens: att.estimatedTokens,
  }));

  const historyEstimatedTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const summaryEstimatedTokens = estimateTokens(summaryText ?? '');
  const attachTokens = attachments.reduce((sum, a) => sum + a.estimatedTokens, 0);

  // Use last authoritative prompt token count if provider reported it
  const lastAuthUsage = [...messages]
    .reverse()
    .find((m) => m.usage?.authoritative && m.usage.promptTokens !== undefined)?.usage;

  return {
    items,
    historyMessagesCount: messages.length,
    historyEstimatedTokens,
    summaryText,
    summaryEstimatedTokens,
    totalEstimatedTokens: historyEstimatedTokens + summaryEstimatedTokens + attachTokens,
    authoritativePromptTokens: lastAuthUsage?.promptTokens,
    contextBudgetTokens: budget,
  };
}
