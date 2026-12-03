import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import {
  DurableMemoryMaintenanceError,
  DurableMemoryMaintenanceService,
} from './durableMemoryMaintenanceService.js';

const identity: RuntimeSessionIdentity = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  channelId: '650e8400-e29b-41d4-a716-446655440000',
  twitchAccountId: '750e8400-e29b-41d4-a716-446655440000',
  broadcasterUserId: '123456789',
  generation: 4,
  leaseOwner: 'runtime-worker-test',
  leaseUntil: new Date('2026-12-03T03:00:00.000Z'),
  desiredState: 'running',
};

function poolWith(
  handler: (sql: string, values?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number },
): { pool: Pool; calls: Array<{ sql: string; values?: unknown[] }> } {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const query = async (sql: string, values?: unknown[]) => {
    calls.push({ sql, ...(values === undefined ? {} : { values }) });
    return handler(sql, values);
  };
  return {
    pool: {
      connect: async () => ({ query, release: () => undefined }),
    } as unknown as Pool,
    calls,
  };
}

test('maintenance applies bounded expiry, decay, session archival and nondestructive deduplication', async () => {
  const { pool, calls } = poolWith((sql) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT channel.id, account.owner_id')) return { rows: [{ ownerId: '850e8400-e29b-41d4-a716-446655440000' }], rowCount: 1 };
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
    if (sql.includes('expires_at IS NOT NULL')) return { rows: [], rowCount: 2 };
    if (sql.includes('FROM durable_memories') && sql.includes('power(')) {
      return { rows: [{ processed: '5', archived: '1' }], rowCount: 1 };
    }
    if (sql.includes('FROM durable_inside_jokes') && sql.includes('power(')) {
      return { rows: [{ processed: 4, fading: '2', retired: '1' }], rowCount: 1 };
    }
    if (sql.includes('FROM durable_episodes')) return { rows: [], rowCount: 3 };
    if (sql.includes('WITH ranked AS')) return { rows: [{ archived: '2' }], rowCount: 1 };
    if (sql.includes('WITH normalized AS')) return { rows: [{ retired: 1 }], rowCount: 1 };
    throw new Error('Unexpected maintenance query: ' + sql.slice(0, 160));
  });
  const service = new DurableMemoryMaintenanceService({
    pool,
    now: () => new Date('2026-12-03T02:00:00.000Z'),
    maxRowsPerDomain: 100,
  });

  const result = await service.runForSession(identity);

  assert.equal(result.ownerId, '850e8400-e29b-41d4-a716-446655440000');
  assert.equal(result.expiredMemories, 2);
  assert.equal(result.decayedMemories, 5);
  assert.equal(result.archivedWeakMemories, 1);
  assert.equal(result.decayedJokes, 4);
  assert.equal(result.fadedJokes, 2);
  assert.equal(result.retiredJokes, 1);
  assert.equal(result.archivedSessionEpisodes, 3);
  assert.equal(result.deduplicatedMemories, 2);
  assert.equal(result.deduplicatedJokes, 1);
  assert.equal(result.deletedRows, 0);
  assert.ok(calls.some((call) => call.sql.includes("is_pinned = FALSE") && call.sql.includes("kind <> 'golden'")));
  assert.ok(calls.some((call) => call.sql.includes("status = 'active' AND expires_at IS NOT NULL")));
  assert.ok(calls.some((call) => call.sql.includes("session_key IS DISTINCT FROM $3")));
  assert.ok(calls.some((call) => call.sql.includes("'deduplicatedInto'")));
  assert.equal(calls.at(-1)?.sql, 'COMMIT');
});

test('maintenance rejects a stale or mismatched Runtime lease before changing memory', async () => {
  const { pool, calls } = poolWith((sql) => {
    if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT channel.id, account.owner_id')) return { rows: [], rowCount: 0 };
    if (sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    throw new Error('Maintenance must stop at scope validation');
  });
  const service = new DurableMemoryMaintenanceService({ pool });

  await assert.rejects(
    service.runForSession(identity),
    (error: unknown) => error instanceof DurableMemoryMaintenanceError && error.code === 'channel_scope_unavailable',
  );
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1)?.sql, 'ROLLBACK');
});

test('maintenance refuses malformed Runtime identity and invalid policy bounds', async () => {
  const { pool, calls } = poolWith(() => ({ rows: [], rowCount: 0 }));
  const service = new DurableMemoryMaintenanceService({ pool });
  await assert.rejects(
    service.runForSession({ ...identity, broadcasterUserId: '' }),
    (error: unknown) => error instanceof DurableMemoryMaintenanceError && error.code === 'invalid_session',
  );
  assert.equal(calls.length, 0);
  assert.throws(
    () => new DurableMemoryMaintenanceService({ pool, memoryHalfLifeDays: 2 }),
    (error: unknown) => error instanceof DurableMemoryMaintenanceError && error.code === 'invalid_session',
  );
});
