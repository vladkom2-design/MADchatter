import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Redis } from 'ioredis';

import { env } from '../../config/env.js';
import {
  TwitchChatEventStreamPublisher,
  type TwitchChatEventStreamRedisClient,
} from './redisChatEventPublisher.js';
import type { NormalizedTwitchChatMessage } from './chatMessage.js';

const suffix = randomUUID().replaceAll('-', '');
const streamKey = 'madchatter:test:eventsub:stream:' + suffix;
const dedupePrefix = 'madchatter:test:eventsub:dedupe:' + suffix + ':';
const eventSubMessageId = 'eventsub-integration-' + suffix;
const sessionId = 'session-' + suffix;
const leaseOwner = 'worker-' + suffix;
const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });

const redisClient: TwitchChatEventStreamRedisClient = {
  eval: async (
    script, numberOfKeys, keyStream, keyDedupe, payloadJson,
    eventId, messageId, session, generation, owner,
    workloadGrantId, workloadOwnerId, fencingToken, receivedAt, ttl,
  ) => {
    const result = await redis.eval(
      script, numberOfKeys, keyStream, keyDedupe, payloadJson,
      eventId, messageId, session, generation, owner,
      workloadGrantId, workloadOwnerId, fencingToken, receivedAt, ttl,
    );
    return typeof result === 'number' || typeof result === 'string' ? result : 0;
  },
};

const message: NormalizedTwitchChatMessage = {
  eventSubMessageId,
  messageId: 'chat-message-' + suffix,
  broadcasterUserId: 'broadcaster-integration',
  broadcasterUserLogin: 'streamer',
  broadcasterUserName: 'Streamer',
  chatterUserId: 'viewer-integration',
  chatterUserLogin: 'viewer',
  chatterUserName: 'Viewer',
  text: 'Redis EventSub integration test',
  fragments: [],
  color: null,
  badges: [],
  messageType: 'text',
  timestamp: new Date().toISOString(),
  receivedAt: new Date().toISOString(),
  reply: null,
  isMe: false,
};

const context = {
  sessionId,
  generation: 4,
  leaseOwner,
  workloadLease: {
    grantId: '22222222-2222-4222-8222-222222222222',
    ownerId: 'eventsub-' + suffix,
    fencingToken: '9',
  },
};
const publisher = new TwitchChatEventStreamPublisher(redisClient, {
  streamKey,
  dedupeKeyPrefix: dedupePrefix,
  dedupeTtlSeconds: 300,
});

after(async () => {
  if (redis.status === 'ready') {
    await redis.del(streamKey, dedupePrefix + eventSubMessageId).catch(() => undefined);
    await redis.quit();
  } else {
    redis.disconnect();
  }
});

test('Redis Stream publisher appends session generation metadata atomically and deduplicates EventSub ids', async () => {
  await redis.connect();
  assert.deepEqual(await publisher.publish(message, context), { published: true });
  assert.deepEqual(await publisher.publish(message, context), { published: false });

  const entries = await redis.xrange(streamKey, '-', '+');
  assert.equal(entries.length, 1);
  const fields = entries[0]?.[1] ?? [];
  assert.equal(fields[1], eventSubMessageId);
  assert.equal(fields[3], message.messageId);
  assert.equal(fields[5], sessionId);
  assert.equal(fields[7], String(context.generation));
  assert.equal(fields[9], leaseOwner);
  assert.equal(fields[11], context.workloadLease.grantId);
  assert.equal(fields[13], context.workloadLease.ownerId);
  assert.equal(fields[15], context.workloadLease.fencingToken);
  assert.equal(fields[17], message.receivedAt);
  assert.deepEqual(JSON.parse(fields[19] ?? 'null'), message);
});
