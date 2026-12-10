import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { closeDatabase, pool } from '../db/client.js';
import {
  AIOperationRepositoryError,
  PostgresAIOperationRepository,
} from './aiOperationRepository.js';
import { PostgresAIOperationRuntimeRepository } from './aiOperationRuntimeRepository.js';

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
    await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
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
    "INSERT INTO channel_sessions " +
      "(channel_id, twitch_account_id, desired_state, runtime_status, chat_status, generation, lease_owner, lease_until, started_at) " +
      "VALUES ($1, $2, 'running', 'running', 'connected', 1, 'ai-operation-integration', NOW() + INTERVAL '5 minutes', NOW()) " +
      "RETURNING id",
    [channelId, accountId],
  );
  sessionId = session.rows[0]!.id;

  const repository = new PostgresAIOperationRepository(pool);
  const generateInput = {
    instruction: 'React to the recent chat with one short candidate',
    contextMode: 'recent_chat' as const,
    candidateCount: 2,
  };
  const idempotencyKey = 'integration-forge-' + suffix.slice(0, 20);

  const created = await repository.createForOwner({
    ownerId: ownerId!,
    operationType: 'forge.generate',
    idempotencyKey,
    input: generateInput,
  });
  assert.equal(created.replayed, false);
  assert.equal(created.operation.status, 'queued');
  assert.equal(created.operation.operationType, 'forge.generate');
  assert.equal(created.operation.input.candidateCount, 2);
  assert.equal(created.operation.result, null);

  // A retry after Runtime shutdown must return the original job, not require
  // a new current session or bind the same idempotency key to a new generation.
  await pool.query(
    "UPDATE channel_sessions SET desired_state = 'stopped', runtime_status = 'stopped', " +
      "chat_status = 'disconnected', lease_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [sessionId],
  );
  const replay = await repository.createForOwner({
    ownerId: ownerId!,
    operationType: 'forge.generate',
    idempotencyKey,
    input: generateInput,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.operation.id, created.operation.id);

  await assert.rejects(
    repository.createForOwner({
      ownerId: ownerId!,
      operationType: 'forge.generate',
      idempotencyKey: 'stopped-session-' + suffix.slice(0, 18),
      input: generateInput,
    }),
    (error: unknown) =>
      error instanceof AIOperationRepositoryError && error.code === 'channel_session_unavailable',
  );

  await pool.query(
    "UPDATE channel_sessions SET desired_state = 'running', runtime_status = 'running', " +
      "chat_status = 'connected', lease_until = NOW() + INTERVAL '5 minutes' WHERE id = $1",
    [sessionId],
  );

  await assert.rejects(
    repository.createForOwner({
      ownerId: ownerId!,
      operationType: 'forge.generate',
      idempotencyKey,
      input: { ...generateInput, instruction: 'A different request under the same key' },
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

  const refine = await repository.createForOwner({
    ownerId: ownerId!,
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
      'lease_epoch = 1, attempt_count = 0, started_at = NOW() WHERE id = $1',
    [refine.operation.id],
  );
  const runningCancellation = await repository.requestCancellation(ownerId!, refine.operation.id);
  assert.equal(runningCancellation?.status, 'cancel_requested');
  assert.ok(runningCancellation?.cancelRequestedAt);
  assert.equal(runningCancellation?.finishedAt, null);

  const events = await pool.query<{
    event_type: string;
    from_status: string | null;
    to_status: string;
  }>(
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
    repository.createForOwner({
      ownerId: ownerId!,
      operationType: 'forge.generate',
      idempotencyKey: 'revoked-account-' + suffix.slice(0, 18),
      input: generateInput,
    }),
    (error: unknown) =>
      error instanceof AIOperationRepositoryError && error.code === 'channel_session_unavailable',
  );
});


test('PostgreSQL AI operation worker claims are fenced and never confuse a claim with a paid attempt', async () => {
  assert.ok(ownerId && accountId && channelId && sessionId);

  await pool.query(
    "UPDATE twitch_accounts SET auth_status = 'active', revoked_at = NULL WHERE id = $1",
    [accountId],
  );
  await pool.query(
    "UPDATE channel_sessions SET desired_state = 'running', runtime_status = 'running', chat_status = 'connected', " +
      "generation = 1, lease_owner = 'ai-operation-integration', lease_until = NOW() + INTERVAL '10 minutes' WHERE id = $1",
    [sessionId],
  );

  const operations = new PostgresAIOperationRepository(pool);
  const runtime = new PostgresAIOperationRuntimeRepository(pool);
  const session = {
    id: sessionId,
    channelId: channelId,
    generation: 1,
    leaseOwner: 'ai-operation-integration',
  };
  const makeOperation = async (key: string) => operations.createForOwner({
    ownerId: ownerId!,
    operationType: 'forge.generate',
    idempotencyKey: key,
    input: {
      instruction: 'Produce one short greeting for the chat',
      contextMode: 'recent_chat',
      candidateCount: 1,
    },
  });

  const uncertain = await makeOperation('integration-claim-uncertain-' + suffix.slice(0, 16));
  const firstClaim = await runtime.claimNext(session, 'ai-operation-worker-a', 5_000);
  assert.ok(firstClaim);
  assert.equal(firstClaim.id, uncertain.operation.id);
  assert.equal(firstClaim.attemptCount, 0);
  assert.equal(firstClaim.providerCallStartedAt, null);
  assert.equal(await runtime.beginProviderCall(firstClaim), true);
  assert.equal(await runtime.beginProviderCall(firstClaim), false);

  await pool.query(
    "UPDATE ai_operations SET lease_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [uncertain.operation.id],
  );
  const uncertainRecovery = await runtime.recoverExpiredClaims(session);
  assert.equal(uncertainRecovery.expiredIndeterminate, 1);
  const uncertainRow = await pool.query<{
    status: string;
    attempt_count: number;
    provider_call_started_at: Date | null;
    indeterminate_at: Date | null;
  }>(
    'SELECT status, attempt_count, provider_call_started_at, indeterminate_at FROM ai_operations WHERE id = $1',
    [uncertain.operation.id],
  );
  assert.equal(uncertainRow.rows[0]?.status, 'indeterminate');
  assert.equal(uncertainRow.rows[0]?.attempt_count, 1);
  assert.ok(uncertainRow.rows[0]?.provider_call_started_at);
  assert.ok(uncertainRow.rows[0]?.indeterminate_at);

  const requeue = await makeOperation('integration-claim-requeue-' + suffix.slice(0, 16));
  const secondClaim = await runtime.claimNext(session, 'ai-operation-worker-a', 5_000);
  assert.ok(secondClaim);
  assert.equal(secondClaim.id, requeue.operation.id);
  await pool.query(
    "UPDATE ai_operations SET lease_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [requeue.operation.id],
  );
  const requeueRecovery = await runtime.recoverExpiredClaims(session);
  assert.equal(requeueRecovery.expiredRequeued, 1);
  const requeuedRow = await pool.query<{ status: string; attempt_count: number }>(
    'SELECT status, attempt_count FROM ai_operations WHERE id = $1',
    [requeue.operation.id],
  );
  assert.equal(requeuedRow.rows[0]?.status, 'queued');
  assert.equal(requeuedRow.rows[0]?.attempt_count, 0);

  const secondClaimEpoch = await runtime.claimNext(session, 'ai-operation-worker-b', 5_000);
  assert.ok(secondClaimEpoch);
  assert.equal(secondClaimEpoch.id, requeue.operation.id);
  assert.equal(secondClaimEpoch.leaseEpoch, secondClaim.leaseEpoch + 1);
  assert.notEqual(secondClaimEpoch.claimToken, secondClaim.claimToken);

  const cancellation = await operations.requestCancellation(ownerId!, requeue.operation.id);
  assert.equal(cancellation?.status, 'cancel_requested');
  assert.equal(await runtime.releaseClaim(secondClaimEpoch), true);
  const cancelledRow = await pool.query<{ status: string; attempt_count: number }>(
    'SELECT status, attempt_count FROM ai_operations WHERE id = $1',
    [requeue.operation.id],
  );
  assert.equal(cancelledRow.rows[0]?.status, 'cancelled');
  assert.equal(cancelledRow.rows[0]?.attempt_count, 0);

  const stale = await makeOperation('integration-claim-stale-' + suffix.slice(0, 16));
  await pool.query(
    'UPDATE channel_sessions SET generation = 2 WHERE id = $1',
    [sessionId],
  );
  const nextSession = { ...session, generation: 2 };
  const staleRecovery = await runtime.recoverExpiredClaims(nextSession);
  assert.ok(staleRecovery.staleFailed >= 1);
  const staleRow = await pool.query<{ status: string; safe_error_code: string | null }>(
    'SELECT status, safe_error_code FROM ai_operations WHERE id = $1',
    [stale.operation.id],
  );
  assert.equal(staleRow.rows[0]?.status, 'failed');
  assert.equal(staleRow.rows[0]?.safe_error_code, 'session_generation_stale');

  assert.equal(await runtime.claimNext({ ...nextSession, leaseOwner: 'stale-runtime-owner' }, 'worker-stale', 5_000), null);
  await pool.query(
    "UPDATE channel_sessions SET lease_until = NOW() - INTERVAL '1 second' WHERE id = $1",
    [sessionId],
  );
  assert.equal(await runtime.claimNext(nextSession, 'worker-expired-parent', 5_000), null);
});
