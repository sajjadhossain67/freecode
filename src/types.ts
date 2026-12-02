export type ProtocolFamily = 'ollama' | 'openai-compatible' | 'anthropic' | 'gemini';

export type AgentMode = 'ask' | 'plan' | 'agent';

export type ProviderErrorCode =
  | 'auth_failed'
  | 'model_not_found'
  | 'connection_refused'
  | 'rate_limited'
  | 'context_overflow'
  | 'unsupported_capability'
  | 'local_only_blocked'
  | 'timeout'
  | 'cancelled'
  | 'provider_refusal'
  | 'invalid_response'
  | 'unknown';

export interface ProviderCapabilities {
  nativeTools: boolean;
  streaming: boolean;
  modelDiscovery: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface SamplingSettings {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
}

export interface ProviderProfile {
  id: string;
  name: string;
  kind: 'local' | 'remote';
  protocol: ProtocolFamily;
  baseUrl: string;
  modelId: string;
  /** True when an API key is stored in VS Code SecretStorage (key itself is never persisted here). */
  hasApiKey: boolean;
  /** Header names whose values are stored in VS Code SecretStorage. */
  sensitiveHeaderNames: string[];
  /** Non-sensitive custom headers (e.g. X-Title). Sensitive headers like Authorization/X-API-Key are forced to SecretStorage. */
  customHeaders?: Record<string, string>;
  /** Explicit opt-in for private LAN inference hosts (RFC1918 / RFC4193). */
  allowLan?: boolean;
  capabilities: ProviderCapabilities;
  capabilityOverrides?: Partial<ProviderCapabilities>;
  contextWindowTokens?: number;
  responseBudgetTokens?: number;
  requestTimeoutMs?: number;
  sampling?: SamplingSettings;
}

export interface ResolvedCredentials {
  apiKey?: string;
  headers: Record<string, string>;
  sensitiveValues: string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, {
      type: string;
      description: string;
      enum?: string[];
      items?: { type: string };
    }>;
    required?: string[];
  };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  content: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  timestamp: number;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  usage?: TokenUsage;
  finishReason?: FinishReason;
  error?: SerializedProviderError;
  providerMeta?: {
    profileId: string;
    modelId: string;
    host: string;
    protocol: ProtocolFamily;
  };
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  authoritative: boolean;
}

export type FinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'content_filter'
  | 'refusal'
  | 'cancelled'
  | 'error'
  | 'unknown';

export interface SerializedProviderError {
  code: ProviderErrorCode;
  message: string;
  statusCode?: number;
  host?: string;
  modelId?: string;
  protocol?: ProtocolFamily;
  retryable: boolean;
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'tool_call_complete'; toolCall: ToolCall }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; finishReason: FinishReason; rawReason?: string }
  | { type: 'error'; error: SerializedProviderError };

export interface ModelInfo {
  id: string;
  name?: string;
  contextWindow?: number;
  supportsTools?: boolean;
  raw?: Record<string, unknown>;
}

export interface ConnectionTestResult {
  ok: boolean;
  host: string;
  modelId: string;
  protocol: ProtocolFamily;
  endpointUrl: string;
  latencyMs: number;
  sampleReply?: string;
  error?: SerializedProviderError;
  discoveredModels?: ModelInfo[];
}

export interface TransportPolicy {
  localOnly: boolean;
  allowLanServers: boolean;
}

export interface EditProposal {
  id: string;
  rootName: string;
  rootPath: string;
  relativePath: string;
  absolutePath: string;
  originalHash: string;
  originalContent: string;
  proposedContent: string;
  diffText: string;
  summary: string;
  status: 'pending' | 'applied' | 'rejected' | 'conflict';
  conflictMessage?: string;
  createdAt: number;
}

export interface FileOpProposal {
  id: string;
  operation: 'create' | 'rename' | 'delete';
  rootPath: string;
  relativePath: string;
  absolutePath: string;
  targetRelativePath?: string;
  targetAbsolutePath?: string;
  content?: string;
  summary: string;
  status: 'pending' | 'applied' | 'rejected' | 'conflict';
  createdAt: number;
}

export interface CommandExecutionRecord {
  id: string;
  command: string;
  shell: string;
  cwd: string;
  status: 'pending_approval' | 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'rejected';
  output: string;
  truncated: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  terminationConfirmed?: boolean;
  startedAt: number;
  finishedAt?: number;
}

export interface ContextAttachment {
  id: string;
  kind: 'file' | 'prd' | 'selection' | 'diagnostics' | 'git-diff';
  label: string;
  rootName?: string;
  relativePath?: string;
  rootPath?: string;
  startLine?: number;
  endLine?: number;
  content: string;
  estimatedTokens: number;
  truncated?: boolean;
}

export interface ContextInspection {
  items: Array<{
    kind: string;
    label: string;
    path?: string;
    range?: string;
    estimatedTokens: number;
  }>;
  historyMessagesCount: number;
  historyEstimatedTokens: number;
  summaryText?: string;
  summaryEstimatedTokens: number;
  totalEstimatedTokens: number;
  authoritativePromptTokens?: number;
  contextBudgetTokens: number;
}

export interface ToolActivityItem {
  id: string;
  toolName: string;
  summary: string;
  affectedPaths: string[];
  approvalState: 'auto_approved' | 'pending' | 'approved' | 'rejected' | 'blocked';
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked';
  outputPreview?: string;
  proposalId?: string;
  commandId?: string;
  commandDetails?: {
    command: string;
    shell: string;
    cwd: string;
    networkWarning: boolean;
  };
  undoAvailable?: boolean;
  timestamp: number;
}

export interface Conversation {
  id: string;
  title: string;
  workspaceKey: string;
  createdAt: number;
  updatedAt: number;
  mode: AgentMode;
  profileId: string;
  lastDestinationHost?: string;
  messages: ChatMessage[];
  activities: ToolActivityItem[];
  attachments: ContextAttachment[];
  summary?: string;
  planText?: string;
  planApproved?: boolean;
  draft?: string;
}

export interface AgentBudgets {
  maxSteps: number;
  maxDurationMs: number;
  maxOutputBytes: number;
  defaultCommandTimeoutMs: number;
}

export interface PermissionSettings {
  mode: AgentMode;
  workspaceTrusted: boolean;
  autoApproveReadOnly: boolean;
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  localOnly: boolean;
}
