import { ProviderProfile, ResolvedCredentials } from '../types';

export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

const SENSITIVE_HEADER_PATTERN =
  /^(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-auth-token|cookie|set-cookie|.*token.*|.*secret.*|.*key.*|.*auth.*)$/i;

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_PATTERN.test(name.trim());
}

export function apiKeySecretKey(profileId: string): string {
  return `freeCode.secret.apiKey.${profileId}`;
}

export function headerSecretKey(profileId: string, headerName: string): string {
  return `freeCode.secret.header.${profileId}.${headerName.trim().toLowerCase()}`;
}

/**
 * Manages credentials via VS Code SecretStorage and maintains an in-memory redaction registry
 * so secrets are scrubbed from logs, error messages, command output, and exported Markdown.
 */
export class SecretManager {
  private readonly knownSecrets = new Set<string>();

  constructor(private readonly storage: SecretStorageLike) {}

  public async setApiKey(profileId: string, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      await this.deleteApiKey(profileId);
      return;
    }
    this.knownSecrets.add(trimmed);
    await this.storage.store(apiKeySecretKey(profileId), trimmed);
  }

  public async getApiKey(profileId: string): Promise<string | undefined> {
    const value = await this.storage.get(apiKeySecretKey(profileId));
    if (value) {
      this.knownSecrets.add(value);
    }
    return value;
  }

  public async deleteApiKey(profileId: string): Promise<void> {
    await this.storage.delete(apiKeySecretKey(profileId));
  }

  public async setSensitiveHeader(profileId: string, name: string, value: string): Promise<void> {
    const trimmed = value.trim();
    if (!trimmed) {
      await this.storage.delete(headerSecretKey(profileId, name));
      return;
    }
    this.knownSecrets.add(trimmed);
    await this.storage.store(headerSecretKey(profileId, name), trimmed);
  }

  public async getSensitiveHeader(profileId: string, name: string): Promise<string | undefined> {
    const value = await this.storage.get(headerSecretKey(profileId, name));
    if (value) {
      this.knownSecrets.add(value);
    }
    return value;
  }

  public async deleteProfileSecrets(profile: ProviderProfile): Promise<void> {
    await this.deleteApiKey(profile.id);
    for (const h of profile.sensitiveHeaderNames) {
      await this.storage.delete(headerSecretKey(profile.id, h));
    }
  }

  public async resolveCredentials(profile: ProviderProfile): Promise<ResolvedCredentials> {
    const apiKey = await this.getApiKey(profile.id);
    const headers: Record<string, string> = {};
    const sensitiveValues: string[] = [];

    if (apiKey) {
      sensitiveValues.push(apiKey);
    }

    if (profile.customHeaders) {
      for (const [k, v] of Object.entries(profile.customHeaders)) {
        if (!isSensitiveHeaderName(k)) {
          headers[k] = v;
        }
      }
    }

    for (const headerName of profile.sensitiveHeaderNames) {
      const secretVal = await this.getSensitiveHeader(profile.id, headerName);
      if (secretVal) {
        headers[headerName] = secretVal;
        sensitiveValues.push(secretVal);
      }
    }

    return { apiKey, headers, sensitiveValues };
  }

  /**
   * Scrubs all known secrets and common bearer/key patterns from arbitrary text before logging or exporting.
   */
  public redact(text: string, extraSecrets: string[] = []): string {
    if (!text) return text;
    let out = text;
    const allSecrets = new Set<string>([...this.knownSecrets, ...extraSecrets]);
    for (const secret of allSecrets) {
      if (secret && secret.length >= 4) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    // Redact common header patterns if somehow serialized
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
    out = out.replace(/((?:sk|rk|pk|AIza|sk-ant)-[A-Za-z0-9_-]{8,})/g, '[REDACTED]');
    return out;
  }
}

/**
 * In-memory SecretStorage implementation for unit tests.
 */
export class InMemorySecretStorage implements SecretStorageLike {
  private readonly map = new Map<string, string>();

  public async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }

  public async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}
