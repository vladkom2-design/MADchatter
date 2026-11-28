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
const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});

const redisClient: TwitchChatEventStreamRedisClient = {
  eval: async (
    script,
    numberOfKeys,
    keyStream,
    keyDedupe,
    payloadJson,
    maxLength,
    eventId,
    messageId,
    ttl,
  ) => {
    const result = await redis.eval(
      script,
      numberOfKeys,
      keyStream,
      keyDedupe,
      payloadJson,
      maxLength,
      eventId,
      messageId,
      ttl,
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

const publisher = new TwitchChatEventStreamPublisher(redisClient, {
  streamKey,
  dedupeKeyPrefix: dedupePrefix,
  maxLength: 100,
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

test('Redis Stream publisher atomically appends once and deduplicates repeated EventSub message ids', async () => {
  await redis.connect();

  assert.deepEqual(await publisher.publish(message), { published: true });
  assert.deepEqual(await publisher.publish(message), { published: false });

  const entries = await redis.xrange(streamKey, '-', '+');
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.[1]?.[1], eventSubMessageId);
  assert.equal(entries[0]?.[1]?.[3], message.messageId);
  assert.deepEqual(JSON.parse(entries[0]?.[1]?.[5] ?? 'null'), message);
});
