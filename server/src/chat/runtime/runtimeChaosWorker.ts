import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pg from 'pg';

import { env } from '../../config/env.js';
import { closeDatabase, pool } from '../../db/client.js';
import { RedisTwitchChatSendRateLimiter } from '../redisTwitchChatSendRateLimiter.js';
import { TwitchChatSendQueue } from '../twitchChatSendQueue.js';
import { PostgresTwitchChatSendDispatcher } from './postgresTwitchChatSendDispatcher.js';
import { RuntimeSessionRepository, type RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import {
  RuntimeWorkloadLeaseRepository,
  type RuntimeWorkloadLease,
} from './workloadLeaseRepository.js';

interface ChaosIdentity {
  scenarioId: string;
  botUserId: string;
  broadcasterUserId: string;
  channelLogin: string;
  ownerTwitchId: string;
  botLogin: string;
  channelDisplayName: string;
  botDisplayName: string;
}

const SESSION_TTL_MS = 120_000;
const SEND_LEASE_MS = 30_000;

function identityFromScenario(scenarioId: string): ChaosIdentity {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scenarioId)) {
    throw new Error('Invalid chaos scenario UUID');
  }
  const compact = scenarioId.replaceAll('-', '');
  return {
    scenarioId,
    ownerTwitchId: 'chaos-owner-' + compact,
    botUserId: 'chaos-bot-' + compact,
    broadcasterUserId: 'chaos-channel-' + compact,
    channelLogin: 'chaos_' + compact.slice(0, 12),
    botLogin: 'chaosbot_' + compact.slice(0, 12),
    channelDisplayName: 'MADchatter Chaos ' + compact.slice(0, 8),
    botDisplayName: 'MADchatter Chaos Bot',
  };
}

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function holdProcessOpen(): void {
  setInterval(() => undefined, 1_000);
}

function hydrateSession(serialized: string): RuntimeSessionIdentity {
  const session = JSON.parse(serialized) as Omit<RuntimeSessionIdentity, 'leaseUntil'> & { leaseUntil: string };
  return { ...session, leaseUntil: new Date(session.leaseUntil) };
}

async function seed(identity: ChaosIdentity): Promise<void> {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [identity.ownerTwitchId, identity.channelLogin + '_owner', identity.channelDisplayName + ' Owner'],
  );
  const ownerId = owner.rows[0]?.id;
  if (!ownerId) throw new Error('Could not create chaos scenario owner');

  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (" +
      "owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, " +
      "refresh_token_ciphertext, encryption_key_version, auth_status" +
      ") VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'chaos-v1', 'active') " +
      "RETURNING id",
    [
      ownerId,
      identity.botUserId,
      identity.botLogin,
      identity.botDisplayName,
      Buffer.from('chaos-access-token'),
      Buffer.from('chaos-refresh-token'),
    ],
  );
  if (!account.rows[0]?.id) throw new Error('Could not create chaos scenario Twitch account');
  output({
    status: 'seeded',
    scenarioId: identity.scenarioId,
    botUserId: identity.botUserId,
    broadcasterUserId: identity.broadcasterUserId,
    twitchAccountId: account.rows[0].id,
  });
}

async function loadActiveSession(botUserId: string, workerId: string): Promise<RuntimeSessionIdentity> {
  const result = await pool.query<{
    id: string;
    channel_id: string;
    twitch_account_id: string;
    broadcaster_user_id: string;
    generation: string | number;
    lease_owner: string;
    lease_until: Date;
  }>(
    `SELECT session.id, session.channel_id, session.twitch_account_id,
            channel.broadcaster_id AS broadcaster_user_id, session.generation,
            session.lease_owner, session.lease_until
       FROM channel_sessions AS session
       JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
       JOIN channels AS channel ON channel.id = session.channel_id
      WHERE account.twitch_user_id = $1 AND session.lease_owner = $2
        AND session.desired_state = 'running' AND session.runtime_status = 'running'
        AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp()
      ORDER BY session.generation DESC
      LIMIT 1`,
    [botUserId, workerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Active chaos Runtime session was not found');
  return {
    id: row.id,
    channelId: row.channel_id,
    twitchAccountId: row.twitch_account_id,
    broadcasterUserId: row.broadcaster_user_id,
    generation: Number(row.generation),
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    desiredState: 'running',
  };
}

async function claimParent(identity: ChaosIdentity, workerId: string, holdAfterClaim = false): Promise<void> {
  const account = await pool.query<{ id: string }>(
    'SELECT id FROM twitch_accounts WHERE twitch_user_id = $1 AND revoked_at IS NULL AND auth_status = $2',
    [identity.botUserId, 'active'],
  );
  const twitchAccountId = account.rows[0]?.id;
  if (!twitchAccountId) throw new Error('Chaos scenario account not found');
  const session = await new RuntimeSessionRepository(pool).claim({
    botUserId: identity.botUserId,
    broadcasterUserId: identity.broadcasterUserId,
    twitchAccountId,
    workerId,
    channelLogin: identity.channelLogin,
    channelDisplayName: identity.channelDisplayName,
    leaseTtlMs: SESSION_TTL_MS,
  });
  if (!session) {
    output({ status: 'conflict', workerId });
    return;
  }
  const updated = await new RuntimeSessionRepository(pool).setStatus(session, 'running', 'connected');
  if (!updated) throw new Error('Chaos parent session claim lost before running status');
  output({
    status: 'claimed',
    workerId,
    sessionId: session.id,
    channelId: session.channelId,
    generation: session.generation,
    leaseUntil: session.leaseUntil.toISOString(),
    session: { ...session, leaseUntil: session.leaseUntil.toISOString() },
  });
  if (holdAfterClaim) holdProcessOpen();
}

async function claimMedia(identity: ChaosIdentity, parentWorkerId: string, ownerId: string, holdAfterClaim = false): Promise<void> {
  const session = await loadActiveSession(identity.botUserId, parentWorkerId);
  const grant = await new RuntimeWorkloadLeaseRepository(pool).claim({
    session,
    workloadType: 'media_capture',
    ownerId,
    leaseTtlMs: 30_000,
  });
  output(grant
    ? { status: 'claimed', grant }
    : { status: 'conflict', ownerId });
  if (grant && holdAfterClaim) holdProcessOpen();
}

async function validateStaleParent(serialized: string): Promise<void> {
  const session = hydrateSession(serialized);
  const repository = new RuntimeSessionRepository(pool);
  const heartbeat = await repository.heartbeat(session, 30_000);
  const status = await repository.setStatus(session, 'running', 'connected', 'stale_owner_attempt');
  output({ heartbeat, status });
}

async function releaseParent(serialized: string): Promise<void> {
  const session = hydrateSession(serialized);
  const released = await new RuntimeSessionRepository(pool).release(session, 'chaos_graceful_release');
  output({ released });
}

async function holdChannelLock(identity: ChaosIdentity, holdMs: number): Promise<void> {
  if (!Number.isSafeInteger(holdMs) || holdMs < 1_000 || holdMs > 10_000) {
    throw new Error('Invalid slow database lock duration');
  }
  const channel = await pool.query<{ id: string }>(
    'SELECT id FROM channels WHERE broadcaster_id = $1',
    [identity.broadcasterUserId],
  );
  const channelId = channel.rows[0]?.id;
  if (!channelId) throw new Error('Chaos channel not found for slow database lock');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM channels WHERE id = $1 FOR UPDATE', [channelId]);
    output({ status: 'lock-held', channelId, holdMs });
    await client.query('SELECT pg_sleep($1::double precision)', [holdMs / 1_000]);
    await client.query('COMMIT');
    output({ status: 'lock-released', channelId });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function probeRedisAvailability(): Promise<boolean> {
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 1_000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    await redis.ping();
    return true;
  } catch {
    return false;
  } finally {
    if (redis.status === 'ready') await redis.quit().catch(() => redis.disconnect());
    else redis.disconnect();
  }
}

async function probePostgresAvailability(): Promise<boolean> {
  const probePool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 1_000,
    application_name: 'madchatter-stage9-chaos-probe',
  });
  try {
    await probePool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probePool.end().catch(() => undefined);
  }
}

async function probeBackendConnectivity(): Promise<void> {
  const deadline = Date.now() + 30_000;
  let initiallyConnected = false;
  let partitionDetected = false;

  while (Date.now() < deadline) {
    const [postgresAvailable, redisAvailable] = await Promise.all([
      probePostgresAvailability(),
      probeRedisAvailability(),
    ]);

    if (!initiallyConnected && postgresAvailable && redisAvailable) {
      initiallyConnected = true;
      output({ status: 'connected', postgresAvailable, redisAvailable });
    } else if (initiallyConnected && !partitionDetected &&
               !postgresAvailable && !redisAvailable) {
      partitionDetected = true;
      output({ status: 'partitioned', postgresAvailable, redisAvailable });
    } else if (partitionDetected && postgresAvailable && redisAvailable) {
      output({ status: 'recovered', postgresAvailable, redisAvailable });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(!initiallyConnected
    ? 'Backend services were not reachable before the chaos probe deadline'
    : partitionDetected
      ? 'Backend connectivity did not recover before the chaos probe deadline'
      : 'Backend network partition was not observed by the chaos probe');
}

async function validateStaleMedia(serialized: string): Promise<void> {
  const grant = JSON.parse(serialized) as RuntimeWorkloadLease;
  grant.leaseUntil = new Date(grant.leaseUntil);
  const repository = new RuntimeWorkloadLeaseRepository(pool);
  const current = await repository.isCurrent(grant);
  const renewed = await repository.renew(grant);
  const released = await repository.release(grant);
  const frameAllowed = await repository.validateWorkerOperation(grant, 'frame');
  output({ current, renewed: renewed !== null, released, frameAllowed });
}

async function seedSend(identity: ChaosIdentity, parentWorkerId: string, message: string): Promise<void> {
  const session = await loadActiveSession(identity.botUserId, parentWorkerId);
  const client = await pool.connect();
  const sourceId = randomUUID();
  try {
    await client.query('BEGIN');
    const sequenceResult = await client.query<{ last_sequence: string }>(
      `INSERT INTO twitch_chat_send_lanes (bot_user_id, last_sequence)
       VALUES ($1, 1)
       ON CONFLICT (bot_user_id)
       DO UPDATE SET last_sequence = twitch_chat_send_lanes.last_sequence + 1,
                     updated_at = clock_timestamp()
       RETURNING last_sequence::text`,
      [identity.botUserId],
    );
    const sequence = sequenceResult.rows[0]?.last_sequence;
    if (!sequence) throw new Error('Could not allocate chaos sender sequence');
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO twitch_chat_send_queue (
         bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
         sequence_number, source_type, source_id, message, status
       ) VALUES ($1, $2, $3, $4, $5, 'manual', $6, $7, 'queued')
       RETURNING id`,
      [
        identity.botUserId,
        identity.broadcasterUserId,
        session.id,
        session.generation,
        sequence,
        sourceId,
        message,
      ],
    );
    await client.query('COMMIT');
    output({ status: 'queued', sendId: inserted.rows[0]?.id, sequence });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function inspectScenario(identity: ChaosIdentity): Promise<void> {
  const [lane, queue, sessions, grants] = await Promise.all([
    pool.query(
      'SELECT bot_user_id, last_sequence::text, active_message_id, lease_owner, lease_epoch::text, lease_until FROM twitch_chat_send_lanes WHERE bot_user_id = $1',
      [identity.botUserId],
    ),
    pool.query(
      'SELECT id, sequence_number::text, status, dispatch_started_at, lease_owner, lease_epoch::text, last_error_code FROM twitch_chat_send_queue WHERE bot_user_id = $1 ORDER BY sequence_number',
      [identity.botUserId],
    ),
    pool.query(
      `SELECT session.id, session.generation, session.lease_owner, session.lease_until,
              session.runtime_status, session.chat_status
         FROM channel_sessions AS session
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
        WHERE account.twitch_user_id = $1 ORDER BY session.generation`,
      [identity.botUserId],
    ),
    pool.query(
      `SELECT grant.id, grant.owner_id, grant.fencing_token::text, grant.lease_until, grant.status
         FROM runtime_workload_lease_grants AS grant
         JOIN channels AS channel ON channel.id = grant.channel_id
        WHERE channel.broadcaster_id = $1 ORDER BY grant.fencing_token`,
      [identity.broadcasterUserId],
    ),
  ]);
  output({ lane: lane.rows, queue: queue.rows, sessions: sessions.rows, grants: grants.rows });
}

async function cleanup(identity: ChaosIdentity): Promise<void> {
  const account = await pool.query<{ id: string; owner_id: string }>(
    'SELECT id, owner_id FROM twitch_accounts WHERE twitch_user_id = $1',
    [identity.botUserId],
  );
  if (account.rows[0]) {
    const channel = await pool.query<{ id: string }>(
      'SELECT id FROM channels WHERE broadcaster_id = $1',
      [identity.broadcasterUserId],
    );
    if (channel.rows[0]) {
      await pool.query('DELETE FROM runtime_workload_lease_grants WHERE channel_id = $1', [channel.rows[0].id]);
      await pool.query('DELETE FROM runtime_workload_lease_counters WHERE channel_id = $1', [channel.rows[0].id]);
      await pool.query('DELETE FROM channel_sessions WHERE channel_id = $1', [channel.rows[0].id]);
      await pool.query('DELETE FROM channels WHERE id = $1', [channel.rows[0].id]);
    }
    await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [account.rows[0].id]);
    await pool.query('DELETE FROM app_users WHERE id = $1', [account.rows[0].owner_id]);
  }
  await pool.query('DELETE FROM twitch_chat_send_lanes WHERE bot_user_id = $1', [identity.botUserId]);
  output({ status: 'cleaned', scenarioId: identity.scenarioId });
}

async function send(identity: ChaosIdentity, parentWorkerId: string, workerId: string, holdMs: number): Promise<void> {
  const session = await loadActiveSession(identity.botUserId, parentWorkerId);
  const sinkUrl = process.env.CHAOS_SINK_URL;
  const sinkToken = process.env.CHAOS_SINK_TOKEN;
  if (!sinkUrl || !sinkToken) throw new Error('Chaos sink environment is not configured');
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  const limiter = new RedisTwitchChatSendRateLimiter({
    eval: async (script, numberOfKeys, key, minIntervalMs, maxMessagesInWindow, windowMs, reservationId, ttlMs) => {
      const result = await redis.eval(
        script, numberOfKeys, key, minIntervalMs, maxMessagesInWindow, windowMs, reservationId, ttlMs,
      );
      if (typeof result !== 'number' && typeof result !== 'string') {
        throw new Error('Chaos Redis returned an invalid send reservation');
      }
      return result;
    },
  }, {
    key: 'madchatter:twitch:chat:send-rate:v1:' + identity.botUserId,
    minIntervalMs: 1_000,
    maxMessagesInWindow: 20,
    windowMs: 30_000,
    requestTimeoutMs: 3_000,
  });
  const queue = new TwitchChatSendQueue(async (input, signal) => {
    const response = await fetch(sinkUrl + '/send', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + sinkToken,
      },
      body: JSON.stringify({
        scenarioId: identity.scenarioId,
        botUserId: identity.botUserId,
        message: input.message,
        holdMs,
      }),
      signal,
    });
    if (!response.ok) throw Object.assign(new Error('chaos_sink_unavailable'), { code: 'network_error' });
    const body = await response.json() as { messageId: string };
    return {
      status: 'sent',
      messageId: body.messageId,
      isSent: true,
      dropReason: null,
    };
  }, {
    maxPending: 10,
    minIntervalMs: 1_000,
    maxMessagesInWindow: 20,
    windowMs: 30_000,
  }, undefined, limiter);

  output({ status: 'worker-started', workerId, scenarioId: identity.scenarioId });
  try {
    const dispatcher = new PostgresTwitchChatSendDispatcher(pool, workerId, SEND_LEASE_MS, false);
    await dispatcher.dispatchOne(session, queue);
    output({ status: 'worker-finished', snapshot: dispatcher.getSnapshot() });
  } finally {
    await queue.close().catch(() => undefined);
    redis.disconnect();
  }
}

async function main(): Promise<void> {
  const [mode, scenarioId, arg1, arg2, arg3] = process.argv.slice(2);
  if (!mode || !scenarioId) throw new Error('Usage: runtimeChaosWorker <mode> <scenarioId> [args...]');
  const identity = identityFromScenario(scenarioId);

  switch (mode) {
    case 'seed':
      await seed(identity);
      break;
    case 'claim-parent':
      if (!arg1) throw new Error('claim-parent requires workerId');
      await claimParent(identity, arg1, arg2 === 'hold');
      break;
    case 'validate-stale-parent':
      if (!arg1) throw new Error('validate-stale-parent requires serialized session JSON');
      await validateStaleParent(arg1);
      break;
    case 'release-parent':
      if (!arg1) throw new Error('release-parent requires serialized session JSON');
      await releaseParent(arg1);
      break;
    case 'hold-channel-lock':
      if (!arg1) throw new Error('hold-channel-lock requires hold duration in milliseconds');
      await holdChannelLock(identity, Number(arg1));
      break;
    case 'claim-media':
      if (!arg1 || !arg2) throw new Error('claim-media requires parentWorkerId and childOwnerId');
      await claimMedia(identity, arg1, arg2, arg3 === 'hold');
      break;
    case 'probe-backend':
      await probeBackendConnectivity();
      break;
    case 'validate-stale-media':
      if (!arg1) throw new Error('validate-stale-media requires serialized grant JSON');
      await validateStaleMedia(arg1);
      break;
    case 'seed-send':
      if (!arg1 || !arg2) throw new Error('seed-send requires parentWorkerId and message');
      await seedSend(identity, arg1, arg2);
      break;
    case 'send':
      if (!arg1 || !arg2) throw new Error('send requires parentWorkerId and senderWorkerId');
      await send(identity, arg1, arg2, Number(arg3 ?? '0'));
      break;
    case 'inspect':
      await inspectScenario(identity);
      break;
    case 'cleanup':
      await cleanup(identity);
      break;
    default:
      throw new Error('Unknown chaos worker mode: ' + mode);
  }
  await closeDatabase();
}

main().catch(async (error: unknown) => {
  const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'chaos_worker_failed';
  process.stderr.write(JSON.stringify({
    errorCode: code,
    message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
    stack: error instanceof Error ? error.stack?.split('\n').slice(0, 5).join(' | ') : undefined,
  }) + '\n');
  await closeDatabase().catch(() => undefined);
  process.exitCode = 1;
});
