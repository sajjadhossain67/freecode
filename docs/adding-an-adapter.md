# Adding a New Provider Protocol Adapter

Free Code treats a "custom provider" as an endpoint speaking one of the supported protocol families (`ollama`, `openai-compatible`, `anthropic`, `gemini`). To add support for a distinct wire protocol:

1. **Extend `ProtocolFamily`** in `src/types.ts` with your new protocol identifier (e.g., `'my-protocol'`).
2. **Implement `ProviderAdapter`** (`src/providers/base.ts`) in a new file such as `src/providers/myProtocol.ts`:
   - `resolveChatUrl(baseUrl, modelId, stream)` — build endpoint URL using `joinEndpointUrl` from `src/security/transport.ts`.
   - `chat(request)` — async generator yielding normalized `StreamEvent` items:
     - `text_delta`
     - `tool_call_delta` (for streamed fragments) or `tool_call_complete`
     - `usage` (with `authoritative: true` when supplied by the server)
     - `done` (normalized `FinishReason`)
     - `error` (classified via `classifyHttpError` / `normalizeThrownError`)
   - `listModels(request)` — optional model discovery; throw or return `[]` if unsupported.
   - `testConnection(request)` — delegate to `runStandardConnectionTest(this, request)` so connection tests never transmit repository content and always report host, model, and protocol.
3. **Route all HTTP requests through `requestStream()`** from `src/security/transport.ts`. Never call `fetch()` or `http.request()` directly from an adapter; `requestStream()` enforces Local-Only mode, DNS IP validation, manual redirect checks, proxy bypass, timeouts, and `AbortSignal` cancellation uniformly.
4. **Register the adapter and optional preset** in `src/providers/registry.ts` (`ADAPTERS` and `PROVIDER_PRESETS`) and add the protocol option in `src/webview/main.ts`.
5. **Add deterministic mock-server unit tests** in `test/unit/` covering streaming, tool calling, error classification, secret redaction, and local-only enforcement.
