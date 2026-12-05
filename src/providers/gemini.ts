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

function normalizeGeminiModelPath(modelId: string): string {
  const cleaned = modelId.trim().replace(/^models\//, '');
  return `models/${encodeURIComponent(cleaned)}`;
}

function mapMessagesToGemini(messages: ChatMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }>;
} {
  const systemParts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }

    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments ?? {},
            },
          });
        }
      }
      contents.push({
        role: 'model',
        parts: parts.length > 0 ? parts : [{ text: '' }],
      });
      continue;
    }

    if (m.role === 'tool') {
      const part = {
        functionResponse: {
          name: m.toolName ?? 'tool',
          response: {
            result: m.content,
          },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user') {
        prev.parts.push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
      continue;
    }

    const prev = contents[contents.length - 1];
    if (prev && prev.role === 'user') {
      prev.parts.push({ text: m.content });
    } else {
      contents.push({ role: 'user', parts: [{ text: m.content }] });
    }
  }

  return {
    systemInstruction: systemParts.length > 0 ? { parts: [{ text: systemParts.join('\n\n') }] } : undefined,
    contents,
  };
}

function mapToolsToGemini(tools?: ToolDefinition[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    },
  ];
}

function mapGeminiFinishReason(reason?: string | null, hadFunctionCall?: boolean): FinishReason {
  if (hadFunctionCall && (!reason || reason === 'STOP')) {
    return 'tool_calls';
  }
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    case 'MALFORMED_FUNCTION_CALL':
      return 'error';
    default:
      return reason ? 'unknown' : 'stop';
  }
}

interface GeminiResponseChunk {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: { name?: string; args?: Record<string, unknown> };
      }>;
    };
    finishReason?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { code?: number; message?: string; status?: string };
}

export class GeminiAdapter implements ProviderAdapter {
  public readonly protocol = 'gemini' as const;
  public readonly displayName = 'Gemini Native';

  public resolveChatUrl(baseUrl: string, modelId: string, stream: boolean): string {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return joinEndpointUrl(baseUrl, `/v1beta/${normalizeGeminiModelPath(modelId)}:${action}`);
  }

  public async listModels(request: DiscoveryRequest): Promise<ModelInfo[]> {
    const url = joinEndpointUrl(request.profile.baseUrl, '/v1beta/models');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['x-goog-api-key'] = request.credentials.apiKey;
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

    let parsed: {
      models?: Array<{
        name?: string;
        displayName?: string;
        inputTokenLimit?: number;
        supportedGenerationMethods?: string[];
      }>;
    };
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error(`Gemini endpoint ${res.host} returned non-JSON from /models.`);
    }
    return (parsed.models ?? [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => {
        const id = (m.name ?? '').replace(/^models\//, '');
        return {
          id,
          name: m.displayName ?? id,
          contextWindow: m.inputTokenLimit,
          raw: m as Record<string, unknown>,
        };
      })
      .filter((m) => m.id.length > 0);
  }

  public async *chat(request: ChatRequest): AsyncIterable<StreamEvent> {
    const url = this.resolveChatUrl(request.profile.baseUrl, request.profile.modelId, request.stream);
    const host = formatDestinationHost(url);
    const meta = { host, modelId: request.profile.modelId, protocol: this.protocol };

    const { systemInstruction, contents } = mapMessagesToGemini(request.messages);
    const generationConfig: Record<string, unknown> = {};
    if (request.profile.sampling?.temperature !== undefined) {
      generationConfig.temperature = request.profile.sampling.temperature;
    }
    if (request.profile.sampling?.topP !== undefined) {
      generationConfig.topP = request.profile.sampling.topP;
    }
    const maxTokens = request.profile.sampling?.maxTokens ?? request.profile.responseBudgetTokens;
    if (maxTokens !== undefined && maxTokens > 0) {
      generationConfig.maxOutputTokens = maxTokens;
    }

    const payload: Record<string, unknown> = { contents };
    if (systemInstruction) payload.systemInstruction = systemInstruction;
    const tools = mapToolsToGemini(request.tools);
    if (tools) payload.tools = tools;
    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: request.stream ? 'text/event-stream, application/json' : 'application/json',
      ...request.credentials.headers,
    };
    if (request.credentials.apiKey) {
      headers['x-goog-api-key'] = request.credentials.apiKey;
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

    let callCounter = 0;
    let hadFunctionCall = false;
    let lastRawReason: string | undefined;

    const handleChunk = function* (chunk: GeminiResponseChunk): Generator<StreamEvent> {
      if (chunk.error) {
        yield {
          type: 'error',
          error: classifyHttpError(chunk.error.code ?? 400, JSON.stringify({ error: chunk.error }), meta),
        };
        return;
      }

      if (chunk.promptFeedback?.blockReason) {
        yield {
          type: 'error',
          error: {
            code: 'provider_refusal',
            message: `Provider blocked prompt (${chunk.promptFeedback.blockReason})${
              chunk.promptFeedback.blockReasonMessage ? `: ${chunk.promptFeedback.blockReasonMessage}` : ''
            }`,
            host,
            modelId: request.profile.modelId,
            protocol: 'gemini',
            retryable: false,
          },
        };
        return;
      }

      const candidate = chunk.candidates?.[0];
      if (candidate?.content?.parts) {
        for (const part of candidate.content.parts) {
          if (part.text) {
            yield { type: 'text_delta', text: part.text };
          }
          if (part.functionCall?.name) {
            hadFunctionCall = true;
            const call: ToolCall = {
              id: `gem_call_${++callCounter}`,
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {},
              rawArguments: JSON.stringify(part.functionCall.args ?? {}),
            };
            yield { type: 'tool_call_complete', toolCall: call };
          }
        }
      }

      if (candidate?.finishReason) {
        lastRawReason = candidate.finishReason;
        if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(candidate.finishReason)) {
          yield {
            type: 'error',
            error: {
              code: 'provider_refusal',
              message: `Gemini stopped generation due to provider policy (${candidate.finishReason}).`,
              host,
              modelId: request.profile.modelId,
              protocol: 'gemini',
              retryable: false,
            },
          };
          return;
        }
      }

      if (chunk.usageMetadata) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: chunk.usageMetadata.promptTokenCount,
            completionTokens: chunk.usageMetadata.candidatesTokenCount,
            totalTokens: chunk.usageMetadata.totalTokenCount,
            authoritative: true,
          },
        };
      }
    };

    const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
    if (!request.stream || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
      const body = await readFullBody(response.stream);
      let parsed: GeminiResponseChunk;
      try {
        parsed = JSON.parse(body) as GeminiResponseChunk;
      } catch (err) {
        yield {
          type: 'error',
          error: {
            code: 'invalid_response',
            message: `Invalid JSON from Gemini endpoint: ${err instanceof Error ? err.message : String(err)}`,
            host,
            modelId: request.profile.modelId,
            protocol: this.protocol,
            retryable: false,
          },
        };
        return;
      }
      let errored = false;
      for (const ev of handleChunk(parsed)) {
        if (ev.type === 'error') errored = true;
        yield ev;
      }
      if (!errored) {
        yield {
          type: 'done',
          finishReason: mapGeminiFinishReason(lastRawReason, hadFunctionCall),
          rawReason: lastRawReason,
        };
      }
      return;
    }

    // SSE stream parsing
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let errored = false;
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
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          let chunk: GeminiResponseChunk;
          try {
            chunk = JSON.parse(jsonStr) as GeminiResponseChunk;
          } catch {
            continue;
          }
          for (const ev of handleChunk(chunk)) {
            if (ev.type === 'error') errored = true;
            yield ev;
          }
          if (errored) return;
        }
      }
      yield {
        type: 'done',
        finishReason: mapGeminiFinishReason(lastRawReason, hadFunctionCall),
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

  public async testConnection(request: DiscoveryRequest): Promise<ConnectionTestResult> {
    return runStandardConnectionTest(this, request);
  }
}
