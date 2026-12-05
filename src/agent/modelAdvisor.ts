import { AgentMode, ModelInfo, ProviderProfile } from '../types';
import { getEffectiveCapabilities } from '../providers/base';

export type ModelCapabilityTier = 1 | 2 | 3 | 4;

export interface ModelSwitchOption {
  kind: 'profile' | 'model';
  label: string;
  profileId: string;
  modelId?: string;
  tier: ModelCapabilityTier;
}

export interface ModelRecommendation {
  severity: 'info' | 'warning';
  headline: string;
  reason: string;
  activeModelId: string;
  activeTier: ModelCapabilityTier;
  recommendedTier: ModelCapabilityTier;
  switchOptions: ModelSwitchOption[];
  externalSuggestions: string[];
}

export interface ModelAdvisorInput {
  mode: AgentMode;
  activeProfile: ProviderProfile;
  allProfiles: ProviderProfile[];
  discoveredModels: ModelInfo[];
  promptText: string;
  repoCount: number;
  hasNestedSubRepos?: boolean;
  hasPrd?: boolean;
  estimatedPromptTokens: number;
  struggleSignals?: {
    repeatedCallStopped?: boolean;
    contextOverflow?: boolean;
    failedEditCount?: number;
    nativeToolsUnsupported?: boolean;
  };
}

/**
 * Estimates a model's coding-agent tier (1=tiny <=4B, 2=medium 7-14B, 3=strong 24-70B/mid-API, 4=frontier)
 * purely from model identifier conventions and effective tool-calling capability.
 */
export function estimateModelTier(modelId: string, nativeTools = true): ModelCapabilityTier {
  const id = modelId.toLowerCase();

  // Embedding models are not coding models
  if (id.includes('embedding') || id.includes('embed-')) {
    return 1;
  }

  // Frontier coding models
  if (
    /claude-(3\.7|4|opus|sonnet)/.test(id) ||
    /gpt-5|gpt-4\.1(?!-nano|-mini)|codex|^o[34](-|$)|\/o[34](-|$)/.test(id) ||
    /gemini-(2\.5|3)[.-]pro/.test(id) ||
    /qwen3-coder-480b|qwen\/qwen3-coder(?!.*(3b|4b|7b|8b))|deepseek-r1|deepseek-v3(\.2)?|grok-[34]/.test(id)
  ) {
    return nativeTools ? 4 : 3;
  }

  // Explicit parameter-size extraction (e.g. :3b, -7b, 14b, 32b, 70b, 480b)
  const sizeMatch = id.match(/(?:^|[:/_\-\s])(\d+(?:\.\d+)?)b(?=$|[:/_\-\s])/);
  if (sizeMatch) {
    const billions = Number(sizeMatch[1]);
    if (billions <= 4.5) return 1;
    if (billions <= 16) return nativeTools ? 2 : 1;
    if (billions <= 90) return nativeTools ? 3 : 2;
    return nativeTools ? 4 : 3;
  }

  // Strong hosted coding models without explicit param count
  if (
    /codestral|deepseek-chat|deepseek-coder|gpt-4o|gpt-4\.1-mini|gemini-2\.5-flash|mistral-large|llama-3\.3|qwen2\.5-coder/.test(
      id
    )
  ) {
    return nativeTools ? 3 : 2;
  }

  // Small/nano hosted variants
  if (/nano|haiku|flash-lite|small|tiny|mini/.test(id)) {
    return 2;
  }

  // Unknown custom remote model -> assume tier 3 if native tools enabled, local unknown -> tier 2
  return nativeTools ? 2 : 1;
}

const COMPLEX_TASK_PATTERN =
  /\b(multi[- ]?repo|both repos|all repos|frontend and backend|full[- ]?stack|refactor|architect|migrate|migration|implement prd|entire codebase|across repos|multiple files)\b/i;

export function evaluateModelRecommendation(input: ModelAdvisorInput): ModelRecommendation | undefined {
  const caps = getEffectiveCapabilities(input.activeProfile);
  const nativeTools = caps.nativeTools && !input.struggleSignals?.nativeToolsUnsupported;
  const activeTier = estimateModelTier(input.activeProfile.modelId, nativeTools);

  const isMultiRepo = input.repoCount >= 2 || Boolean(input.hasNestedSubRepos);
  const isComplexPrompt = COMPLEX_TASK_PATTERN.test(input.promptText);
  const isLargeContext = input.estimatedPromptTokens >= 6000 || Boolean(input.hasPrd);
  const struggles = input.struggleSignals ?? {};
  const hadStruggle =
    Boolean(struggles.repeatedCallStopped) ||
    Boolean(struggles.contextOverflow) ||
    (struggles.failedEditCount ?? 0) >= 2 ||
    (Boolean(struggles.nativeToolsUnsupported) && input.mode === 'agent');

  let requiredTier: ModelCapabilityTier = 1;
  const reasons: string[] = [];

  if (input.mode === 'agent' && (isMultiRepo || isComplexPrompt || isLargeContext)) {
    requiredTier = 3;
    if (isMultiRepo) reasons.push('editing across multiple repositories');
    if (input.hasPrd) reasons.push('implementing a PRD specification');
    else if (isLargeContext) reasons.push(`large prompt context (~${input.estimatedPromptTokens} tokens)`);
    if (isComplexPrompt) reasons.push('complex multi-file refactoring');
  } else if (input.mode === 'agent') {
    requiredTier = 2;
    reasons.push('autonomous multi-step code editing');
  } else if (input.mode === 'plan' && (isMultiRepo || input.hasPrd)) {
    requiredTier = 2;
    reasons.push('multi-repo architecture planning');
  }

  if (struggles.repeatedCallStopped) {
    requiredTier = Math.max(requiredTier, Math.min(4, activeTier + 1) as ModelCapabilityTier) as ModelCapabilityTier;
    reasons.push('the current model repeated identical tool calls');
  }
  if (struggles.contextOverflow) {
    requiredTier = Math.max(requiredTier, Math.min(4, activeTier + 1) as ModelCapabilityTier) as ModelCapabilityTier;
    reasons.push('the prompt exceeded this model’s context window');
  }
  if ((struggles.failedEditCount ?? 0) >= 2) {
    requiredTier = Math.max(requiredTier, Math.min(4, activeTier + 1) as ModelCapabilityTier) as ModelCapabilityTier;
    reasons.push(`${struggles.failedEditCount} edit attempts failed to match target code`);
  }
  if (struggles.nativeToolsUnsupported && input.mode === 'agent') {
    requiredTier = Math.max(requiredTier, 3) as ModelCapabilityTier;
    reasons.push('this endpoint does not support native tool calling');
  }

  if (activeTier >= requiredTier && !hadStruggle) {
    return undefined;
  }

  // Collect real 1-click upgrade options from user's saved profiles and discovered models
  const switchOptions: ModelSwitchOption[] = [];
  const seenKeys = new Set<string>();

  for (const p of input.allProfiles) {
    if (p.id === input.activeProfile.id) continue;
    const pCaps = getEffectiveCapabilities(p);
    const tier = estimateModelTier(p.modelId, pCaps.nativeTools);
    if (tier > activeTier) {
      const key = `p:${p.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        switchOptions.push({
          kind: 'profile',
          label: `${p.name} (${p.modelId})`,
          profileId: p.id,
          tier,
        });
      }
    }
  }

  for (const m of input.discoveredModels) {
    if (m.id === input.activeProfile.modelId) continue;
    if (m.id.toLowerCase().includes('embedding') || m.id.toLowerCase().includes(':cloud')) continue;
    const tier = estimateModelTier(m.id, true);
    if (tier > activeTier) {
      const key = `m:${m.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        switchOptions.push({
          kind: 'model',
          label: m.id,
          profileId: input.activeProfile.id,
          modelId: m.id,
          tier,
        });
      }
    }
  }

  switchOptions.sort((a, b) => b.tier - a.tier || a.label.localeCompare(b.label));

  const externalSuggestions =
    requiredTier >= 3
      ? [
          'OpenRouter: qwen/qwen3-coder or anthropic/claude-sonnet-4',
          'Direct API: claude-sonnet-4-20250514, gpt-4.1, or deepseek-chat',
          'Local (16GB+ RAM): qwen2.5-coder:14b or qwen3:14b',
        ]
      : [
          'Local (Ollama): qwen2.5-coder:7b or qwen3:8b',
          'OpenRouter / API: qwen/qwen3-coder, deepseek-chat, or claude-sonnet-4',
        ];

  const reasonList = reasons.length > 0 ? reasons.join(', ') : 'this coding task';
  return {
    severity: hadStruggle || activeTier === 1 ? 'warning' : 'info',
    headline: hadStruggle
      ? 'Switch to a stronger model for reliable results'
      : 'Better model recommended for this task',
    reason: `Active model "${input.activeProfile.modelId}" (tier ${activeTier}/4) may struggle with ${reasonList}. Switch to a stronger coding model for smoother, more accurate edits.`,
    activeModelId: input.activeProfile.modelId,
    activeTier,
    recommendedTier: requiredTier,
    switchOptions: switchOptions.slice(0, 3),
    externalSuggestions,
  };
}
