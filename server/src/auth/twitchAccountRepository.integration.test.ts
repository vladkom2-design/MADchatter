import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';

import { appUsers, twitchAccounts } from '../db/schema.js';
import { closeDatabase, db } from '../db/client.js';
import {
  TwitchAccountRepository,
  TwitchAccountRepositoryError,
} from './twitchAccountRepository.js';

const encryptionKey = Buffer.alloc(32, 0x37);
const repository = new TwitchAccountRepository(db, {
  encryptionKey,
  keyVersion: 'integration-v1',
});

const ownerProfile = {
  id: `test-owner-${randomUUID()}`,
  login: 'madchatter_test_owner',
  displayName: 'MADchatter Test Owner',
  profileImageUrl: null,
};
const botProfile = {
  id: `test-bot-${randomUUID()}`,
  login: 'madchatter_test_bot',
  displayName: 'MADchatter Test Bot',
  profileImageUrl: null,
};
const otherOwnerProfile = {
  id: `test-other-owner-${randomUUID()}`,
  login: 'madchatter_other_owner',
  displayName: 'MADchatter Other Owner',
};
const firstTokens = {
  accessToken: `integration-access-${randomUUID()}`,
  refreshToken: `integration-refresh-${randomUUID()}`,
  expiresIn: 3_600,
  scopes: ['user:read:chat', 'user:write:chat'],
  tokenType: 'bearer' as const,
};
const refreshedTokens = {
  accessToken: `integration-access-refreshed-${randomUUID()}`,
  refreshToken: `integration-refresh-refreshed-${randomUUID()}`,
  expiresIn: 7_200,
  scopes: ['user:read:chat', 'user:write:chat'],
  tokenType: 'bearer' as const,
};

after(async () => {
  await db.delete(twitchAccounts).where(eq(twitchAccounts.twitchUserId, ownerProfile.id)).catch(() => undefined);
  await db.delete(twitchAccounts).where(eq(twitchAccounts.twitchUserId, botProfile.id)).catch(() => undefined);
  await db.delete(appUsers).where(eq(appUsers.twitchUserId, ownerProfile.id)).catch(() => undefined);
  await db.delete(appUsers).where(eq(appUsers.twitchUserId, otherOwnerProfile.id)).catch(() => undefined);
  await closeDatabase();
});

test('Twitch account repository stores encrypted pairs, preserves ownership and supports Runtime reads', async () => {
  const owner = await repository.saveOAuthAccount(ownerProfile, firstTokens);
  assert.equal(owner.twitchUserId, ownerProfile.id);
  assert.equal(owner.ownerId.length > 0, true);

  const bot = await repository.saveOAuthAccount(botProfile, firstTokens, {
    ownerId: owner.ownerId,
  });
  assert.equal(bot.twitchUserId, botProfile.id);
  assert.equal(bot.ownerId, owner.ownerId);
  assert.deepEqual(bot.scopes, ['user:read:chat', 'user:write:chat']);

  const [stored] = await db
    .select({
      accessTokenCiphertext: twitchAccounts.accessTokenCiphertext,
      refreshTokenCiphertext: twitchAccounts.refreshTokenCiphertext,
      encryptionKeyVersion: twitchAccounts.encryptionKeyVersion,
    })
    .from(twitchAccounts)
    .where(eq(twitchAccounts.twitchUserId, botProfile.id))
    .limit(1);

  assert.ok(stored);
  assert.equal(stored.encryptionKeyVersion, 'integration-v1');
  assert.equal(stored.accessTokenCiphertext.includes(Buffer.from(firstTokens.accessToken)), false);
  assert.equal(stored.refreshTokenCiphertext.includes(Buffer.from(firstTokens.refreshToken)), false);

  const runtimeCredentials = await repository.loadCredentials(botProfile.id);
  assert.equal(runtimeCredentials.accessToken, firstTokens.accessToken);
  assert.equal(runtimeCredentials.refreshToken, firstTokens.refreshToken);

  await repository.saveRefreshedTokens(botProfile.id, refreshedTokens);
  const refreshedCredentials = await repository.loadCredentials(botProfile.id);
  assert.equal(refreshedCredentials.accessToken, refreshedTokens.accessToken);
  assert.equal(refreshedCredentials.refreshToken, refreshedTokens.refreshToken);
  assert.ok(refreshedCredentials.tokenExpiresAt instanceof Date);

  await db.insert(appUsers).values({
    twitchUserId: otherOwnerProfile.id,
    login: otherOwnerProfile.login,
    displayName: otherOwnerProfile.displayName,
    role: 'owner',
    status: 'active',
  });

  await assert.rejects(
    repository.saveOAuthAccount(botProfile, firstTokens, {
      ownerId: (await db
        .select({ id: appUsers.id })
        .from(appUsers)
        .where(eq(appUsers.twitchUserId, otherOwnerProfile.id))
        .limit(1))[0]!.id,
    }),
    (error: unknown) => error instanceof TwitchAccountRepositoryError &&
      error.code === 'account_already_linked',
  );

  const [stillOwnedByOriginal] = await db
    .select({ ownerId: twitchAccounts.ownerId })
    .from(twitchAccounts)
    .where(eq(twitchAccounts.twitchUserId, botProfile.id))
    .limit(1);
  assert.equal(stillOwnedByOriginal?.ownerId, owner.ownerId);

  await repository.markReauthRequired(botProfile.id);
  await assert.rejects(repository.loadCredentials(botProfile.id),
    (error: unknown) => error instanceof TwitchAccountRepositoryError &&
      error.code === 'reauth_required');
  const revocationCredentials = await repository.loadCredentials(botProfile.id, { allowReauthRequired: true });
  assert.equal(revocationCredentials.accessToken, refreshedTokens.accessToken);

  await repository.markRevoked(botProfile.id);
  const [revokedRow] = await db.select({
    accessTokenCiphertext: twitchAccounts.accessTokenCiphertext,
    refreshTokenCiphertext: twitchAccounts.refreshTokenCiphertext,
    revokedAt: twitchAccounts.revokedAt,
    authStatus: twitchAccounts.authStatus,
  }).from(twitchAccounts).where(eq(twitchAccounts.twitchUserId, botProfile.id)).limit(1);
  assert.ok(revokedRow?.revokedAt instanceof Date);
  assert.equal(revokedRow?.accessTokenCiphertext.length, 0);
  assert.equal(revokedRow?.refreshTokenCiphertext.length, 0);
  assert.equal(revokedRow?.authStatus, 'active');
  await assert.rejects(repository.loadCredentials(botProfile.id),
    (error: unknown) => error instanceof TwitchAccountRepositoryError &&
      error.code === 'account_not_found');
});
