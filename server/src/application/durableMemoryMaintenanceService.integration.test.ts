import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { closeDatabase, pool } from '../db/client.js';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import { DurableMemoryMaintenanceService } from './durableMemoryMaintenanceService.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerTwitchId = 'maintenance-owner-' + suffix;
const botTwitchId = 'maintenance-bot-' + suffix;
const broadcasterId = 'maintenance-channel-' + suffix;
const leaseOwner = 'maintenance-runtime-' + suffix;
let ownerId: string | null = null;
let accountId: string | null = null;
let channelId: string | null = null;
let sessionId: string | null = null;

after(async () => {
  if (sessionId) await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  if (channelId) await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  if (accountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('Runtime memory maintenance applies expiry, decay, deduplication and session retention safely in PostgreSQL', async () => {
  const owner = await pool.query<{ id: string }>(
    `INSERT INTO app_users (twitch_user_id, login, display_name, role, status)
     VALUES ($1, $2, $3, 'owner', 'active') RETURNING id`,
    [ownerTwitchId, 'maintenance_owner_' + suffix.slice(0, 10), 'Maintenance Test Owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    `INSERT INTO twitch_accounts (
       owner_id, twitch_user_id, login, display_name, scopes,
       access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status
     ) VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'],
               $5, $6, 'integration-v1', 'active')
     RETURNING id`,
    [ownerId, botTwitchId, 'maintenance_bot_' + suffix.slice(0, 10), 'Maintenance Test Bot',
      Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  accountId = account.rows[0]!.id;

  const channel = await pool.query<{ id: string }>(
    `INSERT INTO channels (broadcaster_id, login, display_name)
     VALUES ($1, 'maintenance_streamer', 'Maintenance Streamer') RETURNING id`,
    [broadcasterId],
  );
  channelId = channel.rows[0]!.id;

  const session = await pool.query<{ id: string }>(
    `INSERT INTO channel_sessions (
       channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, 'running', 'running', 'connected', 1, $3, NOW() + INTERVAL '5 minutes', NOW())
     RETURNING id`,
    [channelId, accountId, leaseOwner],
  );
  sessionId = session.rows[0]!.id;

  const identity: RuntimeSessionIdentity = {
    id: sessionId!,
    channelId: channelId!,
    twitchAccountId: accountId!,
    broadcasterUserId: broadcasterId,
    generation: 1,
    leaseOwner,
    leaseUntil: new Date(Date.now() + 5 * 60_000),
    desiredState: 'running',
  };

  const insertMemory = async (input: {
    content: string; kind?: 'long_term' | 'golden'; isPinned?: boolean;
    isVerified?: boolean; strength?: string; ageDays?: number; expiresAt?: Date | null;
    tags?: string[]; referenceCount?: number;
  }) => {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO durable_memories (
         owner_id, channel_id, kind, memory_type, subject, content, summary, tags,
         strength, confidence, is_pinned, is_verified, reference_count, created_at, expires_at
       ) VALUES (
         $1, $2, $3, 'fact', 'chat_general', $4, '', $5, $6, 0.9, $7, $8, $9,
         NOW() - ($10::int * INTERVAL '1 day'), $11
       ) RETURNING id`,
      [ownerId, channelId, input.kind ?? 'long_term', input.content, input.tags ?? [],
        input.strength ?? '0.800', input.isPinned ?? false, input.isVerified ?? false,
        input.referenceCount ?? 0, input.ageDays ?? 2, input.expiresAt ?? null],
    );
    return result.rows[0]!.id;
  };

  const expiredId = await insertMemory({
    content: 'Explicitly expired memory', isPinned: true, expiresAt: new Date(Date.now() - 86_400_000),
  });
  const weakId = await insertMemory({
    content: 'Very old memory that should decay below the archive threshold', ageDays: 450, strength: '0.600',
  });
  const goldenId = await insertMemory({
    content: 'Pinned golden memory must not decay', kind: 'golden', isPinned: true, ageDays: 450, strength: '0.600',
  });
  const duplicateA = await insertMemory({
    content: 'Viewer enjoys Phasmophobia', tags: ['horror'], isVerified: true, strength: '0.700', referenceCount: 2,
  });
  const duplicateB = await insertMemory({
    content: '  viewer   enjoys Phasmophobia  ', tags: ['co-op'], strength: '0.800', referenceCount: 3,
  });

  const insertJoke = async (input: { punchline: string; ageDays?: number; strength?: string; usageCount?: number }) => {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO durable_inside_jokes (
         owner_id, channel_id, punchline, context, participants, strength, usage_count,
         created_at, status
       ) VALUES ($1, $2, $3, 'a recurring harmless callback', ARRAY['viewer'], $4, $5,
                 NOW() - ($6::int * INTERVAL '1 day'), 'active')
       RETURNING id`,
      [ownerId, channelId, input.punchline, input.strength ?? '0.800',
        input.usageCount ?? 1, input.ageDays ?? 2],
    );
    return result.rows[0]!.id;
  };
  const fadingJokeId = await insertJoke({ punchline: 'An old callback', ageDays: 60, strength: '0.800' });
  const retiredJokeId = await insertJoke({ punchline: 'A very old callback', ageDays: 180, strength: '0.800' });
  const duplicateJokeA = await insertJoke({ punchline: 'same punchline', usageCount: 3 });
  const duplicateJokeB = await insertJoke({ punchline: '  SAME   PUNCHLINE ', usageCount: 7 });

  const insertEpisode = async (sessionKey: string) => {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO durable_episodes (
         owner_id, channel_id, session_key, title, summary, started_at, ended_at, retention, state
       ) VALUES ($1, $2, $3, 'session event', 'short summary', NOW() - INTERVAL '2 hours',
                 NOW() - INTERVAL '1 hour', 'session', 'retained')
       RETURNING id`,
      [ownerId, channelId, sessionKey],
    );
    return result.rows[0]!.id;
  };
  const oldEpisodeId = await insertEpisode('previous-session');
  const currentEpisodeId = await insertEpisode(sessionId!);

  const service = new DurableMemoryMaintenanceService({
    pool,
    now: () => new Date(),
    memoryHalfLifeDays: 90,
    jokeHalfLifeDays: 30,
    maxRowsPerDomain: 100,
  });
  const summary = await service.runForSession(identity);

  assert.equal(summary.expiredMemories, 1);
  assert.ok(summary.decayedMemories >= 3);
  assert.ok(summary.archivedWeakMemories >= 1);
  assert.ok(summary.decayedJokes >= 4);
  assert.equal(summary.archivedSessionEpisodes, 1);
  assert.ok(summary.deduplicatedMemories >= 1);
  assert.ok(summary.deduplicatedJokes >= 1);
  assert.equal(summary.deletedRows, 0);

  const memoryState = await pool.query<{ id: string; status: string; strength: string; reference_count: number; tags: string[]; is_verified: boolean }>(
    'SELECT id, status, strength, reference_count, tags, is_verified FROM durable_memories WHERE id = ANY($1::uuid[])',
    [[expiredId, weakId, goldenId, duplicateA, duplicateB]],
  );
  const byMemoryId = new Map(memoryState.rows.map((row) => [row.id, row]));
  assert.equal(byMemoryId.get(expiredId)?.status, 'archived');
  assert.equal(byMemoryId.get(weakId)?.status, 'archived');
  assert.equal(byMemoryId.get(goldenId)?.status, 'active');
  assert.equal(Number(byMemoryId.get(goldenId)?.strength), 0.6);
  const duplicateKeeper = byMemoryId.get(duplicateA)?.status === 'active' ? byMemoryId.get(duplicateA) : byMemoryId.get(duplicateB);
  const duplicateArchived = byMemoryId.get(duplicateA)?.status === 'archived' ? byMemoryId.get(duplicateA) : byMemoryId.get(duplicateB);
  assert.equal(duplicateKeeper?.reference_count, 5);
  assert.ok(duplicateKeeper?.tags.includes('horror'));
  assert.ok(duplicateKeeper?.tags.includes('co-op'));
  assert.equal(duplicateKeeper?.is_verified, true);
  assert.equal(duplicateArchived?.status, 'archived');

  const jokeState = await pool.query<{ id: string; status: string; usage_count: number }>(
    'SELECT id, status, usage_count FROM durable_inside_jokes WHERE id = ANY($1::uuid[])',
    [[fadingJokeId, retiredJokeId, duplicateJokeA, duplicateJokeB]],
  );
  const byJokeId = new Map(jokeState.rows.map((row) => [row.id, row]));
  assert.equal(byJokeId.get(fadingJokeId)?.status, 'fading');
  assert.equal(byJokeId.get(retiredJokeId)?.status, 'retired');
  const jokeKeeper = byJokeId.get(duplicateJokeA)?.status === 'active' ? byJokeId.get(duplicateJokeA) : byJokeId.get(duplicateJokeB);
  assert.equal(jokeKeeper?.usage_count, 10);

  const episodeState = await pool.query<{ id: string; state: string }>(
    'SELECT id, state FROM durable_episodes WHERE id = ANY($1::uuid[])',
    [[oldEpisodeId, currentEpisodeId]],
  );
  const byEpisodeId = new Map(episodeState.rows.map((row) => [row.id, row]));
  assert.equal(byEpisodeId.get(oldEpisodeId)?.state, 'archived');
  assert.equal(byEpisodeId.get(currentEpisodeId)?.state, 'retained');
});
