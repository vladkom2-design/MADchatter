import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { Redis } from 'ioredis';

import { env } from '../../config/env.js';
import {
  RedisTwitchChatSendRateLimiter,
  type RedisTwitchChatSendRateLimitRedisClient,
} from '../redisTwitchChatSendRateLimiter.js';

const suffix = randomUUID().replaceAll('-', '');
const spacingKey = 'madchatter:test:send-rate:spacing:' + suffix;
const windowKey = 'madchatter:test:send-rate:window:' + suffix;
const clients = Array.from({ length: 3 }, () => new Redis(env.REDIS_URL, {
  lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: true,
}));

async function connectClients(): Promise<void> {
  await Promise.all(clients.map((client) =>
    client.status === 'ready' ? Promise.resolve() : client.connect()));
}

function createLimiter(client: Redis, key: string, options: {
  minIntervalMs: number;
  maxMessagesInWindow: number;
  windowMs: number;
}): RedisTwitchChatSendRateLimiter {
  const redisClient: RedisTwitchChatSendRateLimitRedisClient = {
    eval: async (script, numberOfKeys, redisKey, minIntervalMs, maxMessagesInWindow, windowMs, reservationId, ttlMs) => {
      const result = await client.eval(
        script, numberOfKeys, redisKey, minIntervalMs,
        maxMessagesInWindow, windowMs, reservationId, ttlMs,
      );
      if (typeof result !== 'number' && typeof result !== 'string') {
        throw new Error('Unexpected Redis EVAL result');
      }
      return result;
    },
  };
  return new RedisTwitchChatSendRateLimiter(redisClient, { key, ...options });
}

after(async () => {
  const connected = clients.find((client) => client.status === 'ready');
  if (connected) await connected.del(spacingKey, windowKey).catch(() => undefined);
  await Promise.all(clients.map(async (client) => {
    if (client.status === 'ready') await client.quit().catch(() => undefined);
    else client.disconnect();
  }));
});

test('independent Runtime Redis clients share the per-account minimum send interval', async () => {
  await connectClients();
  const minIntervalMs = 40;
  const limiters = clients.map((client) => createLimiter(client, spacingKey, {
    minIntervalMs, maxMessagesInWindow: 100, windowMs: 5_000,
  }));
  await Promise.all(Array.from({ length: 8 }, (_, index) =>
    limiters[index % limiters.length]!.waitForSlot(new AbortController().signal)));

  const values = await clients[0]!.zrange(spacingKey, 0, -1, 'WITHSCORES');
  const scores = values.filter((_, index) => index % 2 === 1).map(Number);
  assert.equal(scores.length, 8);
  for (let index = 1; index < scores.length; index += 1) {
    assert.ok(scores[index]! - scores[index - 1]! >= minIntervalMs,
      'two Runtime clients must not reserve adjacent sends inside the configured interval');
  }
});

test('independent Runtime Redis clients share the rolling per-account window cap', async () => {
  await connectClients();
  const windowMs = 1_000;
  const limiters = clients.map((client) => createLimiter(client, windowKey, {
    minIntervalMs: 0, maxMessagesInWindow: 2, windowMs,
  }));
  const startedAt = Date.now();
  await Promise.all(Array.from({ length: 6 }, (_, index) =>
    limiters[index % limiters.length]!.waitForSlot(new AbortController().signal)));
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= windowMs * 2 - 80,
    'six reservations with a two-per-window cap should span at least two window waits (observed ' + elapsedMs + 'ms)');
});
