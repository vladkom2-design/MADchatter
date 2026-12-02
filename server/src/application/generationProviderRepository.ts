import type { Pool } from 'pg';
import type { AIProviderConfiguration } from './providerGateway.js';
import {
  decryptProviderSecret,
  encryptProviderSecret,
  type ProviderSecretKeyring,
} from '../auth/providerSecretCrypto.js';

export type GenerationProviderName = 'openai' | 'openai-compatible' | 'gemini' | 'anthropic';

export interface GenerationProviderInput {
  provider: GenerationProviderName;
  model: string;
  apiKey: string;
  baseUrl?: string;
  vision: boolean;
  timeoutMs: number;
}

export type GenerationProviderHealthState = 'unknown' | 'not_checked' | 'ready' | 'unavailable';

export interface GenerationProviderReadModel {
  schemaVersion: 1;
  configured: boolean;
  provider: GenerationProviderName | null;
  model: string | null;
  baseUrl: string | null;
  capabilities: { json: boolean; vision: boolean };
  credentialVersion: string | null;
  health: {
    state: GenerationProviderHealthState;
    checkedAt: string | null;
    lastSafeErrorCode: string | null;
  };
  timeoutMs: number | null;
  updatedAt: string | null;
}

export interface GenerationProviderHealthResult {
  state: 'not_configured' | 'ready' | 'unavailable';
  provider: GenerationProviderName | null;
  model: string | null;
  checkedAt: string;
  lastSafeErrorCode: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
}

export interface LoadedGenerationProvider {
  configuration: AIProviderConfiguration;
  visionEnabled: boolean;
}

interface ProviderRow {
  owner_id: string;
  provider: GenerationProviderName;
  model: string;
  base_url: string | null;
  api_key_ciphertext: Buffer;
  encryption_key_version: string;
  vision_enabled: boolean;
  timeout_ms: number;
  updated_at: Date | string;
}

export function parseGenerationProviderInput(
  value: unknown,
  allowedHosts: readonly string[],
): GenerationProviderInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const allowedFields = new Set(['schemaVersion', 'provider', 'model', 'apiKey', 'baseUrl', 'vision', 'timeoutMs']);
  if (Object.keys(input).some((key) => !allowedFields.has(key)) ||
      input.schemaVersion !== 1 ||
      !['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(String(input.provider)) ||
      typeof input.model !== 'string' || !input.model.trim() || input.model.trim().length > 200 ||
      typeof input.apiKey !== 'string' || !input.apiKey.trim() || input.apiKey.length > 4_096 ||
      typeof input.vision !== 'boolean') return null;

  const timeoutMs = input.timeoutMs === undefined ? 45_000 : input.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 180_000) {
    return null;
  }

  let baseUrl: string | undefined;
  if (input.provider === 'openai-compatible') {
    if (typeof input.baseUrl !== 'string' || !input.baseUrl.trim() || input.baseUrl.length > 2_048) return null;
    let parsed: URL;
    try { parsed = new URL(input.baseUrl.trim()); } catch { return null; }
    const hosts = new Set(allowedHosts.map((host) => host.trim().toLowerCase()).filter(Boolean));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.port !== '' && parsed.port !== '443') || !hosts.has(parsed.hostname.toLowerCase())) return null;
    baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  } else if (input.baseUrl !== undefined && input.baseUrl !== '') {
    return null;
  }

  return {
    provider: input.provider as GenerationProviderName,
    model: input.model.trim(),
    apiKey: input.apiKey.trim(),
    ...(baseUrl ? { baseUrl } : {}),
    vision: input.vision,
    timeoutMs,
  };
}

export class PostgresGenerationProviderRepository {
  private readonly allowedHosts: string[];
  private readonly activeEncryptionKey: Buffer;

  constructor(
    private readonly pool: Pool,
    private readonly keyring: ProviderSecretKeyring,
    allowedHosts: readonly string[] = [],
  ) {
    const activeKey = keyring.keys.get(keyring.activeVersion);
    if (!activeKey || activeKey.length !== 32) {
      throw new Error('Generation provider keyring does not contain its active 32-byte key');
    }
    this.activeEncryptionKey = activeKey;
    this.allowedHosts = [...allowedHosts];
  }

  async readForOwner(ownerId: string): Promise<GenerationProviderReadModel> {
    const result = await this.pool.query<{
      provider: GenerationProviderName;
      model: string;
      base_url: string | null;
      encryption_key_version: string;
      vision_enabled: boolean;
      timeout_ms: number;
      health_state: GenerationProviderHealthState;
      health_checked_at: Date | string | null;
      last_safe_error_code: string | null;
      updated_at: Date | string;
    }>(
      `SELECT provider, model, base_url, encryption_key_version,
              vision_enabled, timeout_ms, health_state, health_checked_at,
              last_safe_error_code, updated_at
         FROM owner_generation_provider_configs
        WHERE owner_id = $1`,
      [ownerId],
    );
    const row = result.rows[0];
    return {
      schemaVersion: 1,
      configured: Boolean(row),
      provider: row?.provider ?? null,
      model: row?.model ?? null,
      baseUrl: row?.base_url ?? null,
      capabilities: { json: true, vision: row?.vision_enabled ?? false },
      credentialVersion: row?.encryption_key_version ?? null,
      health: {
        state: row ? row.health_state : 'unknown',
        checkedAt: row?.health_checked_at ? new Date(row.health_checked_at).toISOString() : null,
        lastSafeErrorCode: row?.last_safe_error_code ?? null,
      },
      timeoutMs: row?.timeout_ms ?? null,
      updatedAt: row ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async saveForOwner(ownerId: string, input: GenerationProviderInput): Promise<void> {
    const parsed = parseGenerationProviderInput({
      schemaVersion: 1,
      ...input,
    }, this.allowedHosts);
    if (!parsed) throw new Error('generation_provider_invalid_configuration');
    const ciphertext = encryptProviderSecret(parsed.apiKey, this.activeEncryptionKey, {
      ownerId,
      keyVersion: this.keyring.activeVersion,
    });
    await this.pool.query(
      `INSERT INTO owner_generation_provider_configs (
         owner_id, provider, model, base_url, api_key_ciphertext,
         encryption_key_version, vision_enabled, timeout_ms, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
       ON CONFLICT (owner_id) DO UPDATE SET
         provider = EXCLUDED.provider,
         model = EXCLUDED.model,
         base_url = EXCLUDED.base_url,
         api_key_ciphertext = EXCLUDED.api_key_ciphertext,
         encryption_key_version = EXCLUDED.encryption_key_version,
         vision_enabled = EXCLUDED.vision_enabled,
         timeout_ms = EXCLUDED.timeout_ms,
         updated_at = NOW()`,
      [
        ownerId,
        parsed.provider,
        parsed.model,
        parsed.baseUrl ?? null,
        ciphertext,
        this.keyring.activeVersion,
        parsed.vision,
        parsed.timeoutMs,
      ],
    );
  }

  async recordHealth(
    ownerId: string,
    state: Exclude<GenerationProviderHealthState, 'unknown' | 'not_checked'>,
    safeErrorCode: string | null,
  ): Promise<void> {
    const code = safeErrorCode && /^[a-z0-9_]{1,80}$/i.test(safeErrorCode)
      ? safeErrorCode.toLowerCase()
      : null;
    await this.pool.query(
      `UPDATE owner_generation_provider_configs
          SET health_state = $2,
              health_checked_at = NOW(),
              last_safe_error_code = $3,
              updated_at = NOW()
        WHERE owner_id = $1`,
      [ownerId, state, code],
    );
  }

  async deleteForOwner(ownerId: string): Promise<void> {
    await this.pool.query('DELETE FROM owner_generation_provider_configs WHERE owner_id = $1', [ownerId]);
  }

  private async toLoadedProvider(row: ProviderRow): Promise<LoadedGenerationProvider> {
    const sourceKey = this.keyring.keys.get(row.encryption_key_version);
    if (!sourceKey) throw new Error('generation_provider_key_version_unavailable');
    const apiKey = decryptProviderSecret(row.api_key_ciphertext, sourceKey, {
      ownerId: row.owner_id,
      keyVersion: row.encryption_key_version,
    });
    if (row.encryption_key_version !== this.keyring.activeVersion) {
      const reEncrypted = encryptProviderSecret(apiKey, this.activeEncryptionKey, {
        ownerId: row.owner_id,
        keyVersion: this.keyring.activeVersion,
      });
      await this.pool.query(
        `UPDATE owner_generation_provider_configs
            SET api_key_ciphertext = $2,
                encryption_key_version = $3,
                updated_at = NOW()
          WHERE owner_id = $1 AND encryption_key_version = $4`,
        [row.owner_id, reEncrypted, this.keyring.activeVersion, row.encryption_key_version],
      );
    }
    const parsed = parseGenerationProviderInput({
      schemaVersion: 1,
      provider: row.provider,
      model: row.model,
      baseUrl: row.base_url ?? undefined,
      apiKey,
      vision: row.vision_enabled,
      timeoutMs: row.timeout_ms,
    }, this.allowedHosts);
    if (!parsed) throw new Error('generation_provider_stored_configuration_invalid');
    return {
      configuration: {
        provider: parsed.provider,
        model: parsed.model,
        apiKey: parsed.apiKey,
        ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
        timeoutMs: parsed.timeoutMs,
      },
      visionEnabled: parsed.vision,
    };
  }

  async loadForOwner(ownerId: string): Promise<LoadedGenerationProvider | null> {
    const result = await this.pool.query<ProviderRow>(
      `SELECT config.owner_id, config.provider, config.model, config.base_url,
              config.api_key_ciphertext, config.encryption_key_version,
              config.vision_enabled, config.timeout_ms, config.updated_at
         FROM owner_generation_provider_configs AS config
         JOIN app_users AS owner ON owner.id = config.owner_id
        WHERE config.owner_id = $1 AND owner.status = 'active'`,
      [ownerId],
    );
    const row = result.rows[0];
    return row ? await this.toLoadedProvider(row) : null;
  }

  async loadForTwitchAccount(twitchAccountId: string): Promise<LoadedGenerationProvider | null> {
    const result = await this.pool.query<ProviderRow>(
      `SELECT config.owner_id, config.provider, config.model, config.base_url,
              config.api_key_ciphertext, config.encryption_key_version,
              config.vision_enabled, config.timeout_ms, config.updated_at
         FROM twitch_accounts AS account
         JOIN app_users AS owner ON owner.id = account.owner_id
         JOIN owner_generation_provider_configs AS config ON config.owner_id = owner.id
        WHERE account.id = $1 AND account.revoked_at IS NULL
          AND account.auth_status = 'active' AND owner.status = 'active'`,
      [twitchAccountId],
    );
    const row = result.rows[0];
    return row ? await this.toLoadedProvider(row) : null;
  }
}
