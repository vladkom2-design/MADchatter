import {
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const STATE_BYTES = 32;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_TTL_SECONDS = 600;
const DEFAULT_KEY_PREFIX = 'madchatter:oauth:state:';

const COMPARE_AND_DELETE_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current then
  return 0
end
if current ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

export interface OAuthStateRedisClient {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  eval(
    script: string,
    numberOfKeys: number,
    key: string,
    expectedValue: string,
  ): Promise<number | string>;
}

export interface OAuthStateStoreOptions {
  ttlSeconds?: number;
  keyPrefix?: string;
}

export interface CreatedOAuthState {
  /** Raw one-time state. It is returned only to the route building the Twitch redirect URL. */
  state: string;
  /** Raw browser-binding secret. It must be set only in an HttpOnly cookie. */
  browserBinding: string;
  expiresIn: number;
}

export type OAuthStateStoreErrorCode =
  | 'invalid_configuration'
  | 'redis_unavailable'
  | 'state_collision';

export class OAuthStateStoreError extends Error {
  readonly code: OAuthStateStoreErrorCode;

  constructor(code: OAuthStateStoreErrorCode) {
    super(`OAuth state store operation failed: ${code}`);
    this.name = 'OAuthStateStoreError';
    this.code = code;
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function isGeneratedSecret(value: unknown): value is string {
  return typeof value === 'string' && STATE_PATTERN.test(value);
}

function parseStoredBindingHash(value: string): Buffer | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('version' in parsed) ||
      parsed.version !== 1 ||
      !('browserBindingHash' in parsed) ||
      typeof parsed.browserBindingHash !== 'string'
    ) {
      return null;
    }

    const hash = Buffer.from(parsed.browserBindingHash, 'base64url');
    if (hash.length !== 32 || hash.toString('base64url') !== parsed.browserBindingHash) {
      return null;
    }

    return hash;
  } catch {
    return null;
  }
}

export class OAuthStateStore {
  private readonly ttlSeconds: number;
  private readonly keyPrefix: string;

  constructor(
    private readonly redis: OAuthStateRedisClient,
    options: OAuthStateStoreOptions = {},
  ) {
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    const keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;

    if (
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 60 ||
      ttlSeconds > 900 ||
      !keyPrefix ||
      keyPrefix.length > 100
    ) {
      throw new OAuthStateStoreError('invalid_configuration');
    }

    this.ttlSeconds = ttlSeconds;
    this.keyPrefix = keyPrefix;
  }

  async create(): Promise<CreatedOAuthState> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = randomBytes(STATE_BYTES).toString('base64url');
      const browserBinding = randomBytes(STATE_BYTES).toString('base64url');
      const key = this.createRedisKey(state);
      const record = JSON.stringify({
        version: 1,
        browserBindingHash: sha256(browserBinding).toString('base64url'),
      });

      let result: 'OK' | null;
      try {
        result = await this.redis.set(key, record, 'EX', this.ttlSeconds, 'NX');
      } catch {
        throw new OAuthStateStoreError('redis_unavailable');
      }

      if (result === 'OK') {
        return {
          state,
          browserBinding,
          expiresIn: this.ttlSeconds,
        };
      }
    }

    throw new OAuthStateStoreError('state_collision');
  }

  /**
   * Atomically consumes a state only when the browser-binding cookie matches.
   *
   * The raw state is never stored in Redis: its SHA-256 hash is part of the key.
   * The raw browser-binding secret is never stored: only its SHA-256 hash is
   * included in the Redis value. A Lua compare-and-delete ensures that two
   * concurrent callbacks cannot both consume the same state.
   * The same Redis implementation is smoke-tested from the real Compose Redis service in CI.
   */
  async consume(state: string, browserBinding: string): Promise<boolean> {
    if (!isGeneratedSecret(state) || !isGeneratedSecret(browserBinding)) {
      return false;
    }

    const key = this.createRedisKey(state);
    let storedRecord: string | null;

    try {
      storedRecord = await this.redis.get(key);
    } catch {
      throw new OAuthStateStoreError('redis_unavailable');
    }

    if (!storedRecord) return false;

    const expectedBindingHash = parseStoredBindingHash(storedRecord);
    if (!expectedBindingHash) return false;

    const providedBindingHash = sha256(browserBinding);
    if (!timingSafeEqual(expectedBindingHash, providedBindingHash)) {
      return false;
    }

    try {
      const consumed = await this.redis.eval(
        COMPARE_AND_DELETE_SCRIPT,
        1,
        key,
        storedRecord,
      );
      return Number(consumed) === 1;
    } catch {
      throw new OAuthStateStoreError('redis_unavailable');
    }
  }

  private createRedisKey(state: string): string {
    return `${this.keyPrefix}${sha256(state).toString('base64url')}`;
  }
}
