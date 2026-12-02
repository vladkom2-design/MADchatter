import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import express from 'express';

import { closeDatabase, db, pool } from '../db/client.js';
import { appUsers, twitchAccounts } from '../db/schema.js';
import { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import { PostgresGenerationProviderRepository } from './generationProviderRepository.js';
import { decodeProviderSecretKeyring, decryptProviderSecret } from '../auth/providerSecretCrypto.js';
import { createGenerationProviderRouter } from './generationProviderRouter.js';

const suffix = randomUUID().replaceAll('-', '');
const origin = 'http://dashboard.generation-provider.test';
const cookieName = '__Host-madchatter_session';
const sessionRepository = new BrowserSessionRepository(db, { ttlDays: 1 });

function cookiePair(secret: string): string {
  return cookieName + '=' + secret;
}

test('generation provider API is owner-scoped, write-only and stores only authenticated ciphertext', async () => {
  let server: Server | undefined;
  const ownerId = randomUUID();
  const otherOwnerId = randomUUID();
  const accountId = randomUUID();
  let ownerSecret = '';
  let otherSecret = '';
  const providerKey = Buffer.alloc(32, 21);
  const initialKeyring = decodeProviderSecretKeyring(
    providerKey.toString('base64'), 'integration-v1', '{}',
  );
  const repository = new PostgresGenerationProviderRepository(
    pool,
    initialKeyring,
    ['api.generation-provider.test'],
  );

  try {
    await db.insert(appUsers).values({
      id: ownerId,
      twitchUserId: 'generation-owner-' + suffix,
      login: 'generation_owner_' + suffix.slice(0, 8),
      displayName: 'Generation Provider Owner',
      role: 'owner',
      status: 'active',
    });
    await db.insert(appUsers).values({
      id: otherOwnerId,
      twitchUserId: 'generation-other-' + suffix,
      login: 'generation_other_' + suffix.slice(0, 8),
      displayName: 'Other Generation Owner',
      role: 'owner',
      status: 'active',
    });
    await db.insert(twitchAccounts).values({
      id: accountId,
      ownerId,
      twitchUserId: 'generation-bot-' + suffix,
      login: 'generation_bot_' + suffix.slice(0, 8),
      displayName: 'MADchatter Generation Bot',
      scopes: ['user:read:chat', 'user:write:chat'],
      accessTokenCiphertext: Buffer.from('encrypted-access-placeholder'),
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-placeholder'),
      encryptionKeyVersion: 'integration-v1',
      authStatus: 'active',
    });
    ownerSecret = (await sessionRepository.create(ownerId, 'generation provider integration')).secret;
    otherSecret = (await sessionRepository.create(otherOwnerId, 'other generation provider integration')).secret;

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(createGenerationProviderRouter({
      sessionRepository,
      sessionCookie: { name: cookieName, secure: true, ttlDays: 1 },
      dashboardOrigin: origin,
      generationProviderRepository: repository,
      allowedHosts: ['api.generation-provider.test'],
      checkGenerationProvider: async (checkedOwnerId) => {
        await repository.recordHealth(checkedOwnerId, 'ready', null);
        return {
          state: 'ready',
          provider: 'openai',
          model: 'gpt-4.1-mini',
          checkedAt: new Date().toISOString(),
          lastSafeErrorCode: null,
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        };
      },
      checkDecisionRuntime: async () => ({
        state: 'ready',
        model: 'qwen3:1.7b',
        checkedAt: new Date().toISOString(),
        errorCode: null,
      }),
      decisionRuntimeEnabled: true,
      decisionModel: 'qwen3:1.7b',
    }));
    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = 'http://127.0.0.1:' + address.port;

    const blockedOrigin = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      headers: { Origin: 'https://attacker.example', Cookie: cookiePair(ownerSecret) },
    });
    assert.equal(blockedOrigin.status, 403);

    const unauthenticated = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      headers: { Origin: origin },
    });
    assert.equal(unauthenticated.status, 401);

    const initial = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret) },
    });
    assert.equal(initial.status, 200);
    assert.equal((await initial.json() as { configured: boolean }).configured, false);

    const apiKey = 'provider-secret-' + suffix;
    const saveResponse = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      method: 'PUT',
      headers: {
        Origin: origin,
        Cookie: cookiePair(ownerSecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        schemaVersion: 1,
        provider: 'openai',
        model: 'gpt-4.1-mini',
        apiKey,
        vision: true,
        timeoutMs: 30_000,
      }),
    });
    assert.equal(saveResponse.status, 200);
    const saveText = await saveResponse.text();
    assert.equal(saveText.includes(apiKey), false, 'the write response must never echo the API key');
    const saved = JSON.parse(saveText) as Record<string, any>;
    assert.equal(saved.configured, true);
    assert.equal(saved.provider, 'openai');
    assert.equal(saved.model, 'gpt-4.1-mini');
    assert.equal(saved.capabilities.vision, true);
    assert.equal('apiKey' in saved, false);
    assert.equal('api_key_ciphertext' in saved, false);
    assert.equal(saved.health.state, 'not_checked');

    const stored = await pool.query<{ api_key_ciphertext: Buffer }>(
      'SELECT api_key_ciphertext FROM owner_generation_provider_configs WHERE owner_id = $1',
      [ownerId],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0]?.api_key_ciphertext.toString('utf8').includes(apiKey), false);
    assert.equal(stored.rows[0]?.api_key_ciphertext.equals(Buffer.from(apiKey, 'utf8')), false);

    const loadedForRuntime = await repository.loadForTwitchAccount(accountId);
    assert.equal(loadedForRuntime?.configuration.provider, 'openai');
    assert.equal(loadedForRuntime?.configuration.model, 'gpt-4.1-mini');
    assert.equal(loadedForRuntime?.configuration.apiKey, apiKey);
    assert.equal(loadedForRuntime?.visionEnabled, true);

    const rotatedKey = Buffer.alloc(32, 22);
    const rotatedKeyring = decodeProviderSecretKeyring(
      rotatedKey.toString('base64'),
      'integration-v2',
      JSON.stringify({ 'integration-v1': providerKey.toString('base64') }),
    );
    const rotatedRepository = new PostgresGenerationProviderRepository(
      pool, rotatedKeyring, ['api.generation-provider.test'],
    );
    const afterRotation = await rotatedRepository.loadForTwitchAccount(accountId);
    assert.equal(afterRotation?.configuration.apiKey, apiKey, 'the previous key decrypts and re-encrypts without changing the owner credential');
    const rotatedRow = await pool.query<{
      api_key_ciphertext: Buffer;
      encryption_key_version: string;
    }>(
      'SELECT api_key_ciphertext, encryption_key_version FROM owner_generation_provider_configs WHERE owner_id = $1',
      [ownerId],
    );
    assert.equal(rotatedRow.rows[0]?.encryption_key_version, 'integration-v2');
    assert.equal(
      decryptProviderSecret(rotatedRow.rows[0]!.api_key_ciphertext, rotatedKey, {
        ownerId,
        keyVersion: 'integration-v2',
      }),
      apiKey,
    );

    const otherOwnerRead = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      headers: { Origin: origin, Cookie: cookiePair(otherSecret) },
    });
    assert.equal(otherOwnerRead.status, 200);
    assert.equal((await otherOwnerRead.json() as { configured: boolean }).configured, false);

    const invalidCompatible = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 1,
        provider: 'openai-compatible',
        model: 'remote-model',
        baseUrl: 'https://unapproved.example/v1',
        apiKey,
        vision: false,
      }),
    });
    assert.equal(invalidCompatible.status, 400);

    const providerCheck = await fetch(baseUrl + '/api/v1/ai/generation-provider/check', {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret) },
    });
    assert.equal(providerCheck.status, 200);
    const providerCheckState = await providerCheck.json() as Record<string, any>;
    assert.equal(providerCheckState.state, 'ready');
    assert.equal(providerCheckState.model, 'gpt-4.1-mini');
    assert.deepEqual(providerCheckState.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    assert.equal('apiKey' in providerCheckState, false);
    assert.equal('url' in providerCheckState, false);

    const refreshedState = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret) },
    });
    const refreshedProvider = await refreshedState.json() as Record<string, any>;
    assert.equal(refreshedProvider.health.state, 'ready');
    assert.equal(refreshedProvider.credentialVersion, 'integration-v2');
    assert.ok(refreshedProvider.health.checkedAt);
    assert.equal(refreshedProvider.health.lastSafeErrorCode, null);

    const decisionRuntime = await fetch(baseUrl + '/api/v1/ai/decision-runtime', {
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret) },
    });
    assert.equal(decisionRuntime.status, 200);
    const decisionRuntimeRead = await decisionRuntime.json() as Record<string, any>;
    assert.equal(decisionRuntimeRead.state, 'ready');
    assert.equal(decisionRuntimeRead.model, 'qwen3:1.7b');
    assert.equal('url' in decisionRuntimeRead, false);
    assert.equal('baseUrl' in decisionRuntimeRead, false);

    const deleted = await fetch(baseUrl + '/api/v1/ai/generation-provider', {
      method: 'DELETE',
      headers: { Origin: origin, Cookie: cookiePair(ownerSecret) },
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json() as { configured: boolean }).configured, false);
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (ownerSecret) await sessionRepository.revoke(ownerSecret).catch(() => undefined);
    if (otherSecret) await sessionRepository.revoke(otherSecret).catch(() => undefined);
    await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
    await pool.query('DELETE FROM app_users WHERE id = ANY($1::uuid[])', [[ownerId, otherOwnerId]]).catch(() => undefined);
    await closeDatabase();
  }
});
