# Free Code Provider Setup Examples

Free Code stores non-secret profile metadata in VS Code extension storage and stores API keys and sensitive custom header values exclusively in **VS Code SecretStorage**.

## 1. Ollama (Local, Default Port or Custom Port)

- **Location:** Local model
- **Preset:** `Ollama (Local)`
- **Protocol:** `ollama`
- **Base URL:** `http://127.0.0.1:11434` (or `http://127.0.0.1:11435` when running a second Ollama instance with `OLLAMA_HOST=127.0.0.1:11435`)
- **API Key:** *(leave blank)*
- **Model ID:** Click **Discover Models** or type any installed/custom model ID manually (e.g., `qwen2.5-coder:7b`, `deepseek-coder-v2:16b`, `my-custom-finetune:latest`).
- **Local-Only Mode:** Works with `Local-Only: ON` completely offline.

## 2. LM Studio (Local OpenAI-Compatible)

- **Location:** Local model
- **Preset:** `Local OpenAI-Compatible (LM Studio / llama.cpp / vLLM)`
- **Protocol:** `openai-compatible`
- **Base URL:** `http://127.0.0.1:1234/v1` (Free Code normalizes the path so `/v1/v1/chat/completions` cannot happen)
- **API Key:** *(optional)*
- **Model ID:** Click **Discover Models** or enter the loaded model identifier manually.
- **Local-Only Mode:** Works with `Local-Only: ON`.

## 3. llama.cpp `llama-server`

Start `llama-server`:
```powershell
llama-server -m .\model.gguf --host 127.0.0.1 --port 8080 --jinja
```
Configure in Free Code:
- **Protocol:** `openai-compatible`
- **Base URL:** `http://127.0.0.1:8080/v1`
- **Model ID:** Any string accepted by your server (e.g., `local-gguf`).
- If the model does not reliably emit native tool calls, uncheck **Supports native tool calling** in the profile's **Capabilities** section to use the strict `freecode-proposal` workflow.

## 4. vLLM (Local or LAN)

- **Protocol:** `openai-compatible`
- **Base URL:** `http://127.0.0.1:8000/v1` (or `http://192.168.1.50:8000/v1` on a private LAN with **Local-Only: OFF** and **Explicitly allow private LAN host** checked)
- **Model ID:** Your served model name (e.g., `Qwen/Qwen2.5-Coder-32B-Instruct`).

## 5. OpenAI (BYOK Remote)

- **Location:** Remote provider
- **Preset:** `OpenAI (BYOK)`
- **Protocol:** `openai-compatible`
- **Base URL:** `https://api.openai.com/v1`
- **API Key:** Your `sk-...` key (stored in SecretStorage)
- **Model ID:** e.g., `gpt-4.1`, `o4-mini`, or any fine-tuned model ID (`ft:...`).

## 6. Anthropic (BYOK Remote)

- **Location:** Remote provider
- **Preset:** `Anthropic (BYOK)`
- **Protocol:** `anthropic`
- **Base URL:** `https://api.anthropic.com`
- **API Key:** Your `sk-ant-...` key (sent as `x-api-key`, stored in SecretStorage)
- **Model ID:** e.g., `claude-sonnet-4-20250514`.

## 7. Gemini Native (BYOK Remote)

- **Location:** Remote provider
- **Preset:** `Gemini (BYOK)`
- **Protocol:** `gemini`
- **Base URL:** `https://generativelanguage.googleapis.com`
- **API Key:** Your Gemini API key (sent via `x-goog-api-key` header, never placed in URL query strings)
- **Model ID:** e.g., `gemini-2.5-pro` or `gemini-2.5-flash`.

## 8. Text-Only Local Model Proposal Schema

When **Supports native tool calling** is unchecked on a profile, Free Code instructs the model to emit edits using this strict fenced JSON schema:

````markdown
```freecode-proposal
{
  "freecode_proposal": {
    "action": "propose_edit",
    "path": "src/example.ts",
    "search": "const oldVal = 1;",
    "replace": "const oldVal = 2;",
    "summary": "Update oldVal to 2"
  }
}
```
````

Free Code validates the JSON, path scope, and required fields before showing a diff preview. Invalid JSON, unsupported actions, traversal paths, or ordinary code fences never perform writes or execute commands.
