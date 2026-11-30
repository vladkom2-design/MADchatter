import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import { PostgresOutboxDispatcher } from './outboxDispatcher.js';

const suffix = randomUUID().replaceAll('-', '');
const consumerName = 'integration-outbox-' + suffix;
const eventIds: string[] = [];
const aggregateId = randomUUID();

function makeDispatcher(workerId: string, maxAttempts = 3, leaseMs = 500): PostgresOutboxDispatcher {
  return new PostgresOutboxDispatcher(pool, {
    consumerName,
    workerId,
    eventTypes: ['integration.chat.message'],
    batchSize: 10,
    leaseMs,
    maxAttempts,
    retryBaseMs: 2_000,
    retryMaxMs: 4_000,
  });
}

async function insertEvent(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'integration', $2, 'integration.chat.message', $3::jsonb)`,
    [id, aggregateId, JSON.stringify({ message: 'integration fixture' })],
  );
  eventIds.push(id);
  return id;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

after(async () => {
  await pool.query(
    'DELETE FROM outbox_consumer_deliveries WHERE consumer_name = $1 OR consumer_name = $2',
    [consumerName, consumerName + '-independent'],
  ).catch(() => undefined);
  if (eventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  }
  await closeDatabase();
});

test('PostgreSQL outbox dispatch is isolated per consumer, concurrent-safe, retryable and lease-recoverable', async () => {
  const successfulEventId = await insertEvent();
  const workerA = makeDispatcher('worker-a');
  const workerB = makeDispatcher('worker-b');
  let handled = 0;

  const [first, second] = await Promise.all([
    workerA.dispatchBatch(async (event, context) => {
      assert.equal(event.id, successfulEventId);
      assert.equal(context.idempotencyKey, successfulEventId);
      handled += 1;
      await wait(60);
    }),
    workerB.dispatchBatch(async () => {
      handled += 1;
    }),
  ]);

  assert.equal(handled, 1, 'only one worker may own a fresh event for the same consumer');
  assert.equal(first.delivered + second.delivered, 1);
  assert.equal(first.claimed + second.claimed, 1);

  const delivery = await pool.query<{ status: string; attempt_count: number; lease_epoch: string }>(
    `SELECT status, attempt_count, lease_epoch::text AS lease_epoch FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, successfulEventId],
  );
  assert.equal(delivery.rows[0]?.status, 'delivered');
  assert.equal(Number(delivery.rows[0]?.attempt_count), 1);
  assert.equal(delivery.rows[0]?.lease_epoch, '1');

  const independentConsumer = new PostgresOutboxDispatcher(pool, {
    consumerName: consumerName + '-independent',
    workerId: 'independent-worker',
    eventTypes: ['integration.chat.message'],
  });
  const independentResult = await independentConsumer.dispatchBatch(async (event) => {
    assert.equal(event.id, successfulEventId);
  });
  assert.equal(independentResult.delivered, 1, 'another consumer owns independent delivery state');

  const retriedEventId = await insertEvent();
  let attempts = 0;
  const retryEpochs: string[] = [];
  const retryTokens: string[] = [];
  const retryDispatcher = makeDispatcher('retry-worker');
  const firstFailure = await retryDispatcher.dispatchBatch(async (_event, context) => {
    retryEpochs.push(context.leaseEpoch);
    retryTokens.push(context.claimToken);
    attempts += 1;
    throw Object.assign(new Error('not persisted'), { code: 'temporary_unavailable' });
  });
  assert.equal(firstFailure.retried, 1);
  assert.equal(attempts, 1);

  const tooEarly = await retryDispatcher.dispatchBatch(async () => {
    attempts += 1;
  });
  assert.equal(tooEarly.claimed, 0, 'retry must respect available_at');
  await wait(2_100);
  const retrySuccess = await retryDispatcher.dispatchBatch(async (event, context) => {
    assert.equal(event.id, retriedEventId);
    retryEpochs.push(context.leaseEpoch);
    retryTokens.push(context.claimToken);
    attempts += 1;
  });
  assert.equal(retrySuccess.delivered, 1);
  assert.equal(attempts, 2);
  assert.deepEqual(retryEpochs, ['1', '2']);
  assert.equal(new Set(retryTokens).size, 2, 'every retry gets a fresh opaque claim token');

  const deadLetterEventId = await insertEvent();
  const deadLetterDispatcher = makeDispatcher('dead-letter-worker', 2);
  const failedOnce = await deadLetterDispatcher.dispatchBatch(async () => {
    throw Object.assign(new Error('retry me'), { code: 'provider_unavailable' });
  });
  assert.equal(failedOnce.retried, 1);
  await wait(2_100);
  const failedTwice = await deadLetterDispatcher.dispatchBatch(async () => {
    throw Object.assign(new Error('still unavailable'), { code: 'provider_unavailable' });
  });
  assert.equal(failedTwice.deadLettered, 1);

  const deadLetter = await pool.query<{ status: string; attempt_count: number; last_error_code: string }>(
    `SELECT status, attempt_count, last_error_code
       FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, deadLetterEventId],
  );
  assert.equal(deadLetter.rows[0]?.status, 'dead_letter');
  assert.equal(Number(deadLetter.rows[0]?.attempt_count), 2);
  assert.equal(deadLetter.rows[0]?.last_error_code, 'provider_unavailable');

  const crashedEventId = await insertEvent();
  await pool.query(
    `INSERT INTO outbox_consumer_deliveries (
       consumer_name, outbox_event_id, status, attempt_count, lease_owner, lease_until, claim_token, lease_epoch
     ) VALUES ($1, $2, 'processing', 1, 'crashed-worker', NOW() - INTERVAL '1 second', $3, 4)`,
    [consumerName, crashedEventId, randomUUID()],
  );
  const recovered = await makeDispatcher('recovery-worker').dispatchBatch(async (event, context) => {
    assert.equal(event.id, crashedEventId);
    assert.equal(context.attemptCount, 2);
    assert.equal(context.leaseEpoch, '5');
  });
  assert.equal(recovered.delivered, 1);

  const recoveryRow = await pool.query<{ status: string; attempt_count: number }>(
    `SELECT status, attempt_count FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, crashedEventId],
  );
  assert.equal(recoveryRow.rows[0]?.status, 'delivered');
  assert.equal(Number(recoveryRow.rows[0]?.attempt_count), 2);
});


test('a stale attempt with the same worker ID cannot acknowledge a newer claim', async () => {
  const eventId = await insertEvent();
  let resolveOld!: () => void;
  let markStarted!: () => void;
  const oldStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const oldGate = new Promise<void>((resolve) => { resolveOld = resolve; });
  let oldToken = '';
  let oldEpoch = '';
  const oldRun = makeDispatcher('same-worker', 3, 100).dispatchBatch(async (event, context) => {
    assert.equal(event.id, eventId);
    oldToken = context.claimToken; oldEpoch = context.leaseEpoch; markStarted(); await oldGate;
  });
  await oldStarted;
  await wait(150);
  let newToken = '';
  let newEpoch = '';
  const newRun = await makeDispatcher('same-worker', 3, 500).dispatchBatch(async (event, context) => {
    assert.equal(event.id, eventId); newToken = context.claimToken; newEpoch = context.leaseEpoch;
  });
  assert.equal(newRun.delivered, 1);
  assert.notEqual(newToken, oldToken);
  assert.equal(oldEpoch, '1'); assert.equal(newEpoch, '2');
  resolveOld();
  const oldResult = await oldRun;
  assert.equal(oldResult.delivered, 0);
  assert.equal(oldResult.leaseLost, 1, 'old acknowledge must be fenced after a new attempt commits');
});

test('a stale attempt cannot retry or release a newer claim', async () => {
  const retryEventId = await insertEvent();
  let resolveRetry!: () => void; let markRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
  const retryGate = new Promise<void>((resolve) => { resolveRetry = resolve; });
  const staleRetryRun = makeDispatcher('same-worker-retry', 3, 100).dispatchBatch(async (event) => {
    assert.equal(event.id, retryEventId); markRetryStarted(); await retryGate;
    throw Object.assign(new Error('stale retry'), { code: 'stale_retry' });
  });
  await retryStarted; await wait(150);
  const retryOwner = await makeDispatcher('same-worker-retry', 3, 500).dispatchBatch(async () => undefined);
  assert.equal(retryOwner.delivered, 1);
  resolveRetry();
  const staleRetry = await staleRetryRun;
  assert.equal(staleRetry.retried, 0); assert.equal(staleRetry.leaseLost, 1);

  const releaseEventId = await insertEvent();
  const controller = new AbortController();
  let resolveRelease!: () => void; let markReleaseStarted!: () => void;
  const releaseStarted = new Promise<void>((resolve) => { markReleaseStarted = resolve; });
  const releaseGate = new Promise<void>((resolve) => { resolveRelease = resolve; });
  const staleReleaseRun = makeDispatcher('same-worker-release', 3, 100).dispatchBatch(async (event) => {
    assert.equal(event.id, releaseEventId); markReleaseStarted(); await releaseGate;
  }, controller.signal);
  await releaseStarted; await wait(150);
  const releaseOwner = await makeDispatcher('same-worker-release', 3, 500).dispatchBatch(async () => undefined);
  assert.equal(releaseOwner.delivered, 1);
  controller.abort(); resolveRelease();
  const staleRelease = await staleReleaseRun;
  assert.equal(staleRelease.released, 0); assert.equal(staleRelease.leaseLost, 1);
});
