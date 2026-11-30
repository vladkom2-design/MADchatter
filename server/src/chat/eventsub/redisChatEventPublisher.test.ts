import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TwitchChatEventStreamPublisher,
  TwitchChatEventPublishError,
  TWITCH_CHAT_EVENT_STREAM_KEY,
  type TwitchChatEventStreamRedisClient,
} from './redisChatEventPublisher.js';
import type { NormalizedTwitchChatMessage } from './chatMessage.js';

const context = {
  sessionId: 'session-1',
  generation: 7,
  leaseOwner: 'worker-1',
  workloadLease: {
    grantId: '11111111-1111-4111-8111-111111111111',
    ownerId: 'eventsub-worker-1',
    fencingToken: '42',
  },
};

const message: NormalizedTwitchChatMessage = {
  eventSubMessageId: 'eventsub-1',
  messageId: 'chat-message-1',
  broadcasterUserId: 'broadcaster-1',
  broadcasterUserLogin: 'streamer',
  broadcasterUserName: 'Streamer',
  chatterUserId: 'viewer-1',
  chatterUserLogin: 'viewer',
  chatterUserName: 'Viewer',
  text: 'Hello',
  fragments: [],
  color: null,
  badges: [],
  messageType: 'text',
  timestamp: '2026-11-28T01:00:00.000Z',
  receivedAt: '2026-11-28T01:00:01.000Z',
  reply: null,
  isMe: false,
};

test('atomically appends a normalized event and records EventSub dedupe metadata', async () => {
  let captured: unknown[] = [];
  const redis: TwitchChatEventStreamRedisClient = {
    async eval(...args) {
      captured = args;
      return 1;
    },
  };
  const publisher = new TwitchChatEventStreamPublisher(redis);

  const result = await publisher.publish(message, context);
  assert.deepEqual(result, { published: true });
  assert.equal(captured[1], 2);
  assert.equal(captured[2], TWITCH_CHAT_EVENT_STREAM_KEY);
  assert.equal(captured[3], 'madchatter:twitch:chat:dedupe:eventsub-1');
  assert.equal(captured[5], 'eventsub-1');
  assert.equal(captured[6], 'chat-message-1');
  assert.equal(captured[7], 'session-1');
  assert.equal(captured[8], '7');
  assert.equal(captured[9], 'worker-1');
  assert.equal(captured[10], context.workloadLease.grantId);
  assert.equal(captured[11], context.workloadLease.ownerId);
  assert.equal(captured[12], context.workloadLease.fencingToken);
  assert.equal(captured[13], message.receivedAt);
  assert.equal(captured[14], '86400');
  assert.ok(String(captured[0]).includes("redis.call('XADD'"));
  assert.equal(String(captured[0]).includes('MAXLEN'), false);
  assert.ok(String(captured[0]).includes("redis.call('SET'"));
  assert.deepEqual(JSON.parse(String(captured[4])), message);
});

test('rejects events without an active Runtime generation context', async () => {
  const publisher = new TwitchChatEventStreamPublisher({ eval: async () => 1 });
  await assert.rejects(
    publisher.publish(message, {
      sessionId: '',
      generation: 0,
      leaseOwner: '',
      workloadLease: { grantId: 'invalid', ownerId: '', fencingToken: '0' },
    }),
    (error: unknown) => error instanceof TwitchChatEventPublishError && error.code === 'invalid_event',
  );
});

test('reports duplicate EventSub messages without appending them twice', async () => {
  let calls = 0;
  const redis: TwitchChatEventStreamRedisClient = {
    async eval() { calls += 1; return 0; },
  };
  const publisher = new TwitchChatEventStreamPublisher(redis);

  assert.deepEqual(await publisher.publish(message, context), { published: false });
  assert.equal(calls, 1);
});

test('rejects invalid publisher configuration and maps Redis errors safely', async () => {
  assert.throws(
    () => new TwitchChatEventStreamPublisher({ eval: async () => 1 }, { dedupeTtlSeconds: 30 }),
    (error: unknown) =>
      error instanceof TwitchChatEventPublishError && error.code === 'invalid_configuration',
  );

  const providerSecret = 'redis-url-and-secret-must-not-leak';
  const publisher = new TwitchChatEventStreamPublisher({
    async eval() { throw new Error(providerSecret); },
  });
  await assert.rejects(
    publisher.publish(message, context),
    (error: unknown) => {
      assert.ok(error instanceof TwitchChatEventPublishError);
      assert.equal(error.code, 'redis_unavailable');
      assert.equal(error.message.includes(providerSecret), false);
      return true;
    },
  );
});
