import { StringDecoder } from 'node:string_decoder';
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

const ANTHROPIC_VERSION = '2023-06-01';

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: Array<Record<string, unknown>> | string;
}

function mapMessagesToAnthropic(messages: ChatMessage[]): {
  system?: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const mapped: AnthropicMessage[] = [];

  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }

    if (m.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) {
        blocks.push({ type: 'text', text: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          });
        }
      }
      mapped.push({
        role: 'assistant',
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
      });
      continue;
    }

    if (m.role === 'tool') {
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: m.toolCallId ?? 'unknown',
        content: m.content,
      };
      // Merge consecutive tool_result blocks into one user message (Anthropic API requirement)
      const prev = mapped[mapped.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock);
      } else {
        mapped.push({
          role: 'user',
          content: [toolResultBlock],
        });
      }
      continue;
    }

    // User message
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === 'user') {
      if (Array.isArray(prev.content)) {
        prev.content.push({ type: 'text', text: m.content });
      } else {
        prev.content = `${prev.content}\n\n${m.content}`;
      }
    } else {
      mapped.push({ role: 'user', content: m.content });
    }
  }

  return {
    system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages: mapped,
  };
}

function mapToolsToAnthropic(tools?: ToolDefinition[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

function mapAnthropicStopReason(reason?: string | null): FinishReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'refusal';
    default:
      return 'unknown';
  }
}

export class AnthropicAdapter implements ProviderAdapter {
  public readonly protocol = 'anthropic' as const;
  public readonly displayName = 'Anthropic Messages';

  public resolveChatUrl(baseUrl: string): string {
    return joinEndpointUrl(baseUrl, '/v1/messages');
  }

  public async listModels(request: DiscoveryRequest): Promise<ModelInfo[]> {
    const url = joinEndpointUrl(request.profile.baseUrl, '/v1/models');
    const headers: Record<string, string> = {
      'anthropic-version': ANTHROPIC_VERSION,
      Accept: 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['x-api-key'] = request.credentials.apiKey;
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

    const parsed = JSON.parse(body) as { data?: Array<{ id?: string; display_name?: string }> };
    return (parsed.data ?? [])
      .filter((m) => typeof m.id === 'string' && m.id.length > 0)
      .map((m) => ({
        id: m.id!,
        name: m.display_name ?? m.id!,
        raw: m as Record<string, unknown>,
      }));
  }

  public async *chat(request: ChatRequest): AsyncIterable<StreamEvent> {
    const url = this.resolveChatUrl(request.profile.baseUrl);
    const host = formatDestinationHost(url);
    const meta = { host, modelId: request.profile.modelId, protocol: this.protocol };

    const { system, messages } = mapMessagesToAnthropic(request.messages);
    const requestedMax = request.profile.sampling?.maxTokens ?? request.profile.responseBudgetTokens;
    const maxTokens = requestedMax && requestedMax > 0 ? requestedMax : 8192;

    const payload: Record<string, unknown> = {
      model: request.profile.modelId,
      max_tokens: maxTokens,
      messages,
      stream: request.stream,
    };
    if (system) payload.system = system;
    const tools = mapToolsToAnthropic(request.tools);
    if (tools) payload.tools = tools;
    if (request.profile.sampling?.temperature !== undefined) {
      payload.temperature = request.profile.sampling.temperature;
    }
    if (request.profile.sampling?.topP !== undefined) {
      payload.top_p = request.profile.sampling.topP;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      Accept: request.stream ? 'text/event-stream, application/json' : 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['x-api-key'] = request.credentials.apiKey;
    }

    let response;
    try {
      response = await requestStream({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        timeoutMs: request.profile.requestTimeoutMs ?? (request.profile.kind === 'local' ? 0 : 300_000),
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
      yield* this.parseNonStreaming(body, meta);
      return;
    }

    let buffer = '';
    let currentEvent = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let finishReason: FinishReason = 'stop';
    let rawReason: string | undefined;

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
          if (!line) {
            currentEvent = '';
            continue;
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
          }
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(dataStr) as Record<string, unknown>;
          } catch {
            continue;
          }

          const evType = (typeof data.type === 'string' ? data.type : currentEvent) || '';

          if (evType === 'error') {
            yield {
              type: 'error',
              error: classifyHttpError(400, JSON.stringify(data), meta),
            };
            return;
          }

          if (evType === 'message_start') {
            const msg = data.message as { usage?: { input_tokens?: number } } | undefined;
            if (msg?.usage?.input_tokens !== undefined) {
              inputTokens = msg.usage.input_tokens;
            }
          } else if (evType === 'content_block_start') {
            const index = Number(data.index ?? 0);
            const block = data.content_block as { type?: string; id?: string; name?: string; text?: string } | undefined;
            if (block?.type === 'tool_use' && block.name) {
              yield {
                type: 'tool_call_delta',
                index,
                id: block.id,
                name: block.name,
                argumentsDelta: '',
              };
            } else if (block?.type === 'text' && block.text) {
              yield { type: 'text_delta', text: block.text };
            }
          } else if (evType === 'content_block_delta') {
            const index = Number(data.index ?? 0);
            const delta = data.delta as { type?: string; text?: string; partial_json?: string } | undefined;
            if (delta?.type === 'text_delta' && delta.text) {
              yield { type: 'text_delta', text: delta.text };
            } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
              yield {
                type: 'tool_call_delta',
                index,
                argumentsDelta: delta.partial_json,
              };
            }
          } else if (evType === 'message_delta') {
            const delta = data.delta as { stop_reason?: string | null } | undefined;
            if (delta?.stop_reason) {
              rawReason = delta.stop_reason;
              finishReason = mapAnthropicStopReason(delta.stop_reason);
            }
            const usage = data.usage as { output_tokens?: number } | undefined;
            if (usage?.output_tokens !== undefined) {
              outputTokens = usage.output_tokens;
            }
          } else if (evType === 'message_stop') {
            if (inputTokens !== undefined || outputTokens !== undefined) {
              yield {
                type: 'usage',
                usage: {
                  promptTokens: inputTokens,
                  completionTokens: outputTokens,
                  totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
                  authoritative: true,
                },
              };
            }
            yield { type: 'done', finishReason, rawReason };
            return;
          }
        }
      }

      if (inputTokens !== undefined || outputTokens !== undefined) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: inputTokens,
            completionTokens: outputTokens,
            totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
            authoritative: true,
          },
        };
      }
      yield { type: 'done', finishReason, rawReason };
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

  private *parseNonStreaming(
    body: string,
    meta: { host: string; modelId: string; protocol: 'anthropic' }
  ): Generator<StreamEvent> {
    let parsed: {
      content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      stop_reason?: string | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      yield {
        type: 'error',
        error: {
          code: 'invalid_response',
          message: `Invalid JSON from Anthropic endpoint: ${err instanceof Error ? err.message : String(err)}`,
          host: meta.host,
          modelId: meta.modelId,
          protocol: meta.protocol,
          retryable: false,
        },
      };
      return;
    }

    let toolIdx = 0;
    for (const block of parsed.content ?? []) {
      if (block.type === 'text' && block.text) {
        yield { type: 'text_delta', text: block.text };
      } else if (block.type === 'tool_use' && block.name) {
        const call: ToolCall = {
          id: block.id ?? `anth_call_${++toolIdx}`,
          name: block.name,
          arguments: block.input ?? {},
          rawArguments: JSON.stringify(block.input ?? {}),
        };
        yield { type: 'tool_call_complete', toolCall: call };
      }
    }
    if (parsed.usage) {
      yield {
        type: 'usage',
        usage: {
          promptTokens: parsed.usage.input_tokens,
          completionTokens: parsed.usage.output_tokens,
          totalTokens: (parsed.usage.input_tokens ?? 0) + (parsed.usage.output_tokens ?? 0),
          authoritative: true,
        },
      };
    }
    yield {
      type: 'done',
      finishReason: mapAnthropicStopReason(parsed.stop_reason),
      rawReason: parsed.stop_reason ?? undefined,
    };
  }

  public async testConnection(request: DiscoveryRequest): Promise<ConnectionTestResult> {
    return runStandardConnectionTest(this, request);
  }
}
