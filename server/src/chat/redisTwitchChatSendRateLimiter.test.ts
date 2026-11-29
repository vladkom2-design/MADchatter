import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RedisTwitchChatSendRateLimiter,
  RedisTwitchChatSendRateLimiterError,
  type RedisTwitchChatSendRateLimitRedisClient,
  type RedisTwitchChatSendRateLimiterRuntime,
} from './redisTwitchChatSendRateLimiter.js';

function config() {
  return {
    key: 'madchatter:test:send-rate:unit',
    minIntervalMs: 1_000,
    maxMessagesInWindow: 20,
    windowMs: 30_000,
  };
}

test('retries the atomic reservation after Redis asks the caller to wait', async () => {
  const responses = [25, 0];
  const calls: Array<{ key: string; member: string; ttlMs: number }> = [];
  const redis: RedisTwitchChatSendRateLimitRedisClient = {
    async eval(_script, _numberOfKeys, key, _minIntervalMs, _maxMessages, _windowMs, member, ttlMs) {
      calls.push({ key, member, ttlMs });
      return responses.shift() ?? 0;
    },
  };
  const sleeps: number[] = [];
  const runtime: RedisTwitchChatSendRateLimiterRuntime = {
    createReservationId: () => 'reservation-unit',
    sleep: async (milliseconds, signal) => { signal.throwIfAborted(); sleeps.push(milliseconds); },
  };
  const limiter = new RedisTwitchChatSendRateLimiter(redis, config(), runtime);

  await limiter.waitForSlot(new AbortController().signal);

  assert.deepEqual(sleeps, [25]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls, [
    { key: config().key, member: 'reservation-unit', ttlMs: 32_000 },
    { key: config().key, member: 'reservation-unit', ttlMs: 32_000 },
  ]);
});

test('sanitizes Redis failures and never treats them as an available slot', async () => {
  const redis: RedisTwitchChatSendRateLimitRedisClient = {
    async eval() { throw new Error('private Redis endpoint details'); },
  };
  const limiter = new RedisTwitchChatSendRateLimiter(redis, config());
  await assert.rejects(
    limiter.waitForSlot(new AbortController().signal),
    (error: unknown) => error instanceof RedisTwitchChatSendRateLimiterError &&
      error.code === 'unavailable' && !error.message.includes('private Redis endpoint details'),
  );
});

test('rejects malformed or negative reservation delays', async () => {
  const redis: RedisTwitchChatSendRateLimitRedisClient = { async eval() { return -1; } };
  const limiter = new RedisTwitchChatSendRateLimiter(redis, config());
  await assert.rejects(
    limiter.waitForSlot(new AbortController().signal),
    (error: unknown) => error instanceof RedisTwitchChatSendRateLimiterError && error.code === 'invalid_response',
  );
});

test('cancels a rate-limit wait without issuing another Redis reservation', async () => {
  let calls = 0;
  const redis: RedisTwitchChatSendRateLimitRedisClient = {
    async eval() { calls += 1; return 100; },
  };
  const runtime: RedisTwitchChatSendRateLimiterRuntime = {
    createReservationId: () => 'reservation-cancel',
    sleep: async (_milliseconds, signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }),
  };
  const limiter = new RedisTwitchChatSendRateLimiter(redis, config(), runtime);
  const controller = new AbortController();
  const waiting = limiter.waitForSlot(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting);
  assert.equal(calls, 1);
});
