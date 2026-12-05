import * as crypto from 'node:crypto';
import {
  AgentMode,
  Conversation,
  ProviderProfile,
} from '../types';
import { isSensitiveHeaderName, SecretManager } from '../security/secrets';

export interface MementoLike {
  get<T>(key: string, defaultValue?: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

const PROFILES_KEY = 'freeCode.profiles.v1';
const ACTIVE_PROFILE_KEY = 'freeCode.activeProfileId.v1';
const SETUP_COMPLETED_KEY = 'freeCode.setupCompleted.v1';
const CONVERSATIONS_KEY = 'freeCode.conversations.v1';

/**
 * Strips any accidental sensitive headers from a profile before persisting to non-secret storage.
 */
export function sanitizeProfileForStorage(profile: ProviderProfile): ProviderProfile {
  const cleanCustomHeaders: Record<string, string> = {};
  if (profile.customHeaders) {
    for (const [k, v] of Object.entries(profile.customHeaders)) {
      if (!isSensitiveHeaderName(k)) {
        cleanCustomHeaders[k] = v;
      }
    }
  }
  return {
    ...profile,
    customHeaders: Object.keys(cleanCustomHeaders).length > 0 ? cleanCustomHeaders : undefined,
  };
}

export class PersistenceStore {
  constructor(
    private readonly globalState: MementoLike,
    private readonly workspaceState: MementoLike,
    private readonly secrets: SecretManager
  ) {}

  public isSetupCompleted(): boolean {
    return Boolean(this.globalState.get<boolean>(SETUP_COMPLETED_KEY, false));
  }

  public async setSetupCompleted(completed: boolean): Promise<void> {
    await this.globalState.update(SETUP_COMPLETED_KEY, completed);
  }

  public listProfiles(): ProviderProfile[] {
    const raw = this.globalState.get<ProviderProfile[]>(PROFILES_KEY, []) ?? [];
    // Upgrade legacy finite default timeouts (120s / 300s) to 0 (unlimited) so long prefills or slow models never time out
    return raw.map((p) =>
      p.requestTimeoutMs === 120_000 || p.requestTimeoutMs === 300_000
        ? { ...p, requestTimeoutMs: 0 }
        : p
    );
  }

  public getActiveProfileId(): string | undefined {
    const id = this.globalState.get<string | undefined>(ACTIVE_PROFILE_KEY, undefined);
    const profiles = this.listProfiles();
    if (id && profiles.some((p) => p.id === id)) {
      return id;
    }
    return profiles[0]?.id;
  }

  public getActiveProfile(): ProviderProfile | undefined {
    const id = this.getActiveProfileId();
    return this.listProfiles().find((p) => p.id === id);
  }

  public async setActiveProfileId(profileId: string): Promise<void> {
    await this.globalState.update(ACTIVE_PROFILE_KEY, profileId);
  }

  /**
   * Saves a profile's non-secret metadata to globalState and routes API key & sensitive headers
   * exclusively to VS Code SecretStorage.
   */
  public async saveProfile(
    profile: ProviderProfile,
    secretInputs?: {
      apiKey?: string;
      clearApiKey?: boolean;
      sensitiveHeaders?: Record<string, string>;
    }
  ): Promise<ProviderProfile> {
    const profiles = this.listProfiles();
    const sensitiveHeaderSet = new Set(profile.sensitiveHeaderNames ?? []);

    // Move any accidentally placed sensitive headers out of customHeaders into SecretStorage
    if (profile.customHeaders) {
      for (const [k, v] of Object.entries(profile.customHeaders)) {
        if (isSensitiveHeaderName(k)) {
          sensitiveHeaderSet.add(k);
          await this.secrets.setSensitiveHeader(profile.id, k, v);
        }
      }
    }

    if (secretInputs?.sensitiveHeaders) {
      for (const [k, v] of Object.entries(secretInputs.sensitiveHeaders)) {
        if (v.trim()) {
          sensitiveHeaderSet.add(k);
          await this.secrets.setSensitiveHeader(profile.id, k, v);
        }
      }
    }

    let hasApiKey = profile.hasApiKey;
    if (secretInputs?.clearApiKey) {
      await this.secrets.deleteApiKey(profile.id);
      hasApiKey = false;
    } else if (secretInputs?.apiKey !== undefined && secretInputs.apiKey.trim().length > 0) {
      await this.secrets.setApiKey(profile.id, secretInputs.apiKey);
      hasApiKey = true;
    }

    const sanitized = sanitizeProfileForStorage({
      ...profile,
      hasApiKey,
      sensitiveHeaderNames: Array.from(sensitiveHeaderSet),
    });

    const idx = profiles.findIndex((p) => p.id === sanitized.id);
    if (idx >= 0) {
      profiles[idx] = sanitized;
    } else {
      profiles.push(sanitized);
    }

    await this.globalState.update(PROFILES_KEY, profiles);
    if (!this.getActiveProfileId()) {
      await this.setActiveProfileId(sanitized.id);
    }
    return sanitized;
  }

  public async deleteProfile(profileId: string): Promise<void> {
    const profiles = this.listProfiles();
    const target = profiles.find((p) => p.id === profileId);
    if (target) {
      await this.secrets.deleteProfileSecrets(target);
    }
    const next = profiles.filter((p) => p.id !== profileId);
    await this.globalState.update(PROFILES_KEY, next);
    if (this.getActiveProfileId() === profileId) {
      await this.setActiveProfileId(next[0]?.id ?? '');
    }
  }

  // Workspace-scoped conversation history
  public listConversations(): Conversation[] {
    const list = this.workspaceState.get<Conversation[]>(CONVERSATIONS_KEY, []) ?? [];
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public getConversation(id: string): Conversation | undefined {
    return this.listConversations().find((c) => c.id === id);
  }

  public async createConversation(opts: {
    workspaceKey: string;
    mode: AgentMode;
    profileId: string;
    title?: string;
  }): Promise<Conversation> {
    const conv: Conversation = {
      id: `conv_${crypto.randomBytes(5).toString('hex')}`,
      title: opts.title ?? 'New Chat',
      workspaceKey: opts.workspaceKey,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mode: opts.mode,
      profileId: opts.profileId,
      messages: [],
      activities: [],
      attachments: [],
    };
    await this.saveConversation(conv);
    return conv;
  }

  public async saveConversation(conv: Conversation): Promise<void> {
    const list = this.listConversations();
    const updated: Conversation = {
      ...conv,
      updatedAt: Date.now(),
    };
    const idx = list.findIndex((c) => c.id === conv.id);
    if (idx >= 0) {
      list[idx] = updated;
    } else {
      list.unshift(updated);
    }
    // Keep up to 100 workspace conversations
    await this.workspaceState.update(CONVERSATIONS_KEY, list.slice(0, 100));
  }

  public async renameConversation(id: string, title: string): Promise<void> {
    const conv = this.getConversation(id);
    if (!conv) return;
    conv.title = title.trim() || conv.title;
    await this.saveConversation(conv);
  }

  public async deleteConversation(id: string): Promise<void> {
    const list = this.listConversations().filter((c) => c.id !== id);
    await this.workspaceState.update(CONVERSATIONS_KEY, list);
  }

  /**
   * Exports a conversation to clean Markdown, scrubbing all credentials via SecretManager.redact.
   */
  public exportConversationMarkdown(conv: Conversation, extraSecrets: string[] = []): string {
    const lines: string[] = [
      `# ${conv.title}`,
      '',
      `- Exported: ${new Date().toISOString()}`,
      `- Mode: ${conv.mode}`,
      `- Profile ID: ${conv.profileId}`,
      '',
    ];

    if (conv.summary) {
      lines.push('## Compacted Context Summary', '', conv.summary, '');
    }

    if (conv.planText) {
      lines.push('## Plan', '', conv.planText, '');
    }

    lines.push('## Conversation', '');
    for (const msg of conv.messages) {
      const heading =
        msg.role === 'user'
          ? '### User'
          : msg.role === 'assistant'
          ? `### Assistant${msg.providerMeta ? ` (${msg.providerMeta.modelId} @ ${msg.providerMeta.host})` : ''}`
          : msg.role === 'tool'
          ? `### Tool Result (${msg.toolName ?? 'tool'})`
          : '### System';
      lines.push(heading, '');
      if (msg.content) {
        lines.push(msg.content, '');
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          lines.push('```json', JSON.stringify({ tool: tc.name, arguments: tc.arguments }, null, 2), '```', '');
        }
      }
      if (msg.error) {
        lines.push(`> Error (${msg.error.code}): ${msg.error.message}`, '');
      }
    }

    return this.secrets.redact(lines.join('\n'), extraSecrets);
  }
}

export class InMemoryMemento implements MementoLike {
  private readonly store = new Map<string, unknown>();

  public get<T>(key: string, defaultValue?: T): T {
    if (this.store.has(key)) {
      return this.store.get(key) as T;
    }
    return defaultValue as T;
  }

  public async update(key: string, value: unknown): Promise<void> {
    this.store.set(key, value);
  }
}
