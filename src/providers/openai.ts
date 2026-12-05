import { StringDecoder } from 'node:string_decoder';
import { URL } from 'node:url';
import {
  ChatMessage,
  ConnectionTestResult,
  FinishReason,
  ModelInfo,
  StreamEvent,
  ToolCall,
  ToolDefinition,
} from '../types';
import {
  formatDestinationHost,
  joinEndpointUrl,
  readFullBody,
  requestStream,
} from '../security/transport';
import {
  ChatRequest,
  classifyHttpError,
  DiscoveryRequest,
  normalizeThrownError,
  ProviderAdapter,
  runStandardConnectionTest,
} from './base';

/**
 * Resolves an OpenAI-compatible endpoint URL cleanly while preventing accidental duplicate
 * segments such as `/v1/v1/chat/completions`.
 */
export function resolveOpenAICompatibleUrl(baseUrl: string, resource: 'chat/completions' | 'models'): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  // Collapse accidental repeated version segments like /v1/v1 -> /v1
  const rawSegments = parsed.pathname.split('/').filter(Boolean);
  const deduped: string[] = [];
  for (const seg of rawSegments) {
    if (deduped.length > 0 && deduped[deduped.length - 1].toLowerCase() === seg.toLowerCase() && /^v\d+$/i.test(seg)) {
      continue;
    }
    deduped.push(seg);
  }
  parsed.pathname = deduped.length > 0 ? '/' + deduped.join('/') : '/';

  if (deduped.length === 0) {
    return joinEndpointUrl(parsed.toString(), `/v1/${resource}`);
  }
  return joinEndpointUrl(parsed.toString(), `/${resource}`);
}

function mapMessagesToOpenAI(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {}),
          },
        })),
      };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? 'unknown',
        content: m.content,
      };
    }
    return {
      role: m.role,
      content: m.content,
    };
  });
}

function mapToolsToOpenAI(tools?: ToolDefinition[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function mapOpenAIFinishReason(reason?: string | null): FinishReason {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  public readonly protocol = 'openai-compatible' as const;
  public readonly displayName = 'OpenAI-Compatible Chat Completions';

  public resolveChatUrl(baseUrl: string): string {
    return resolveOpenAICompatibleUrl(baseUrl, 'chat/completions');
  }

  public async listModels(request: DiscoveryRequest): Promise<ModelInfo[]> {
    const url = resolveOpenAICompatibleUrl(request.profile.baseUrl, 'models');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers['Authorization'] = `Bearer ${request.credentials.apiKey}`;
    }

    const res = await requestStream({
      url,
      method: 'GET',
      headers,
      timeoutMs:
        request.profile.requestTimeoutMs && request.profile.requestTimeoutMs > 0
          ? Math.min(request.profile.requestTimeoutMs, 30_000)
          : 30_000,
      signal: request.signal,
      policy: request.policy,
      profileAllowLan: request.profile.allowLan,
    });

    const body = await readFullBody(res.stream);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const err = classifyHttpError(res.statusCode, body, {
        host: res.host,
        modelId: request.profile.modelId,
        protocol: this.protocol,
      });
      throw new Error(err.message);
    }

    let parsed: { data?: Array<{ id?: string; context_length?: number; max_model_len?: number }> };
    try {
      parsed = JSON.parse(body) as { data?: Array<{ id?: string; context_length?: number; max_model_len?: number }> };
    } catch {
      throw new Error(`Endpoint ${res.host} returned non-JSON from /models.`);
    }
    const list = Array.isArray(parsed.data) ? parsed.data : [];
    return list
      .filter((m) => typeof m.id === 'string' && m.id.length > 0)
      .map((m) => ({
        id: m.id!,
        name: m.id!,
        contextWindow: m.context_length ?? m.max_model_len,
        raw: m as Record<string, unknown>,
      }));
  }

  public async *chat(request: ChatRequest): AsyncIterable<StreamEvent> {
    const url = this.resolveChatUrl(request.profile.baseUrl);
    const host = formatDestinationHost(url);
    const meta = { host, modelId: request.profile.modelId, protocol: this.protocol };

    const payload: Record<string, unknown> = {
      model: request.profile.modelId,
      messages: mapMessagesToOpenAI(request.messages),
      stream: request.stream,
    };
    if (host.toLowerCase().includes('venice.ai')) {
      // Prevent Venice AI from injecting a default system prompt that interferes with coding tool calls
      payload.venice_parameters = { include_venice_system_prompt: false };
    }
    const tools = mapToolsToOpenAI(request.tools);
    if (tools) {
      payload.tools = tools;
    }
    if (request.profile.sampling?.temperature !== undefined) {
      payload.temperature = request.profile.sampling.temperature;
    }
    if (request.profile.sampling?.topP !== undefined) {
      payload.top_p = request.profile.sampling.topP;
    }
    const maxTokens = request.profile.sampling?.maxTokens ?? request.profile.responseBudgetTokens;
    if (maxTokens !== undefined && maxTokens > 0) {
      payload.max_tokens = maxTokens;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: request.stream ? 'text/event-stream, application/json' : 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers['Authorization'] = `Bearer ${request.credentials.apiKey}`;
    }

    let response;
    try {
      response = await requestStream({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        timeoutMs: request.profile.requestTimeoutMs ?? 0,
        signal: request.signal,
        policy: request.policy,
        profileAllowLan: request.profile.allowLan,
      });
    } catch (err) {
      yield { type: 'error', error: normalizeThrownError(err, meta) };
      return;
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const body = await readFullBody(response.stream);
      yield { type: 'error', error: classifyHttpError(response.statusCode, body, meta) };
      return;
    }

    const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
    if (!request.stream || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
      const body = await readFullBody(response.stream);
      yield* this.parseNonStreamingResponse(body, meta);
      return;
    }

    // SSE streaming parser
    let buffer = '';
    let lastFinishReason: FinishReason = 'stop';
    let lastRawReason: string | undefined;
    let sawRefusal = false;

    const decoder = new StringDecoder('utf8');
    try {
      for await (const rawChunk of response.stream) {
        if (request.signal?.aborted) {
          response.stream.destroy();
          yield {
            type: 'error',
            error: {
              code: 'cancelled',
              message: 'Generation stopped by user.',
              host,
              modelId: request.profile.modelId,
              protocol: this.protocol,
              retryable: false,
            },
          };
          return;
        }
        buffer += Buffer.isBuffer(rawChunk) ? decoder.write(rawChunk) : String(rawChunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            yield {
              type: 'done',
              finishReason: sawRefusal ? 'refusal' : lastFinishReason,
              rawReason: lastRawReason,
            };
            return;
          }

          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (parsed.error) {
            yield {
              type: 'error',
              error: classifyHttpError(400, JSON.stringify({ error: parsed.error }), meta),
            };
            return;
          }

          const usageObj = parsed.usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
          if (usageObj) {
            yield {
              type: 'usage',
              usage: {
                promptTokens: usageObj.prompt_tokens,
                completionTokens: usageObj.completion_tokens,
                totalTokens: usageObj.total_tokens,
                authoritative: true,
              },
            };
          }

          const choices = parsed.choices as Array<{
            delta?: {
              content?: string | null;
              refusal?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }> | undefined;

          const choice = choices?.[0];
          if (!choice) continue;

          if (choice.delta?.content) {
            yield { type: 'text_delta', text: choice.delta.content };
          }
          if (choice.delta?.refusal) {
            sawRefusal = true;
            yield { type: 'text_delta', text: choice.delta.refusal };
          }
          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              yield {
                type: 'tool_call_delta',
                index: tc.index ?? 0,
                id: tc.id,
                name: tc.function?.name,
                argumentsDelta: tc.function?.arguments,
              };
            }
          }
          if (choice.finish_reason) {
            lastRawReason = choice.finish_reason;
            lastFinishReason = mapOpenAIFinishReason(choice.finish_reason);
          }
        }
      }

      yield {
        type: 'done',
        finishReason: sawRefusal ? 'refusal' : lastFinishReason,
        rawReason: lastRawReason,
      };
    } catch (err) {
      if (request.signal?.aborted) {
        yield {
          type: 'error',
          error: {
            code: 'cancelled',
            message: 'Generation stopped by user.',
            host,
            modelId: request.profile.modelId,
            protocol: this.protocol,
            retryable: false,
          },
        };
      } else {
        yield { type: 'error', error: normalizeThrownError(err, meta) };
      }
    }
  }

  private *parseNonStreamingResponse(
    body: string,
    meta: { host: string; modelId: string; protocol: 'openai-compatible' }
  ): Generator<StreamEvent> {
    let parsed: {
      choices?: Array<{
        message?: {
          content?: string | null;
          refusal?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      yield {
        type: 'error',
        error: {
          code: 'invalid_response',
          message: `Invalid JSON response from ${meta.host}: ${err instanceof Error ? err.message : String(err)}`,
          host: meta.host,
          modelId: meta.modelId,
          protocol: meta.protocol,
          retryable: false,
        },
      };
      return;
    }

    const choice = parsed.choices?.[0];
    if (choice?.message?.content) {
      yield { type: 'text_delta', text: choice.message.content };
    }
    if (choice?.message?.refusal) {
      yield { type: 'text_delta', text: choice.message.refusal };
    }
    if (choice?.message?.tool_calls) {
      let i = 0;
      for (const tc of choice.message.tool_calls) {
        if (!tc.function?.name) continue;
        const raw = tc.function.arguments ?? '{}';
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // Emit as delta so orchestrator reports validation error instead of silently executing empty args
          yield {
            type: 'tool_call_delta',
            index: i++,
            id: tc.id ?? `oa_call_${i}`,
            name: tc.function.name,
            argumentsDelta: raw,
          };
          continue;
        }
        const call: ToolCall = {
          id: tc.id ?? `oa_call_${++i}`,
          name: tc.function.name,
          arguments: args,
          rawArguments: raw,
        };
        yield { type: 'tool_call_complete', toolCall: call };
      }
    }
    if (parsed.usage) {
      yield {
        type: 'usage',
        usage: {
          promptTokens: parsed.usage.prompt_tokens,
          completionTokens: parsed.usage.completion_tokens,
          totalTokens: parsed.usage.total_tokens,
          authoritative: true,
        },
      };
    }
    yield {
      type: 'done',
      finishReason: choice?.message?.refusal
        ? 'refusal'
        : mapOpenAIFinishReason(choice?.finish_reason),
      rawReason: choice?.finish_reason ?? undefined,
    };
  }

  public async testConnection(request: DiscoveryRequest): Promise<ConnectionTestResult> {
    return runStandardConnectionTest(this, request);
  }
}
