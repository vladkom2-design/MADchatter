import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';

import { env } from '../config/env.js';
import { closeDatabase, db } from '../db/client.js';
import { appUsers, twitchAccounts } from '../db/schema.js';
import {
  TwitchAccountRepository,
  TwitchAccountRepositoryError,
} from './twitchAccountRepository.js';
import {
  TWITCH_TOKEN_ENDPOINT,
  TWITCH_VALIDATE_ENDPOINT,
  TwitchOAuthClient,
  type TwitchFetch,
} from './twitchOAuthClient.js';
import {
  TwitchTokenLifecycleService,
  type TwitchTokenLockRedisClient,
} from './tokenLifecycleService.js';

const twitchUserId = 'lifecycle-owner-' + randomUUID();
const botUserId = 'lifecycle-bot-' + randomUUID();
const encryptionKey = Buffer.alloc(32, 0x5a);
const repository = new TwitchAccountRepository(db, {
  encryptionKey,
  keyVersion: 'lifecycle-integration-v1',
});
const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
const lockRedis: TwitchTokenLockRedisClient = {
  set: async (key, value, expiryMode, ttlMs, condition) => {
    const result = await redis.set(key, value, expiryMode, ttlMs, condition);
    return result === 'OK' ? 'OK' : null;
  },
  eval: async (script, numberOfKeys, key, expectedValue) => {
    const result = await redis.eval(script, numberOfKeys, key, expectedValue);
    return typeof result === 'number' || typeof result === 'string' ? result : 0;
  },
};

after(async () => {
  await db.delete(twitchAccounts).where(eq(twitchAccounts.twitchUserId, twitchUserId)).catch(() => undefined);
  await db.delete(twitchAccounts).where(eq(twitchAccounts.twitchUserId, botUserId)).catch(() => undefined);
  await db.delete(appUsers).where(eq(appUsers.twitchUserId, twitchUserId)).catch(() => undefined);
  if (redis.status === 'ready') await redis.quit();
  else redis.disconnect();
  await closeDatabase();
});

test('Runtime token lifecycle uses real Redis single-flight and persists rotated tokens in PostgreSQL', async () => {
  await redis.connect();

  const owner = await repository.saveOAuthAccount({
    id: twitchUserId,
    login: 'madchatter_lifecycle_owner',
    displayName: 'MADchatter Lifecycle Owner',
    profileImageUrl: null,
  }, {
    accessToken: 'expired-access-to-rotate',
    refreshToken: 'refresh-token-to-rotate',
    expiresIn: 3_600,
    scopes: ['user:read:chat', 'user:write:chat'],
    tokenType: 'bearer',
  });

  await repository.saveOAuthAccount({
    id: botUserId,
    login: 'madchatter_lifecycle_bot',
    displayName: 'MADchatter Lifecycle Bot',
    profileImageUrl: null,
  }, {
    accessToken: 'expired-access-requires-reauth',
    refreshToken: 'invalid-refresh-token',
    expiresIn: 3_600,
    scopes: ['user:read:chat', 'user:write:chat'],
    tokenType: 'bearer',
  }, { ownerId: owner.ownerId });

  let refreshCalls = 0;
  let validationCalls = 0;
  const rotatedAccessToken = 'rotated-access-' + randomUUID();
  const rotatedRefreshToken = 'rotated-refresh-' + randomUUID();
  const fetchImplementation: TwitchFetch = async (input, init) => {
    const url = String(input);

    if (url === TWITCH_VALIDATE_ENDPOINT) {
      validationCalls += 1;
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      const accessToken = authorization.replace(/^OAuth\s+/i, '');

      if (accessToken === 'expired-access-requires-reauth') {
        return new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 });
      }

      if (accessToken === rotatedAccessToken) {
        return new Response(JSON.stringify({
          client_id: 'lifecycle-test-client',
          user_id: twitchUserId,
          login: 'madchatter_lifecycle_owner',
          scopes: ['user:read:chat', 'user:write:chat'],
          expires_in: 14_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      return new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 });
    }

    if (url === TWITCH_TOKEN_ENDPOINT) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get('grant_type') === 'refresh_token') {
        refreshCalls += 1;
        if (body.get('refresh_token') === 'invalid-refresh-token') {
          return new Response(JSON.stringify({ message: 'refresh rejected' }), { status: 401 });
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
        return new Response(JSON.stringify({
          access_token: rotatedAccessToken,
          refresh_token: rotatedRefreshToken,
          expires_in: 7_200,
          scope: ['user:read:chat', 'user:write:chat'],
          token_type: 'bearer',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }

    return new Response(null, { status: 404 });
  };

  const oauth = new TwitchOAuthClient({
    clientId: 'lifecycle-test-client',
    clientSecret: 'server-only-integration-secret',
    redirectUri: 'https://app.example.test/auth/twitch/callback',
  }, fetchImplementation);

  const firstRuntime = new TwitchTokenLifecycleService(
    repository,
    oauth,
    lockRedis,
    { lockWaitTimeoutMs: 3_000, lockPollIntervalMs: 20 },
  );
  const secondRuntime = new TwitchTokenLifecycleService(
    repository,
    oauth,
    lockRedis,
    { lockWaitTimeoutMs: 3_000, lockPollIntervalMs: 20 },
  );

  const rotatedResults = await Promise.all([
    firstRuntime.refreshAfterUnauthorized(twitchUserId, 'expired-access-to-rotate'),
    secondRuntime.refreshAfterUnauthorized(twitchUserId, 'expired-access-to-rotate'),
  ]);

  assert.deepEqual(rotatedResults, [rotatedAccessToken, rotatedAccessToken]);
  assert.equal(refreshCalls, 1, 'two Runtime workers must perform only one Twitch refresh');

  const storedCredentials = await repository.loadCredentials(twitchUserId);
  assert.equal(storedCredentials.accessToken, rotatedAccessToken);
  assert.equal(storedCredentials.refreshToken, rotatedRefreshToken);

  const summary = await firstRuntime.validateAllActiveAccounts();
  assert.equal(summary.checked, 2);
  assert.equal(summary.reauthRequired, 1);
  assert.equal(summary.failed, 0);
  assert.equal(validationCalls, 2);

  const accountSummary = await repository.getActiveAccountForOwner(owner.ownerId);
  assert.equal(accountSummary?.authStatus, 'reauth_required');
  assert.ok(accountSummary?.reauthRequiredAt instanceof Date);

  await assert.rejects(
    repository.loadCredentials(botUserId),
    (error: unknown) =>
      error instanceof TwitchAccountRepositoryError && error.code === 'reauth_required',
  );
});
