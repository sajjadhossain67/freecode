import {
  AgentMode,
  ConnectionTestResult,
  ModelInfo,
  ProtocolFamily,
  ProviderProfile,
} from '../types';
import {
  HostToWebviewMessage,
  SaveProfilePayload,
  SidebarStateSnapshot,
  WebviewToHostMessage,
} from './protocol';

interface VSCodeApi {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VSCodeApi;

const vscode = acquireVsCodeApi();

type ActiveView = 'chat' | 'setup' | 'profiles';
type ActiveDrawer = 'none' | 'history' | 'context';

let state: SidebarStateSnapshot | null = null;
let activeView: ActiveView = 'chat';
let activeDrawer: ActiveDrawer = 'none';
let streamingTextById: Record<string, string> = {};
let lastConnTest: ConnectionTestResult | null = null;
let isTestingConnection = false;
let connTestStartedAt: number | null = null;
let discoveredModels: ModelInfo[] = [];
let discoveryError: string | null = null;
let elapsedTimer: number | null = null;
let draftSaveTimer: number | null = null;
let forceScrollToBottom = true;
let codeBlockSeq = 0;
const expandedMessages = new Set<string>();

// Setup / profile editor form state
let formState: {
  editingId?: string;
  stepKind: 'local' | 'remote';
  presetId: string;
  name: string;
  protocol: ProtocolFamily;
  baseUrl: string;
  ollamaPort: string;
  modelId: string;
  apiKey: string;
  allowLan: boolean;
  nativeTools: boolean;
  streaming: boolean;
  modelDiscovery: boolean;
  contextWindowTokens: string;
  responseBudgetTokens: string;
  requestTimeoutMs: string;
  temperature: string;
  topP: string;
} = {
  stepKind: 'local',
  presetId: 'ollama-local',
  name: 'Ollama (Local)',
  protocol: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  ollamaPort: '11434',
  modelId: 'qwen2.5-coder:7b',
  apiKey: '',
  allowLan: false,
  nativeTools: true,
  streaming: true,
  modelDiscovery: true,
  contextWindowTokens: '',
  responseBudgetTokens: '',
  requestTimeoutMs: '0',
  temperature: '',
  topP: '',
};

function post(msg: WebviewToHostMessage): void {
  vscode.postMessage(msg);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderColoredDiff(diffText: string): string {
  if (!diffText) return '';
  const lines = diffText.split(/\r?\n/);
  const rendered = lines.map((line) => {
    const safe = escapeHtml(line);
    if (line.startsWith('+++') || line.startsWith('---')) {
      return `<span class="zc-diff-line zc-diff-meta">${safe}</span>`;
    }
    if (line.startsWith('@@')) {
      return `<span class="zc-diff-line zc-diff-hunk">${safe}</span>`;
    }
    if (line.startsWith('+')) {
      return `<span class="zc-diff-line zc-diff-add">${safe}</span>`;
    }
    if (line.startsWith('-')) {
      return `<span class="zc-diff-line zc-diff-del">${safe}</span>`;
    }
    return `<span class="zc-diff-line">${safe}</span>`;
  });
  return `<div class="zc-diff">${rendered.join('')}</div>`;
}

/**
 * Safe minimal Markdown renderer (HTML-escaped first, supports fenced code blocks with Copy button,
 * inline code, bold, lists, headings).
 */
const DEEP_DIVE_ICON_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.8c2.2-1.8 4.4-1.8 6.6 0s4.4 1.8 6.6 0c1.9-1.5 3.9-1.6 5.8-.4" stroke="#38bdf8"/><path d="M7 10.5 12 19.5 17 10.5" stroke="#22d3ee"/><path d="M4.5 12.2a8.2 8.2 0 0 0 15 0" stroke="#38bdf8" stroke-width="1.35" opacity="0.65"/></svg>`;

function renderMarkdown(md: string): string {
  if (!md) return '';
  const codeBlocks: string[] = [];
  const placeholder = (idx: number) => `@@FREECODE_BLOCK_${idx}@@`;

  const withPlaceholders = md.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const blockId = `cb_${++codeBlockSeq}`;
    const safeLang = escapeHtml(lang || 'text');
    const safeCode = escapeHtml(code.replace(/\r?\n$/, ''));
    codeBlocks.push(
      `<div class="zc-code-wrap"><div class="zc-code-head"><span>${safeLang}</span><span class="zc-row" style="gap:4px"><button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-wrap-code="${blockId}" title="Toggle line wrap">No-Wrap</button><button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-copy-code="${blockId}">Copy</button></span></div><pre id="pre-${blockId}"><code data-code-id="${blockId}">${safeCode}</code></pre></div>`
    );
    return placeholder(idx);
  });

  const escaped = escapeHtml(withPlaceholders);
  const lines = escaped.split(/\r?\n/);
  const htmlParts: string[] = [];
  let inList = false;

  const formatInline = (text: string) =>
    text
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^@@FREECODE_BLOCK_\d+@@$/.test(trimmed)) {
      if (inList) {
        htmlParts.push('</ul>');
        inList = false;
      }
      htmlParts.push(trimmed);
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) {
        htmlParts.push('<ul>');
        inList = true;
      }
      htmlParts.push(`<li>${formatInline(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
      continue;
    }
    if (inList) {
      htmlParts.push('</ul>');
      inList = false;
    }
    if (/^###\s+/.test(trimmed)) {
      htmlParts.push(`<h4>${formatInline(trimmed.replace(/^###\s+/, ''))}</h4>`);
    } else if (/^##\s+/.test(trimmed)) {
      htmlParts.push(`<h3>${formatInline(trimmed.replace(/^##\s+/, ''))}</h3>`);
    } else if (/^#\s+/.test(trimmed)) {
      htmlParts.push(`<h2>${formatInline(trimmed.replace(/^#\s+/, ''))}</h2>`);
    } else if (trimmed.length > 0) {
      htmlParts.push(`<p>${formatInline(line)}</p>`);
    }
  }
  if (inList) htmlParts.push('</ul>');

  let out = htmlParts.join('');
  codeBlocks.forEach((block, idx) => {
    out = out.replace(placeholder(idx), block);
  });
  return out;
}

function loadPresetIntoForm(presetId: string): void {
  const preset = state?.presets.find((p) => p.id === presetId);
  if (!preset) return;
  formState.presetId = preset.id;
  formState.stepKind = preset.kind;
  formState.name = preset.label;
  formState.protocol = preset.protocol;
  formState.baseUrl = preset.defaultBaseUrl;
  formState.ollamaPort = preset.protocol === 'ollama' ? '11434' : '';
  formState.modelId = preset.defaultModelId;
  formState.nativeTools = preset.defaultCapabilities.nativeTools;
  formState.streaming = preset.defaultCapabilities.streaming;
  formState.modelDiscovery = preset.defaultCapabilities.modelDiscovery;
  formState.contextWindowTokens = preset.defaultCapabilities.contextWindow
    ? String(preset.defaultCapabilities.contextWindow)
    : '';
  lastConnTest = null;
  discoveredModels = [];
  discoveryError = null;
}

function loadProfileIntoForm(profile: ProviderProfile): void {
  let port = '';
  try {
    const u = new URL(profile.baseUrl);
    port = u.port;
  } catch {
    port = '';
  }
  formState = {
    editingId: profile.id,
    stepKind: profile.kind,
    presetId: 'custom-endpoint',
    name: profile.name,
    protocol: profile.protocol,
    baseUrl: profile.baseUrl,
    ollamaPort: port,
    modelId: profile.modelId,
    apiKey: '',
    allowLan: Boolean(profile.allowLan),
    nativeTools: profile.capabilityOverrides?.nativeTools ?? profile.capabilities.nativeTools,
    streaming: profile.capabilityOverrides?.streaming ?? profile.capabilities.streaming,
    modelDiscovery: profile.capabilityOverrides?.modelDiscovery ?? profile.capabilities.modelDiscovery,
    contextWindowTokens: profile.contextWindowTokens ? String(profile.contextWindowTokens) : '',
    responseBudgetTokens: profile.responseBudgetTokens ? String(profile.responseBudgetTokens) : '',
    requestTimeoutMs: String(profile.requestTimeoutMs ?? (profile.kind === 'local' ? 0 : 300000)),
    temperature: profile.sampling?.temperature !== undefined ? String(profile.sampling.temperature) : '',
    topP: profile.sampling?.topP !== undefined ? String(profile.sampling.topP) : '',
  };
  lastConnTest = null;
  discoveredModels = [];
  discoveryError = null;
}

function buildFormPayload(completeSetup = false): SaveProfilePayload {
  const numOrUndef = (v: string) => {
    const n = Number(v.trim());
    return v.trim() !== '' && Number.isFinite(n) ? n : undefined;
  };
  return {
    id: formState.editingId,
    name: formState.name,
    kind: formState.stepKind,
    protocol: formState.protocol,
    baseUrl: formState.baseUrl,
    modelId: formState.modelId,
    apiKey: formState.apiKey || undefined,
    allowLan: formState.allowLan,
    capabilities: {
      nativeTools: formState.nativeTools,
      streaming: formState.streaming,
      modelDiscovery: formState.modelDiscovery,
      contextWindow: numOrUndef(formState.contextWindowTokens),
    },
    capabilityOverrides: {
      nativeTools: formState.nativeTools,
      streaming: formState.streaming,
      modelDiscovery: formState.modelDiscovery,
      contextWindow: numOrUndef(formState.contextWindowTokens),
    },
    contextWindowTokens: numOrUndef(formState.contextWindowTokens),
    responseBudgetTokens: numOrUndef(formState.responseBudgetTokens),
    requestTimeoutMs: numOrUndef(formState.requestTimeoutMs) ?? (formState.stepKind === 'local' ? 0 : 300000),
    sampling: {
      temperature: numOrUndef(formState.temperature),
      topP: numOrUndef(formState.topP),
    },
    completeSetup,
  };
}

function renderSetupOrProfiles(isSetup: boolean): string {
  const presets = (state?.presets ?? []).filter((p) =>
    isSetup ? p.kind === formState.stepKind || p.id === 'custom-endpoint' : true
  );
  const profiles = state?.profiles ?? [];

  const testElapsed =
    isTestingConnection && connTestStartedAt
      ? `${((Date.now() - connTestStartedAt) / 1000).toFixed(1)}s`
      : '';

  const connStatusPillHtml = isTestingConnection
    ? `<span id="zc-conn-pill" class="zc-pill zc-pill-testing" role="status" aria-live="polite"><span class="zc-light zc-light-testing" aria-hidden="true"></span><span id="zc-conn-pill-text">Testing… ${testElapsed}</span></span>`
    : lastConnTest
    ? lastConnTest.ok
      ? `<span id="zc-conn-pill" class="zc-pill zc-pill-ok" role="status"><span class="zc-light zc-light-ok" aria-hidden="true"></span>Connected · ${lastConnTest.latencyMs} ms</span>`
      : `<span id="zc-conn-pill" class="zc-pill zc-pill-err" role="status"><span class="zc-light zc-light-err" aria-hidden="true"></span>Failed (${escapeHtml(lastConnTest.error?.code ?? 'error')})</span>`
    : `<span id="zc-conn-pill" class="zc-pill"><span class="zc-light zc-light-off" aria-hidden="true"></span>Not tested</span>`;

  const testResultHtml = isTestingConnection
    ? `<div id="zc-conn-status" class="zc-conn-status zc-conn-testing" role="status" aria-live="polite">
        <div class="zc-signal"><span class="zc-light zc-light-testing" aria-hidden="true"></span><span id="zc-conn-testing-label">Testing ${escapeHtml(
          formState.modelId || 'model'
        )} @ ${escapeHtml(formState.baseUrl)}… (${testElapsed})</span></div>
        <div class="zc-help" style="margin-top:4px">Sending a minimal test prompt (no repository content is sent). Cold-loading a local model may take a few seconds.</div>
      </div>`
    : lastConnTest
    ? `<div id="zc-conn-status" class="zc-conn-status ${
        lastConnTest.ok ? 'zc-conn-ok' : 'zc-conn-err'
      }" role="status" aria-live="polite">
        <div class="zc-signal">
          <span class="zc-light ${lastConnTest.ok ? 'zc-light-ok' : 'zc-light-err'}" aria-hidden="true"></span>
          <span>${lastConnTest.ok ? 'Connection Verified' : 'Connection Failed'} · ${lastConnTest.latencyMs} ms</span>
        </div>
        <div class="zc-help zc-mono" style="margin-top:4px">${escapeHtml(lastConnTest.protocol)} → ${escapeHtml(
          lastConnTest.endpointUrl
        )} (${escapeHtml(lastConnTest.modelId)})</div>
        ${lastConnTest.sampleReply ? `<div class="zc-help" style="margin-top:2px">Reply: "${escapeHtml(lastConnTest.sampleReply)}" · Zero repo data sent</div>` : ''}
        ${
          lastConnTest.error
            ? `<div style="margin-top:5px;color:var(--zc-error)">${escapeHtml(lastConnTest.error.code)}: ${escapeHtml(
                lastConnTest.error.message
              )}</div>`
            : ''
        }
      </div>`
    : '';

  const discoveredHtml =
    discoveredModels.length > 0
      ? `<div class="zc-field">
          <label for="zc-discovered">Discovered Models (${discoveredModels.length})</label>
          <select id="zc-discovered" class="zc-select zc-mono">
            <option value="">— Pick an installed/listed model —</option>
            ${discoveredModels
              .map(
                (m) =>
                  `<option value="${escapeHtml(m.id)}" ${m.id === formState.modelId ? 'selected' : ''}>${escapeHtml(
                    m.id
                  )}</option>`
              )
              .join('')}
          </select>
        </div>`
      : `<div class="zc-field">
          <label>Discovered Models</label>
          <div class="zc-help" style="padding:6px 0">${
            discoveryError
              ? `Discovery unavailable (${escapeHtml(discoveryError)}). Enter any Model ID manually.`
              : 'Click Discover to list available models, or type any Model ID manually.'
          }</div>
        </div>`;

  const existingProfilesHtml =
    !isSetup && profiles.length > 0
      ? `<div class="zc-card">
          <div class="zc-row-between" style="margin-bottom:6px">
            <span class="zc-section-title" style="margin-bottom:0">Saved Profiles (${profiles.length})</span>
            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-new-profile">+ New Profile</button>
          </div>
          ${profiles
            .map(
              (p) => `<div class="zc-profile-item">
                <div class="zc-profile-meta">
                  <div class="zc-profile-title">
                    <span class="zc-light ${
                      p.id === state?.activeProfileId ? 'zc-light-ok' : 'zc-light-off'
                    }" aria-hidden="true"></span>
                    <strong>${escapeHtml(p.name)}</strong>
                    ${p.id === state?.activeProfileId ? '<span class="zc-pill zc-pill-local">Active</span>' : ''}
                  </div>
                  <div class="zc-profile-sub zc-mono">${escapeHtml(p.protocol)} · ${escapeHtml(p.modelId)} · ${escapeHtml(
                    p.baseUrl
                  )}</div>
                </div>
                <div class="zc-row zc-nowrap">
                  <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-edit-profile="${escapeHtml(p.id)}">Edit</button>
                  <button type="button" class="zc-btn zc-btn-danger zc-btn-sm" data-del-profile="${escapeHtml(p.id)}">Delete</button>
                </div>
              </div>`
            )
            .join('')}
        </div>`
      : '';

  return `
    <div class="zc-header">
      <div class="zc-header-inner">
        <div class="zc-row-between zc-nowrap">
          <span class="zc-brand"><span class="zc-logo">${DEEP_DIVE_ICON_SVG}</span><span class="zc-title">${
            isSetup ? 'Free Code — Provider Setup' : 'Free Code — Provider Profiles'
          }</span></span>
          ${!isSetup ? `<button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-back-chat">← Chat</button>` : ''}
        </div>
        <div class="zc-help">No account, relay, or token limit. Credentials stay in VS Code SecretStorage.</div>
      </div>
    </div>

    <div class="zc-main">
      <div class="zc-container">
        ${existingProfilesHtml}

        <div class="zc-card zc-field-stack">
          <div class="zc-field">
            <label>1. Provider Location</label>
            <div class="zc-mode-bar" role="radiogroup" aria-label="Provider location">
              <button type="button" class="zc-mode-btn ${formState.stepKind === 'local' ? 'active' : ''}" data-step-kind="local">Local model</button>
              <button type="button" class="zc-mode-btn ${formState.stepKind === 'remote' ? 'active' : ''}" data-step-kind="remote">Remote provider</button>
            </div>
          </div>

          <div class="zc-grid-2">
            <div class="zc-field">
              <label for="zc-preset">2. Preset or Custom</label>
              <select id="zc-preset" class="zc-select">
                ${presets
                  .map(
                    (p) =>
                      `<option value="${escapeHtml(p.id)}" ${p.id === formState.presetId ? 'selected' : ''}>${escapeHtml(
                        p.label
                      )}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div class="zc-field">
              <label for="zc-prof-name">Profile Name</label>
              <input id="zc-prof-name" class="zc-input" type="text" value="${escapeHtml(formState.name)}" placeholder="e.g. Local Ollama 11435" />
            </div>
          </div>

          <div class="zc-grid-2">
            <div class="zc-field">
              <label for="zc-protocol">Protocol Family</label>
              <select id="zc-protocol" class="zc-select">
                <option value="ollama" ${formState.protocol === 'ollama' ? 'selected' : ''}>Ollama Native (/api/chat)</option>
                <option value="openai-compatible" ${formState.protocol === 'openai-compatible' ? 'selected' : ''}>OpenAI-Compatible Chat Completions</option>
                <option value="anthropic" ${formState.protocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages (/v1/messages)</option>
                <option value="gemini" ${formState.protocol === 'gemini' ? 'selected' : ''}>Gemini Native (generateContent)</option>
              </select>
            </div>
            ${
              formState.protocol === 'ollama'
                ? `<div class="zc-field">
                    <label for="zc-ollama-port">Ollama Port (default 11434)</label>
                    <input id="zc-ollama-port" class="zc-input zc-mono" type="text" value="${escapeHtml(formState.ollamaPort)}" placeholder="11434" />
                  </div>`
                : ''
            }
          </div>

          <div class="zc-grid-2">
            <div class="zc-field">
              <label for="zc-base-url">3. Base URL</label>
              <input id="zc-base-url" class="zc-input zc-mono" type="text" value="${escapeHtml(formState.baseUrl)}" placeholder="http://127.0.0.1:11434" />
            </div>
            <div class="zc-field">
              <label for="zc-api-key">API Key (SecretStorage only)</label>
              <input id="zc-api-key" class="zc-input zc-mono" type="password" value="${escapeHtml(formState.apiKey)}" placeholder="Optional for local; blank keeps saved" autocomplete="off" />
            </div>
          </div>

          <div class="zc-grid-2">
            <div class="zc-field">
              <label for="zc-model-id">
                <span>Model ID (any arbitrary / uncensored ID)</span>
                <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-discover-btn">↻ Discover</button>
              </label>
              <input id="zc-model-id" class="zc-input zc-mono" type="text" value="${escapeHtml(formState.modelId)}" placeholder="e.g. qwen3:8b or custom-model" />
            </div>
            ${discoveredHtml}
          </div>

          <details>
            <summary style="cursor:pointer;font-weight:600;font-size:12px;color:var(--zc-muted)">Capabilities, Budgets &amp; LAN Overrides</summary>
            <div class="zc-field-stack" style="padding-top:10px">
              <div>
                <label class="zc-checkbox"><input id="zc-cap-tools" type="checkbox" ${formState.nativeTools ? 'checked' : ''} /> Supports native tool calling (auto-falls back if unsupported)</label>
                <label class="zc-checkbox"><input id="zc-cap-stream" type="checkbox" ${formState.streaming ? 'checked' : ''} /> Enable streaming</label>
                <label class="zc-checkbox"><input id="zc-cap-lan" type="checkbox" ${formState.allowLan ? 'checked' : ''} /> Explicitly allow private LAN host (when Local-Only is off)</label>
              </div>
              <div class="zc-grid-2">
                <div class="zc-field">
                  <label for="zc-ctx-win">Context Window Tokens (blank = unlimited)</label>
                  <input id="zc-ctx-win" class="zc-input zc-mono" type="number" value="${escapeHtml(formState.contextWindowTokens)}" placeholder="e.g. 16384 or blank" />
                </div>
                <div class="zc-field">
                  <label for="zc-resp-budget">Response Max Tokens (optional)</label>
                  <input id="zc-resp-budget" class="zc-input zc-mono" type="number" value="${escapeHtml(formState.responseBudgetTokens)}" placeholder="optional" />
                </div>
              </div>
              <div class="zc-grid-2">
                <div class="zc-field">
                  <label for="zc-timeout">Request Timeout (ms, 0 = unlimited)</label>
                  <input id="zc-timeout" class="zc-input zc-mono" type="number" min="0" value="${escapeHtml(formState.requestTimeoutMs)}" placeholder="0 (unlimited)" />
                </div>
                <div class="zc-grid-2">
                  <div class="zc-field">
                    <label for="zc-temp">Temperature</label>
                    <input id="zc-temp" class="zc-input zc-mono" type="number" step="0.1" value="${escapeHtml(formState.temperature)}" placeholder="default" />
                  </div>
                  <div class="zc-field">
                    <label for="zc-top-p">Top P</label>
                    <input id="zc-top-p" class="zc-input zc-mono" type="number" step="0.05" value="${escapeHtml(formState.topP)}" placeholder="default" />
                  </div>
                </div>
              </div>
            </div>
          </details>
        </div>

        ${testResultHtml}
      </div>
    </div>

    <div class="zc-form-footer">
      <div class="zc-form-footer-inner">
        <div class="zc-row">
          <button type="button" class="zc-btn zc-btn-sec" id="zc-test-conn" ${isTestingConnection ? 'disabled' : ''}>${
            isTestingConnection ? 'Testing…' : '4. Test Connection'
          }</button>
          <button type="button" class="zc-btn" id="zc-save-profile">5. Save Profile &amp; Open Chat</button>
        </div>
        ${connStatusPillHtml}
      </div>
    </div>
  `;
}

function renderDrawer(): string {
  if (!state || activeDrawer === 'none') return '';

  if (activeDrawer === 'history') {
    return `<div class="zc-drawer" role="region" aria-label="Conversation History">
      <div class="zc-row-between" style="margin-bottom:6px">
        <strong>Workspace Conversations (${state.conversations.length})</strong>
        <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-close-drawer">Close</button>
      </div>
      ${state.conversations
        .map(
          (c) => `<div class="zc-row-between" style="padding:5px 0;border-top:1px solid var(--zc-border)">
            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" style="flex:1;justify-content:flex-start;overflow:hidden;text-overflow:ellipsis" data-select-conv="${escapeHtml(
              c.id
            )}">${c.id === state?.conversation.id ? '● ' : ''}${escapeHtml(c.title)} (${c.messageCount})</button>
            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-rename-conv="${escapeHtml(c.id)}" data-conv-title="${escapeHtml(c.title)}">Rename</button>
            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-export-conv="${escapeHtml(c.id)}">MD</button>
            <button type="button" class="zc-btn zc-btn-danger zc-btn-sm" data-del-conv="${escapeHtml(c.id)}">Del</button>
          </div>`
        )
        .join('')}
    </div>`;
  }

  if (activeDrawer === 'context') {
    const ci = state.contextInspection;
    return `<div class="zc-drawer" role="region" aria-label="Context Inspector">
      <div class="zc-row-between" style="margin-bottom:6px">
        <strong>Context Inspector</strong>
        <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-close-drawer">Close</button>
      </div>
      ${
        ci
          ? `<div class="zc-help">
              Estimated prompt total: <strong>~${ci.totalEstimatedTokens} tokens (estimate)</strong>
              ${
                ci.authoritativePromptTokens !== undefined
                  ? ` · Last provider-reported prompt tokens: <strong>${ci.authoritativePromptTokens} (authoritative)</strong>`
                  : ''
              }
              · Configured window: ${ci.contextBudgetTokens > 0 ? ci.contextBudgetTokens : 'Unlimited'}
            </div>
            <div class="zc-help" style="margin-top:4px">History messages: ${ci.historyMessagesCount} (~${ci.historyEstimatedTokens} est. tokens)</div>
            ${
              ci.items.length > 0
                ? `<ul style="margin:6px 0 6px 16px;padding:0;font-size:12px">
                    ${ci.items
                      .map(
                        (it) =>
                          `<li>[${escapeHtml(it.kind)}] ${escapeHtml(it.path ?? it.label)} ${
                            it.range ? escapeHtml(it.range) : ''
                          } (~${it.estimatedTokens} est. tokens)</li>`
                      )
                      .join('')}
                  </ul>`
                : '<div class="zc-help" style="margin-top:4px">No explicit context attachments.</div>'
            }
            ${
              ci.summaryText
                ? `<div style="margin-top:6px"><strong>Compacted Earlier Summary (~${ci.summaryEstimatedTokens} est. tokens):</strong><pre class="zc-diff">${escapeHtml(
                    ci.summaryText
                  )}</pre></div>`
                : ''
            }`
          : '<div class="zc-help">Select a profile to inspect context.</div>'
      }
    </div>`;
  }

  return '';
}

function renderChatView(): string {
  if (!state) return '<div class="zc-empty">Loading Free Code…</div>';
  const activeProfile = state.profiles.find((p) => p.id === state?.activeProfileId);
  const conv = state.conversation;

  const banners: string[] = [];
  if (!state.workspaceTrusted) {
    banners.push(
      `<div class="zc-banner zc-banner-warn" role="alert">Workspace is untrusted: Free Code is restricted to read-only tools. File edits and terminal commands are disabled.</div>`
    );
  }
  if (state.providerSwitchNotice) {
    const sw = state.providerSwitchNotice;
    banners.push(
      `<div class="zc-banner zc-banner-warn" role="status"><strong>Destination changed:</strong> Next message will send conversation history to <strong>${escapeHtml(
        sw.toHost
      )}</strong> (${escapeHtml(sw.toProfileName)} · ${escapeHtml(sw.toModelId)}) instead of ${escapeHtml(
        sw.fromHost
      )}.</div>`
    );
  }
  if (state.lastNotice) {
    const cls =
      state.lastNotice.level === 'error'
        ? 'zc-banner-error'
        : state.lastNotice.level === 'warning'
        ? 'zc-banner-warn'
        : 'zc-banner-info';
    banners.push(`<div class="zc-banner ${cls}" role="status">${escapeHtml(state.lastNotice.text)}</div>`);
  }

  const planBannerHtml =
    conv.mode === 'plan' && conv.planText && !conv.planApproved
      ? `<div class="zc-card zc-banner-info">
          <div class="zc-row-between" style="margin-bottom:6px">
            <strong>Editable Implementation Plan</strong>
            <button type="button" class="zc-btn zc-btn-sm" id="zc-approve-plan">Approve Plan &amp; Switch to Agent</button>
          </div>
          <textarea id="zc-plan-editor" class="zc-textarea" rows="5">${escapeHtml(conv.planText)}</textarea>
        </div>`
      : '';

  const pendingApprovalHtml = state.pendingApproval
    ? `<div class="zc-card zc-banner-warn" role="alertdialog" aria-label="Tool approval required">
        <div><strong>Approval Required: ${escapeHtml(state.pendingApproval.toolName)}</strong></div>
        <div style="margin:4px 0">${escapeHtml(state.pendingApproval.summary)}</div>
        ${
          state.pendingApproval.affectedPaths.length
            ? `<div class="zc-help">Affected paths: ${escapeHtml(state.pendingApproval.affectedPaths.join(', '))}</div>`
            : ''
        }
        ${
          state.pendingApproval.commandDetails
            ? `<div class="zc-diff">Shell: ${escapeHtml(state.pendingApproval.commandDetails.shell)}\nCWD: ${escapeHtml(
                state.pendingApproval.commandDetails.cwd
              )}\nCommand: ${escapeHtml(state.pendingApproval.commandDetails.command)}</div>
              <div class="zc-help" style="margin-top:4px;color:var(--zc-warn)">Note: ${escapeHtml(
                state.pendingApproval.commandDetails.localOnlyNetworkNote
              )}</div>`
            : ''
        }
        ${
          state.pendingApproval.diffText
            ? renderColoredDiff(state.pendingApproval.diffText)
            : ''
        }
        <div class="zc-row" style="margin-top:8px">
          <button type="button" class="zc-btn" data-approve-tool="${escapeHtml(state.pendingApproval.approvalId)}" data-approved="true">Approve</button>
          <button type="button" class="zc-btn zc-btn-danger" data-approve-tool="${escapeHtml(state.pendingApproval.approvalId)}" data-approved="false">Reject</button>
          ${
            state.pendingApproval.proposalId
              ? `<button type="button" class="zc-btn zc-btn-sec" data-open-diff="${escapeHtml(
                  state.pendingApproval.proposalId
                )}">Open Native Diff</button>`
              : ''
          }
        </div>
      </div>`
    : '';

  const pendingProposalsHtml =
    state.pendingProposals.length > 0 && !state.pendingApproval
      ? state.pendingProposals
          .map(
            (p) => `<div class="zc-card zc-banner-info">
              <div class="zc-row-between">
                <strong>${p.rootName && (state?.workspaceNames.length ?? 0) > 1 ? `<span class="zc-pill zc-pill-repo">${escapeHtml(p.rootName)}</span> ` : ''}${escapeHtml(p.relativePath)}</strong>
                <span class="zc-pill">${escapeHtml(p.id)}</span>
              </div>
              <div class="zc-help">${escapeHtml(p.summary)}</div>
              ${renderColoredDiff(p.diffText)}
              <div class="zc-row" style="margin-top:8px">
                <button type="button" class="zc-btn zc-btn-sm" data-accept-prop="${escapeHtml(p.id)}">Accept Edit</button>
                <button type="button" class="zc-btn zc-btn-danger zc-btn-sm" data-reject-prop="${escapeHtml(p.id)}">Reject</button>
                <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-open-diff="${escapeHtml(p.id)}">Open Native Diff</button>
              </div>
            </div>`
          )
          .join('')
      : '';

  const repoChipsHtml =
    state.workspaceNames.length > 0
      ? `<div class="zc-row">
          ${state.workspaceNames
            .map((name) => `<span class="zc-pill zc-pill-repo">${escapeHtml(name)}</span>`)
            .join('')}
        </div>`
      : '<div class="zc-help">No workspace folder open. Open one or more folders to enable repository tools.</div>';

  const messagesHtml =
    conv.messages.length === 0
      ? `<div class="zc-welcome">
          <div class="zc-welcome-head">
            <span class="zc-logo">${DEEP_DIVE_ICON_SVG}</span>
            <div>
              <div class="zc-welcome-title">Free Code Ready</div>
              <div class="zc-help">
                ${
                  activeProfile
                    ? `${escapeHtml(activeProfile.modelId)} · ${escapeHtml(
                        state.activeDestinationHost ?? ''
                      )} (${escapeHtml(activeProfile.protocol)})`
                    : 'Configure a provider to begin.'
                }
              </div>
            </div>
          </div>
          ${repoChipsHtml}
          <div class="zc-starter-grid">
            <button type="button" class="zc-starter-btn" data-starter-prompt="Read the architecture across all open repositories and summarize services, key modules, entry points, and cross-repo contracts.">
              <span class="zc-starter-title">Map Repository Architecture</span>
              <span class="zc-starter-sub">Inspect stack, modules, and cross-repo structure</span>
            </button>
            <button type="button" class="zc-starter-btn" data-starter-attach="prd">
              <span class="zc-starter-title">Attach PRD / Spec File</span>
              <span class="zc-starter-sub">Load a PRD and plan or implement changes across repos</span>
            </button>
            <button type="button" class="zc-starter-btn" data-starter-prompt="Inspect Git status and diffs across all open repositories and summarize current uncommitted changes.">
              <span class="zc-starter-title">Review Git Changes</span>
              <span class="zc-starter-sub">Check branches, status, and diffs per repository</span>
            </button>
          </div>
        </div>`
      : conv.messages
          .filter((m) => m.role !== 'system')
          .map((m) => {
            const cls =
              m.role === 'user'
                ? 'zc-msg zc-msg-user'
                : m.role === 'assistant'
                ? 'zc-msg zc-msg-assistant'
                : 'zc-msg zc-msg-tool';
            const avatar =
              m.role === 'user'
                ? '<span class="zc-avatar zc-avatar-user">U</span>'
                : m.role === 'assistant'
                ? `<span class="zc-avatar zc-avatar-asst">${DEEP_DIVE_ICON_SVG}</span>`
                : '<span class="zc-avatar zc-avatar-tool">⚙</span>';
            const roleLabel =
              m.role === 'user'
                ? 'You'
                : m.role === 'assistant'
                ? `Free Code${m.providerMeta ? ` · ${m.providerMeta.modelId} @ ${m.providerMeta.host}` : ''}`
                : `Tool: ${m.toolName ?? 'result'}`;
            const usageBadge = m.usage
              ? `<span class="zc-pill">${m.usage.totalTokens ?? '?'} tok (${
                  m.usage.authoritative ? 'provider' : 'est.'
                })</span>`
              : '';
            const lineCount = m.content ? m.content.split(/\r?\n/).length : 0;
            const isLargeMsg = m.role !== 'tool' && (m.content.length > 1800 || lineCount > 26);
            const isExpanded = expandedMessages.has(m.id);
            const displayContent =
              isLargeMsg && !isExpanded
                ? m.content.split(/\r?\n/).slice(0, 20).join('\n').slice(0, 1200) + '\n…'
                : m.content;
            const sizeLabel =
              m.content.length >= 1024
                ? `${(m.content.length / 1024).toFixed(1)} KB`
                : `${m.content.length} chars`;
            const body =
              m.role === 'tool'
                ? `<details><summary style="cursor:pointer">Output (${sizeLabel} · ${lineCount} lines)</summary>
                    <div class="zc-msg-actions" style="margin-top:6px;border-top:none;padding-top:0">
                      <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-open-msg="${escapeHtml(m.id)}">Open in Editor</button>
                      <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-copy-msg="${escapeHtml(m.id)}">Copy</button>
                    </div>
                    <pre class="zc-diff zc-diff-plain">${escapeHtml(m.content)}</pre>
                  </details>`
                : `<div class="zc-msg-body">${renderMarkdown(displayContent)}</div>
                   ${
                     isLargeMsg
                       ? `<div class="zc-msg-actions">
                            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-toggle-expand="${escapeHtml(
                              m.id
                            )}">${isExpanded ? 'Collapse' : `Show All (${lineCount} lines · ${sizeLabel})`}</button>
                            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-open-msg="${escapeHtml(
                              m.id
                            )}">Open in Editor</button>
                            <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-copy-msg="${escapeHtml(
                              m.id
                            )}">Copy</button>
                          </div>`
                       : ''
                   }`;
            const errHtml = m.error
              ? `<div class="zc-banner zc-banner-error" style="margin-top:6px">${escapeHtml(m.error.code)}: ${escapeHtml(
                  m.error.message
                )}</div>`
              : '';
            return `<article class="${cls}">
              <div class="zc-msg-header">
                <span style="display:inline-flex;align-items:center">${avatar}${escapeHtml(roleLabel)}</span>
                <span>${usageBadge}</span>
              </div>
              ${body}
              ${errHtml}
            </article>`;
          })
          .join('');

  // Live streaming draft bubble (updated in-place without full DOM rebuilds)
  const streamingIds = Object.keys(streamingTextById);
  const streamingBubbleHtml =
    state.isStreaming && streamingIds.length > 0
      ? streamingIds
          .map(
            (id) => `<article class="zc-msg zc-msg-assistant" aria-live="polite">
              <div class="zc-msg-header"><span style="display:inline-flex;align-items:center"><span class="zc-avatar zc-avatar-asst">${DEEP_DIVE_ICON_SVG}</span>Free Code (streaming…)</span></div>
              <div class="zc-msg-body" id="zc-stream-body-${escapeHtml(id)}">${renderMarkdown(streamingTextById[id])}</div>
            </article>`
          )
          .join('')
      : '';

  const activitiesHtml =
    conv.activities.length > 0
      ? `<details ${state.isStreaming ? 'open' : ''}>
          <summary style="cursor:pointer;font-size:12px;font-weight:600">Tool Activity (${conv.activities.length})</summary>
          <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px">
            ${conv.activities
              .slice(-15)
              .map(
                (a) => {
                  const dotCls =
                    a.status === 'completed'
                      ? 'zc-light-ok'
                      : a.status === 'running' || a.status === 'pending'
                      ? 'zc-light-testing'
                      : 'zc-light-err';
                  return `<div class="zc-activity">
                  <div class="zc-row-between">
                    <span class="zc-signal"><span class="zc-light ${dotCls}" aria-hidden="true"></span><strong>${escapeHtml(a.toolName)}</strong></span>
                    <span class="zc-pill">${escapeHtml(a.approvalState)} · ${escapeHtml(a.status)}</span>
                  </div>
                  <div style="margin-top:3px">${escapeHtml(a.summary)}</div>
                  ${a.affectedPaths.length ? `<div class="zc-help">Paths: ${escapeHtml(a.affectedPaths.join(', '))}</div>` : ''}
                  ${a.outputPreview ? `<pre class="zc-diff zc-diff-plain">${escapeHtml(a.outputPreview)}</pre>` : ''}
                </div>`;
                }
              )
              .join('')}
          </div>
        </details>`
      : '';

  const elapsedStr =
    state.isStreaming && state.streamStartedAt
      ? `${((Date.now() - state.streamStartedAt) / 1000).toFixed(1)}s`
      : '';

  const statusBarHtml = state.isStreaming
    ? `<div class="zc-status-bar" role="status" aria-live="polite">
        <span id="zc-stream-status">${escapeHtml(state.statusText ?? 'Working…')} (${elapsedStr})</span>
        <button type="button" class="zc-btn zc-btn-danger zc-btn-sm" id="zc-stop-btn">Stop</button>
      </div>`
    : '';

  const repoCountBadge =
    state.workspaceNames.length > 0
      ? `<span class="zc-pill zc-pill-repo" title="${escapeHtml(state.workspaceNames.join(', '))}">${
          state.workspaceNames.length === 1
            ? escapeHtml(state.workspaceNames[0])
            : `${state.workspaceNames.length} repos`
        }</span>`
      : '';

  return `
    <header class="zc-header">
      <div class="zc-header-inner">
        <div class="zc-row-between zc-nowrap">
          <div class="zc-brand">
            <span class="zc-logo">${DEEP_DIVE_ICON_SVG}</span>
            <span class="zc-title">Free Code</span>
            ${repoCountBadge}
          </div>
          <div class="zc-row zc-nowrap" style="gap:3px">
            <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" id="zc-toggle-history" title="Conversation history">History</button>
            <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" id="zc-toggle-context" title="Context inspector">Context</button>
            <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" id="zc-open-profiles" title="Configure providers">Providers</button>
            <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-new-chat" title="New conversation">+ New</button>
          </div>
        </div>

        <div class="zc-model-strip">
          <select id="zc-profile-select" class="zc-select zc-select-compact" aria-label="Active provider profile">
            ${state.profiles
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}" ${p.id === state?.activeProfileId ? 'selected' : ''}>${escapeHtml(
                    p.name
                  )}</option>`
              )
              .join('')}
          </select>
          ${
            activeProfile
              ? `<input id="zc-inline-model" list="zc-active-models" class="zc-input zc-model-input zc-mono" value="${escapeHtml(
                  activeProfile.modelId
                )}" aria-label="Model ID" title="Pick a discovered model or type any custom/uncensored Model ID and press Enter" />
                <datalist id="zc-active-models">
                  ${(state.discoveredModels ?? [])
                    .map((m) => `<option value="${escapeHtml(m.id)}"></option>`)
                    .join('')}
                </datalist>
                <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-refresh-models" title="Discover installed/available models from active provider">↻</button>`
              : ''
          }
        </div>

        <div class="zc-row-between">
          <span class="zc-pill zc-mono" title="Active destination host">→ ${escapeHtml(
            state.activeDestinationHost ?? 'none'
          )}</span>
          <button type="button" id="zc-local-only-btn" class="zc-pill ${
            state.localOnly ? 'zc-pill-local' : ''
          }" aria-pressed="${state.localOnly}" title="Toggle enforced local-only transport mode">
            <span class="zc-light ${state.localOnly ? 'zc-light-ok' : 'zc-light-off'}" aria-hidden="true"></span>
            ${state.localOnly ? 'Local-Only' : 'Remote OK'}
          </button>
        </div>

        <div class="zc-row-between">
          <div class="zc-mode-bar" style="flex:1" role="radiogroup" aria-label="Agent Mode">
            ${(['ask', 'plan', 'agent'] as AgentMode[])
              .map(
                (m) =>
                  `<button type="button" class="zc-mode-btn ${conv.mode === m ? 'active' : ''}" data-set-mode="${m}">${
                    m.charAt(0).toUpperCase() + m.slice(1)
                  }</button>`
              )
              .join('')}
          </div>
          ${
            state.undoCount > 0
              ? `<button type="button" class="zc-btn zc-btn-sec zc-btn-sm" id="zc-undo-btn" title="Undo last Free Code edit">Undo (${state.undoCount})</button>`
              : ''
          }
        </div>
      </div>
    </header>

    ${banners.join('')}
    ${renderDrawer()}

    <main class="zc-main" id="zc-thread" role="log" aria-label="Conversation">
      <div class="zc-container">
        ${messagesHtml}
        ${streamingBubbleHtml}
        ${planBannerHtml}
        ${pendingApprovalHtml}
        ${pendingProposalsHtml}
        ${activitiesHtml}
      </div>
    </main>

    ${statusBarHtml}

    <footer class="zc-composer">
      <div class="zc-composer-inner">
        ${
          conv.attachments.length > 0
            ? `<div class="zc-attachments">
                ${conv.attachments
                  .map(
                    (a) => `<span class="zc-chip ${a.kind === 'prd' ? 'zc-chip-prd' : ''}">${escapeHtml(
                      a.label
                    )} (~${a.estimatedTokens}t) <button type="button" aria-label="Remove ${escapeHtml(
                      a.label
                    )}" data-remove-att="${escapeHtml(a.id)}">×</button></span>`
                  )
                  .join('')}
              </div>`
            : ''
        }
        <div class="zc-composer-box">
          <textarea id="zc-prompt" rows="3" placeholder="${
            conv.mode === 'ask'
              ? 'Ask about architecture or code (read-only — switch to Agent mode to edit files)…'
              : conv.mode === 'plan'
              ? 'Describe your goal or attach a PRD to draft an implementation plan…'
              : 'Describe edits, refactors, or commands to run across your workspace (Enter to send)…'
          }" ${
            state.isStreaming ? 'disabled' : ''
          }>${escapeHtml(conv.draft ?? '')}</textarea>
          <div class="zc-row-between">
            <div class="zc-row" style="gap:4px">
              <button type="button" class="zc-btn zc-btn-sec zc-btn-sm" data-attach="prd" title="Attach PRD or Specification file">+ PRD</button>
              <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-attach="file" title="Attach file(s)">+ File</button>
              <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-attach="selection" title="Attach editor selection">+ Sel</button>
              <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-attach="diagnostics" title="Attach VS Code diagnostics">+ Diags</button>
              <button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" data-attach="git-diff" title="Attach Git status & diffs">+ Git</button>
            </div>
            <div class="zc-row" style="gap:5px">
              <span id="zc-draft-size" class="zc-help">${
                (conv.draft ?? '').length > 1000
                  ? `${((conv.draft ?? '').length / 1024).toFixed(1)} KB`
                  : ''
              }</span>
              ${
                !state.isStreaming && conv.messages.some((m) => m.role === 'user')
                  ? `<button type="button" class="zc-btn zc-btn-ghost zc-btn-sm" id="zc-regen-btn" title="Regenerate last response">↻</button>`
                  : ''
              }
              <button type="button" class="zc-btn zc-btn-sm" id="zc-send-btn" ${state.isStreaming ? 'disabled' : ''}>Send</button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  if (state?.setupRequired && activeView === 'chat') {
    activeView = 'setup';
  }

  // Capture existing thread scroll state so reading big text isn't interrupted by re-renders
  const prevThread = document.getElementById('zc-thread');
  const prevScrollTop = prevThread ? prevThread.scrollTop : 0;
  const wasNearBottom = prevThread
    ? prevThread.scrollHeight - prevThread.scrollTop - prevThread.clientHeight < 90
    : true;

  codeBlockSeq = 0;

  root.innerHTML =
    activeView === 'setup'
      ? renderSetupOrProfiles(true)
      : activeView === 'profiles'
      ? renderSetupOrProfiles(false)
      : renderChatView();

  bindEvents();

  if (activeView === 'chat') {
    const thread = document.getElementById('zc-thread');
    if (thread) {
      if (forceScrollToBottom || wasNearBottom) {
        thread.scrollTop = thread.scrollHeight;
      } else {
        thread.scrollTop = prevScrollTop;
      }
      forceScrollToBottom = false;
    }
  }

  manageElapsedTimer();
}

function manageElapsedTimer(): void {
  if (elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  if ((state?.isStreaming && state.streamStartedAt) || (isTestingConnection && connTestStartedAt)) {
    elapsedTimer = window.setInterval(() => {
      const el = document.getElementById('zc-stream-status');
      if (el && state?.streamStartedAt) {
        const secs = ((Date.now() - state.streamStartedAt) / 1000).toFixed(1);
        el.textContent = `${state.statusText ?? 'Working…'} (${secs}s)`;
      }
      const connEl = document.getElementById('zc-conn-testing-label');
      if (connEl && isTestingConnection && connTestStartedAt) {
        const secs = ((Date.now() - connTestStartedAt) / 1000).toFixed(1);
        connEl.textContent = `Testing ${formState.modelId || 'model'} @ ${formState.baseUrl}… (${secs}s)`;
      }
      const connPillText = document.getElementById('zc-conn-pill-text');
      if (connPillText && isTestingConnection && connTestStartedAt) {
        const secs = ((Date.now() - connTestStartedAt) / 1000).toFixed(1);
        connPillText.textContent = `Testing… ${secs}s`;
      }
    }, 250);
  }
}

function bindEvents(): void {
  // Setup & Profile Form Events
  document.querySelectorAll<HTMLButtonElement>('[data-step-kind]').forEach((btn) => {
    btn.onclick = () => {
      formState.stepKind = btn.dataset.stepKind === 'remote' ? 'remote' : 'local';
      loadPresetIntoForm(formState.stepKind === 'local' ? 'ollama-local' : 'openai-remote');
      render();
    };
  });

  const presetEl = document.getElementById('zc-preset') as HTMLSelectElement | null;
  if (presetEl) {
    presetEl.onchange = () => {
      loadPresetIntoForm(presetEl.value);
      render();
    };
  }

  const bindInput = (id: string, onChange: (val: string) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (el) {
      el.oninput = () => onChange(el.value);
      el.onchange = () => onChange(el.value);
    }
  };

  bindInput('zc-prof-name', (v) => (formState.name = v));
  bindInput('zc-protocol', (v) => {
    formState.protocol = v as ProtocolFamily;
    render();
  });
  bindInput('zc-ollama-port', (v) => {
    formState.ollamaPort = v;
    const cleanPort = v.replace(/[^0-9]/g, '');
    if (cleanPort) {
      try {
        const u = new URL(formState.baseUrl || 'http://127.0.0.1:11434');
        u.port = cleanPort;
        formState.baseUrl = u.toString().replace(/\/$/, '');
        const baseInput = document.getElementById('zc-base-url') as HTMLInputElement | null;
        if (baseInput) baseInput.value = formState.baseUrl;
      } catch {
        formState.baseUrl = `http://127.0.0.1:${cleanPort}`;
      }
    }
  });
  bindInput('zc-base-url', (v) => (formState.baseUrl = v));
  bindInput('zc-api-key', (v) => (formState.apiKey = v));
  bindInput('zc-model-id', (v) => (formState.modelId = v));
  bindInput('zc-ctx-win', (v) => (formState.contextWindowTokens = v));
  bindInput('zc-resp-budget', (v) => (formState.responseBudgetTokens = v));
  bindInput('zc-timeout', (v) => (formState.requestTimeoutMs = v));
  bindInput('zc-temp', (v) => (formState.temperature = v));
  bindInput('zc-top-p', (v) => (formState.topP = v));

  const discoveredEl = document.getElementById('zc-discovered') as HTMLSelectElement | null;
  if (discoveredEl) {
    discoveredEl.onchange = () => {
      if (discoveredEl.value) {
        formState.modelId = discoveredEl.value;
        const mInput = document.getElementById('zc-model-id') as HTMLInputElement | null;
        if (mInput) mInput.value = formState.modelId;
      }
    };
  }

  const bindCheck = (id: string, onChange: (checked: boolean) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.onchange = () => onChange(el.checked);
  };
  bindCheck('zc-cap-tools', (c) => (formState.nativeTools = c));
  bindCheck('zc-cap-stream', (c) => (formState.streaming = c));
  bindCheck('zc-cap-lan', (c) => (formState.allowLan = c));

  const discoverBtn = document.getElementById('zc-discover-btn');
  if (discoverBtn) {
    discoverBtn.onclick = () => {
      discoveryError = null;
      post({ type: 'discoverModels', payload: buildFormPayload(false) });
    };
  }

  const testConnBtn = document.getElementById('zc-test-conn');
  if (testConnBtn) {
    testConnBtn.onclick = () => {
      lastConnTest = null;
      isTestingConnection = true;
      connTestStartedAt = Date.now();
      render();
      document.getElementById('zc-conn-status')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      post({ type: 'testConnection', payload: buildFormPayload(false) });
    };
  }

  const saveProfBtn = document.getElementById('zc-save-profile');
  if (saveProfBtn) {
    saveProfBtn.onclick = () => {
      post({ type: 'saveProfile', payload: buildFormPayload(true) });
    };
  }

  const backChatBtn = document.getElementById('zc-back-chat');
  if (backChatBtn) {
    backChatBtn.onclick = () => {
      activeView = 'chat';
      render();
    };
  }

  const newProfBtn = document.getElementById('zc-new-profile');
  if (newProfBtn) {
    newProfBtn.onclick = () => {
      formState.editingId = undefined;
      loadPresetIntoForm('ollama-local');
      render();
    };
  }

  document.querySelectorAll<HTMLButtonElement>('[data-edit-profile]').forEach((btn) => {
    btn.onclick = () => {
      const p = state?.profiles.find((x) => x.id === btn.dataset.editProfile);
      if (p) {
        loadProfileIntoForm(p);
        render();
      }
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-del-profile]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.delProfile) {
        post({ type: 'deleteProfile', profileId: btn.dataset.delProfile });
      }
    };
  });

  // Main Chat Events
  const profileSelect = document.getElementById('zc-profile-select') as HTMLSelectElement | null;
  if (profileSelect) {
    profileSelect.onchange = () => post({ type: 'selectProfile', profileId: profileSelect.value });
  }

  const inlineModel = document.getElementById('zc-inline-model') as HTMLInputElement | null;
  if (inlineModel && state?.activeProfileId) {
    const pid = state.activeProfileId;
    inlineModel.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        post({ type: 'updateModelId', profileId: pid, modelId: inlineModel.value });
      }
    };
    inlineModel.onchange = () => {
      post({ type: 'updateModelId', profileId: pid, modelId: inlineModel.value });
    };
    inlineModel.onblur = () => {
      post({ type: 'updateModelId', profileId: pid, modelId: inlineModel.value });
    };
  }

  const refreshModelsBtn = document.getElementById('zc-refresh-models');
  if (refreshModelsBtn) {
    refreshModelsBtn.onclick = () => post({ type: 'refreshActiveModels' });
  }

  const openProfilesBtn = document.getElementById('zc-open-profiles');
  if (openProfilesBtn) {
    openProfilesBtn.onclick = () => {
      const active = state?.profiles.find((p) => p.id === state?.activeProfileId);
      if (active) loadProfileIntoForm(active);
      activeView = 'profiles';
      render();
    };
  }

  const localOnlyBtn = document.getElementById('zc-local-only-btn');
  if (localOnlyBtn && state) {
    localOnlyBtn.onclick = () => post({ type: 'toggleLocalOnly', enabled: !state!.localOnly });
  }

  const histBtn = document.getElementById('zc-toggle-history');
  if (histBtn) {
    histBtn.onclick = () => {
      activeDrawer = activeDrawer === 'history' ? 'none' : 'history';
      render();
    };
  }

  const ctxBtn = document.getElementById('zc-toggle-context');
  if (ctxBtn) {
    ctxBtn.onclick = () => {
      activeDrawer = activeDrawer === 'context' ? 'none' : 'context';
      render();
    };
  }

  const closeDrawer = document.getElementById('zc-close-drawer');
  if (closeDrawer) {
    closeDrawer.onclick = () => {
      activeDrawer = 'none';
      render();
    };
  }

  const newChatBtn = document.getElementById('zc-new-chat');
  if (newChatBtn) {
    newChatBtn.onclick = () => post({ type: 'newConversation' });
  }

  const undoBtn = document.getElementById('zc-undo-btn');
  if (undoBtn) {
    undoBtn.onclick = () => post({ type: 'undoLastEdit' });
  }

  document.querySelectorAll<HTMLButtonElement>('[data-set-mode]').forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.setMode as AgentMode;
      post({ type: 'setMode', mode });
    };
  });

  const approvePlanBtn = document.getElementById('zc-approve-plan');
  if (approvePlanBtn) {
    approvePlanBtn.onclick = () => {
      const editor = document.getElementById('zc-plan-editor') as HTMLTextAreaElement | null;
      post({ type: 'approvePlan', editedPlan: editor?.value });
    };
  }

  document.querySelectorAll<HTMLButtonElement>('[data-approve-tool]').forEach((btn) => {
    btn.onclick = () => {
      post({
        type: 'approveTool',
        approvalId: btn.dataset.approveTool!,
        approved: btn.dataset.approved === 'true',
      });
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-diff]').forEach((btn) => {
    btn.onclick = () => post({ type: 'openDiff', proposalId: btn.dataset.openDiff! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-accept-prop]').forEach((btn) => {
    btn.onclick = () => post({ type: 'acceptProposal', proposalId: btn.dataset.acceptProp! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-reject-prop]').forEach((btn) => {
    btn.onclick = () => post({ type: 'rejectProposal', proposalId: btn.dataset.rejectProp! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-attach]').forEach((btn) => {
    btn.onclick = () =>
      post({
        type: 'attachContext',
        kind: btn.dataset.attach as 'file' | 'prd' | 'selection' | 'diagnostics' | 'git-diff',
      });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-starter-prompt]').forEach((btn) => {
    btn.onclick = () => {
      const promptText = btn.dataset.starterPrompt;
      if (promptText) {
        streamingTextById = {};
        post({ type: 'sendMessage', text: promptText });
      }
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-starter-attach]').forEach((btn) => {
    btn.onclick = () => {
      const kind = btn.dataset.starterAttach as 'prd' | 'file';
      if (kind) {
        post({ type: 'attachContext', kind });
      }
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-remove-att]').forEach((btn) => {
    btn.onclick = () => post({ type: 'removeAttachment', attachmentId: btn.dataset.removeAtt! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-select-conv]').forEach((btn) => {
    btn.onclick = () => {
      post({ type: 'selectConversation', conversationId: btn.dataset.selectConv! });
      activeDrawer = 'none';
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-rename-conv]').forEach((btn) => {
    btn.onclick = () => {
      const next = window.prompt('Rename conversation:', btn.dataset.convTitle ?? '');
      if (next && next.trim()) {
        post({ type: 'renameConversation', conversationId: btn.dataset.renameConv!, title: next.trim() });
      }
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-export-conv]').forEach((btn) => {
    btn.onclick = () => post({ type: 'exportConversation', conversationId: btn.dataset.exportConv! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-del-conv]').forEach((btn) => {
    btn.onclick = () => post({ type: 'deleteConversation', conversationId: btn.dataset.delConv! });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-copy-code]').forEach((btn) => {
    btn.onclick = () => {
      const codeEl = document.querySelector(`[data-code-id="${btn.dataset.copyCode}"]`);
      if (codeEl && navigator.clipboard) {
        void navigator.clipboard.writeText(codeEl.textContent ?? '');
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
      }
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-wrap-code]').forEach((btn) => {
    btn.onclick = () => {
      const pre = document.getElementById(`pre-${btn.dataset.wrapCode}`);
      if (!pre) return;
      const nowrap = pre.classList.toggle('zc-pre-nowrap');
      btn.textContent = nowrap ? 'Wrap' : 'No-Wrap';
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-toggle-expand]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleExpand;
      if (!id) return;
      if (expandedMessages.has(id)) expandedMessages.delete(id);
      else expandedMessages.add(id);
      forceScrollToBottom = false;
      render();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-msg]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.openMsg;
      const msg = state?.conversation.messages.find((m) => m.id === id);
      if (!msg) return;
      post({
        type: 'openTextInEditor',
        title: msg.role === 'tool' ? `Tool: ${msg.toolName ?? 'output'}` : `Free Code ${msg.role} message`,
        content: msg.content,
        language: msg.role === 'tool' ? 'plaintext' : 'markdown',
      });
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-copy-msg]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.copyMsg;
      const msg = state?.conversation.messages.find((m) => m.id === id);
      if (msg && navigator.clipboard) {
        void navigator.clipboard.writeText(msg.content);
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
      }
    };
  });

  const stopBtn = document.getElementById('zc-stop-btn');
  if (stopBtn) {
    stopBtn.onclick = () => post({ type: 'stopGeneration' });
  }

  const regenBtn = document.getElementById('zc-regen-btn');
  if (regenBtn) {
    regenBtn.onclick = () => post({ type: 'regenerate' });
  }

  const promptEl = document.getElementById('zc-prompt') as HTMLTextAreaElement | null;
  const sendBtn = document.getElementById('zc-send-btn');
  const doSend = () => {
    if (!promptEl) return;
    const text = promptEl.value.trim();
    if (!text) return;
    if (draftSaveTimer !== null) {
      window.clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    forceScrollToBottom = true;
    streamingTextById = {};
    post({ type: 'sendMessage', text });
  };
  if (sendBtn) sendBtn.onclick = doSend;
  if (promptEl) {
    promptEl.oninput = () => {
      const sizeEl = document.getElementById('zc-draft-size');
      if (sizeEl) {
        sizeEl.textContent = promptEl.value.length > 1000 ? `${(promptEl.value.length / 1024).toFixed(1)} KB` : '';
      }
      if (draftSaveTimer !== null) window.clearTimeout(draftSaveTimer);
      draftSaveTimer = window.setTimeout(() => {
        draftSaveTimer = null;
        post({ type: 'saveDraft', text: promptEl.value });
      }, 350);
    };
    promptEl.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        doSend();
      }
    };
  }
}

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'state') {
    const wasSetup = activeView === 'setup';
    state = msg.state;
    if (!state.isStreaming) {
      streamingTextById = {};
    }
    if (state.setupRequired && !wasSetup && state.profiles.length === 0) {
      activeView = 'setup';
      // Auto-discover existing local models (e.g. Ollama / LM Studio) on first-run setup
      if (formState.stepKind === 'local') {
        post({ type: 'discoverModels', payload: buildFormPayload(false) });
      }
    } else if (!state.setupRequired && activeView === 'setup' && state.profiles.length > 0) {
      activeView = 'chat';
    }
    render();
  } else if (msg.type === 'streamDelta') {
    const isNewBubble = !(msg.messageId in streamingTextById);
    streamingTextById[msg.messageId] = msg.fullText;
    // Fast-path in-place DOM update avoids destroying/rebuilding the entire sidebar on every token
    const liveEl = document.getElementById(`zc-stream-body-${msg.messageId}`);
    if (!isNewBubble && liveEl && activeView === 'chat') {
      const thread = document.getElementById('zc-thread');
      const nearBottom = thread
        ? thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90
        : true;
      liveEl.innerHTML = renderMarkdown(msg.fullText);
      if (thread && nearBottom) {
        thread.scrollTop = thread.scrollHeight;
      }
    } else {
      render();
    }
  } else if (msg.type === 'connectionTestResult') {
    isTestingConnection = false;
    connTestStartedAt = null;
    lastConnTest = msg.result;
    if (msg.result.discoveredModels && msg.result.discoveredModels.length > 0) {
      discoveredModels = msg.result.discoveredModels;
    }
    render();
    document.getElementById('zc-conn-status')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } else if (msg.type === 'modelsDiscovered') {
    discoveredModels = msg.models;
    discoveryError = msg.error ?? null;
    // Prefer local chat/coding models over :cloud or embedding models when auto-filling a placeholder
    if (
      discoveredModels.length > 0 &&
      (!formState.modelId.trim() ||
        ((formState.modelId === 'qwen2.5-coder:7b' || formState.modelId === 'local-model') &&
          !discoveredModels.some((m) => m.id === formState.modelId)))
    ) {
      const preferred =
        discoveredModels.find(
          (m) => !m.id.toLowerCase().includes(':cloud') && !m.id.toLowerCase().includes('embedding')
        ) ?? discoveredModels[0];
      formState.modelId = preferred.id;
    }
    render();
  } else if (msg.type === 'openView') {
    activeView = msg.view;
    if (msg.view === 'profiles') {
      const active = state?.profiles.find((p) => p.id === state?.activeProfileId);
      if (active) loadProfileIntoForm(active);
    }
    if ((msg.view === 'setup' || msg.view === 'profiles') && formState.stepKind === 'local') {
      post({ type: 'discoverModels', payload: buildFormPayload(false) });
    }
    render();
  }
});

post({ type: 'ready' });
