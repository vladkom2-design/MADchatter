import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { closeDatabase, pool } from '../db/client.js';
import {
  AIOperationRepositoryError,
  PostgresAIOperationRepository,
} from './aiOperationRepository.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerTwitchId = 'ai-operation-owner-' + suffix;
const otherOwnerTwitchId = 'ai-operation-other-owner-' + suffix;
const botTwitchId = 'ai-operation-bot-' + suffix;
const broadcasterId = 'ai-operation-channel-' + suffix;

let ownerId: string | null = null;
let otherOwnerId: string | null = null;
let accountId: string | null = null;
let channelId: string | null = null;
let sessionId: string | null = null;

after(async () => {
  if (sessionId) {
    await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  }
  if (channelId) {
    await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  }
  if (accountId) {
    await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId!]).catch(() => undefined);
  }
  if (ownerId) {
    await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  }
  if (otherOwnerId) {
    await pool.query('DELETE FROM app_users WHERE id = $1', [otherOwnerId]).catch(() => undefined);
  }
  await closeDatabase();
});

test('PostgreSQL AI operation ledger enforces owner scope, idempotency and cancellation events', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, 'AI Operation Test Owner', 'owner', 'active') RETURNING id",
    [ownerTwitchId, 'ai_owner_' + suffix.slice(0, 12)],
  );
  ownerId = owner.rows[0]!.id;

  const otherOwner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, 'AI Operation Other Owner', 'owner', 'active') RETURNING id",
    [otherOwnerTwitchId, 'ai_other_' + suffix.slice(0, 10)],
  );
  otherOwnerId = otherOwner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts " +
      "(owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, " +
      "refresh_token_ciphertext, encryption_key_version, auth_status) " +
      "VALUES ($1, $2, $3, 'AI Operation Test Bot', ARRAY['user:read:chat','user:write:chat'], $4, $5, 'integration-v1', 'active') " +
      "RETURNING id",
    [
      ownerId,
      botTwitchId,
      'ai_bot_' + suffix.slice(0, 12),
      Buffer.from('encrypted-access-token'),
      Buffer.from('encrypted-refresh-token'),
    ],
  );
  accountId = account.rows[0]!.id;

  const channel = await pool.query<{ id: string }>(
    "INSERT INTO channels (broadcaster_id, login, display_name) " +
      "VALUES ($1, $2, 'AI Operation Test Channel') RETURNING id",
    [broadcasterId, 'ai_channel_' + suffix.slice(0, 12)],
  );
  channelId = channel.rows[0]!.id;

  const session = await pool.query<{ id: string }>(
    "INSERT INTO channel_sessions (channel_id, twitch_account_id, generation) " +
      "VALUES ($1, $2, 1) RETURNING id",
    [channelId, accountId],
  );
  sessionId = session.rows[0]!.id;

  const repository = new PostgresAIOperationRepository(pool);
  const generateRequest = {
    ownerId: ownerId!,
    channelSessionId: sessionId!, 
    sessionGeneration: 1,
    operationType: 'forge.generate' as const,
    idempotencyKey: 'integration-forge-' + suffix.slice(0, 20),
    input: {
      instruction: 'React to the recent chat with one short candidate',
      contextMode: 'recent_chat' as const,
      candidateCount: 2,
    },
  };

  const created = await repository.create(generateRequest);
  assert.equal(created.replayed, false);
  assert.equal(created.operation.status, 'queued');
  assert.equal(created.operation.operationType, 'forge.generate');
  assert.equal(created.operation.input.candidateCount, 2);
  assert.equal(created.operation.result, null);

  const replay = await repository.create(generateRequest);
  assert.equal(replay.replayed, true);
  assert.equal(replay.operation.id, created.operation.id);

  await assert.rejects(
    repository.create({
      ...generateRequest,
      input: { ...generateRequest.input, instruction: 'A different request under the same key' },
    }),
    (error: unknown) =>
      error instanceof AIOperationRepositoryError && error.code === 'idempotency_conflict',
  );

  assert.equal(await repository.readForOwner(otherOwnerId!, created.operation.id), null);
  assert.equal((await repository.readForOwner(ownerId!, created.operation.id))?.id, created.operation.id);

  const queuedCancellation = await repository.requestCancellation(ownerId!, created.operation.id);
  assert.equal(queuedCancellation?.status, 'cancelled');
  assert.ok(queuedCancellation?.cancelRequestedAt);
  assert.ok(queuedCancellation?.finishedAt);

  const refine = await repository.create({
    ownerId: ownerId!,
    channelSessionId: sessionId!, 
    sessionGeneration: 1,
    operationType: 'forge.refine',
    idempotencyKey: 'integration-refine-' + suffix.slice(0, 18),
    input: {
      instruction: 'Make the response shorter',
      contextMode: 'recent_chat',
      candidateText: 'A previous candidate that needs refining',
    },
  });
  assert.equal(refine.operation.status, 'queued');

  await pool.query(
    "UPDATE ai_operations SET status = 'running', claim_token = gen_random_uuid(), " +
      "lease_owner = 'ai-operation-integration', lease_until = NOW() + INTERVAL '2 minutes', " +
      'lease_epoch = 1, attempt_count = 1, started_at = NOW() WHERE id = $1',
    [refine.operation.id],
  );
  const runningCancellation = await repository.requestCancellation(ownerId!, refine.operation.id);
  assert.equal(runningCancellation?.status, 'cancel_requested');
  assert.ok(runningCancellation?.cancelRequestedAt);
  assert.equal(runningCancellation?.finishedAt, null);

  const events = await pool.query<{ event_type: string; from_status: string | null; to_status: string }>(
    'SELECT event_type, from_status, to_status FROM ai_operation_events ' +
      'WHERE operation_id = $1 ORDER BY sequence_number',
    [created.operation.id],
  );
  assert.deepEqual(events.rows, [
    { event_type: 'created', from_status: null, to_status: 'queued' },
    { event_type: 'cancelled', from_status: 'queued', to_status: 'cancelled' },
  ]);

  await pool.query('UPDATE twitch_accounts SET revoked_at = NOW() WHERE id = $1', [accountId!]);
  await assert.rejects(
    repository.create({
      ...generateRequest,
      idempotencyKey: 'revoked-account-' + suffix.slice(0, 18),
    }),
    (error: unknown) =>
      error instanceof AIOperationRepositoryError && error.code === 'channel_session_unavailable',
  );
});
