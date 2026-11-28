import { randomBytes } from 'node:crypto';
import {
  DEFAULT_TWITCH_SCOPES,
  TwitchOAuthError,
  type TwitchOAuthClient,
  type TwitchTokenSet,
  type ValidatedTwitchToken,
} from './twitchOAuthClient.js';
import {
  TwitchAccountRepositoryError,
  type TwitchAccountCredentials,
  type TwitchAccountRepository,
} from './twitchAccountRepository.js';

const RELEASE_LOCK_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export interface TwitchTokenLockRedisClient {
  set(
    key: string,
    value: string,
    expiryMode: 'PX',
    ttlMs: number,
    condition: 'NX',
  ): Promise<'OK' | null>;
  eval(
    script: string,
    numberOfKeys: number,
    key: string,
    expectedValue: string,
  ): Promise<number | string>;
}

export interface TwitchTokenLifecycleConfig {
  validationIntervalMs?: number;
  lockTtlMs?: number;
  lockWaitTimeoutMs?: number;
  lockPollIntervalMs?: number;
  requiredScopes?: readonly string[];
}

export interface TwitchTokenLifecycleLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface TwitchTokenValidationSummary {
  checked: number;
  refreshed: number;
  reauthRequired: number;
  skipped: number;
  failed: number;
}

export type TwitchTokenLifecycleErrorCode =
  | 'invalid_argument'
  | 'reauth_required'
  | 'refresh_in_progress'
  | 'lock_unavailable';

export class TwitchTokenLifecycleError extends Error {
  readonly code: TwitchTokenLifecycleErrorCode;

  constructor(code: TwitchTokenLifecycleErrorCode) {
    super('Twitch token lifecycle operation failed: ' + code);
    this.name = 'TwitchTokenLifecycleError';
    this.code = code;
  }
}

type TokenRepository = Pick<
  TwitchAccountRepository,
  | 'listActiveAccountIds'
  | 'loadCredentials'
  | 'saveRefreshedTokens'
  | 'markReauthRequired'
>;

type OAuthOperations = Pick<
  TwitchOAuthClient,
  'validateAccessToken' | 'refreshAccessToken'
>;

const noopLogger: TwitchTokenLifecycleLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function oauthErrorCode(error: unknown): string | null {
  return error instanceof TwitchOAuthError ? error.code : null;
}

function isReauthorizationValidationError(error: unknown): boolean {
  const code = oauthErrorCode(error);
  return code === 'missing_required_scopes' || code === 'not_a_user_token';
}

export class TwitchTokenLifecycleService {
  private readonly validationIntervalMs: number;
  private readonly lockTtlMs: number;
  private readonly lockWaitTimeoutMs: number;
  private readonly lockPollIntervalMs: number;
  private readonly requiredScopes: readonly string[];
  private readonly logger: TwitchTokenLifecycleLogger;
  private validationTimer: NodeJS.Timeout | null = null;
  private validationTask: Promise<TwitchTokenValidationSummary> | null = null;

  constructor(
    private readonly repository: TokenRepository,
    private readonly oauth: OAuthOperations,
    private readonly redis: TwitchTokenLockRedisClient,
    config: TwitchTokenLifecycleConfig = {},
    logger: TwitchTokenLifecycleLogger = noopLogger,
  ) {
    this.validationIntervalMs = config.validationIntervalMs ?? 60 * 60 * 1_000;
    this.lockTtlMs = config.lockTtlMs ?? 30_000;
    this.lockWaitTimeoutMs = config.lockWaitTimeoutMs ?? 5_000;
    this.lockPollIntervalMs = config.lockPollIntervalMs ?? 100;
    this.requiredScopes = [...new Set(config.requiredScopes ?? DEFAULT_TWITCH_SCOPES)];
    this.logger = logger;

    if (
      !Number.isSafeInteger(this.validationIntervalMs) ||
      this.validationIntervalMs < 60_000 ||
      !Number.isSafeInteger(this.lockTtlMs) ||
      this.lockTtlMs < 1_000 ||
      !Number.isSafeInteger(this.lockWaitTimeoutMs) ||
      this.lockWaitTimeoutMs < 0 ||
      !Number.isSafeInteger(this.lockPollIntervalMs) ||
      this.lockPollIntervalMs < 1 ||
      this.requiredScopes.length === 0 ||
      !this.requiredScopes.every(isNonEmptyString)
    ) {
      throw new TwitchTokenLifecycleError('invalid_argument');
    }
  }

  /**
   * Performs the mandatory startup validation, then validates active
   * accounts once per hour. A transient Twitch/network failure does not stop
   * the Runtime process; the next scheduled pass retries it.
   */
  async start(): Promise<void> {
    if (this.validationTimer) return;

    try {
      const summary = await this.validateAllActiveAccounts();
      this.logger.info({ ...summary }, 'Первичная проверка Twitch OAuth завершена');
    } catch (error) {
      this.logger.warn(
        { errorCode: oauthErrorCode(error) ?? 'validation_unavailable' },
        'Первичная проверка Twitch OAuth не завершилась; повтор будет выполнен по расписанию',
      );
    }

    this.validationTimer = setInterval(() => {
      void this.validateAllActiveAccounts().catch((error: unknown) => {
        this.logger.error(
          { errorCode: oauthErrorCode(error) ?? 'validation_unavailable' },
          'Плановая проверка Twitch OAuth завершилась ошибкой',
        );
      });
    }, this.validationIntervalMs);
    this.validationTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.validationTimer) {
      clearInterval(this.validationTimer);
      this.validationTimer = null;
    }
    if (this.validationTask) await this.validationTask.catch(() => undefined);
  }

  /**
   * Returns only the access token for a server-side Twitch API/Chat caller.
   * Refresh tokens and ciphertext remain inside the Runtime repository.
   */
  async getAccessToken(twitchUserId: string): Promise<string> {
    const credentials = await this.loadCredentials(twitchUserId);
    return credentials.accessToken;
  }

  /**
   * Called by a server-side Twitch API client after a 401. If another Runtime
   * worker already rotated the rejected token, this returns the new token
   * without issuing a second refresh request.
   */
  async refreshAfterUnauthorized(
    twitchUserId: string,
    rejectedAccessToken: string,
  ): Promise<string> {
    if (!isNonEmptyString(twitchUserId) || !isNonEmptyString(rejectedAccessToken)) {
      throw new TwitchTokenLifecycleError('invalid_argument');
    }

    const initial = await this.loadCredentials(twitchUserId);
    if (initial.accessToken !== rejectedAccessToken) return initial.accessToken;

    const lockKey = this.lockKey(twitchUserId);
    const lockValue = randomBytes(24).toString('base64url');
    const deadline = Date.now() + this.lockWaitTimeoutMs;
    let acquired = false;

    while (!acquired) {
      acquired = await this.acquireLock(lockKey, lockValue);
      if (acquired) break;

      const latest = await this.loadCredentials(twitchUserId);
      if (latest.accessToken !== rejectedAccessToken) return latest.accessToken;

      if (Date.now() >= deadline) {
        throw new TwitchTokenLifecycleError('refresh_in_progress');
      }
      await delay(this.lockPollIntervalMs);
    }

    try {
      const current = await this.loadCredentials(twitchUserId);
      if (current.accessToken !== rejectedAccessToken) return current.accessToken;
      return await this.refreshUnderLock(twitchUserId, current);
    } finally {
      await this.releaseLock(lockKey, lockValue);
    }
  }

  async validateAllActiveAccounts(): Promise<TwitchTokenValidationSummary> {
    if (this.validationTask) return this.validationTask;

    const task = this.performValidationPass();
    this.validationTask = task;
    try {
      return await task;
    } finally {
      if (this.validationTask === task) this.validationTask = null;
    }
  }

  private async performValidationPass(): Promise<TwitchTokenValidationSummary> {
    const summary: TwitchTokenValidationSummary = {
      checked: 0,
      refreshed: 0,
      reauthRequired: 0,
      skipped: 0,
      failed: 0,
    };
    const accountIds = await this.repository.listActiveAccountIds();

    // Sequential validation keeps provider traffic predictable for the MVP.
    for (const twitchUserId of accountIds) {
      summary.checked += 1;
      try {
        const result = await this.validateOne(twitchUserId);
        if (result === 'refreshed') summary.refreshed += 1;
        else if (result === 'skipped') summary.skipped += 1;
      } catch (error) {
        if (error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required') {
          summary.reauthRequired += 1;
        } else {
          summary.failed += 1;
          this.logger.warn(
            { twitchUserId, errorCode: oauthErrorCode(error) ?? 'token_validation_failed' },
            'Не удалось проверить Twitch account; сохранено текущее состояние для повторной попытки',
          );
        }
      }
    }

    return summary;
  }

  private async validateOne(
    twitchUserId: string,
  ): Promise<'valid' | 'refreshed' | 'skipped'> {
    const lockKey = this.lockKey(twitchUserId);
    const lockValue = randomBytes(24).toString('base64url');
    const acquired = await this.acquireLock(lockKey, lockValue);
    if (!acquired) return 'skipped';

    try {
      const credentials = await this.loadCredentials(twitchUserId);
      let validated: ValidatedTwitchToken;

      try {
        validated = await this.oauth.validateAccessToken(credentials.accessToken);
      } catch (error) {
        if (oauthErrorCode(error) === 'invalid_access_token') {
          await this.refreshUnderLock(twitchUserId, credentials);
          return 'refreshed';
        }
        if (isReauthorizationValidationError(error)) {
          await this.requireReauthorization(twitchUserId);
        }
        throw error;
      }

      if (validated.userId !== twitchUserId) {
        await this.requireReauthorization(twitchUserId);
      }

      return 'valid';
    } finally {
      await this.releaseLock(lockKey, lockValue);
    }
  }

  private async refreshUnderLock(
    twitchUserId: string,
    credentials: TwitchAccountCredentials,
  ): Promise<string> {
    let tokens: TwitchTokenSet;
    try {
      tokens = await this.oauth.refreshAccessToken(credentials.refreshToken);
    } catch (error) {
      if (oauthErrorCode(error) === 'invalid_refresh_token') {
        await this.requireReauthorization(twitchUserId);
      }
      throw error;
    }

    if (!this.requiredScopes.every((scope) => tokens.scopes.includes(scope))) {
      await this.requireReauthorization(twitchUserId);
    }

    // Persist the rotated pair in one SQL UPDATE before any optional follow-up
    // request. A successful Twitch rotation must not be lost to a later
    // /validate/network failure.
    await this.repository.saveRefreshedTokens(twitchUserId, tokens);
    this.logger.info({ twitchUserId }, 'Twitch access/refresh token pair обновлена');
    return tokens.accessToken;
  }

  private async requireReauthorization(twitchUserId: string): Promise<never> {
    await this.repository.markReauthRequired(twitchUserId);
    throw new TwitchTokenLifecycleError('reauth_required');
  }

  private async loadCredentials(twitchUserId: string): Promise<TwitchAccountCredentials> {
    try {
      return await this.repository.loadCredentials(twitchUserId);
    } catch (error) {
      if (
        error instanceof TwitchAccountRepositoryError &&
        error.code === 'reauth_required'
      ) {
        throw new TwitchTokenLifecycleError('reauth_required');
      }
      throw error;
    }
  }

  private lockKey(twitchUserId: string): string {
    return 'madchatter:twitch:token-refresh:' + twitchUserId;
  }

  private async acquireLock(key: string, value: string): Promise<boolean> {
    try {
      return (await this.redis.set(key, value, 'PX', this.lockTtlMs, 'NX')) === 'OK';
    } catch {
      throw new TwitchTokenLifecycleError('lock_unavailable');
    }
  }

  private async releaseLock(key: string, value: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, key, value);
    } catch {
      this.logger.warn({}, 'Не удалось освободить Twitch token lock; lease завершится по TTL');
    }
  }
}
