import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateOutboxRetryDelayMs,
  toOutboxErrorCode,
  PostgresOutboxDispatcher,
} from './outboxDispatcher.js';

test('outbox retry delay grows exponentially and is capped', () => {
  assert.equal(calculateOutboxRetryDelayMs(1, 100, 1_000), 100);
  assert.equal(calculateOutboxRetryDelayMs(2, 100, 1_000), 200);
  assert.equal(calculateOutboxRetryDelayMs(4, 100, 1_000), 800);
  assert.equal(calculateOutboxRetryDelayMs(5, 100, 1_000), 1_000);
  assert.equal(calculateOutboxRetryDelayMs(40, 100, 1_000), 1_000);
});

test('outbox retry helpers reject invalid attempts and delay bounds', () => {
  assert.throws(() => calculateOutboxRetryDelayMs(0), /Invalid outbox retry configuration/);
  assert.throws(() => calculateOutboxRetryDelayMs(1, 0, 100), /Invalid outbox retry configuration/);
  assert.throws(() => calculateOutboxRetryDelayMs(1, 100, 50), /Invalid outbox retry configuration/);
});

test('only bounded machine-readable handler codes are persisted', () => {
  assert.equal(toOutboxErrorCode({ code: 'provider_timeout' }), 'provider_timeout');
  assert.equal(toOutboxErrorCode({ code: 'TOKEN=secret' }), 'handler_failed');
  assert.equal(toOutboxErrorCode(new Error('private provider response')), 'handler_failed');
  assert.equal(toOutboxErrorCode({ code: 'x'.repeat(81) }), 'handler_failed');
});

test('dispatcher rejects unsafe or incomplete consumer configuration', () => {
  const pool = {} as ConstructorParameters<typeof PostgresOutboxDispatcher>[0];
  assert.throws(() => new PostgresOutboxDispatcher(pool, {
    consumerName: '',
    workerId: 'worker',
    eventTypes: ['twitch.chat.message.received'],
  }), /Invalid PostgreSQL outbox dispatcher configuration/);
  assert.throws(() => new PostgresOutboxDispatcher(pool, {
    consumerName: 'app-pipeline',
    workerId: 'worker',
    eventTypes: [],
  }), /Invalid PostgreSQL outbox dispatcher configuration/);
  assert.throws(() => new PostgresOutboxDispatcher(pool, {
    consumerName: 'app-pipeline',
    workerId: 'worker',
    eventTypes: ['twitch.chat.message.received'],
    batchSize: 101,
  }), /Invalid PostgreSQL outbox dispatcher configuration/);
  assert.throws(() => new PostgresOutboxDispatcher(pool, {
    consumerName: 'app-pipeline',
    workerId: 'worker',
    eventTypes: ['twitch.chat.message.received'],
    aggregateId: 'not-a-uuid',
  }), /Invalid PostgreSQL outbox dispatcher configuration/);
  assert.throws(() => new PostgresOutboxDispatcher(pool, {
    consumerName: 'app-pipeline',
    workerId: 'worker',
    eventTypes: ['twitch.chat.message.received'],
    maxEventAgeMs: 999,
  }), /Invalid PostgreSQL outbox dispatcher configuration/);
});
