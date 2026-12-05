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

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_name?: string;
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown>;
    };
  }>;
}

interface OllamaChunk {
  model?: string;
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: Record<string, unknown> | string;
      };
    }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

function mapMessagesToOllama(messages: ChatMessage[]): OllamaMessage[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      // Ollama's Qwen2.5-Coder Go template uses `if .Content ... else if .ToolCalls`;
      // leaving content empty ensures .ToolCalls is always rendered into conversation history.
      return {
        role: 'assistant',
        content: '',
        tool_calls: m.toolCalls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        })),
      };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        ...(m.toolName ? { tool_name: m.toolName } : {}),
        content: m.content,
      };
    }
    return {
      role: m.role,
      content: m.content,
    };
  });
}

function mapToolsToOllama(tools?: ToolDefinition[]): Array<Record<string, unknown>> | undefined {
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

function mapDoneReason(reason?: string, hadTools?: boolean): FinishReason {
  if (hadTools) return 'tool_calls';
  if (!reason || reason === 'stop') return 'stop';
  if (reason === 'length') return 'length';
  return 'unknown';
}

export class OllamaAdapter implements ProviderAdapter {
  public readonly protocol = 'ollama' as const;
  public readonly displayName = 'Ollama Native';

  public resolveChatUrl(baseUrl: string): string {
    return joinEndpointUrl(baseUrl, '/api/chat');
  }

  public async listModels(request: DiscoveryRequest): Promise<ModelInfo[]> {
    const url = joinEndpointUrl(request.profile.baseUrl, '/api/tags');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['Authorization'] = `Bearer ${request.credentials.apiKey}`;
    }

    const discoveryTimeout =
      request.profile.requestTimeoutMs && request.profile.requestTimeoutMs > 0
        ? Math.min(request.profile.requestTimeoutMs, 30_000)
        : 30_000;
    const res = await requestStream({
      url,
      method: 'GET',
      headers,
      timeoutMs: discoveryTimeout,
      signal: request.signal,
      policy: request.policy,
      profileAllowLan: request.profile.allowLan,
    });

    const body = await readFullBody(res.stream);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      // Fallback to /v1/models for Ollama-compatible proxies if /api/tags is unavailable
      if (res.statusCode === 404) {
        const fallbackUrl = joinEndpointUrl(request.profile.baseUrl, '/v1/models');
        const fbRes = await requestStream({
          url: fallbackUrl,
          method: 'GET',
          headers,
          timeoutMs: discoveryTimeout,
          signal: request.signal,
          policy: request.policy,
          profileAllowLan: request.profile.allowLan,
        });
        const fbBody = await readFullBody(fbRes.stream);
        if (fbRes.statusCode >= 200 && fbRes.statusCode < 300) {
          try {
            const parsedFb = JSON.parse(fbBody) as { data?: Array<{ id?: string }> };
            return (parsedFb.data ?? [])
              .filter((m) => typeof m.id === 'string' && m.id.length > 0)
              .map((m) => ({ id: m.id!, name: m.id!, raw: m as Record<string, unknown> }))
              .sort((a, b) => a.id.localeCompare(b.id));
          } catch {
            throw new Error(`Endpoint ${res.host} returned non-JSON from /v1/models.`);
          }
        }
      }
      const err = classifyHttpError(res.statusCode, body, {
        host: res.host,
        modelId: request.profile.modelId,
        protocol: this.protocol,
      });
      throw new Error(err.message);
    }

    let parsed: { models?: Array<{ name?: string; model?: string; details?: Record<string, unknown> }> };
    try {
      parsed = JSON.parse(body) as { models?: Array<{ name?: string; model?: string; details?: Record<string, unknown> }> };
    } catch {
      throw new Error(`Ollama endpoint ${res.host} returned non-JSON from /api/tags.`);
    }
    const list = parsed.models ?? [];
    return list
      .map((m) => ({
        id: m.name ?? m.model ?? '',
        name: m.name ?? m.model ?? '',
        raw: m as Record<string, unknown>,
      }))
      .filter((m) => m.id.length > 0)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  public async *chat(request: ChatRequest): AsyncIterable<StreamEvent> {
    const url = this.resolveChatUrl(request.profile.baseUrl);
    const host = formatDestinationHost(url);
    const meta = { host, modelId: request.profile.modelId, protocol: this.protocol };

    const options: Record<string, unknown> = {};
    if (request.profile.sampling?.temperature !== undefined) {
      options.temperature = request.profile.sampling.temperature;
    }
    if (request.profile.sampling?.topP !== undefined) {
      options.top_p = request.profile.sampling.topP;
    }
    const maxTokens = request.profile.sampling?.maxTokens ?? request.profile.responseBudgetTokens;
    if (maxTokens !== undefined && maxTokens > 0) {
      options.num_predict = maxTokens;
    }
    if (request.profile.contextWindowTokens !== undefined && request.profile.contextWindowTokens > 0) {
      options.num_ctx = request.profile.contextWindowTokens;
    }

    const payload: Record<string, unknown> = {
      model: request.profile.modelId,
      messages: mapMessagesToOllama(request.messages),
      stream: request.stream,
    };
    const tools = mapToolsToOllama(request.tools);
    if (tools) {
      payload.tools = tools;
    }
    if (Object.keys(options).length > 0) {
      payload.options = options;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/x-ndjson, application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['Authorization'] = `Bearer ${request.credentials.apiKey}`;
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

    let buffer = '';
    let toolCallCounter = 0;
    let emittedDone = false;
    let emittedTools = false;

    const processLine = function* (line: string): Generator<StreamEvent> {
      const trimmed = line.trim();
      if (!trimmed) return;
      let chunk: OllamaChunk;
      try {
        chunk = JSON.parse(trimmed) as OllamaChunk;
      } catch {
        return;
      }

      if (chunk.error) {
        yield {
          type: 'error',
          error: classifyHttpError(400, JSON.stringify({ error: chunk.error }), meta),
        };
        emittedDone = true;
        return;
      }

      if (chunk.message?.content) {
        yield { type: 'text_delta', text: chunk.message.content };
      }

      if (chunk.message?.tool_calls && chunk.message.tool_calls.length > 0) {
        for (const tc of chunk.message.tool_calls) {
          const name = tc.function?.name;
          if (!name) continue;
          let args: Record<string, unknown> = {};
          let rawArguments: string | undefined;
          if (typeof tc.function?.arguments === 'string') {
            rawArguments = tc.function.arguments;
            try {
              args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
            } catch {
              args = {};
            }
          } else if (tc.function?.arguments && typeof tc.function.arguments === 'object') {
            args = tc.function.arguments;
            rawArguments = JSON.stringify(args);
          }
          const call: ToolCall = {
            id: tc.id ?? `ollama_call_${++toolCallCounter}`,
            name,
            arguments: args,
            rawArguments,
          };
          emittedTools = true;
          yield { type: 'tool_call_complete', toolCall: call };
        }
      }

      if (chunk.done) {
        if (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined) {
          const prompt = chunk.prompt_eval_count ?? 0;
          const completion = chunk.eval_count ?? 0;
          yield {
            type: 'usage',
            usage: {
              promptTokens: prompt,
              completionTokens: completion,
              totalTokens: prompt + completion,
              authoritative: true,
            },
          };
        }
        emittedDone = true;
        yield {
          type: 'done',
          finishReason: mapDoneReason(chunk.done_reason, emittedTools),
          rawReason: chunk.done_reason,
        };
      }
    };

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
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          for (const ev of processLine(line)) {
            yield ev;
          }
          newlineIdx = buffer.indexOf('\n');
        }
      }
      buffer += decoder.end();
      if (buffer.trim()) {
        for (const ev of processLine(buffer)) {
          yield ev;
        }
      }
      if (!emittedDone) {
        yield { type: 'done', finishReason: emittedTools ? 'tool_calls' : 'stop' };
      }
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

  public async testConnection(request: DiscoveryRequest): Promise<ConnectionTestResult> {
    return runStandardConnectionTest(this, request);
  }
}
