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

async function supersedeClaim(eventId: string, workerId: string): Promise<{ claimToken: string; leaseEpoch: string }> {
  const result = await pool.query<{ claim_token: string; lease_epoch: string }>(
    `UPDATE outbox_consumer_deliveries
        SET attempt_count = attempt_count + 1,
            lease_owner = $3,
            lease_until = clock_timestamp() + INTERVAL '5 seconds',
            claim_token = gen_random_uuid(),
            lease_epoch = lease_epoch + 1,
            updated_at = clock_timestamp()
      WHERE consumer_name = $1 AND outbox_event_id = $2 AND status = 'processing'
      RETURNING claim_token, lease_epoch::text AS lease_epoch`,
    [consumerName, eventId, workerId],
  );
  assert.equal(result.rowCount, 1, 'a newer attempt must supersede the active delivery');
  return { claimToken: result.rows[0]!.claim_token, leaseEpoch: result.rows[0]!.lease_epoch };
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
  const workerId = 'same-worker';
  const oldRun = makeDispatcher(workerId, 3, 5_000).dispatchBatch(async (event, context) => {
    assert.equal(event.id, eventId);
    oldToken = context.claimToken;
    oldEpoch = context.leaseEpoch;
    markStarted();
    await oldGate;
  });
  await oldStarted;
  const newer = await supersedeClaim(eventId, workerId);
  assert.notEqual(newer.claimToken, oldToken);
  assert.equal(oldEpoch, '1');
  assert.equal(newer.leaseEpoch, '2');

  resolveOld();
  const oldResult = await oldRun;
  assert.equal(oldResult.delivered, 0);
  assert.equal(oldResult.leaseLost, 1, 'old acknowledge must be fenced after a new attempt commits');

  const current = await pool.query<{ status: string; lease_owner: string; claim_token: string; lease_epoch: string }>(
    `SELECT status, lease_owner, claim_token, lease_epoch::text AS lease_epoch
       FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, eventId],
  );
  assert.equal(current.rows[0]?.status, 'processing');
  assert.equal(current.rows[0]?.lease_owner, workerId);
  assert.equal(current.rows[0]?.claim_token, newer.claimToken);
  assert.equal(current.rows[0]?.lease_epoch, '2');
});

test('a stale attempt cannot retry or release a newer claim', async () => {
  const retryEventId = await insertEvent();
  let resolveRetry!: () => void;
  let markRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
  const retryGate = new Promise<void>((resolve) => { resolveRetry = resolve; });
  const retryWorkerId = 'same-worker-retry';
  const staleRetryRun = makeDispatcher(retryWorkerId, 3, 5_000).dispatchBatch(async (event) => {
    assert.equal(event.id, retryEventId);
    markRetryStarted();
    await retryGate;
    throw Object.assign(new Error('stale retry'), { code: 'stale_retry' });
  });
  await retryStarted;
  const retryNewer = await supersedeClaim(retryEventId, retryWorkerId);
  resolveRetry();
  const staleRetry = await staleRetryRun;
  assert.equal(staleRetry.retried, 0);
  assert.equal(staleRetry.leaseLost, 1, 'stale retry cannot move a newer processing attempt');

  const retryRow = await pool.query<{ status: string; claim_token: string; lease_epoch: string; last_error_code: string | null }>(
    `SELECT status, claim_token, lease_epoch::text AS lease_epoch, last_error_code
       FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, retryEventId],
  );
  assert.equal(retryRow.rows[0]?.status, 'processing');
  assert.equal(retryRow.rows[0]?.claim_token, retryNewer.claimToken);
  assert.equal(retryRow.rows[0]?.lease_epoch, '2');
  assert.equal(retryRow.rows[0]?.last_error_code, null);

  const releaseEventId = await insertEvent();
  const controller = new AbortController();
  let resolveRelease!: () => void;
  let markReleaseStarted!: () => void;
  const releaseStarted = new Promise<void>((resolve) => { markReleaseStarted = resolve; });
  const releaseGate = new Promise<void>((resolve) => { resolveRelease = resolve; });
  const releaseWorkerId = 'same-worker-release';
  const staleReleaseRun = makeDispatcher(releaseWorkerId, 3, 5_000).dispatchBatch(async (event) => {
    assert.equal(event.id, releaseEventId);
    markReleaseStarted();
    await releaseGate;
  }, controller.signal);
  await releaseStarted;
  const releaseNewer = await supersedeClaim(releaseEventId, releaseWorkerId);
  controller.abort();
  resolveRelease();
  const staleRelease = await staleReleaseRun;
  assert.equal(staleRelease.released, 0);
  assert.equal(staleRelease.leaseLost, 1, 'stale release cannot reset a newer processing attempt');

  const releaseRow = await pool.query<{ status: string; claim_token: string; lease_epoch: string }>(
    `SELECT status, claim_token, lease_epoch::text AS lease_epoch
       FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, releaseEventId],
  );
  assert.equal(releaseRow.rows[0]?.status, 'processing');
  assert.equal(releaseRow.rows[0]?.claim_token, releaseNewer.claimToken);
  assert.equal(releaseRow.rows[0]?.lease_epoch, '2');
});

test('an active handler renews its claim so another worker cannot steal a long-running event', async () => {
  const eventId = await insertEvent();
  let resolveHandler!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { resolveHandler = resolve; });
  const ownerRun = makeDispatcher('renewing-worker', 3, 300).dispatchBatch(async (event) => {
    assert.equal(event.id, eventId);
    markStarted();
    await gate;
  });
  await started;
  await wait(750);
  const contender = await makeDispatcher('contending-worker', 3, 300).dispatchBatch(async () => {
    assert.fail('a live renewed lease must not be claimable by another worker');
  });
  assert.equal(contender.claimed, 0);
  resolveHandler();
  const completed = await ownerRun;
  assert.equal(completed.delivered, 1);
  const row = await pool.query<{ lease_epoch: string; status: string }>(
    `SELECT lease_epoch::text AS lease_epoch, status FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [consumerName, eventId],
  );
  assert.equal(row.rows[0]?.lease_epoch, '1', 'renewal extends the same attempt without changing its epoch');
  assert.equal(row.rows[0]?.status, 'delivered');
});
