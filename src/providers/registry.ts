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
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'ollama-local',
    label: 'Ollama (Local)',
    description: 'Local Ollama native API on 127.0.0.1:11434 (editable port, e.g. 11435). Works offline.',
    kind: 'local',
    protocol: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModelId: 'qwen2.5-coder:7b',
    requiresApiKey: false,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
  {
    id: 'local-openai-compat',
    label: 'Local OpenAI-Compatible (LM Studio / llama.cpp / vLLM)',
    description: 'Local server speaking OpenAI Chat Completions API. Editable base URL and path.',
    kind: 'local',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModelId: 'local-model',
    requiresApiKey: false,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
  {
    id: 'openai-remote',
    label: 'OpenAI (BYOK)',
    description: 'OpenAI Chat Completions API with your own API key.',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelId: 'gpt-4.1',
    requiresApiKey: true,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
  {
    id: 'anthropic-remote',
    label: 'Anthropic (BYOK)',
    description: 'Native Anthropic Messages API with tool_use blocks and streaming.',
    kind: 'remote',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModelId: 'claude-sonnet-4-20250514',
    requiresApiKey: true,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
  {
    id: 'gemini-remote',
    label: 'Gemini (BYOK)',
    description: 'Native Gemini generateContent / streamGenerateContent API with function calling.',
    kind: 'remote',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModelId: 'gemini-2.5-pro',
    requiresApiKey: true,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
  {
    id: 'custom-endpoint',
    label: 'Custom Endpoint',
    description: 'Any endpoint implementing one of the supported protocols (OpenAI-compatible, Ollama, Anthropic, or Gemini).',
    kind: 'remote',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    defaultModelId: '',
    requiresApiKey: false,
    defaultCapabilities: {
      nativeTools: true,
      streaming: true,
      modelDiscovery: true,
    },
  },
];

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
  overrides: Partial<ProviderProfile> & { id: string; name?: string }
): ProviderProfile {
  const preset = PROVIDER_PRESETS.find((p) => p.id === presetId) ?? PROVIDER_PRESETS[0];
  return {
    id: overrides.id,
    name: overrides.name ?? preset.label,
    kind: overrides.kind ?? preset.kind,
    protocol: overrides.protocol ?? preset.protocol,
    baseUrl: overrides.baseUrl ?? preset.defaultBaseUrl,
    modelId: overrides.modelId ?? preset.defaultModelId,
    hasApiKey: overrides.hasApiKey ?? false,
    sensitiveHeaderNames: overrides.sensitiveHeaderNames ?? [],
    customHeaders: overrides.customHeaders,
    allowLan: overrides.allowLan ?? false,
    capabilities: { ...preset.defaultCapabilities, ...(overrides.capabilities ?? {}) },
    capabilityOverrides: overrides.capabilityOverrides,
    contextWindowTokens: overrides.contextWindowTokens ?? preset.defaultCapabilities.contextWindow,
    responseBudgetTokens: overrides.responseBudgetTokens,
    requestTimeoutMs: overrides.requestTimeoutMs ?? ((overrides.kind ?? preset.kind) === 'local' ? 0 : 300_000),
    sampling: overrides.sampling,
  };
}
