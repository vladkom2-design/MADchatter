import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OAuthStateStore,
  OAuthStateStoreError,
  type OAuthStateRedisClient,
} from './oauthStateStore.js';

class MemoryRedis implements OAuthStateRedisClient {
  readonly values = new Map<string, string>();
  readonly ttl = new Map<string, number>();
  calls: Array<{ operation: string; key: string; value?: string }> = [];
  failGet = false;
  failSet = false;
  failEval = false;
  collisionsRemaining = 0;

  async set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<'OK' | null> {
    this.calls.push({ operation: `set:${expiryMode}:${condition}`, key, value });
    if (this.failSet) throw new Error('redis unavailable');
    if (this.collisionsRemaining > 0) {
      this.collisionsRemaining -= 1;
      return null;
    }
    if (this.values.has(key)) return null;
    this.values.set(key, value);
    this.ttl.set(key, ttlSeconds);
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    this.calls.push({ operation: 'get', key });
    if (this.failGet) throw new Error('redis unavailable');
    return this.values.get(key) ?? null;
  }

  async eval(
    _script: string,
    numberOfKeys: number,
    key: string,
    expectedValue: string,
  ): Promise<number> {
    this.calls.push({ operation: `eval:${numberOfKeys}`, key, value: expectedValue });
    if (this.failEval) throw new Error('redis unavailable');
    if (this.values.get(key) !== expectedValue) return 0;
    this.values.delete(key);
    this.ttl.delete(key);
    return 1;
  }
}

function createStore(redis: MemoryRedis, ttlSeconds = 600): OAuthStateStore {
  return new OAuthStateStore(redis, { ttlSeconds });
}

test('creates independent 256-bit state and browser-binding values with Redis TTL', async () => {
  const redis = new MemoryRedis();
  const store = createStore(redis);
  const created = await store.create();

  assert.match(created.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(created.browserBinding, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(created.state, created.browserBinding);
  assert.equal(created.expiresIn, 600);
  assert.equal(redis.values.size, 1);
  assert.equal(redis.ttl.values().next().value, 600);
  assert.equal(redis.calls[0]?.operation, 'set:EX:NX');
});

test('does not store raw state or browser-binding secret in Redis', async () => {
  const redis = new MemoryRedis();
  const created = await createStore(redis).create();
  const [key, record] = [...redis.values.entries()][0] ?? [];

  assert.ok(key);
  assert.ok(record);
  assert.equal(key.includes(created.state), false);
  assert.equal(record.includes(created.state), false);
  assert.equal(record.includes(created.browserBinding), false);
  assert.equal(key.startsWith('madchatter:oauth:state:'), true);
  assert.equal(redis.calls[0]?.value?.includes(created.browserBinding), false);
});

test('consumes a matching state exactly once', async () => {
  const redis = new MemoryRedis();
  const store = createStore(redis);
  const created = await store.create();

  assert.equal(await store.consume(created.state, created.browserBinding), true);
  assert.equal(redis.values.size, 0);
  assert.equal(await store.consume(created.state, created.browserBinding), false);
});

test('does not consume state when browser-binding cookie is incorrect', async () => {
  const redis = new MemoryRedis();
  const store = createStore(redis);
  const created = await store.create();

  assert.equal(await store.consume(created.state, 'A'.repeat(43)), false);
  assert.equal(redis.values.size, 1);
  assert.equal(await store.consume(created.state, created.browserBinding), true);
});

test('rejects malformed, missing and expired states without touching unrelated keys', async () => {
  const redis = new MemoryRedis();
  const store = createStore(redis);
  const created = await store.create();
  const before = redis.calls.length;

  assert.equal(await store.consume('not-a-state', created.browserBinding), false);
  assert.equal(await store.consume(created.state, ''), false);
  assert.equal(await store.consume('A'.repeat(43), created.browserBinding), false);
  assert.equal(redis.calls.length, before + 1);
});

test('uses compare-and-delete so concurrent callbacks cannot both consume one state', async () => {
  const redis = new MemoryRedis();
  const store = createStore(redis);
  const created = await store.create();

  const results = await Promise.all([
    store.consume(created.state, created.browserBinding),
    store.consume(created.state, created.browserBinding),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
});

test('retries a rare Redis NX collision with a fresh state', async () => {
  const redis = new MemoryRedis();
  redis.collisionsRemaining = 1;
  const created = await createStore(redis).create();

  assert.match(created.state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(redis.calls.filter(call => call.operation === 'set:EX:NX').length, 2);
  assert.equal(redis.values.size, 1);
});

test('rejects repeated key collisions without storing state', async () => {
  const redis = new MemoryRedis();
  redis.collisionsRemaining = 3;

  await assert.rejects(createStore(redis).create(), (error: unknown) =>
    error instanceof OAuthStateStoreError && error.code === 'state_collision');
  assert.equal(redis.values.size, 0);
});

test('wraps Redis failures without exposing low-level error details', async () => {
  const setRedis = new MemoryRedis();
  setRedis.failSet = true;
  await assert.rejects(createStore(setRedis).create(), (error: unknown) => {
    assert.ok(error instanceof OAuthStateStoreError);
    assert.equal(error.code, 'redis_unavailable');
    assert.equal(error.message.includes('redis unavailable'), false);
    return true;
  });

  const getRedis = new MemoryRedis();
  const created = await createStore(getRedis).create();
  getRedis.failGet = true;
  await assert.rejects(createStore(getRedis).consume(created.state, created.browserBinding),
    (error: unknown) => error instanceof OAuthStateStoreError && error.code === 'redis_unavailable');

  const evalRedis = new MemoryRedis();
  const evalCreated = await createStore(evalRedis).create();
  evalRedis.failEval = true;
  await assert.rejects(createStore(evalRedis).consume(evalCreated.state, evalCreated.browserBinding),
    (error: unknown) => error instanceof OAuthStateStoreError && error.code === 'redis_unavailable');
});

test('rejects unsafe TTL and key-prefix configuration', () => {
  const redis = new MemoryRedis();
  assert.throws(() => new OAuthStateStore(redis, { ttlSeconds: 30 }),
    (error: unknown) => error instanceof OAuthStateStoreError && error.code === 'invalid_configuration');
  assert.throws(() => new OAuthStateStore(redis, { ttlSeconds: 901 }),
    (error: unknown) => error instanceof OAuthStateStoreError && error.code === 'invalid_configuration');
  assert.throws(() => new OAuthStateStore(redis, { keyPrefix: '' }),
    (error: unknown) => error instanceof OAuthStateStoreError && error.code === 'invalid_configuration');
});
