import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Redis } from 'ioredis';

import { pool, closeDatabase } from '../../db/client.js';
import { env } from '../../config/env.js';
import { RuntimeSessionRepository, type RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import { PostgresChannelStreamMetadataRepository } from './channelStreamMetadataRepository.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../streamMetadata.js';
import { RuntimeWorkloadLeaseRepository, type RuntimeWorkloadLease } from './workloadLeaseRepository.js';
import type { TwitchChatEventContext } from './postgresTwitchChatEventPipeline.js';
import { PostgresTwitchChatEventPipeline } from './postgresTwitchChatEventPipeline.js';
import { TwitchChatStreamConsumer } from './twitchChatStreamConsumer.js';
import {
  TwitchChatEventStreamPublisher,
  type TwitchChatEventStreamRedisClient,
} from '../eventsub/redisChatEventPublisher.js';
import type { NormalizedTwitchChatMessage } from '../eventsub/chatMessage.js';

const suffix = randomUUID().replaceAll('-', '');
const botUserId = 'runtime-chat-bot-' + suffix;
const broadcasterUserId = 'runtime-chat-channel-' + suffix;
const streamKey = 'madchatter:test:runtime-chat:stream:' + suffix;
const dedupePrefix = 'madchatter:test:runtime-chat:dedupe:' + suffix + ':';
const groupName = 'madchatter:test:runtime-chat:group:' + suffix;
const consumerName = 'runtime-worker-' + suffix;
const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
const sessions = new RuntimeSessionRepository(pool);
const workloads = new RuntimeWorkloadLeaseRepository(pool);
const metadataRepository = new PostgresChannelStreamMetadataRepository(pool);

let ownerId: string | null = null;
let twitchAccountId: string | null = null;
let firstSessionId: string | null = null;
let secondSessionId: string | null = null;

function makeMessage(eventSubMessageId: string, receivedAt = new Date()): NormalizedTwitchChatMessage {
  return {
    eventSubMessageId,
    messageId: 'chat-message-' + eventSubMessageId,
    broadcasterUserId,
    broadcasterUserLogin: 'runtime_streamer',
    broadcasterUserName: 'Runtime Streamer',
    chatterUserId: 'viewer-' + suffix,
    chatterUserLogin: 'viewer',
    chatterUserName: 'Viewer',
    text: 'Runtime chat integration test',
    fragments: [],
    color: null,
    badges: [],
    messageType: 'text',
    timestamp: receivedAt.toISOString(),
    receivedAt: receivedAt.toISOString(),
    reply: null,
    isMe: false,
  };
}

function makeMetadataSnapshot(broadcasterId: string): TwitchChannelStreamMetadataSnapshot {
  const now = new Date();
  return {
    broadcasterId,
    streamStatus: 'live',
    streamId: 'metadata-stream-' + suffix,
    streamType: 'live',
    streamTitle: 'EventSub fencing integration',
    streamCategoryId: '509658',
    streamCategoryName: 'Just Chatting',
    streamLanguage: 'ru',
    streamStartedAt: new Date(now.getTime() - 60_000).toISOString(),
    viewerCount: 3,
    streamTags: ['integration'],
    channelTitle: 'Runtime Integration Channel',
    channelCategoryId: '509658',
    channelCategoryName: 'Just Chatting',
    broadcasterLanguage: 'ru',
    channelTags: [],
    contentClassificationLabels: [],
    observedAt: now.toISOString(),
  };
}

function makeEventContext(
  session: RuntimeSessionIdentity,
  lease: RuntimeWorkloadLease,
  message: NormalizedTwitchChatMessage,
): TwitchChatEventContext {
  return {
    sessionId: session.id,
    generation: session.generation,
    leaseOwner: session.leaseOwner,
    receivedAt: message.receivedAt,
    workloadLease: { grantId: lease.id, ownerId: lease.ownerId, fencingToken: lease.fencingToken },
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) { resolve(); return; }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('Timed out waiting for Runtime Chat integration state'));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });
}

const redisPublisherClient: TwitchChatEventStreamRedisClient = {
  eval: async (
    script,
    numberOfKeys,
    keyStream,
    keyDedupe,
    payloadJson,
    eventId,
    messageId,
    sessionId,
    generation,
    leaseOwner,
    workloadGrantId,
    workloadOwnerId,
    fencingToken,
    receivedAt,
    ttl,
  ) => {
    const result = await redis.eval(
      script,
      numberOfKeys,
      keyStream,
      keyDedupe,
      payloadJson,
      eventId,
      messageId,
      sessionId,
      generation,
      leaseOwner,
      workloadGrantId,
      workloadOwnerId,
      fencingToken,
      receivedAt,
      ttl,
    );
    return typeof result === 'number' || typeof result === 'string' ? result : 0;
  },
};

after(async () => {
  if (redis.status === 'ready') {
    await redis.xgroup('DESTROY', streamKey, groupName).catch(() => undefined);
    await redis.del(
      streamKey,
      streamKey + ':dead-letter',
      dedupePrefix + 'runtime-chat-' + suffix,
      dedupePrefix + 'runtime-chat-replay-' + suffix,
      dedupePrefix + 'runtime-chat-stale-generation-' + suffix,
    ).catch(() => undefined);
    await redis.quit();
  } else {
    redis.disconnect();
  }
  if (firstSessionId || secondSessionId) {
    await pool.query(
      'DELETE FROM outbox_events WHERE aggregate_id = ANY($1::uuid[])',
      [[firstSessionId, secondSessionId].filter(Boolean)],
    ).catch(() => undefined);
    await pool.query(
      'DELETE FROM runtime_workload_lease_grants WHERE session_id = ANY($1::uuid[])',
      [[firstSessionId, secondSessionId].filter(Boolean)],
    ).catch(() => undefined);
    await pool.query(
      'DELETE FROM channel_sessions WHERE id = ANY($1::uuid[])',
      [[firstSessionId, secondSessionId].filter(Boolean)],
    ).catch(() => undefined);
  }
  await pool.query(
    'DELETE FROM runtime_inbox WHERE event_id IN ($1, $2, $3, $4, $5, $6)',
    [
      'twitch:eventsub:runtime-chat-' + suffix,
      'twitch:eventsub:runtime-chat-replay-' + suffix,
      'twitch:eventsub:runtime-chat-stale-generation-' + suffix,
      'twitch:eventsub:runtime-chat-wrong-fence-' + suffix,
      'twitch:eventsub:stream-metadata:runtime-metadata-active-' + suffix,
      'twitch:eventsub:stream-metadata:runtime-metadata-drained-' + suffix,
    ],
  ).catch(() => undefined);
  await pool.query('DELETE FROM channels WHERE broadcaster_id = $1', [broadcasterUserId]).catch(() => undefined);
  if (twitchAccountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [twitchAccountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('Runtime session lease fences duplicate workers and the Redis consumer recovers pending events into PostgreSQL outbox', async () => {
  await redis.connect();

  const owner = await pool.query<{ id: string }>(
    `INSERT INTO app_users (twitch_user_id, login, display_name, role, status)
     VALUES ($1, $2, $3, 'owner', 'active') RETURNING id`,
    [botUserId, 'owner_' + suffix.slice(0, 12), 'Runtime test owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    `INSERT INTO twitch_accounts (
       owner_id, twitch_user_id, login, display_name, scopes,
       access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status
     ) VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'],
               $5, $6, 'integration-v1', 'active')
     RETURNING id`,
    [ownerId, botUserId, 'bot_' + suffix.slice(0, 12), 'Runtime Test Bot', Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  twitchAccountId = account.rows[0]!.id;

  const first = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'worker-a-' + suffix,
    channelLogin: 'runtime_streamer',
    channelDisplayName: 'Runtime Streamer',
    leaseTtlMs: 120_000,
  });
  assert.ok(first);
  firstSessionId = first.id;
  assert.equal(first.generation, 1);

  const firstLease = await workloads.claim({
    session: first,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-a-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(firstLease);

  const conflict = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'worker-b-' + suffix,
    channelLogin: 'runtime_streamer',
    channelDisplayName: 'Runtime Streamer',
    leaseTtlMs: 120_000,
  });
  assert.equal(conflict, null);

  const sameWorkerOtherChannel = await sessions.claim({
    botUserId,
    broadcasterUserId: broadcasterUserId + '-other',
    twitchAccountId,
    workerId: 'worker-a-' + suffix,
    channelLogin: 'runtime_streamer_other',
    channelDisplayName: 'Runtime Streamer Other',
    leaseTtlMs: 120_000,
  });
  assert.equal(sameWorkerOtherChannel, null);

  const pipeline = new PostgresTwitchChatEventPipeline(pool);
  let dispatchAttempts = 0;
  let failAckOnce = true;
  const faultOncePipeline = {
    async accept(message: NormalizedTwitchChatMessage, context: TwitchChatEventContext) {
      dispatchAttempts += 1;
      if (dispatchAttempts === 1) throw new Error('simulated PostgreSQL outage before transaction');
      return pipeline.accept(message, context);
    },
  };
  const consumer = new TwitchChatStreamConsumer({
    call: async (command, ...args) => {
      if (
        command === 'EVAL' &&
        String(args[0]).includes('local acknowledged') &&
        failAckOnce
      ) {
        failAckOnce = false;
        throw new Error('simulated Redis disconnect after PostgreSQL commit');
      }
      return redis.call(command, ...args.map(String));
    },
  }, faultOncePipeline, {
    streamKey,
    groupName,
    consumerName,
    batchSize: 5,
    blockMs: 200,
    claimMinIdleMs: 1_000,
    retryDelayMs: 100,
  });
  await consumer.start();

  const publisher = new TwitchChatEventStreamPublisher(redisPublisherClient, {
    streamKey,
    dedupeKeyPrefix: dedupePrefix,
    dedupeTtlSeconds: 300,
  });
  const firstMessage = makeMessage('runtime-chat-' + suffix);
  const firstContext = makeEventContext(first, firstLease, firstMessage);
  assert.deepEqual(await publisher.publish(firstMessage, firstContext), { published: true });

  await waitFor(() => consumer.getSnapshot().duplicates === 1);
  assert.ok(dispatchAttempts >= 3, 'the pending entry should recover after both a pre-commit failure and a post-commit ACK failure');

  const firstInbox = await pool.query<{ result_code: string }>(
    'SELECT result_code FROM runtime_inbox WHERE event_id = $1',
    ['twitch:eventsub:' + firstMessage.eventSubMessageId],
  );
  assert.equal(firstInbox.rows[0]?.result_code, 'accepted');

  const firstOutbox = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM outbox_events
      WHERE aggregate_id = $1 AND event_type = 'twitch.chat.message.received'`,
    [first.id],
  );
  assert.equal(Number(firstOutbox.rows[0]?.count), 1);
  assert.equal((await redis.xrange(streamKey, '-', '+')).length, 0);
  assert.equal(consumer.getSnapshot().duplicates, 1);
  assert.equal(failAckOnce, false);

  // This fallback entry is intentionally published after restart but carries
  // a receive timestamp captured before the previous session was stopped.
  const metadataSnapshot = makeMetadataSnapshot(broadcasterUserId);
  assert.equal(
    await metadataRepository.saveSnapshotForEvent(
      first, metadataSnapshot, 'runtime-metadata-active-' + suffix, 'stream.online', firstLease,
    ),
    'accepted',
    'EventSub metadata writes must be guarded by the current child grant',
  );

  const leaseAcquired = await pool.query<{ acquired_at: Date }>(
    'SELECT acquired_at FROM runtime_workload_lease_grants WHERE id = $1',
    [firstLease.id],
  );
  assert.ok(leaseAcquired.rows[0]);
  const replayReceivedAt = new Date(leaseAcquired.rows[0].acquired_at.getTime() + 10);
  const replayMessage = makeMessage('runtime-chat-replay-' + suffix, replayReceivedAt);
  const replayContext = makeEventContext(first, firstLease, replayMessage);

  // Detach EventSub ingress first; only events received before this durable
  // drain boundary can be replayed after the parent session is released.
  assert.equal(await workloads.beginDrain(firstLease), true);
  await sessions.release(first, 'integration_restart');
  assert.equal(await workloads.release(firstLease), true);
  assert.equal(
    await metadataRepository.saveSnapshotForEvent(
      first,
      { ...metadataSnapshot, observedAt: new Date(Date.now() + 1_000).toISOString() },
      'runtime-metadata-drained-' + suffix,
      'stream.online',
      firstLease,
    ),
    'stale_generation',
    'a drained EventSub owner cannot persist metadata after handoff',
  );
  const second = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'worker-c-' + suffix,
    channelLogin: 'runtime_streamer',
    channelDisplayName: 'Runtime Streamer',
    leaseTtlMs: 120_000,
  });
  assert.ok(second);
  secondSessionId = second.id;
  assert.notEqual(second.id, first.id);
  assert.equal(second.generation, first.generation + 1);
  assert.equal(await sessions.heartbeat(first), false);
  assert.equal(await sessions.heartbeat(second), true);
  const secondLease = await workloads.claim({
    session: second,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-worker-b-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(secondLease);
  assert.notEqual(secondLease.fencingToken, firstLease.fencingToken);

  const wrongFenceMessage = makeMessage('runtime-chat-wrong-fence-' + suffix, replayReceivedAt);
  const wrongFenceContext = makeEventContext(first, firstLease, wrongFenceMessage);
  wrongFenceContext.workloadLease.fencingToken = String(Number(firstLease.fencingToken) + 99);
  assert.equal(
    await pipeline.accept(wrongFenceMessage, wrongFenceContext),
    'stale_generation',
    'PostgreSQL must reject a forged fencing token even inside the old drain window',
  );

  // This event was received in the first generation, but the first worker
  // stopped before its Redis fallback entry could be dispatched. Replay must
  // remain valid after the new generation owns the channel.
  assert.deepEqual(await publisher.publish(replayMessage, replayContext), { published: true });

  await waitFor(() => consumer.getSnapshot().processed === 1);
  const replayInbox = await pool.query<{ result_code: string }>(
    'SELECT result_code FROM runtime_inbox WHERE event_id = $1',
    ['twitch:eventsub:' + replayMessage.eventSubMessageId],
  );
  assert.equal(replayInbox.rows[0]?.result_code, 'accepted');

  const replayOutbox = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM outbox_events
      WHERE aggregate_id = $1 AND event_type = 'twitch.chat.message.received'`,
    [first.id],
  );
  assert.equal(Number(replayOutbox.rows[0]?.count), 2);
  assert.equal((await redis.xrange(streamKey, '-', '+')).length, 0);

  // A message whose receive timestamp is after the old generation's stop
  // boundary must be rejected even when it arrives late through Redis.
  const lateMessage = makeMessage(
    'runtime-chat-stale-generation-' + suffix,
    new Date(Date.now() + 1_000),
  );
  const lateContext = makeEventContext(first, firstLease, lateMessage);
  assert.deepEqual(await publisher.publish(lateMessage, lateContext), { published: true });
  await waitFor(() => consumer.getSnapshot().staleGeneration === 1);
  const staleInbox = await pool.query<{ result_code: string }>(
    'SELECT result_code FROM runtime_inbox WHERE event_id = $1',
    ['twitch:eventsub:' + lateMessage.eventSubMessageId],
  );
  assert.equal(staleInbox.rows[0]?.result_code, 'stale_generation');

  const outboxAfterStale = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM outbox_events
      WHERE aggregate_id = $1 AND event_type = 'twitch.chat.message.received'`,
    [first.id],
  );
  assert.equal(Number(outboxAfterStale.rows[0]?.count), 2);

  await consumer.stop();
  assert.equal(consumer.getSnapshot().state, 'stopped');
});
