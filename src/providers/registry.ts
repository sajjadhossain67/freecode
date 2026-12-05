import { ProtocolFamily, ProviderCapabilities, ProviderProfile } from '../types';
import { ProviderAdapter } from './base';
import { OllamaAdapter } from './ollama';
import { OpenAICompatibleAdapter } from './openai';
import { AnthropicAdapter } from './anthropic';
import { GeminiAdapter } from './gemini';

export interface ProviderPreset {
  id: string;
  label: string;
  description: string;
  kind: 'local' | 'remote';
  protocol: ProtocolFamily;
  defaultBaseUrl: string;
  defaultModelId: string;
  requiresApiKey: boolean;
  defaultCapabilities: ProviderCapabilities;
  defaultHeaders?: Record<string, string>;
}

export type WorkflowPresetId = 'balanced' | 'fast-local' | 'deep-multirepo' | 'strict-review';

export interface WorkflowPreset {
  id: WorkflowPresetId;
  label: string;
  description: string;
  maxAgentSteps: number;
  autoApproveReadOnly: boolean;
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
}

export const WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    id: 'balanced',
    label: 'Balanced (Default)',
    description: 'Auto-read workspace files, confirm diffs & commands before executing, unlimited timeouts.',
    maxAgentSteps: 50,
    autoApproveReadOnly: true,
    autoApproveEdits: false,
    autoApproveCommands: false,
  },
  {
    id: 'fast-local',
    label: 'Fast Local / Small Model',
    description: 'Tuned for local Ollama/LM Studio models with unlimited timeouts and smooth auto-edit flow.',
    maxAgentSteps: 40,
    autoApproveReadOnly: true,
    autoApproveEdits: true,
    autoApproveCommands: false,
  },
  {
    id: 'deep-multirepo',
    label: 'Deep Multi-Repo Refactor',
    description: 'Unlimited agent steps & smooth cross-repo edits for large PRD & full-stack refactors.',
    maxAgentSteps: 0,
    autoApproveReadOnly: true,
    autoApproveEdits: false,
    autoApproveCommands: false,
  },
  {
    id: 'strict-review',
    label: 'Strict Safe Review',
    description: 'Confirms every write and command explicitly; ideal for production code audits.',
    maxAgentSteps: 30,
    autoApproveReadOnly: true,
    autoApproveEdits: false,
    autoApproveCommands: false,
  },
];

export const PROVIDER_PRESETS: ProviderPreset[] = [
  // Local inference presets
  {
    id: 'ollama-local',
    label: 'Ollama (Local)',
    description: 'Local Ollama native API on 127.0.0.1:11434 (editable port, e.g. 11435). Works completely offline.',
    kind: 'local',
    protocol: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModelId: 'qwen2.5-coder:7b',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'ollama-uncensored-local',
    label: 'Ollama (Uncensored / Abliterated Local)',
    description: 'Run abliterated / uncensored coding models locally on Ollama with zero client filters or timeouts.',
    kind: 'local',
    protocol: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModelId: 'huihui_ai/qwen2.5-coder-abliterate:7b',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'lm-studio-local',
    label: 'LM Studio (Local)',
    description: 'Local LM Studio OpenAI-compatible server on 127.0.0.1:1234/v1.',
    kind: 'local',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModelId: 'local-model',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'llamacpp-local',
    label: 'llama.cpp Server (Local)',
    description: 'Local llama-server GGUF runner on 127.0.0.1:8080/v1.',
    kind: 'local',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    defaultModelId: 'local-gguf',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'vllm-local',
    label: 'vLLM / SGLang (Local or LAN)',
    description: 'High-throughput local or LAN OpenAI-compatible server on 127.0.0.1:8000/v1.',
    kind: 'local',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultModelId: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },

  // Third-party & frontier API-key presets
  {
    id: 'openrouter-remote',
    label: 'OpenRouter (All Models & Uncensored)',
    description: 'Access Claude, GPT, Qwen3-Coder, DeepSeek, Dolphin/Venice, and 300+ models with one API key.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModelId: 'qwen/qwen3-coder',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
    defaultHeaders: {
      'HTTP-Referer': 'https://github.com/sajjadhossain67/freecode',
      'X-Title': 'Free Code',
    },
  },
  {
    id: 'openrouter-uncensored',
    label: 'OpenRouter (Uncensored — Dolphin / Venice)',
    description: 'Pre-tuned for uncensored OpenRouter models like dolphin-mistral-24b-venice-edition (uses direct text-tool mode with zero 404 overhead).',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModelId: 'cognitivecomputations/dolphin-mistral-24b-venice-edition',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: false, streaming: true, modelDiscovery: true },
    defaultHeaders: {
      'HTTP-Referer': 'https://github.com/sajjadhossain67/freecode',
      'X-Title': 'Free Code',
    },
  },
  {
    id: 'venice-remote',
    label: 'Venice AI (Private / Uncensored)',
    description: 'Private, uncensored inference API supporting Qwen3-Coder-480B, Llama, and DeepSeek.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.venice.ai/api/v1',
    defaultModelId: 'qwen3-coder-480b-a35b-instruct-turbo',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'openai-remote',
    label: 'OpenAI (GPT / Codex)',
    description: 'OpenAI Chat Completions API with your own API key.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelId: 'gpt-4.1',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'anthropic-remote',
    label: 'Anthropic (Claude)',
    description: 'Native Anthropic Messages API with tool_use blocks and streaming.',
    kind: 'remote',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModelId: 'claude-sonnet-4-20250514',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'gemini-remote',
    label: 'Google Gemini (Native)',
    description: 'Native Gemini generateContent / streamGenerateContent API with function calling.',
    kind: 'remote',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModelId: 'gemini-2.5-pro',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'deepseek-remote',
    label: 'DeepSeek API',
    description: 'DeepSeek V3 / Reasoner OpenAI-compatible API.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'groq-remote',
    label: 'Groq (Ultra-Fast)',
    description: 'Low-latency OpenAI-compatible inference for Llama, Qwen, and DeepSeek.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModelId: 'llama-3.3-70b-versatile',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'together-remote',
    label: 'Together AI',
    description: 'Hosted open-weight coding models (Qwen, DeepSeek, Llama) via OpenAI-compatible API.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    defaultModelId: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'fireworks-remote',
    label: 'Fireworks AI',
    description: 'Fast hosted open-weight models via OpenAI-compatible API.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    defaultModelId: 'accounts/fireworks/models/deepseek-v3',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'mistral-remote',
    label: 'Mistral AI (Codestral / Large)',
    description: 'Mistral API supporting Codestral and Mistral Large.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    defaultModelId: 'codestral-latest',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'xai-remote',
    label: 'xAI (Grok)',
    description: 'xAI Grok OpenAI-compatible API.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.x.ai/v1',
    defaultModelId: 'grok-3',
    requiresApiKey: true,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
  {
    id: 'custom-endpoint',
    label: 'Custom Endpoint (Any Compatible API)',
    description: 'Any local or third-party endpoint speaking OpenAI-compatible, Ollama, Anthropic, or Gemini.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    defaultModelId: '',
    requiresApiKey: false,
    defaultCapabilities: { nativeTools: true, streaming: true, modelDiscovery: true },
  },
];

/**
 * Merges built-in presets with user-defined presets from VS Code settings (`freeCode.customPresets`).
 */
export function getAllProviderPresets(customRaw?: unknown[]): ProviderPreset[] {
  if (!Array.isArray(customRaw) || customRaw.length === 0) {
    return PROVIDER_PRESETS;
  }
  const extra: ProviderPreset[] = [];
  for (let i = 0; i < customRaw.length; i++) {
    const item = customRaw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const protocol = obj.protocol;
    if (
      protocol !== 'ollama' &&
      protocol !== 'openai-compatible' &&
      protocol !== 'anthropic' &&
      protocol !== 'gemini'
    ) {
      continue;
    }
    const baseUrl = typeof obj.defaultBaseUrl === 'string' ? obj.defaultBaseUrl.trim() : '';
    const label = typeof obj.label === 'string' ? obj.label.trim() : '';
    if (!baseUrl || !label) continue;
    extra.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `custom-cfg-${i + 1}`,
      label: `${label} (Config)`,
      description: typeof obj.description === 'string' ? obj.description : 'Custom preset from VS Code settings.',
      kind: obj.kind === 'local' ? 'local' : 'remote',
      protocol,
      defaultBaseUrl: baseUrl,
      defaultModelId: typeof obj.defaultModelId === 'string' ? obj.defaultModelId.trim() : '',
      requiresApiKey: Boolean(obj.requiresApiKey),
      defaultCapabilities: {
        nativeTools: true,
        streaming: true,
        modelDiscovery: true,
      },
    });
  }
  return [...extra, ...PROVIDER_PRESETS];
}

const ADAPTERS: Record<ProtocolFamily, ProviderAdapter> = {
  ollama: new OllamaAdapter(),
  'openai-compatible': new OpenAICompatibleAdapter(),
  anthropic: new AnthropicAdapter(),
  gemini: new GeminiAdapter(),
};

export function getProviderAdapter(protocol: ProtocolFamily): ProviderAdapter {
  const adapter = ADAPTERS[protocol];
  if (!adapter) {
    throw new Error(`Unsupported provider protocol: ${protocol}`);
  }
  return adapter;
}

export function createProfileFromPreset(
  presetId: string,
  overrides: Partial<ProviderProfile> & { id: string; name?: string },
  allPresets: ProviderPreset[] = PROVIDER_PRESETS
): ProviderProfile {
  const preset = allPresets.find((p) => p.id === presetId) ?? PROVIDER_PRESETS[0];
  return {
    id: overrides.id,
    name: overrides.name ?? preset.label,
    kind: overrides.kind ?? preset.kind,
    protocol: overrides.protocol ?? preset.protocol,
    baseUrl: overrides.baseUrl ?? preset.defaultBaseUrl,
    modelId: overrides.modelId ?? preset.defaultModelId,
    hasApiKey: overrides.hasApiKey ?? false,
    sensitiveHeaderNames: overrides.sensitiveHeaderNames ?? [],
    customHeaders: overrides.customHeaders ?? preset.defaultHeaders,
    allowLan: overrides.allowLan ?? false,
    capabilities: { ...preset.defaultCapabilities, ...(overrides.capabilities ?? {}) },
    capabilityOverrides: overrides.capabilityOverrides,
    contextWindowTokens: overrides.contextWindowTokens ?? preset.defaultCapabilities.contextWindow,
    responseBudgetTokens: overrides.responseBudgetTokens,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 0,
    sampling: overrides.sampling,
  };
}
