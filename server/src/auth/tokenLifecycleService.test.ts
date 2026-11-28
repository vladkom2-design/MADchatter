import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TwitchTokenLifecycleError,
  TwitchTokenLifecycleService,
  type TwitchTokenLockRedisClient,
} from './tokenLifecycleService.js';
import {
  TwitchAccountRepositoryError,
  type TwitchAccountCredentials,
  type TwitchAccountRepository,
} from './twitchAccountRepository.js';
import {
  TwitchOAuthError,
  type TwitchOAuthClient,
  type TwitchTokenSet,
  type ValidatedTwitchToken,
} from './twitchOAuthClient.js';

const twitchUserId = '123456789';
const initialTokens: TwitchTokenSet = {
  accessToken: 'access-old',
  refreshToken: 'refresh-old',
  expiresIn: 3_600,
  scopes: ['user:read:chat', 'user:write:chat'],
  tokenType: 'bearer',
};

function createRepository() {
  let authStatus: 'active' | 'reauth_required' = 'active';
  let credentials: TwitchAccountCredentials = {
    twitchUserId,
    login: 'madchatter_bot',
    displayName: 'MADchatter Bot',
    scopes: [...initialTokens.scopes],
    accessToken: initialTokens.accessToken,
    refreshToken: initialTokens.refreshToken,
    tokenExpiresAt: new Date(Date.now() - 60_000),
    encryptionKeyVersion: 'test-v1',
  };

  const repository = {
    async listActiveAccountIds() {
      return authStatus === 'active' ? [twitchUserId] : [];
    },
    async loadCredentials() {
      if (authStatus === 'reauth_required') {
        throw new TwitchAccountRepositoryError('reauth_required');
      }
      return { ...credentials };
    },
    async saveRefreshedTokens(_twitchUserId: string, tokens: TwitchTokenSet) {
      credentials = {
        ...credentials,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        scopes: [...tokens.scopes],
        tokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1_000),
      };
    },
    async markReauthRequired() {
      authStatus = 'reauth_required';
    },
    snapshot() {
      return { ...credentials, authStatus };
    },
  };

  return { repository, snapshot: repository.snapshot };
}

class MemoryLockRedis implements TwitchTokenLockRedisClient {
  private readonly values = new Map<string, string>();

  async set(key: string, value: string, _expiryMode: 'PX', _ttlMs: number, _condition: 'NX') {
    if (this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK' as const;
  }

  async eval(_script: string, _numberOfKeys: number, key: string, expectedValue: string) {
    if (this.values.get(key) !== expectedValue) return 0;
    this.values.delete(key);
    return 1;
  }
}

function validatedToken(): ValidatedTwitchToken {
  return {
    clientId: 'test-client',
    userId: twitchUserId,
    login: 'madchatter_bot',
    scopes: ['user:read:chat', 'user:write:chat'],
    expiresIn: 3_600,
  };
}

function createOAuth(overrides: {
  validate?: (accessToken: string) => Promise<ValidatedTwitchToken>;
  refresh?: (refreshToken: string) => Promise<TwitchTokenSet>;
} = {}) {
  let refreshCalls = 0;
  const oauth = {
    async validateAccessToken(accessToken: string) {
      if (overrides.validate) return overrides.validate(accessToken);
      return validatedToken();
    },
    async refreshAccessToken(refreshToken: string) {
      refreshCalls += 1;
      if (overrides.refresh) return overrides.refresh(refreshToken);
      return {
        accessToken: 'access-new',
        refreshToken: 'refresh-new',
        expiresIn: 7_200,
        scopes: ['user:read:chat', 'user:write:chat'],
        tokenType: 'bearer' as const,
      };
    },
    refreshCalls: () => refreshCalls,
  };
  return oauth;
}

function createService(
  repository: ReturnType<typeof createRepository>['repository'],
  oauth: ReturnType<typeof createOAuth>,
  redis = new MemoryLockRedis(),
) {
  return new TwitchTokenLifecycleService(
    repository as unknown as TwitchAccountRepository,
    oauth as unknown as TwitchOAuthClient,
    redis,
    { lockWaitTimeoutMs: 1_000, lockPollIntervalMs: 5 },
  );
}

test('reactive 401 refresh persists the rotated access and refresh token pair', async () => {
  const store = createRepository();
  const oauth = createOAuth();
  const service = createService(store.repository, oauth);

  const accessToken = await service.refreshAfterUnauthorized(twitchUserId, 'access-old');

  assert.equal(accessToken, 'access-new');
  assert.equal(store.snapshot().accessToken, 'access-new');
  assert.equal(store.snapshot().refreshToken, 'refresh-new');
  assert.equal(oauth.refreshCalls(), 1);
});

test('concurrent 401 handlers share one refresh and receive the same rotated token', async () => {
  const store = createRepository();
  const oauth = createOAuth({
    refresh: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        accessToken: 'access-concurrent',
        refreshToken: 'refresh-concurrent',
        expiresIn: 7_200,
        scopes: ['user:read:chat', 'user:write:chat'],
        tokenType: 'bearer',
      };
    },
  });
  const redis = new MemoryLockRedis();
  const first = createService(store.repository, oauth, redis);
  const second = createService(store.repository, oauth, redis);

  const results = await Promise.all([
    first.refreshAfterUnauthorized(twitchUserId, 'access-old'),
    second.refreshAfterUnauthorized(twitchUserId, 'access-old'),
  ]);

  assert.deepEqual(results, ['access-concurrent', 'access-concurrent']);
  assert.equal(oauth.refreshCalls(), 1);
  assert.equal(store.snapshot().refreshToken, 'refresh-concurrent');
});

test('startup/hourly validation refreshes only after Twitch rejects the current access token', async () => {
  const store = createRepository();
  const oauth = createOAuth({
    validate: async () => {
      throw new TwitchOAuthError('invalid_access_token', 'validate', 401);
    },
  });
  const service = createService(store.repository, oauth);

  const summary = await service.validateAllActiveAccounts();

  assert.deepEqual(summary, {
    checked: 1,
    refreshed: 1,
    reauthRequired: 0,
    skipped: 0,
    failed: 0,
  });
  assert.equal(store.snapshot().accessToken, 'access-new');
  assert.equal(oauth.refreshCalls(), 1);
});

test('an invalid refresh token marks the account as requiring reauthorization', async () => {
  const store = createRepository();
  const oauth = createOAuth({
    refresh: async () => {
      throw new TwitchOAuthError('invalid_refresh_token', 'refresh', 401);
    },
  });
  const service = createService(store.repository, oauth);

  await assert.rejects(
    service.refreshAfterUnauthorized(twitchUserId, 'access-old'),
    (error: unknown) =>
      error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required',
  );
  assert.equal(store.snapshot().authStatus, 'reauth_required');
  await assert.rejects(
    service.getAccessToken(twitchUserId),
    (error: unknown) =>
      error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required',
  );
});

test('a valid token is only validated; expiration metadata does not trigger proactive refresh', async () => {
  const store = createRepository();
  const oauth = createOAuth();
  const service = createService(store.repository, oauth);

  const summary = await service.validateAllActiveAccounts();

  assert.equal(summary.checked, 1);
  assert.equal(summary.refreshed, 0);
  assert.equal(oauth.refreshCalls(), 0);
  assert.ok(store.snapshot().tokenExpiresAt);
  assert.ok(store.snapshot().tokenExpiresAt!.getTime() < Date.now());
});
