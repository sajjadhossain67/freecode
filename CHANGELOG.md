# Changelog

All notable changes to **Free Code** will be documented in this file.

## [0.1.0] - 2026-12-05

### Added
- Provider-independent VS Code coding agent supporting **Ollama Native**, **OpenAI-Compatible** (LM Studio, llama.cpp, vLLM, OpenRouter, Venice, OpenAI), **Anthropic Messages**, and **Gemini Native** protocols.
- Enforced **Local-Only Mode** in the extension host transport layer with DNS IP verification, redirect interception, and proxy bypass.
- **Ask**, **Plan**, and **Agent** modes with Workspace Trust enforcement, explicit diff/command approvals, stale-edit conflict detection, and Free Code-scoped Undo.
- Multi-repository and nested sub-repository inspection (`read_architecture`, BFS `list_files`, cross-repo `search_text`, `inspect_git_changes`) and **PRD / Specification** attachment workflow.
- Automatic fallback to text-only tool calling and structured `freecode-proposal` edits for endpoints/models without native tool support, plus inline JSON tool-call extraction for local abliterated/GGUF models.
- Large-file chunked reading (up to 50 MB) with line-boundary pagination, smart sub-repo path lookup, automatic `context_overflow` compaction recovery, and full big-text reader controls (**Show All / Collapse**, **Wrap / No-Wrap**, **Copy**, and **Open in Editor**).
- Secure credential isolation via **VS Code SecretStorage** with automatic log/export redaction and zero telemetry.
- **Deep Dive** brand emblem (`media/icon.png`, `media/icon.ico`, `media/freecode-activity.svg`).
