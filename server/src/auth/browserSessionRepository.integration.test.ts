import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';

import { appUsers, webSessions } from '../db/schema.js';
import { closeDatabase, db } from '../db/client.js';
import {
  BrowserSessionRepository,
  BrowserSessionRepositoryError,
} from './browserSessionRepository.js';

const ownerTwitchUserId = `test-session-owner-${randomUUID()}`;
const repository = new BrowserSessionRepository(db, {
  ttlDays: 1,
  touchIntervalMs: 10_000,
});

after(async () => {
  const [owner] = await db
    .select({ id: appUsers.id })
    .from(appUsers)
    .where(eq(appUsers.twitchUserId, ownerTwitchUserId))
    .limit(1);

  if (owner) {
    await db.delete(webSessions).where(eq(webSessions.ownerId, owner.id)).catch(() => undefined);
    await db.delete(appUsers).where(eq(appUsers.id, owner.id)).catch(() => undefined);
  }
  await closeDatabase();
});

test('browser session stores only a hash, resolves internally, expires and revokes', async () => {
  const [owner] = await db
    .insert(appUsers)
    .values({
      twitchUserId: ownerTwitchUserId,
      login: 'madchatter_session_test',
      displayName: 'MADchatter Session Test',
      role: 'owner',
      status: 'active',
    })
    .returning({ id: appUsers.id });

  assert.ok(owner);

  const userAgent = 'MADchatter Integration Test Browser';
  const created = await repository.create(owner.id, userAgent);

  assert.match(created.secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.ownerId, owner.id);
  assert.ok(created.expiresAt.getTime() > Date.now());

  const expectedTokenHash = createHash('sha256').update(created.secret).digest();
  const expectedUserAgentHash = createHash('sha256').update(userAgent).digest();

  const [stored] = await db
    .select({
      tokenHash: webSessions.tokenHash,
      userAgentHash: webSessions.userAgentHash,
      revokedAt: webSessions.revokedAt,
    })
    .from(webSessions)
    .where(eq(webSessions.id, created.id))
    .limit(1);

  assert.ok(stored);
  assert.deepEqual(stored.tokenHash, expectedTokenHash);
  assert.equal(stored.tokenHash.includes(Buffer.from(created.secret)), false);
  assert.deepEqual(stored.userAgentHash, expectedUserAgentHash);
  assert.equal(stored.revokedAt, null);

  const resolved = await repository.resolve(created.secret);
  assert.deepEqual(resolved, {
    id: created.id,
    ownerId: owner.id,
    expiresAt: created.expiresAt,
  });
  assert.equal(await repository.resolve('invalid-secret'), null);

  assert.equal(await repository.revoke(created.secret), true);
  assert.equal(await repository.resolve(created.secret), null);
  assert.equal(await repository.revoke(created.secret), false);

  const expired = await repository.create(owner.id);
  await db.update(webSessions)
    .set({ expiresAt: new Date(Date.now() - 1_000) })
    .where(eq(webSessions.id, expired.id));
  assert.equal(await repository.resolve(expired.secret), null);

  const firstActive = await repository.create(owner.id);
  const secondActive = await repository.create(owner.id);
  assert.equal(await repository.revokeAll(owner.id), 2);
  assert.equal(await repository.resolve(firstActive.secret), null);
  assert.equal(await repository.resolve(secondActive.secret), null);
});

test('session repository rejects invalid owner and unsafe TTL configuration', async () => {
  assert.throws(() => new BrowserSessionRepository(db, { ttlDays: 0 }),
    (error: unknown) => error instanceof BrowserSessionRepositoryError && error.code === 'invalid_configuration');
  await assert.rejects(repository.create(''),
    (error: unknown) => error instanceof BrowserSessionRepositoryError && error.code === 'invalid_owner');
});
