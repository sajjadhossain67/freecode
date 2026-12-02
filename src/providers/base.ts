import {
  ChatMessage,
  ConnectionTestResult,
  ModelInfo,
  ProtocolFamily,
  ProviderCapabilities,
  ProviderErrorCode,
  ProviderProfile,
  ResolvedCredentials,
  SerializedProviderError,
  StreamEvent,
  ToolDefinition,
  TransportPolicy,
} from '../types';
import { formatDestinationHost, TransportError } from '../security/transport';

export interface ChatRequest {
  profile: ProviderProfile;
  credentials: ResolvedCredentials;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  stream: boolean;
  policy: TransportPolicy;
  signal?: AbortSignal;
}

export interface DiscoveryRequest {
  profile: ProviderProfile;
  credentials: ResolvedCredentials;
  policy: TransportPolicy;
  signal?: AbortSignal;
}

export interface ProviderAdapter {
  readonly protocol: ProtocolFamily;
  readonly displayName: string;

  /**
   * Streams normalized events (text deltas, tool-call deltas, usage, done, error).
   */
  chat(request: ChatRequest): AsyncIterable<StreamEvent>;

  /**
   * Lists available models when supported by the server. Returns empty array or throws unsupported_capability.
   */
  listModels(request: DiscoveryRequest): Promise<ModelInfo[]>;

  /**
   * Resolves effective endpoint URL for chat requests (used for connection test reporting and diagnostics).
   */
  resolveChatUrl(baseUrl: string, modelId: string, stream: boolean): string;

  /**
   * Performs a small generation test without sending any repository content.
   */
  testConnection(request: DiscoveryRequest): Promise<ConnectionTestResult>;
}

export function getEffectiveCapabilities(profile: ProviderProfile): ProviderCapabilities {
  return {
    ...profile.capabilities,
    ...(profile.capabilityOverrides ?? {}),
  };
}

export function classifyHttpError(
  statusCode: number,
  bodyText: string,
  meta: { host: string; modelId: string; protocol: ProtocolFamily }
): SerializedProviderError {
  const lower = bodyText.toLowerCase();
  let code: ProviderErrorCode = 'unknown';
  let retryable = false;

  if (statusCode === 401 || statusCode === 403 || lower.includes('invalid api key') || lower.includes('unauthorized') || lower.includes('authentication')) {
    code = 'auth_failed';
  } else if (
    lower.includes('does not support tools') ||
    lower.includes('support tool use') ||
    lower.includes('supports tool use') ||
    lower.includes('tool use is not supported') ||
    lower.includes('tools are not supported') ||
    lower.includes('tool calling is not') ||
    lower.includes('function calling is not') ||
    lower.includes('does not support function')
  ) {
    code = 'unsupported_capability';
  } else if (
    statusCode === 404 ||
    lower.includes('model not found') ||
    lower.includes('not_found') ||
    (lower.includes('model') && lower.includes('does not exist')) ||
    (lower.includes('model') && lower.includes('not found'))
  ) {
    code = 'model_not_found';
  } else if (statusCode === 429 || lower.includes('rate limit') || lower.includes('too many requests')) {
    code = 'rate_limited';
    retryable = true;
  } else if (
    lower.includes('context length') ||
    lower.includes('maximum context') ||
    lower.includes('prompt is too long') ||
    lower.includes('token limit') ||
    lower.includes('too many tokens') ||
    lower.includes('exceeds the maximum')
  ) {
    code = 'context_overflow';
  } else if (statusCode >= 500) {
    code = 'unknown';
    retryable = true;
  }

  let extractedMessage = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.error === 'string') {
      extractedMessage = parsed.error;
    } else if (parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      if (typeof errObj.message === 'string') {
        extractedMessage = errObj.message;
      }
    } else if (typeof parsed.message === 'string') {
      extractedMessage = parsed.message;
    }
  } catch {
    // plain text error body
  }

  if (extractedMessage.length > 600) {
    extractedMessage = extractedMessage.slice(0, 600) + '…';
  }

  return {
    code,
    message: extractedMessage || `HTTP ${statusCode} from ${meta.host}`,
    statusCode,
    host: meta.host,
    modelId: meta.modelId,
    protocol: meta.protocol,
    retryable,
  };
}

export function normalizeThrownError(
  err: unknown,
  meta: { host: string; modelId: string; protocol: ProtocolFamily }
): SerializedProviderError {
  if (err instanceof TransportError) {
    return {
      code: err.code,
      message: err.message,
      statusCode: err.statusCode,
      host: err.host ?? meta.host,
      modelId: meta.modelId,
      protocol: meta.protocol,
      retryable: err.retryable,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: 'unknown',
    message,
    host: meta.host,
    modelId: meta.modelId,
    protocol: meta.protocol,
    retryable: false,
  };
}

export async function runStandardConnectionTest(
  adapter: ProviderAdapter,
  request: DiscoveryRequest
): Promise<ConnectionTestResult> {
  const started = Date.now();
  const endpointUrl = adapter.resolveChatUrl(
    request.profile.baseUrl,
    request.profile.modelId,
    false
  );
  const host = formatDestinationHost(endpointUrl);

  let discoveredModels: ModelInfo[] | undefined;
  try {
    discoveredModels = await adapter.listModels(request);
  } catch (err) {
    // If local-only blocked discovery, fail immediately so we never attempt generation either
    if (err instanceof TransportError && err.code === 'local_only_blocked') {
      return {
        ok: false,
        host,
        modelId: request.profile.modelId,
        protocol: adapter.protocol,
        endpointUrl,
        latencyMs: Date.now() - started,
        error: normalizeThrownError(err, {
          host,
          modelId: request.profile.modelId,
          protocol: adapter.protocol,
        }),
      };
    }
    // Otherwise model discovery is optional (servers may omit /models)
  }

  let sampleReply = '';
  let error: SerializedProviderError | undefined;

  const testMessages: ChatMessage[] = [
    {
      id: 'connection-test',
      role: 'user',
      content: 'Reply with OK.',
      timestamp: Date.now(),
    },
  ];

  const caps = getEffectiveCapabilities(request.profile);
  const testProfile: ProviderProfile = {
    ...request.profile,
    sampling: {
      ...request.profile.sampling,
      maxTokens: 16,
      temperature: 0,
    },
  };

  try {
    for await (const ev of adapter.chat({
      profile: testProfile,
      credentials: request.credentials,
      messages: testMessages,
      stream: caps.streaming,
      policy: request.policy,
      signal: request.signal,
    })) {
      if (ev.type === 'text_delta') {
        sampleReply += ev.text;
      } else if (ev.type === 'error') {
        error = ev.error;
      }
    }
  } catch (err) {
    error = normalizeThrownError(err, {
      host,
      modelId: request.profile.modelId,
      protocol: adapter.protocol,
    });
  }

  return {
    ok: !error,
    host,
    modelId: request.profile.modelId,
    protocol: adapter.protocol,
    endpointUrl,
    latencyMs: Date.now() - started,
    sampleReply: sampleReply.trim().slice(0, 200) || undefined,
    error,
    discoveredModels,
  };
}
