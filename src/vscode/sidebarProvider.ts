import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AgentBudgets,
  AgentMode,
  ChatMessage,
  ConnectionTestResult,
  ContextAttachment,
  Conversation,
  PermissionSettings,
  ProviderProfile,
  ResolvedCredentials,
  TransportPolicy,
} from '../types';
import { AgentOrchestrator } from '../agent/orchestrator';
import { evaluateModelRecommendation, ModelRecommendation } from '../agent/modelAdvisor';
import { buildContextInspection, compactHistoryForBudget, estimateTokens } from '../context/contextManager';
import { PersistenceStore } from '../persistence/store';
import {
  createProfileFromPreset,
  getAllProviderPresets,
  getProviderAdapter,
  WORKFLOW_PRESETS,
  WorkflowPresetId,
} from '../providers/registry';
import { SecretManager } from '../security/secrets';
import { formatDestinationHost } from '../security/transport';
import { resolveScopedPath } from '../security/pathGuard';
import { discoverNestedGitRepos, summarizeWorkspaceArchitecture, ToolDispatcher } from '../tools/workspaceTools';
import { VSCodeWorkspaceHost } from './vscodeHost';
import {
  HostToWebviewMessage,
  PendingApprovalUI,
  SaveProfilePayload,
  SidebarStateSnapshot,
  validateWebviewMessage,
  WebviewToHostMessage,
} from '../webview/protocol';

interface PendingApprovalResolver {
  ui: PendingApprovalUI;
  resolve: (decision: { approved: boolean; reason?: string }) => void;
}

export class FreeCodeSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'freeCode.sidebarView';

  private view?: vscode.WebviewView;
  private activeConversation?: Conversation;
  private isStreaming = false;
  private streamStartedAt?: number;
  private statusText?: string;
  private lastNotice?: { level: 'info' | 'warning' | 'error'; text: string };
  private pendingApproval?: PendingApprovalResolver;
  private providerSwitchNotice?: SidebarStateSnapshot['providerSwitchNotice'];
  private modelRecommendation?: ModelRecommendation;
  private discoveredModelsByProfile = new Map<string, import('../types').ModelInfo[]>();

  public readonly dispatcher: ToolDispatcher;
  public readonly orchestrator: AgentOrchestrator;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly host: VSCodeWorkspaceHost,
    public readonly store: PersistenceStore,
    public readonly secrets: SecretManager,
    private readonly outputChannel: vscode.OutputChannel
  ) {
    this.dispatcher = new ToolDispatcher(host);
    this.orchestrator = new AgentOrchestrator(this.dispatcher);
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      ],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((raw) => {
      const msg = validateWebviewMessage(raw);
      if (!msg) {
        this.log('Rejected invalid message from webview.');
        return;
      }
      void this.handleMessage(msg).catch((err) => {
        const detail = this.secrets.redact(err instanceof Error ? err.message : String(err));
        this.log(`Unhandled error handling webview message "${msg.type}": ${detail}`);
        this.isStreaming = false;
        this.streamStartedAt = undefined;
        this.statusText = undefined;
        this.pendingApproval = undefined;
        this.lastNotice = { level: 'error', text: `Action failed: ${detail}` };
        void this.pushState();
      });
    });

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
  }

  public log(message: string): void {
    this.outputChannel.appendLine(`[${new Date().toISOString()}] ${this.secrets.redact(message)}`);
  }

  public async reveal(): Promise<void> {
    await vscode.commands.executeCommand('freeCode.sidebarView.focus');
  }

  public async openConfigureProvider(): Promise<void> {
    await this.reveal();
    const target = this.store.listProfiles().length === 0 ? 'setup' : 'profiles';
    this.postMessage({ type: 'openView', view: target });
  }

  public async startNewChat(): Promise<void> {
    const profile = this.store.getActiveProfile();
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const defaultMode = (cfg.get<AgentMode>('defaultMode') ?? 'ask') as AgentMode;
    this.activeConversation = await this.store.createConversation({
      workspaceKey: this.getWorkspaceKey(),
      mode: defaultMode,
      profileId: profile?.id ?? '',
    });
    this.providerSwitchNotice = undefined;
    this.lastNotice = undefined;
    await this.pushState();
  }

  public async testActiveConnection(): Promise<ConnectionTestResult | undefined> {
    const profile = this.store.getActiveProfile();
    if (!profile) {
      this.lastNotice = { level: 'warning', text: 'Configure a provider profile before testing connection.' };
      await this.pushState();
      return undefined;
    }
    const creds = await this.secrets.resolveCredentials(profile);
    const adapter = getProviderAdapter(profile.protocol);
    const result = await adapter.testConnection({
      profile,
      credentials: creds,
      policy: this.getTransportPolicy(),
    });
    this.postMessage({ type: 'connectionTestResult', result });
    this.lastNotice = result.ok
      ? {
          level: 'info',
          text: `Connected to ${result.host} using ${result.protocol} (${result.modelId}) in ${result.latencyMs} ms.`,
        }
      : {
          level: 'error',
          text: `Connection test failed (${result.error?.code ?? 'error'}): ${this.secrets.redact(
            result.error?.message ?? 'Unknown error',
            creds.sensitiveValues
          )}`,
        };
    await this.pushState();
    return result;
  }

  public async attachSelectionAndPrompt(mode: AgentMode, promptPrefix: string): Promise<void> {
    await this.reveal();
    const conv = await this.ensureConversation();
    conv.mode = mode;
    const attached = await this.captureSelectionAttachment();
    if (attached) {
      conv.attachments.push(attached);
      conv.draft = promptPrefix;
      await this.store.saveConversation(conv);
      await this.pushState();
    } else {
      this.lastNotice = { level: 'warning', text: 'Select code in an editor first.' };
      await this.pushState();
    }
  }

  public async reviewPendingDiff(): Promise<void> {
    const pending = this.dispatcher.getPendingProposals();
    if (pending.length === 0) {
      vscode.window.showInformationMessage('Free Code: No pending edit proposals to review.');
      return;
    }
    const proposal = pending[pending.length - 1];
    await this.host.showDiffPreview(proposal);
    const choice = await vscode.window.showInformationMessage(
      `Free Code proposal for ${proposal.relativePath}: ${proposal.summary}`,
      'Accept Edit',
      'Reject Edit'
    );
    if (choice === 'Accept Edit') {
      await this.handleAcceptProposal(proposal.id);
    } else if (choice === 'Reject Edit') {
      await this.handleRejectProposal(proposal.id);
    }
  }

  public async undoLastEdit(): Promise<void> {
    const outcome = await this.dispatcher.undoLastEdit();
    if (outcome.ok) {
      this.lastNotice = { level: 'info', text: outcome.message };
      vscode.window.showInformationMessage(`Free Code: ${outcome.message}`);
    } else if (outcome.conflict && outcome.entry && outcome.currentContent !== undefined && outcome.restoreContent !== undefined) {
      this.lastNotice = { level: 'warning', text: outcome.message };
      // Show conflict diff so user can inspect their newer edits vs Free Code's restore point
      await this.host.showDiffPreview({
        id: `conflict_${Date.now()}`,
        rootName: '',
        rootPath: '',
        relativePath: `${outcome.entry.relativePath} (Undo Conflict)`,
        absolutePath: outcome.entry.absolutePath,
        originalHash: '',
        originalContent: outcome.currentContent,
        proposedContent: outcome.restoreContent,
        diffText: '',
        summary: 'Undo conflict preview',
        status: 'conflict',
        createdAt: Date.now(),
      });
      vscode.window.showWarningMessage(`Free Code: ${outcome.message}`);
    } else {
      this.lastNotice = { level: 'warning', text: outcome.message };
      vscode.window.showWarningMessage(`Free Code: ${outcome.message}`);
    }
    await this.pushState();
  }

  public async toggleLocalOnly(explicitValue?: boolean): Promise<boolean> {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const current = Boolean(cfg.get<boolean>('localOnly', false));
    const next = explicitValue !== undefined ? explicitValue : !current;
    await cfg.update('localOnly', next, vscode.ConfigurationTarget.Global);
    this.lastNotice = {
      level: 'info',
      text: next
        ? 'Local-Only mode enabled. Free Code will only connect to loopback endpoints.'
        : 'Local-Only mode disabled. Remote endpoints are permitted according to profile settings.',
    };
    await this.pushState();
    return next;
  }

  public getTransportPolicy(): TransportPolicy {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    return {
      localOnly: Boolean(cfg.get<boolean>('localOnly', false)),
      allowLanServers: Boolean(cfg.get<boolean>('allowLanServers', false)),
    };
  }

  public getBudgets(): AgentBudgets {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const presetId = (cfg.get<WorkflowPresetId>('workflowPreset') ?? 'balanced') as WorkflowPresetId;
    const preset = WORKFLOW_PRESETS.find((w) => w.id === presetId);
    const inspectedSteps = cfg.inspect<number>('maxAgentSteps');
    const maxSteps =
      inspectedSteps?.globalValue ??
      inspectedSteps?.workspaceValue ??
      preset?.maxAgentSteps ??
      Number(cfg.get<number>('maxAgentSteps', 50));
    return {
      maxSteps: Number(maxSteps),
      maxDurationMs: Number(cfg.get<number>('maxAgentDurationMs', 0)),
      maxOutputBytes: Number(cfg.get<number>('maxOutputBytes', 262_144)),
      defaultCommandTimeoutMs: Number(cfg.get<number>('defaultCommandTimeoutMs', 0)),
    };
  }

  public getPermissionSettings(mode: AgentMode): PermissionSettings {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const presetId = (cfg.get<WorkflowPresetId>('workflowPreset') ?? 'balanced') as WorkflowPresetId;
    const preset = WORKFLOW_PRESETS.find((w) => w.id === presetId);
    const inspectedEdits = cfg.inspect<boolean>('autoApproveEdits');
    const autoApproveEdits =
      inspectedEdits?.globalValue ??
      inspectedEdits?.workspaceValue ??
      preset?.autoApproveEdits ??
      Boolean(cfg.get<boolean>('autoApproveEdits', false));
    return {
      mode,
      workspaceTrusted: this.host.isWorkspaceTrusted(),
      autoApproveReadOnly: Boolean(cfg.get<boolean>('autoApproveReadOnly', true)),
      autoApproveEdits: Boolean(autoApproveEdits),
      autoApproveCommands: Boolean(cfg.get<boolean>('autoApproveCommands', false)),
      localOnly: Boolean(cfg.get<boolean>('localOnly', false)),
    };
  }

  private getEffectivePresets() {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const custom = cfg.get<unknown[]>('customPresets', []);
    return getAllProviderPresets(custom);
  }

  private getActiveWorkflowPreset(): WorkflowPresetId {
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const raw = cfg.get<string>('workflowPreset', 'balanced');
    return WORKFLOW_PRESETS.some((w) => w.id === raw) ? (raw as WorkflowPresetId) : 'balanced';
  }

  private getWorkspaceKey(): string {
    const roots = this.host.getWorkspaceRoots();
    return roots.map((r) => r.fsPath).join('|') || 'no-workspace';
  }

  private async ensureConversation(): Promise<Conversation> {
    if (this.activeConversation) return this.activeConversation;
    const existing = this.store.listConversations();
    if (existing.length > 0) {
      this.activeConversation = existing[0];
      return this.activeConversation;
    }
    const cfg = vscode.workspace.getConfiguration('freeCode');
    const defaultMode = (cfg.get<AgentMode>('defaultMode') ?? 'ask') as AgentMode;
    this.activeConversation = await this.store.createConversation({
      workspaceKey: this.getWorkspaceKey(),
      mode: defaultMode,
      profileId: this.store.getActiveProfileId() ?? '',
    });
    return this.activeConversation;
  }

  private postMessage(msg: HostToWebviewMessage): void {
    this.view?.webview.postMessage(msg);
  }

  public async pushState(): Promise<void> {
    const conv = await this.ensureConversation();
    const profiles = this.store.listProfiles();
    const activeProfile = this.store.getActiveProfile();
    const policy = this.getTransportPolicy();
    const allConvs = this.store.listConversations();

    const state: SidebarStateSnapshot = {
      setupRequired: !this.store.isSetupCompleted() || profiles.length === 0,
      presets: this.getEffectivePresets(),
      workflowPresets: WORKFLOW_PRESETS,
      activeWorkflowPreset: this.getActiveWorkflowPreset(),
      modelRecommendation: this.modelRecommendation,
      profiles,
      activeProfileId: activeProfile?.id,
      activeDestinationHost: activeProfile ? formatDestinationHost(activeProfile.baseUrl) : undefined,
      discoveredModels: activeProfile ? this.discoveredModelsByProfile.get(activeProfile.id) ?? [] : [],
      providerSwitchNotice: this.providerSwitchNotice,
      localOnly: policy.localOnly,
      allowLanServers: policy.allowLanServers,
      workspaceTrusted: this.host.isWorkspaceTrusted(),
      workspaceNames: this.host.getWorkspaceRoots().map((r) => r.name),
      conversation: conv,
      conversations: allConvs.map((c) => ({
        id: c.id,
        title: c.title,
        updatedAt: c.updatedAt,
        mode: c.mode,
        messageCount: c.messages.length,
      })),
      pendingProposals: this.dispatcher.getPendingProposals(),
      pendingApproval: this.pendingApproval?.ui,
      contextInspection: activeProfile
        ? buildContextInspection(conv.messages, conv.attachments, activeProfile, conv.summary)
        : undefined,
      isStreaming: this.isStreaming,
      statusText: this.statusText,
      streamStartedAt: this.streamStartedAt,
      undoCount: this.dispatcher.undoManager.listEntries().length,
      checkpoints: this.dispatcher.undoManager
        .listEntries()
        .slice(-12)
        .reverse()
        .map((e) => ({
          id: e.id,
          relativePath: e.relativePath,
          kind: e.kind,
          summary: e.summary,
          timestamp: e.timestamp,
        })),
      lastNotice: this.lastNotice,
    };

    this.postMessage({ type: 'state', state });
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.pushState();
        void this.refreshActiveProfileModels(true);
        return;

      case 'saveDraft': {
        const conv = await this.ensureConversation();
        conv.draft = msg.text;
        await this.store.saveConversation(conv);
        return;
      }

      case 'sendMessage':
        await this.handleSendMessage(msg.text);
        return;

      case 'stopGeneration':
        await this.handleStop();
        return;

      case 'regenerate':
        await this.handleRegenerate();
        return;

      case 'setMode': {
        const conv = await this.ensureConversation();
        conv.mode = msg.mode;
        await this.store.saveConversation(conv);
        await this.pushState();
        return;
      }

      case 'approvePlan': {
        const conv = await this.ensureConversation();
        if (msg.editedPlan !== undefined) {
          conv.planText = msg.editedPlan;
        }
        conv.planApproved = true;
        conv.mode = 'agent';
        await this.store.saveConversation(conv);
        this.lastNotice = { level: 'info', text: 'Plan approved. Switched to Agent mode.' };
        await this.pushState();
        return;
      }

      case 'toggleLocalOnly':
        await this.toggleLocalOnly(msg.enabled);
        return;

      case 'selectProfile':
        await this.handleSelectProfile(msg.profileId);
        return;

      case 'updateModelId':
        await this.handleUpdateModelId(msg.profileId, msg.modelId);
        return;

      case 'saveProfile':
        await this.handleSaveProfile(msg.payload);
        return;

      case 'deleteProfile':
        await this.store.deleteProfile(msg.profileId);
        this.lastNotice = { level: 'info', text: 'Profile deleted.' };
        await this.pushState();
        return;

      case 'testConnection':
        await this.handleTestConnectionPayload(msg.payload);
        return;

      case 'discoverModels':
        await this.handleDiscoverModels(msg.payload);
        return;

      case 'refreshActiveModels':
        await this.refreshActiveProfileModels(false);
        return;

      case 'newConversation':
        await this.startNewChat();
        return;

      case 'selectConversation': {
        const found = this.store.getConversation(msg.conversationId);
        if (found) {
          this.activeConversation = found;
          this.providerSwitchNotice = undefined;
          await this.pushState();
        }
        return;
      }

      case 'renameConversation':
        await this.store.renameConversation(msg.conversationId, msg.title);
        if (this.activeConversation?.id === msg.conversationId) {
          this.activeConversation.title = msg.title.trim() || this.activeConversation.title;
        }
        await this.pushState();
        return;

      case 'deleteConversation':
        await this.store.deleteConversation(msg.conversationId);
        if (this.activeConversation?.id === msg.conversationId) {
          this.activeConversation = undefined;
        }
        await this.pushState();
        return;

      case 'exportConversation':
        await this.handleExportConversation(msg.conversationId);
        return;

      case 'attachContext':
        await this.handleAttachContext(msg.kind);
        return;

      case 'removeAttachment': {
        const conv = await this.ensureConversation();
        conv.attachments = conv.attachments.filter((a) => a.id !== msg.attachmentId);
        await this.store.saveConversation(conv);
        await this.pushState();
        return;
      }

      case 'approveTool':
        if (this.pendingApproval && this.pendingApproval.ui.approvalId === msg.approvalId) {
          const resolver = this.pendingApproval;
          this.pendingApproval = undefined;
          resolver.resolve({ approved: msg.approved });
          await this.pushState();
        }
        return;

      case 'openDiff': {
        const proposal = this.dispatcher.getProposal(msg.proposalId);
        if (proposal) {
          await this.host.showDiffPreview(proposal);
        }
        return;
      }

      case 'acceptProposal':
        await this.handleAcceptProposal(msg.proposalId);
        return;

      case 'rejectProposal':
        await this.handleRejectProposal(msg.proposalId);
        return;

      case 'acceptAllProposals': {
        const pending = this.dispatcher.getPendingProposals();
        let applied = 0;
        const errors: string[] = [];
        for (const p of pending) {
          const res = await this.dispatcher.acceptProposal(p.id);
          if (res.ok) applied++;
          else errors.push(res.message);
        }
        this.lastNotice = {
          level: errors.length > 0 ? 'warning' : 'info',
          text:
            errors.length > 0
              ? `Applied ${applied} edit(s); ${errors.length} failed: ${errors[0]}`
              : `Applied all ${applied} pending edit(s).`,
        };
        await this.pushState();
        return;
      }

      case 'rejectAllProposals': {
        const pending = this.dispatcher.getPendingProposals();
        for (const p of pending) {
          this.dispatcher.rejectProposal(p.id);
        }
        this.lastNotice = { level: 'info', text: `Rejected ${pending.length} pending edit proposal(s).` };
        await this.pushState();
        return;
      }

      case 'undoLastEdit':
        await this.undoLastEdit();
        return;

      case 'undoEditById': {
        const outcome = await this.dispatcher.undoEditById(msg.undoId);
        this.lastNotice = {
          level: outcome.ok ? 'info' : 'warning',
          text: outcome.message,
        };
        await this.pushState();
        return;
      }

      case 'openSettingsView':
        this.postMessage({ type: 'openView', view: msg.open ? 'profiles' : 'chat' });
        return;

      case 'openTextInEditor': {
        const doc = await vscode.workspace.openTextDocument({
          language: msg.language ?? 'markdown',
          content: msg.content,
        });
        await vscode.window.showTextDocument(doc, { preview: false });
        return;
      }

      case 'openFileInEditor': {
        try {
          const resolved = resolveScopedPath(this.host.getWorkspaceRoots(), msg.relativePath);
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absolutePath));
          const editor = await vscode.window.showTextDocument(doc, { preview: false });
          if (msg.line && msg.line > 0) {
            const pos = new vscode.Position(Math.max(0, msg.line - 1), 0);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
          }
        } catch (err) {
          this.lastNotice = {
            level: 'warning',
            text: `Could not open "${msg.relativePath}": ${err instanceof Error ? err.message : String(err)}`,
          };
          await this.pushState();
        }
        return;
      }

      case 'searchFiles': {
        const items = await this.dispatcher.searchWorkspaceFilesForMention(msg.query, 20);
        this.postMessage({ type: 'fileSuggestions', query: msg.query, items });
        return;
      }

      case 'attachFilePath': {
        await this.attachWorkspaceFileByPath(msg.relativePath);
        await this.pushState();
        return;
      }

      case 'compactConversation': {
        await this.handleCompactConversation();
        return;
      }

      case 'setWorkflowPreset': {
        const cfg = vscode.workspace.getConfiguration('freeCode');
        await cfg.update('workflowPreset', msg.presetId, vscode.ConfigurationTarget.Global);
        const preset = WORKFLOW_PRESETS.find((w) => w.id === msg.presetId);
        this.lastNotice = {
          level: 'info',
          text: `Workflow preset set to "${preset?.label ?? msg.presetId}".`,
        };
        await this.pushState();
        return;
      }

      case 'dismissModelRecommendation': {
        this.modelRecommendation = undefined;
        await this.pushState();
        return;
      }
    }
  }

  private async handleSelectProfile(profileId: string): Promise<void> {
    const profiles = this.store.listProfiles();
    const next = profiles.find((p) => p.id === profileId);
    if (!next) return;

    const conv = await this.ensureConversation();
    const prevHost = conv.lastDestinationHost;
    const nextHost = formatDestinationHost(next.baseUrl);

    await this.store.setActiveProfileId(next.id);
    conv.profileId = next.id;
    this.modelRecommendation = undefined;
    await this.store.saveConversation(conv);

    if (conv.messages.length > 0 && prevHost && prevHost !== nextHost) {
      this.providerSwitchNotice = {
        fromHost: prevHost,
        toHost: nextHost,
        toProfileName: next.name,
        toModelId: next.modelId,
      };
    } else {
      this.providerSwitchNotice = undefined;
    }

    await this.pushState();
    void this.refreshActiveProfileModels(true);
  }

  private async refreshActiveProfileModels(silent: boolean): Promise<void> {
    const profile = this.store.getActiveProfile();
    if (!profile) return;
    const creds = await this.secrets.resolveCredentials(profile);
    const adapter = getProviderAdapter(profile.protocol);
    try {
      const models = await adapter.listModels({
        profile,
        credentials: creds,
        policy: this.getTransportPolicy(),
      });
      this.discoveredModelsByProfile.set(profile.id, models);
      if (!silent) {
        this.lastNotice = {
          level: 'info',
          text:
            models.length > 0
              ? `Discovered ${models.length} model(s) from ${formatDestinationHost(profile.baseUrl)}.`
              : `No models returned by ${formatDestinationHost(profile.baseUrl)}. You can still enter any model ID manually.`,
        };
      }
      await this.pushState();
    } catch (err) {
      if (!silent) {
        const msg = this.secrets.redact(
          err instanceof Error ? err.message : String(err),
          creds.sensitiveValues
        );
        this.lastNotice = {
          level: 'warning',
          text: `Model discovery unavailable (${msg}). You can enter any model ID manually.`,
        };
        await this.pushState();
      }
    }
  }

  private async handleUpdateModelId(profileId: string, modelId: string): Promise<void> {
    const profile = this.store.listProfiles().find((p) => p.id === profileId);
    if (!profile || !modelId.trim()) return;
    await this.store.saveProfile({ ...profile, modelId: modelId.trim() });
    this.modelRecommendation = undefined;
    await this.pushState();
  }

  private buildTempProfileFromPayload(payload: SaveProfilePayload): {
    profile: ProviderProfile;
    existing?: ProviderProfile;
  } {
    const existing = payload.id
      ? this.store.listProfiles().find((p) => p.id === payload.id)
      : undefined;
    const id = existing?.id ?? payload.id ?? `prof_${crypto.randomBytes(4).toString('hex')}`;
    const base = existing ?? createProfileFromPreset('custom-endpoint', { id, name: payload.name }, this.getEffectivePresets());

    const profile: ProviderProfile = {
      ...base,
      id,
      name: payload.name.trim() || `${payload.protocol} (${formatDestinationHost(payload.baseUrl)})`,
      kind: payload.kind,
      protocol: payload.protocol,
      baseUrl: payload.baseUrl.trim(),
      modelId: payload.modelId.trim(),
      allowLan: payload.allowLan ?? base.allowLan ?? false,
      capabilities: {
        ...base.capabilities,
        ...(payload.capabilities ?? {}),
      },
      capabilityOverrides: payload.capabilityOverrides ?? base.capabilityOverrides,
      contextWindowTokens: payload.contextWindowTokens ?? base.contextWindowTokens,
      responseBudgetTokens: payload.responseBudgetTokens ?? base.responseBudgetTokens,
      requestTimeoutMs:
        payload.requestTimeoutMs !== undefined
          ? payload.requestTimeoutMs
          : base.requestTimeoutMs ?? 0,
      sampling: payload.sampling ?? base.sampling,
      customHeaders: payload.customHeaders ?? base.customHeaders,
    };
    return { profile, existing };
  }

  private async resolvePayloadCredentials(
    profile: ProviderProfile,
    payload: SaveProfilePayload
  ): Promise<ResolvedCredentials> {
    const stored = await this.secrets.resolveCredentials(profile);
    const apiKey = payload.clearApiKey
      ? undefined
      : payload.apiKey && payload.apiKey.trim()
      ? payload.apiKey.trim()
      : stored.apiKey;
    const headers: Record<string, string> = {
      ...stored.headers,
      ...(payload.customHeaders ?? {}),
      ...(payload.sensitiveHeaders ?? {}),
    };
    const sensitiveValues = [...stored.sensitiveValues];
    if (apiKey) sensitiveValues.push(apiKey);
    if (payload.sensitiveHeaders) {
      sensitiveValues.push(...Object.values(payload.sensitiveHeaders).filter(Boolean));
    }
    return { apiKey, headers, sensitiveValues };
  }

  private async handleSaveProfile(payload: SaveProfilePayload): Promise<void> {
    if (!payload.baseUrl.trim() || !payload.modelId.trim()) {
      this.lastNotice = { level: 'error', text: 'Base URL and Model ID are required.' };
      await this.pushState();
      return;
    }

    const { profile } = this.buildTempProfileFromPayload(payload);
    const saved = await this.store.saveProfile(profile, {
      apiKey: payload.apiKey,
      clearApiKey: payload.clearApiKey,
      sensitiveHeaders: payload.sensitiveHeaders,
    });
    await this.store.setActiveProfileId(saved.id);
    if (payload.completeSetup || !this.store.isSetupCompleted()) {
      await this.store.setSetupCompleted(true);
    }

    const conv = await this.ensureConversation();
    conv.profileId = saved.id;
    await this.store.saveConversation(conv);

    this.lastNotice = {
      level: 'info',
      text: `Saved profile "${saved.name}" (${saved.modelId} @ ${formatDestinationHost(saved.baseUrl)}).`,
    };
    await this.pushState();
    this.postMessage({ type: 'openView', view: 'chat' });
    void this.refreshActiveProfileModels(true);
  }

  private async handleTestConnectionPayload(payload: SaveProfilePayload): Promise<void> {
    const started = Date.now();
    const { profile } = this.buildTempProfileFromPayload(payload);
    const creds = await this.resolvePayloadCredentials(profile, payload);
    try {
      const adapter = getProviderAdapter(profile.protocol);
      const result = await adapter.testConnection({
        profile,
        credentials: creds,
        policy: this.getTransportPolicy(),
      });
      if (result.error) {
        result.error.message = this.secrets.redact(result.error.message, creds.sensitiveValues);
      }
      this.log(
        `Connection test [${result.protocol}] host=${result.host} model=${result.modelId} ok=${result.ok}${
          result.error ? ` error=${result.error.code}: ${result.error.message}` : ''
        }`
      );
      this.postMessage({ type: 'connectionTestResult', result });
    } catch (err) {
      const message = this.secrets.redact(
        err instanceof Error ? err.message : String(err),
        creds.sensitiveValues
      );
      this.log(`Connection test error [${profile.protocol}]: ${message}`);
      this.postMessage({
        type: 'connectionTestResult',
        result: {
          ok: false,
          host: formatDestinationHost(profile.baseUrl),
          modelId: profile.modelId,
          protocol: profile.protocol,
          endpointUrl: profile.baseUrl,
          latencyMs: Date.now() - started,
          error: {
            code: 'invalid_response',
            message,
            host: formatDestinationHost(profile.baseUrl),
            modelId: profile.modelId,
            protocol: profile.protocol,
            retryable: false,
          },
        },
      });
    }
  }

  private async handleDiscoverModels(payload: SaveProfilePayload): Promise<void> {
    const { profile } = this.buildTempProfileFromPayload(payload);
    const creds = await this.resolvePayloadCredentials(profile, payload);
    const adapter = getProviderAdapter(profile.protocol);
    try {
      const models = await adapter.listModels({
        profile,
        credentials: creds,
        policy: this.getTransportPolicy(),
      });
      this.postMessage({ type: 'modelsDiscovered', models });
    } catch (err) {
      const msg = this.secrets.redact(
        err instanceof Error ? err.message : String(err),
        creds.sensitiveValues
      );
      this.postMessage({ type: 'modelsDiscovered', models: [], error: msg });
    }
  }

  private async attachWorkspaceFileByPath(rawRelPath: string): Promise<boolean> {
    const conv = await this.ensureConversation();
    const roots = this.host.getWorkspaceRoots();
    if (roots.length === 0) return false;
    try {
      const resolved = resolveScopedPath(roots, rawRelPath);
      if (conv.attachments.some((a) => a.relativePath === resolved.relativePath && a.rootPath === resolved.root.fsPath)) {
        return true;
      }
      const open = await this.host.readOpenDocument(resolved.absolutePath);
      let content: string;
      if (open) {
        content = open.content;
      } else {
        const stat = await fs.promises.stat(resolved.absolutePath);
        if (!stat.isFile()) return false;
        content = await fs.promises.readFile(resolved.absolutePath, 'utf8');
      }
      const maxAttach = Math.max(this.getBudgets().maxOutputBytes, 65_536);
      const capped = content.length > maxAttach ? content.slice(0, maxAttach) + '\n...[truncated]' : content;
      const isMultiRoot = roots.length > 1;
      conv.attachments.push({
        id: `att_${crypto.randomBytes(4).toString('hex')}`,
        kind: 'file',
        label: isMultiRoot ? `[${resolved.root.name}] ${path.basename(resolved.relativePath)}` : path.basename(resolved.relativePath),
        rootName: isMultiRoot ? resolved.root.name : undefined,
        relativePath: resolved.relativePath,
        rootPath: resolved.root.fsPath,
        startLine: 1,
        endLine: capped.split(/\r?\n/).length,
        content: capped,
        estimatedTokens: estimateTokens(capped),
        truncated: content.length > maxAttach,
      });
      await this.store.saveConversation(conv);
      return true;
    } catch {
      return false;
    }
  }

  private async handleCompactConversation(): Promise<void> {
    const conv = await this.ensureConversation();
    if (conv.messages.length <= 4) {
      this.lastNotice = { level: 'info', text: 'Conversation is already short; nothing to compact.' };
      await this.pushState();
      return;
    }
    const kept = conv.messages.slice(-4);
    const older = conv.messages.slice(0, -4);
    const lines = older.map((m) => {
      const snip = m.content.replace(/\s+/g, ' ').trim().slice(0, 180);
      return `- ${m.role}${m.toolName ? `(${m.toolName})` : ''}: ${snip}${m.content.length > 180 ? '…' : ''}`;
    });
    const combined = [conv.summary, ...lines].filter(Boolean).join('\n');
    conv.summary = combined.length > 6000 ? combined.slice(combined.length - 6000) : combined;
    conv.messages = kept;
    await this.store.saveConversation(conv);
    this.lastNotice = {
      level: 'info',
      text: `Compacted ${older.length} earlier message(s) into an inspectable summary (view in Context).`,
    };
    await this.pushState();
  }

  private async handleSendMessage(rawText: string): Promise<void> {
    let text = rawText.trim();
    if (!text || this.isStreaming) return;

    const conv = await this.ensureConversation();

    // Slash commands (Claude Code / Codex / Antigravity style)
    if (text.startsWith('/')) {
      const match = text.match(/^\/([a-z-]+)(?:\s+([\s\S]*))?$/i);
      const cmd = match?.[1]?.toLowerCase();
      const rest = (match?.[2] ?? '').trim();

      if (cmd === 'clear' || cmd === 'new') {
        await this.startNewChat();
        return;
      }
      if (cmd === 'undo') {
        await this.undoLastEdit();
        return;
      }
      if (cmd === 'model' || cmd === 'providers') {
        await this.openConfigureProvider();
        return;
      }
      if (cmd === 'compact') {
        await this.handleCompactConversation();
        return;
      }
      if (cmd === 'ask' || cmd === 'plan' || cmd === 'agent') {
        conv.mode = cmd;
        conv.draft = '';
        await this.store.saveConversation(conv);
        if (!rest) {
          this.lastNotice = { level: 'info', text: `Switched to ${cmd.toUpperCase()} mode.` };
          await this.pushState();
          return;
        }
        text = rest;
      } else if (cmd === 'diff') {
        text =
          rest ||
          'Inspect Git status and diffs across all open repositories and summarize current uncommitted changes.';
      } else if (cmd === 'review') {
        await this.handleAttachContext('git-diff');
        text =
          rest ||
          'Review the current uncommitted Git changes across all repositories for bugs, regressions, edge cases, and security issues.';
      } else if (cmd === 'fix') {
        conv.mode = 'agent';
        await this.handleAttachContext('diagnostics');
        text =
          rest ||
          'Inspect the attached VS Code diagnostics/errors and fix them in the codebase, then verify with diagnostics or tests.';
      }
    }

    const profile = this.store.getActiveProfile();
    if (!profile) {
      this.lastNotice = { level: 'warning', text: 'Configure a provider profile first.' };
      await this.pushState();
      return;
    }

    // Resolve inline @file mentions (supports @"path with spaces" or @relative/path.ts)
    const mentionRegex = /@"([^"]+)"|@([A-Za-z0-9_./\\:-]+\.[A-Za-z0-9]+)/g;
    for (const m of text.matchAll(mentionRegex)) {
      const candidate = (m[1] ?? m[2] ?? '').trim();
      if (candidate) {
        await this.attachWorkspaceFileByPath(candidate);
      }
    }

    if (conv.messages.length === 0 && conv.title === 'New Chat') {
      conv.title = text.slice(0, 60) + (text.length > 60 ? '…' : '');
    }

    const userMsg: ChatMessage = {
      id: `user_${crypto.randomBytes(5).toString('hex')}`,
      role: 'user',
      content: text,
      timestamp: Date.now(),
    };
    conv.messages.push(userMsg);
    conv.draft = '';
    conv.profileId = profile.id;
    conv.lastDestinationHost = formatDestinationHost(profile.baseUrl);
    this.providerSwitchNotice = undefined;
    this.lastNotice = undefined;
    await this.store.saveConversation(conv);

    await this.runAgentTurn(conv, profile, text);
  }

  private async handleRegenerate(): Promise<void> {
    if (this.isStreaming) return;
    const conv = await this.ensureConversation();
    const profile = this.store.getActiveProfile();
    if (!profile) return;

    // Remove trailing assistant/tool messages after the last user message
    let lastUserIdx = -1;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      if (conv.messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return;
    const lastUserText = conv.messages[lastUserIdx].content;
    conv.messages = conv.messages.slice(0, lastUserIdx + 1);
    await this.store.saveConversation(conv);

    await this.runAgentTurn(conv, profile, lastUserText);
  }

  private async runAgentTurn(conv: Conversation, profile: ProviderProfile, fallbackDraft: string): Promise<void> {
    let sensitiveValues: string[] = [];
    this.isStreaming = true;
    this.streamStartedAt = Date.now();
    this.statusText = `Connecting to ${profile.modelId} @ ${formatDestinationHost(profile.baseUrl)}…`;
    await this.pushState();

    try {
      const creds = await this.secrets.resolveCredentials(profile);
      sensitiveValues = creds.sensitiveValues;
      const adapter = getProviderAdapter(profile.protocol);
      const compacted = compactHistoryForBudget(conv.messages, conv.attachments, profile, conv.summary);
      if (compacted.compactedCount > 0) {
        conv.summary = compacted.summaryText;
      }

      const roots = this.host.getWorkspaceRoots();
      let workspaceSummary: string | undefined;
      let hasNestedSubRepos = false;
      try {
        workspaceSummary = await summarizeWorkspaceArchitecture(roots);
        if (roots.length === 1) {
          const nested = await discoverNestedGitRepos(roots[0].fsPath, 2);
          hasNestedSubRepos = nested.length >= 2;
        }
      } catch (err) {
        this.log(`Workspace architecture summary failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Pre-flight model adequacy check (e.g. tiny 3B model on a multi-repo PRD refactor)
      this.modelRecommendation = evaluateModelRecommendation({
        mode: conv.mode,
        activeProfile: profile,
        allProfiles: this.store.listProfiles(),
        discoveredModels: this.discoveredModelsByProfile.get(profile.id) ?? [],
        promptText: fallbackDraft,
        repoCount: roots.length,
        hasNestedSubRepos,
        hasPrd: conv.attachments.some((a) => a.kind === 'prd'),
        estimatedPromptTokens: compacted.estimatedTokens,
      });
      if (this.modelRecommendation) {
        void this.pushState();
      }

      const outcome = await this.orchestrator.run(
        {
          mode: conv.mode,
          profile,
          credentials: creds,
          adapter,
          policy: this.getTransportPolicy(),
          permissions: this.getPermissionSettings(conv.mode),
          budgets: this.getBudgets(),
          history: compacted.messages,
          attachments: conv.attachments,
          summary: compacted.summaryText,
          approvedPlan: conv.planApproved ? conv.planText : undefined,
          workspaceSummary,
        },
        {
          redact: (s) => this.secrets.redact(s, creds.sensitiveValues),
          onTextDelta: (messageId, delta, fullText) => {
            this.statusText = `Streaming from ${profile.modelId}…`;
            this.postMessage({ type: 'streamDelta', messageId, delta, fullText });
          },
          onStatus: (status) => {
            this.statusText = status;
            void this.pushState();
          },
          onToolActivity: (activity) => {
            const idx = conv.activities.findIndex((a) => a.id === activity.id);
            if (idx >= 0) conv.activities[idx] = activity;
            else conv.activities.push(activity);
            this.postMessage({ type: 'activityUpdate', activity });
          },
          onProposalCreated: () => {
            void this.pushState();
          },
          onProposalUpdated: () => {
            void this.pushState();
          },
          onApprovalRequest: async (req) => {
            const approvalId = `appr_${crypto.randomBytes(4).toString('hex')}`;
            this.statusText = `Waiting for your approval: ${req.summary}`;
            return new Promise((resolve) => {
              this.pendingApproval = {
                ui: {
                  approvalId,
                  toolName: req.toolName,
                  category: req.category,
                  summary: req.summary,
                  affectedPaths: req.affectedPaths,
                  proposalId: req.proposalId,
                  diffText: req.diffText,
                  commandDetails: req.commandDetails,
                },
                resolve: (decision) => {
                  this.statusText = decision.approved ? `Executing ${req.toolName}…` : `Rejected ${req.toolName}`;
                  resolve(decision);
                },
              };
              void this.pushState();
            });
          },
        }
      );

      for (const m of outcome.newMessages) {
        if (m.error) {
          m.error.message = this.secrets.redact(m.error.message, creds.sensitiveValues);
        }
        conv.messages.push(m);
      }

      // In Plan mode, capture latest assistant response as editable plan text
      if (conv.mode === 'plan' && outcome.status === 'completed') {
        const lastAsst = [...outcome.newMessages].reverse().find((m) => m.role === 'assistant');
        if (lastAsst?.content.trim()) {
          conv.planText = lastAsst.content;
          conv.planApproved = false;
        }
      }

      // Preserve the user's draft after failures so nothing is lost
      if (outcome.status === 'error') {
        conv.draft = fallbackDraft;
        this.lastNotice = {
          level: 'error',
          text: `${outcome.error?.code ?? 'error'}: ${this.secrets.redact(
            outcome.error?.message ?? 'Request failed.',
            creds.sensitiveValues
          )}`,
        };
      } else if (outcome.status === 'stopped') {
        const cmdSummary = outcome.stopDetails?.terminatedCommands?.length
          ? ` Commands terminated: ${outcome.stopDetails.terminatedCommands
              .map((c) => `${c.command} (${c.terminated ? 'terminated' : 'termination unconfirmed'})`)
              .join(', ')}.`
          : '';
        this.lastNotice = {
          level: 'warning',
          text: `Stopped.${outcome.stopDetails?.streamAborted ? ' Active stream cancelled.' : ''}${cmdSummary}`,
        };
      } else if (outcome.status === 'budget_reached') {
        this.lastNotice = {
          level: 'warning',
          text: `Paused after reaching configured agent budget (${outcome.stepsExecuted} steps, ${Math.round(
            outcome.elapsedMs / 1000
          )}s).`,
        };
      } else if (outcome.status === 'repeated_call_stopped') {
        this.lastNotice = {
          level: 'warning',
          text: 'Stopped because the model repeated the exact same tool call multiple times.',
        };
      }

      // Post-turn model adequacy re-evaluation if the model struggled during execution
      const failedEditCount = outcome.activities.filter(
        (a) =>
          (a.toolName === 'apply_edit' || a.toolName === 'apply_multi_edit' || a.toolName === 'propose_edit') &&
          a.status === 'failed'
      ).length;
      const postRec = evaluateModelRecommendation({
        mode: conv.mode,
        activeProfile: profile,
        allProfiles: this.store.listProfiles(),
        discoveredModels: this.discoveredModelsByProfile.get(profile.id) ?? [],
        promptText: fallbackDraft,
        repoCount: roots.length,
        hasNestedSubRepos,
        hasPrd: conv.attachments.some((a) => a.kind === 'prd'),
        estimatedPromptTokens: compacted.estimatedTokens,
        struggleSignals: {
          repeatedCallStopped: outcome.status === 'repeated_call_stopped',
          contextOverflow: outcome.error?.code === 'context_overflow',
          failedEditCount,
          nativeToolsUnsupported: outcome.error?.code === 'unsupported_capability',
        },
      });
      if (postRec) {
        this.modelRecommendation = postRec;
      }
    } catch (err) {
      const detail = this.secrets.redact(err instanceof Error ? err.message : String(err), sensitiveValues);
      this.log(`Agent turn runtime error: ${detail}`);
      conv.draft = fallbackDraft;
      this.lastNotice = {
        level: 'error',
        text: `Runtime error: ${detail}`,
      };
    } finally {
      this.isStreaming = false;
      this.streamStartedAt = undefined;
      this.statusText = undefined;
      this.pendingApproval = undefined;
      await this.store.saveConversation(conv);
      await this.pushState();
    }
  }

  private async handleStop(): Promise<void> {
    if (this.pendingApproval) {
      const resolver = this.pendingApproval;
      this.pendingApproval = undefined;
      resolver.resolve({ approved: false, reason: 'Stopped by user.' });
    }
    const stopRes = await this.orchestrator.stop();
    const cmdInfo = stopRes.terminatedCommands.length
      ? ` Stopped commands: ${stopRes.terminatedCommands
          .map((c) => `${c.command} [${c.terminated ? 'terminated' : 'unconfirmed'}]`)
          .join('; ')}.`
      : '';
    this.lastNotice = {
      level: 'warning',
      text: `Stop requested.${stopRes.streamAborted ? ' Model stream aborted.' : ''}${cmdInfo}`,
    };
    this.isStreaming = false;
    this.streamStartedAt = undefined;
    this.statusText = undefined;
    await this.pushState();
  }

  private async handleAcceptProposal(proposalId: string): Promise<void> {
    const res = await this.dispatcher.acceptProposal(proposalId);
    this.lastNotice = {
      level: res.ok ? 'info' : 'error',
      text: res.message,
    };
    await this.pushState();
  }

  private async handleRejectProposal(proposalId: string): Promise<void> {
    const res = this.dispatcher.rejectProposal(proposalId);
    this.lastNotice = {
      level: 'info',
      text: res.message,
    };
    await this.pushState();
  }

  private async handleExportConversation(conversationId: string): Promise<void> {
    const conv = this.store.getConversation(conversationId);
    if (!conv) return;
    const md = this.store.exportConversationMarkdown(conv);
    const doc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: md,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  private async captureSelectionAttachment(): Promise<ContextAttachment | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return undefined;
    const text = editor.document.getText(editor.selection);
    const startLine = editor.selection.start.line + 1;
    const endLine = editor.selection.end.line + 1;
    const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
    return {
      id: `att_${crypto.randomBytes(4).toString('hex')}`,
      kind: 'selection',
      label: `${path.basename(rel)} (L${startLine}-L${endLine})`,
      relativePath: rel,
      startLine,
      endLine,
      content: text,
      estimatedTokens: estimateTokens(text),
    };
  }

  private async handleAttachContext(kind: 'file' | 'prd' | 'selection' | 'diagnostics' | 'git-diff'): Promise<void> {
    const conv = await this.ensureConversation();
    const isMultiRoot = this.host.getWorkspaceRoots().length > 1;

    if (kind === 'selection') {
      const att = await this.captureSelectionAttachment();
      if (!att) {
        this.lastNotice = { level: 'warning', text: 'No active editor selection to attach.' };
      } else {
        conv.attachments.push(att);
      }
    } else if (kind === 'file' || kind === 'prd') {
      const isPrd = kind === 'prd';
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: !isPrd,
        openLabel: isPrd ? 'Attach PRD / Spec to Free Code' : 'Attach File(s) to Free Code Context',
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        ...(isPrd
          ? {
              filters: {
                'Specs & Documents': ['md', 'markdown', 'txt', 'json', 'yaml', 'yml', 'rst', 'adoc'],
                'All Files': ['*'],
              },
            }
          : {}),
      });
      if (uris && uris.length > 0) {
        for (const uri of uris) {
          const folder = vscode.workspace.getWorkspaceFolder(uri);
          const rootName = folder?.name;
          const rel = folder
            ? path.relative(folder.uri.fsPath, uri.fsPath).replace(/\\/g, '/')
            : vscode.workspace.asRelativePath(uri, false);
          const open = await this.host.readOpenDocument(uri.fsPath);
          const content = open ? open.content : await fs.promises.readFile(uri.fsPath, 'utf8');
          const maxAttach = isPrd
            ? Math.max(this.getBudgets().maxOutputBytes * 2, 524_288)
            : Math.max(this.getBudgets().maxOutputBytes, 65_536);
          const capped = content.length > maxAttach ? content.slice(0, maxAttach) + '\n...[truncated]' : content;
          const baseName = path.basename(rel);
          const label = isPrd
            ? `PRD: ${baseName}`
            : isMultiRoot && rootName
            ? `[${rootName}] ${baseName}`
            : baseName;
          conv.attachments.push({
            id: `att_${crypto.randomBytes(4).toString('hex')}`,
            kind,
            label,
            rootName: isMultiRoot ? rootName : undefined,
            relativePath: rel,
            rootPath: folder?.uri.fsPath,
            startLine: 1,
            endLine: capped.split(/\r?\n/).length,
            content: capped,
            estimatedTokens: estimateTokens(capped),
            truncated: content.length > maxAttach,
          });
        }
        if (isPrd) {
          this.lastNotice = {
            level: 'info',
            text: `Attached PRD/Spec (${path.basename(uris[0].fsPath)}). Free Code will cross-reference it across all open repositories.`,
          };
        }
      }
    } else if (kind === 'diagnostics') {
      const diags = await this.host.getDiagnostics();
      const content =
        diags.length === 0
          ? 'No active diagnostics.'
          : diags
              .slice(0, 80)
              .map((d) => `[${d.severity.toUpperCase()}] ${vscode.workspace.asRelativePath(d.filePath)}:${d.line}:${d.column} ${d.message}`)
              .join('\n');
      conv.attachments.push({
        id: `att_${crypto.randomBytes(4).toString('hex')}`,
        kind: 'diagnostics',
        label: `Diagnostics (${diags.length})`,
        content,
        estimatedTokens: estimateTokens(content),
      });
    } else if (kind === 'git-diff') {
      const res = await this.dispatcher.execute(
        { id: 'att_git', name: 'inspect_git_changes', arguments: {} },
        { ...this.getPermissionSettings('ask'), autoApproveReadOnly: true },
        this.getBudgets()
      );
      conv.attachments.push({
        id: `att_${crypto.randomBytes(4).toString('hex')}`,
        kind: 'git-diff',
        label: 'Git Status & Diff',
        content: res.content,
        estimatedTokens: estimateTokens(res.content),
      });
    }

    await this.store.saveConversation(conv);
    await this.pushState();
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'main.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'styles.css')
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Free Code</title>
</head>
<body>
  <div id="app" role="application" aria-label="Free Code Coding Agent"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
