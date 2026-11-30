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


const claimedIntentFixture = {
  id: '00000000-0000-4000-8000-000000000020',
  message: 'A response that is being claimed',
  outbox_event_id: '00000000-0000-4000-8000-000000000021',
};

function createClaimedIntentPool(afterCommit?: () => void): {
  pool: Pool;
  updates: string[];
} {
  const updates: string[] = [];
  const client = {
    async query(sql: string) {
      if (sql.includes('SELECT intent.id')) {
        return { rows: [claimedIntentFixture], rowCount: 1 };
      }
      if (sql.includes("SET status = 'dispatching'")) {
        return { rows: [{ id: claimedIntentFixture.id }], rowCount: 1 };
      }
      if (sql === 'COMMIT') afterCommit?.();
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    async query(sql: string) {
      updates.push(sql);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Pool;
  return { pool, updates };
}

test('releases a claimed intent when shutdown wins the race before transport handoff', async () => {
  const controller = new AbortController();
  const fixture = createClaimedIntentPool(() => controller.abort());
  const queue = {
    enqueue: async () => { throw new Error('transport must not be called'); },
  } as unknown as TwitchChatSendQueue;
  const dispatcher = new PostgresResponseIntentDispatcher(fixture.pool, 'runtime-worker');

  await dispatcher.dispatchOne(identity, queue, controller.signal);

  assert.equal(fixture.updates.length, 1);
  assert.match(fixture.updates[0] ?? '', /SET status = 'pending', attempt_count = 0/);
  assert.match(fixture.updates[0] ?? '', /dispatch_started_at = NULL/);
  assert.deepEqual(dispatcher.getSnapshot(), {
    inFlight: false, sent: 0, dropped: 0, unknown: 0, lastErrorCode: 'runtime_stopping',
  });
});

test('requeues known pre-transport cancellation but keeps post-handoff cancellation unknown', async () => {
  const before = createClaimedIntentPool();
  const beforeQueue = {
    enqueue: async () => { throw new TwitchChatSendQueueError('closed'); },
  } as unknown as TwitchChatSendQueue;
  const beforeDispatcher = new PostgresResponseIntentDispatcher(before.pool, 'runtime-worker');
  await beforeDispatcher.dispatchOne(identity, beforeQueue);
  assert.match(before.updates[0] ?? '', /SET status = 'pending', attempt_count = 0/);

  const after = createClaimedIntentPool();
  const afterQueue = {
    enqueue: async (
      _input: unknown,
      options?: { onDispatchStart?: () => void },
    ) => {
      options?.onDispatchStart?.();
      throw new TwitchChatSendQueueError('cancelled');
    },
  } as unknown as TwitchChatSendQueue;
  const afterDispatcher = new PostgresResponseIntentDispatcher(after.pool, 'runtime-worker');
  await afterDispatcher.dispatchOne(identity, afterQueue);
  assert.match(after.updates[0] ?? '', /SET status = 'unknown'/);
  assert.deepEqual(afterDispatcher.getSnapshot(), {
    inFlight: false, sent: 0, dropped: 0, unknown: 1, lastErrorCode: 'cancelled',
  });
});
