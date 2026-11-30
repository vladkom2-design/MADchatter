import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { pool, closeDatabase } from '../../db/client.js';
import { RuntimeSessionRepository } from './runtimeSessionRepository.js';
import { RuntimeWorkloadLeaseRepository } from './workloadLeaseRepository.js';

const suffix = randomUUID().replaceAll('-', '');
const botUserId = 'workload-lease-bot-' + suffix;
const broadcasterUserId = 'workload-lease-channel-' + suffix;
const channelLogin = 'workload_' + suffix.slice(0, 16);
const sessions = new RuntimeSessionRepository(pool);
const workloads = new RuntimeWorkloadLeaseRepository(pool);

let ownerId: string | null = null;
let twitchAccountId: string | null = null;
let channelId: string | null = null;
const sessionIds: string[] = [];

after(async () => {
  if (channelId) {
    await pool.query('DELETE FROM runtime_workload_lease_grants WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM runtime_workload_lease_counters WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM channel_sessions WHERE channel_id = $1', [channelId]).catch(() => undefined);
    await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  }
  if (sessionIds.length) {
    await pool.query('DELETE FROM channel_sessions WHERE id = ANY($1::uuid[])', [sessionIds]).catch(() => undefined);
  }
  if (twitchAccountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [twitchAccountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('PostgreSQL workload leases serialize owners, fence stale grants and remain subordinate to the parent session', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [botUserId, 'owner_' + suffix.slice(0, 12), 'Workload lease integration owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (" +
      "owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, " +
      "refresh_token_ciphertext, encryption_key_version, auth_status" +
      ") VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'integration-v1', 'active') " +
      "RETURNING id",
    [
      ownerId,
      botUserId,
      'bot_' + suffix.slice(0, 12),
      'Workload Lease Test Bot',
      Buffer.from('encrypted-access'),
      Buffer.from('encrypted-refresh'),
    ],
  );
  twitchAccountId = account.rows[0]!.id;

  const firstSession = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'parent-worker-a-' + suffix,
    channelLogin,
    channelDisplayName: 'Workload Lease Test Channel',
    leaseTtlMs: 120_000,
  });
  assert.ok(firstSession);
  sessionIds.push(firstSession.id);
  channelId = firstSession.channelId;
  assert.equal(firstSession.generation, 1);

  // The media worker uses the same durable child-grant primitive as EventSub,
  // but owns a separate singleton workload lane for this channel.
  const mediaLease = await workloads.claim({
    session: firstSession,
    workloadType: 'media_capture',
    ownerId: 'media-worker-a-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(mediaLease);
  assert.equal(mediaLease.workloadType, 'media_capture');
  assert.equal(mediaLease.fencingToken, '1');
  assert.equal(await workloads.isCurrent(mediaLease), true);
  assert.equal(await workloads.validateWorkerOperation(mediaLease, 'start'), true);

  const renewedMediaLease = await workloads.renew(mediaLease, 30_000);
  assert.ok(renewedMediaLease);
  assert.equal(renewedMediaLease.status, 'active');
  assert.equal(await workloads.isCurrent(renewedMediaLease), true);

  assert.equal(await workloads.beginDrain(renewedMediaLease), true);
  assert.equal(await workloads.isCurrent(renewedMediaLease), false, 'draining blocks new media operations');
  assert.equal(await workloads.validateWorkerOperation(renewedMediaLease, 'frame'), false);
  assert.equal(await workloads.validateWorkerOperation(renewedMediaLease, 'stop'), true, 'exact owner may still clean up while draining');
  assert.equal(await workloads.claim({
    session: firstSession,
    workloadType: 'media_capture',
    ownerId: 'media-worker-b-' + suffix,
  }), null, 'draining media owner still excludes a replacement');
  assert.equal(await workloads.release(renewedMediaLease), true);
  assert.equal(await workloads.validateWorkerOperation(renewedMediaLease, 'start'), false);
  assert.equal(await workloads.validateWorkerOperation(renewedMediaLease, 'stop'), true, 'terminal grant identity remains verifiable for cleanup');
  assert.equal(await workloads.release(renewedMediaLease), false, 'media grant release is terminal');

  const ownerA = 'eventsub-worker-a-' + suffix;
  const ownerB = 'eventsub-worker-b-' + suffix;
  const simultaneous = await Promise.all([
    workloads.claim({
      session: firstSession,
      workloadType: 'eventsub_ingress',
      ownerId: ownerA,
      leaseTtlMs: 30_000,
    }),
    workloads.claim({
      session: firstSession,
      workloadType: 'eventsub_ingress',
      ownerId: ownerB,
      leaseTtlMs: 30_000,
    }),
  ]);
  const acquired = simultaneous.filter((value) => value !== null);
  assert.equal(acquired.length, 1, 'exactly one concurrent child owner must win');
  const firstLease = acquired[0]!;
  const losingOwner = firstLease.ownerId === ownerA ? ownerB : ownerA;

  assert.equal(firstLease.fencingToken, '1');
  assert.equal(firstLease.sessionId, firstSession.id);
  assert.equal(firstLease.sessionGeneration, firstSession.generation);
  assert.equal(await workloads.isCurrent(firstLease), true);

  const idempotentClaim = await workloads.claim({
    session: firstSession,
    workloadType: 'eventsub_ingress',
    ownerId: firstLease.ownerId,
    leaseTtlMs: 30_000,
  });
  assert.equal(idempotentClaim?.id, firstLease.id);
  assert.equal(idempotentClaim?.fencingToken, firstLease.fencingToken);

  const parentExpiry = await pool.query<{ lease_until: Date }>(
    'SELECT lease_until FROM channel_sessions WHERE id = $1',
    [firstSession.id],
  );
  assert.ok(firstLease.leaseUntil.getTime() <= parentExpiry.rows[0]!.lease_until.getTime());

  const renewed = await workloads.renew(firstLease, 30_000);
  assert.ok(renewed);
  assert.equal(renewed.status, 'active');
  assert.ok(renewed.leaseUntil.getTime() <= firstSession.leaseUntil.getTime());

  assert.equal(await workloads.beginDrain(firstLease), true);
  assert.equal(await workloads.isCurrent(firstLease), false, 'draining blocks new work');
  assert.equal(await workloads.claim({
    session: firstSession,
    workloadType: 'eventsub_ingress',
    ownerId: losingOwner,
  }), null, 'draining owner still excludes a replacement');

  const drainedRenewal = await workloads.renew(firstLease, 30_000);
  assert.ok(drainedRenewal);
  assert.equal(drainedRenewal.status, 'draining', 'draining owner may renew while in-flight work finishes');
  assert.equal(await workloads.release(firstLease), true);
  assert.equal(await workloads.release(firstLease), false, 'release is idempotent and terminal');

  const secondLease = await workloads.claim({
    session: firstSession,
    workloadType: 'eventsub_ingress',
    ownerId: losingOwner,
    leaseTtlMs: 30_000,
  });
  assert.ok(secondLease);
  assert.equal(secondLease.fencingToken, '2');
  assert.equal(await workloads.renew(firstLease), null, 'released owner cannot renew');
  assert.equal(await workloads.release(firstLease), false, 'stale owner cannot release a later grant');
  assert.equal(await workloads.isCurrent(secondLease), true);

  await pool.query(
    "UPDATE runtime_workload_lease_grants SET lease_until = CLOCK_TIMESTAMP() - INTERVAL '1 second' WHERE id = $1",
    [secondLease.id],
  );
  assert.equal(await workloads.renew(secondLease), null, 'expired child lease cannot be resurrected');

  const thirdLease = await workloads.claim({
    session: firstSession,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-c-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(thirdLease);
  assert.equal(thirdLease.fencingToken, '3');
  assert.equal(await workloads.isCurrent(thirdLease), true);

  assert.equal(await sessions.release(firstSession, 'workload_parent_stopped'), true);
  assert.equal(await workloads.isCurrent(thirdLease), false, 'child grant loses authority with its parent');
  assert.equal(await workloads.renew(thirdLease), null, 'child renewal fails after parent release');

  const secondSession = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'parent-worker-b-' + suffix,
    channelLogin,
    channelDisplayName: 'Workload Lease Test Channel',
    leaseTtlMs: 120_000,
  });
  assert.ok(secondSession);
  sessionIds.push(secondSession.id);
  assert.equal(secondSession.generation, firstSession.generation + 1);

  const fourthLease = await workloads.claim({
    session: secondSession,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-d-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(fourthLease);
  assert.equal(fourthLease.fencingToken, '4', 'fence remains monotonic across parent session generations');
  assert.equal(await workloads.release(thirdLease), false, 'old generation cannot release the new generation grant');
  assert.equal(await workloads.isCurrent(fourthLease), true);

  assert.equal(await workloads.release(fourthLease), true);

  // Regress the parent lease clock after a row-lock wait. NOW() is fixed at
  // transaction start, while CLOCK_TIMESTAMP() must reject this late heartbeat.
  const blocker = await pool.connect();
  let blockerInTransaction = false;
  try {
    await blocker.query('BEGIN');
    blockerInTransaction = true;
    await blocker.query(
      "UPDATE channel_sessions SET lease_until = CLOCK_TIMESTAMP() + INTERVAL '1 second' WHERE id = $1",
      [secondSession.id],
    );
    await blocker.query('SELECT id FROM channel_sessions WHERE id = $1 FOR UPDATE', [secondSession.id]);

    const heartbeat = sessions.heartbeat(secondSession, 30_000);
    const started = Date.now();
    let heartbeatWaiting = false;
    while (Date.now() - started < 5_000) {
      const waiting = await pool.query<{ waiting: boolean }>(
        "SELECT EXISTS (" +
          "SELECT 1 FROM pg_stat_activity " +
          "WHERE datname = current_database() " +
          "AND wait_event_type = 'Lock' " +
          "AND query LIKE 'UPDATE channel_sessions AS session%'" +
        ") AS waiting",
      );
      if (waiting.rows[0]?.waiting) {
        heartbeatWaiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(heartbeatWaiting, true, 'heartbeat must be waiting on the held parent row lock');

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await blocker.query('COMMIT');
    blockerInTransaction = false;
    assert.equal(await heartbeat, false, 'heartbeat must not resurrect a parent lease after lock wait');
    const expiredParent = await pool.query<{ expired: boolean }>(
      'SELECT lease_until <= CLOCK_TIMESTAMP() AS expired FROM channel_sessions WHERE id = $1',
      [secondSession.id],
    );
    assert.equal(expiredParent.rows[0]?.expired, true);
  } finally {
    if (blockerInTransaction) await blocker.query('ROLLBACK').catch(() => undefined);
    blocker.release();
  }

  assert.equal(await sessions.release(secondSession, 'workload_test_complete'), true);

  const history = await pool.query<{ status: string; fencing_token: string }>(
    'SELECT status, fencing_token FROM runtime_workload_lease_grants ' +
      'WHERE channel_id = $1 AND workload_type = $2 ORDER BY fencing_token',
    [channelId, 'eventsub_ingress'],
  );
  assert.deepEqual(
    history.rows.map((row) => [row.fencing_token, row.status]),
    [
      ['1', 'released'],
      ['2', 'expired'],
      ['3', 'revoked'],
      ['4', 'released'],
    ],
  );

  const counter = await pool.query<{ last_fencing_token: string }>(
    'SELECT last_fencing_token FROM runtime_workload_lease_counters ' +
      'WHERE channel_id = $1 AND workload_type = $2',
    [channelId, 'eventsub_ingress'],
  );
  assert.equal(counter.rows[0]?.last_fencing_token, '4');

  const mediaHistory = await pool.query<{ status: string; fencing_token: string }>(
    'SELECT status, fencing_token FROM runtime_workload_lease_grants ' +
      'WHERE channel_id = $1 AND workload_type = $2 ORDER BY fencing_token',
    [channelId, 'media_capture'],
  );
  assert.deepEqual(
    mediaHistory.rows.map((row) => [row.fencing_token, row.status]),
    [['1', 'released']],
  );
});
