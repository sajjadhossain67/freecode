import {
  AgentMode,
  ConnectionTestResult,
  ContextInspection,
  Conversation,
  EditProposal,
  ModelInfo,
  ProtocolFamily,
  ProviderCapabilities,
  ProviderProfile,
  SamplingSettings,
  ToolActivityItem,
} from '../types';
import { ProviderPreset, WorkflowPreset, WorkflowPresetId } from '../providers/registry';
import { ModelRecommendation } from '../agent/modelAdvisor';

export interface SaveProfilePayload {
  id?: string;
  name: string;
  kind: 'local' | 'remote';
  protocol: ProtocolFamily;
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  clearApiKey?: boolean;
  allowLan?: boolean;
  capabilities?: Partial<ProviderCapabilities>;
  capabilityOverrides?: Partial<ProviderCapabilities>;
  contextWindowTokens?: number;
  responseBudgetTokens?: number;
  requestTimeoutMs?: number;
  sampling?: SamplingSettings;
  customHeaders?: Record<string, string>;
  sensitiveHeaders?: Record<string, string>;
  completeSetup?: boolean;
}

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'sendMessage'; text: string }
  | { type: 'saveDraft'; text: string }
  | { type: 'stopGeneration' }
  | { type: 'regenerate' }
  | { type: 'setMode'; mode: AgentMode }
  | { type: 'approvePlan'; editedPlan?: string }
  | { type: 'toggleLocalOnly'; enabled: boolean }
  | { type: 'selectProfile'; profileId: string }
  | { type: 'updateModelId'; profileId: string; modelId: string }
  | { type: 'saveProfile'; payload: SaveProfilePayload }
  | { type: 'deleteProfile'; profileId: string }
  | { type: 'testConnection'; payload: SaveProfilePayload }
  | { type: 'discoverModels'; payload: SaveProfilePayload }
  | { type: 'refreshActiveModels' }
  | { type: 'newConversation' }
  | { type: 'selectConversation'; conversationId: string }
  | { type: 'renameConversation'; conversationId: string; title: string }
  | { type: 'deleteConversation'; conversationId: string }
  | { type: 'exportConversation'; conversationId: string }
  | { type: 'attachContext'; kind: 'file' | 'prd' | 'selection' | 'diagnostics' | 'git-diff' }
  | { type: 'removeAttachment'; attachmentId: string }
  | { type: 'approveTool'; approvalId: string; approved: boolean }
  | { type: 'openDiff'; proposalId: string }
  | { type: 'acceptProposal'; proposalId: string }
  | { type: 'rejectProposal'; proposalId: string }
  | { type: 'acceptAllProposals' }
  | { type: 'rejectAllProposals' }
  | { type: 'undoLastEdit' }
  | { type: 'undoEditById'; undoId: string }
  | { type: 'openSettingsView'; open: boolean }
  | { type: 'openTextInEditor'; title: string; content: string; language?: string }
  | { type: 'openFileInEditor'; relativePath: string; line?: number }
  | { type: 'searchFiles'; query: string }
  | { type: 'attachFilePath'; relativePath: string }
  | { type: 'compactConversation' }
  | { type: 'setWorkflowPreset'; presetId: WorkflowPresetId }
  | { type: 'dismissModelRecommendation' };

export interface PendingApprovalUI {
  approvalId: string;
  toolName: string;
  category: 'read' | 'write' | 'command';
  summary: string;
  affectedPaths: string[];
  proposalId?: string;
  diffText?: string;
  commandDetails?: {
    command: string;
    shell: string;
    cwd: string;
    localOnlyNetworkNote: string;
  };
}

export interface SidebarStateSnapshot {
  setupRequired: boolean;
  presets: ProviderPreset[];
  workflowPresets: WorkflowPreset[];
  activeWorkflowPreset: WorkflowPresetId;
  modelRecommendation?: ModelRecommendation;
  profiles: ProviderProfile[];
  activeProfileId?: string;
  activeDestinationHost?: string;
  discoveredModels: ModelInfo[];
  providerSwitchNotice?: {
    fromHost: string;
    toHost: string;
    toProfileName: string;
    toModelId: string;
  };
  localOnly: boolean;
  allowLanServers: boolean;
  workspaceTrusted: boolean;
  workspaceNames: string[];
  conversation: Conversation;
  conversations: Array<{ id: string; title: string; updatedAt: number; mode: AgentMode; messageCount: number }>;
  pendingProposals: EditProposal[];
  pendingApproval?: PendingApprovalUI;
  contextInspection?: ContextInspection;
  isStreaming: boolean;
  statusText?: string;
  streamStartedAt?: number;
  undoCount: number;
  checkpoints: Array<{ id: string; relativePath: string; kind: string; summary: string; timestamp: number }>;
  lastNotice?: { level: 'info' | 'warning' | 'error'; text: string };
}

export type HostToWebviewMessage =
  | { type: 'state'; state: SidebarStateSnapshot }
  | { type: 'streamDelta'; messageId: string; delta: string; fullText: string }
  | { type: 'activityUpdate'; activity: ToolActivityItem }
  | { type: 'connectionTestResult'; result: ConnectionTestResult }
  | { type: 'modelsDiscovered'; models: ModelInfo[]; error?: string }
  | { type: 'fileSuggestions'; query: string; items: Array<{ label: string; path: string; rootName?: string }> }
  | { type: 'openView'; view: 'chat' | 'setup' | 'profiles' };

const ALLOWED_TYPES = new Set<WebviewToHostMessage['type']>([
  'ready',
  'sendMessage',
  'saveDraft',
  'stopGeneration',
  'regenerate',
  'setMode',
  'approvePlan',
  'toggleLocalOnly',
  'selectProfile',
  'updateModelId',
  'saveProfile',
  'deleteProfile',
  'testConnection',
  'discoverModels',
  'refreshActiveModels',
  'newConversation',
  'selectConversation',
  'renameConversation',
  'deleteConversation',
  'exportConversation',
  'attachContext',
  'removeAttachment',
  'approveTool',
  'openDiff',
  'acceptProposal',
  'rejectProposal',
  'acceptAllProposals',
  'rejectAllProposals',
  'undoLastEdit',
  'undoEditById',
  'openSettingsView',
  'openTextInEditor',
  'openFileInEditor',
  'searchFiles',
  'attachFilePath',
  'compactConversation',
  'setWorkflowPreset',
  'dismissModelRecommendation',
]);

/**
 * Strictly validates incoming messages from the webview before the extension host acts on them.
 */
export function validateWebviewMessage(raw: unknown): WebviewToHostMessage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const msg = raw as Record<string, unknown>;
  if (typeof msg.type !== 'string' || !ALLOWED_TYPES.has(msg.type as WebviewToHostMessage['type'])) {
    return undefined;
  }

  switch (msg.type) {
    case 'ready':
    case 'stopGeneration':
    case 'regenerate':
    case 'newConversation':
    case 'undoLastEdit':
    case 'refreshActiveModels':
    case 'acceptAllProposals':
    case 'rejectAllProposals':
    case 'compactConversation':
    case 'dismissModelRecommendation':
      return { type: msg.type };
    case 'sendMessage':
    case 'saveDraft':
      if (typeof msg.text !== 'string') return undefined;
      return { type: msg.type, text: msg.text };
    case 'setMode':
      if (msg.mode !== 'ask' && msg.mode !== 'plan' && msg.mode !== 'agent') return undefined;
      return { type: 'setMode', mode: msg.mode };
    case 'approvePlan':
      return { type: 'approvePlan', editedPlan: typeof msg.editedPlan === 'string' ? msg.editedPlan : undefined };
    case 'toggleLocalOnly':
      if (typeof msg.enabled !== 'boolean') return undefined;
      return { type: 'toggleLocalOnly', enabled: msg.enabled };
    case 'selectProfile':
    case 'deleteProfile':
      if (typeof msg.profileId !== 'string') return undefined;
      return { type: msg.type, profileId: msg.profileId };
    case 'updateModelId':
      if (typeof msg.profileId !== 'string' || typeof msg.modelId !== 'string') return undefined;
      return { type: 'updateModelId', profileId: msg.profileId, modelId: msg.modelId };
    case 'saveProfile':
    case 'testConnection':
    case 'discoverModels':
      if (!msg.payload || typeof msg.payload !== 'object') return undefined;
      return { type: msg.type, payload: msg.payload as SaveProfilePayload };
    case 'selectConversation':
    case 'deleteConversation':
    case 'exportConversation':
      if (typeof msg.conversationId !== 'string') return undefined;
      return { type: msg.type, conversationId: msg.conversationId };
    case 'renameConversation':
      if (typeof msg.conversationId !== 'string' || typeof msg.title !== 'string') return undefined;
      return { type: 'renameConversation', conversationId: msg.conversationId, title: msg.title };
    case 'attachContext':
      if (!['file', 'prd', 'selection', 'diagnostics', 'git-diff'].includes(String(msg.kind))) return undefined;
      return { type: 'attachContext', kind: msg.kind as 'file' | 'prd' | 'selection' | 'diagnostics' | 'git-diff' };
    case 'removeAttachment':
      if (typeof msg.attachmentId !== 'string') return undefined;
      return { type: 'removeAttachment', attachmentId: msg.attachmentId };
    case 'approveTool':
      if (typeof msg.approvalId !== 'string' || typeof msg.approved !== 'boolean') return undefined;
      return { type: 'approveTool', approvalId: msg.approvalId, approved: msg.approved };
    case 'openDiff':
    case 'acceptProposal':
    case 'rejectProposal':
      if (typeof msg.proposalId !== 'string') return undefined;
      return { type: msg.type, proposalId: msg.proposalId };
    case 'openSettingsView':
      if (typeof msg.open !== 'boolean') return undefined;
      return { type: 'openSettingsView', open: msg.open };
    case 'openTextInEditor':
      if (typeof msg.title !== 'string' || typeof msg.content !== 'string') return undefined;
      return {
        type: 'openTextInEditor',
        title: msg.title,
        content: msg.content,
        language: typeof msg.language === 'string' ? msg.language : undefined,
      };
    case 'openFileInEditor':
      if (typeof msg.relativePath !== 'string') return undefined;
      return {
        type: 'openFileInEditor',
        relativePath: msg.relativePath,
        line: typeof msg.line === 'number' && Number.isFinite(msg.line) ? msg.line : undefined,
      };
    case 'searchFiles':
      if (typeof msg.query !== 'string') return undefined;
      return { type: 'searchFiles', query: msg.query };
    case 'attachFilePath':
      if (typeof msg.relativePath !== 'string') return undefined;
      return { type: 'attachFilePath', relativePath: msg.relativePath };
    case 'undoEditById':
      if (typeof msg.undoId !== 'string') return undefined;
      return { type: 'undoEditById', undoId: msg.undoId };
    case 'setWorkflowPreset':
      if (
        msg.presetId !== 'balanced' &&
        msg.presetId !== 'fast-local' &&
        msg.presetId !== 'deep-multirepo' &&
        msg.presetId !== 'strict-review'
      ) {
        return undefined;
      }
      return { type: 'setWorkflowPreset', presetId: msg.presetId };
    default:
      return undefined;
  }
}
