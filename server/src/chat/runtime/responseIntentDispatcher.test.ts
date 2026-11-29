import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
  PostgresResponseIntentDispatcher,
} from './responseIntentDispatcher.js';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import { TwitchChatSendQueueError, type TwitchChatSendQueue } from '../twitchChatSendQueue.js';

const identity: RuntimeSessionIdentity = {
  id: '00000000-0000-4000-8000-000000000001',
  channelId: '00000000-0000-4000-8000-000000000002',
  twitchAccountId: '00000000-0000-4000-8000-000000000003',
  broadcasterUserId: 'broadcaster',
  generation: 1,
  leaseOwner: 'runtime-worker',
  leaseUntil: new Date(Date.now() + 30_000),
  desiredState: 'running',
};

test('response intent dispatcher validates its lease and worker identity', () => {
  const pool = {} as Pool;
  assert.throws(() => new PostgresResponseIntentDispatcher(pool, ''), /Invalid response intent dispatcher configuration/);
  assert.throws(() => new PostgresResponseIntentDispatcher(pool, 'worker', 29_999), /Invalid response intent dispatcher configuration/);
  assert.throws(() => new PostgresResponseIntentDispatcher(pool, 'worker', 900_001), /Invalid response intent dispatcher configuration/);
});

test('response intent dispatcher coalesces overlapping polls and reports an idle snapshot', async () => {
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const client = {
    async query(sql: string) {
      calls += 1;
      if (sql === 'BEGIN') {
        entered();
        await blocker;
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool;
  const queue = { enqueue: async () => { throw new Error('queue must not be touched'); } } as unknown as TwitchChatSendQueue;
  const dispatcher = new PostgresResponseIntentDispatcher(pool, 'runtime-worker');

  const first = dispatcher.dispatchOne(identity, queue);
  await enteredPromise;
  await dispatcher.dispatchOne(identity, queue);
  assert.deepEqual(dispatcher.getSnapshot(), {
    inFlight: true, sent: 0, dropped: 0, unknown: 0, lastErrorCode: null,
  });
  release();
  await first;
  assert.equal(calls, 5);
  assert.equal(dispatcher.getSnapshot().inFlight, false);
});


test('returns a claimed response intent to pending when Redis rate reservation fails before network dispatch', async () => {
  const claim = {
    id: '00000000-0000-4000-8000-000000000010',
    message: 'Retry after Redis recovers',
    outbox_event_id: '00000000-0000-4000-8000-000000000011',
  };
  const resetQueries: string[] = [];
  const client = {
    async query(sql: string) {
      if (sql.includes('SELECT intent.id')) return { rows: [claim], rowCount: 1 };
      if (sql.includes("SET status = 'dispatching'")) return { rows: [{ id: claim.id }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    async query(sql: string) { resetQueries.push(sql); return { rows: [], rowCount: 1 }; },
  } as unknown as Pool;
  const queue = {
    enqueue: async () => { throw new TwitchChatSendQueueError('rate_limit_unavailable'); },
  } as unknown as TwitchChatSendQueue;
  const dispatcher = new PostgresResponseIntentDispatcher(pool, 'runtime-worker');

  await dispatcher.dispatchOne(identity, queue);

  assert.equal(resetQueries.length, 1);
  assert.match(resetQueries[0] ?? '', /SET status = 'pending', attempt_count = 0/);
  assert.deepEqual(dispatcher.getSnapshot(), {
    inFlight: false, sent: 0, dropped: 0, unknown: 0,
    lastErrorCode: 'rate_limit_unavailable',
  });
});
