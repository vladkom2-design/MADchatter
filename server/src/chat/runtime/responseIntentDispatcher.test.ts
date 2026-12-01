import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';

import { PostgresTwitchChatSendDispatcher } from './postgresTwitchChatSendDispatcher.js';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import type { TwitchChatSendQueue } from '../twitchChatSendQueue.js';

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

test('durable Twitch sender validates worker and lease configuration', () => {
  const pool = {} as Pool;
  assert.throws(() => new PostgresTwitchChatSendDispatcher(pool, ''), /Invalid Twitch chat sender dispatcher configuration/);
  assert.throws(() => new PostgresTwitchChatSendDispatcher(pool, 'worker', 29_999), /Invalid Twitch chat sender dispatcher configuration/);
  assert.throws(() => new PostgresTwitchChatSendDispatcher(pool, 'worker', 900_001), /Invalid Twitch chat sender dispatcher configuration/);
});

test('durable Twitch sender coalesces overlapping polls and leaves an empty bot lane idle', async () => {
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql === 'BEGIN') {
        entered();
        await blocker;
      }
      if (sql.includes('SELECT twitch_user_id AS bot_user_id FROM twitch_accounts')) {
        return { rows: [{ bot_user_id: 'bot-1' }], rowCount: 1 };
      }
      if (sql.includes('SELECT bot_user_id, active_message_id::text')) {
        return { rows: [{
          bot_user_id: 'bot-1', active_message_id: null, lease_owner: null,
          claim_token: null, lease_epoch: '0', lease_until: null, lease_active: false,
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
  } as unknown as Pool;
  const queue = { enqueue: async () => { throw new Error('an empty lane must not touch transport'); } } as unknown as TwitchChatSendQueue;
  const dispatcher = new PostgresTwitchChatSendDispatcher(pool, 'runtime-sender');
  const first = dispatcher.dispatchOne(identity, queue);
  await enteredPromise;
  const second = dispatcher.dispatchOne(identity, queue);
  assert.deepEqual(dispatcher.getSnapshot(), {
    inFlight: true, sent: 0, dropped: 0, unknown: 0, lastErrorCode: null,
  });
  release();
  await Promise.all([first, second]);
  assert.ok(statements.some(sql => sql.includes('FOR UPDATE')));
  assert.equal(dispatcher.getSnapshot().inFlight, false);
});
