import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
  DurableMemoryRepositoryError,
  PostgresDurableMemoryRepository,
} from './durableMemoryRepository.js';

function fakePool(
  handler: (sql: string, values?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number },
): Pool {
  return {
    query: async (sql: string, values?: unknown[]) => handler(sql, values),
  } as unknown as Pool;
}

const scopeOk = { rows: [{ '?column?': 1 }], rowCount: 1 };

test('durable memory repository rejects unowned channel before reading memory rows', async () => {
  let calls = 0;
  const pool = fakePool(() => { calls++; return { rows: [], rowCount: 0 }; });
  const repository = new PostgresDurableMemoryRepository(pool);

  await assert.rejects(
    repository.listMemories('owner-a', 'channel-b'),
    (error: unknown) => error instanceof DurableMemoryRepositoryError && error.code === 'channel_scope_unavailable',
  );
  assert.equal(calls, 1);
});

test('durable memory repository validates bounded input before database access', async () => {
  let calls = 0;
  const pool = fakePool(() => { calls++; return scopeOk; });
  const repository = new PostgresDurableMemoryRepository(pool);

  await assert.rejects(
    repository.createMemory('owner-a', 'channel-a', {
      content: 'valid text',
      tags: Array.from({ length: 21 }, (_, index) => 'tag-' + index),
    }),
    (error: unknown) => error instanceof DurableMemoryRepositoryError && error.code === 'invalid_input',
  );
  assert.equal(calls, 0);
});

test('durable memory repository pins Golden Memory and scopes reads to active unexpired rows', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const pool = fakePool((sql, values) => {
    calls.push({ sql, ...(values === undefined ? {} : { values }) });
    if (sql.includes('FROM channels AS channel')) return scopeOk;
    if (sql.includes('INSERT INTO durable_memories')) {
      return {
        rows: [{
          id: 'memory-created', kind: values?.[2], subject_user_id: values?.[3], subject_login: values?.[4],
          content: values?.[5], summary: values?.[6], tags: values?.[7], strength: String(values?.[8]),
          confidence: String(values?.[9]), is_verified: values?.[10], is_pinned: values?.[11],
          status: 'active', source_type: values?.[12], source_id: values?.[13], reference_count: 0,
          last_referenced_at: null, expires_at: null, created_at: '2026-12-03T00:00:00.000Z',
          updated_at: '2026-12-03T00:00:00.000Z',
        }],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM durable_memories')) {
      return {
        rows: [{
          id: 'memory-1', kind: 'golden', subject_user_id: null, subject_login: null,
          content: 'A stable fact', summary: '', tags: ['stream'], strength: '0.900',
          confidence: '0.950', is_verified: true, is_pinned: true, status: 'active',
          source_type: 'manual', source_id: null, reference_count: 2,
          last_referenced_at: null, expires_at: null,
          created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-02T00:00:00.000Z',
        }],
        rowCount: 1,
      };
    }
    throw new Error('unexpected query');
  });
  const repository = new PostgresDurableMemoryRepository(pool);
  const created = await repository.createMemory('owner-a', 'channel-a', {
    kind: 'golden', content: 'A stable fact', tags: ['stream'], strength: 0.9, confidence: 0.95,
  });
  assert.equal(created.kind, 'golden');
  assert.equal(created.isPinned, true);
  assert.match(calls[1]!.sql, /INSERT INTO durable_memories/);
  assert.equal(calls[1]!.values?.[11], true);

  const memories = await repository.listMemories('owner-a', 'channel-a', 7);
  assert.equal(memories.length, 1);
  assert.equal(memories[0]!.content, 'A stable fact');
  assert.match(calls[3]!.sql, /owner_id = \$1 AND channel_id = \$2/);
  assert.match(calls[3]!.sql, /expires_at IS NULL OR expires_at > NOW\(\)/);
  assert.equal(calls[3]!.values?.[2], 7);
});

test('durable memory repository enforces a bounded retrieval limit', async () => {
  let calls = 0;
  const repository = new PostgresDurableMemoryRepository(fakePool(() => { calls++; return scopeOk; }));
  await assert.rejects(
    repository.listMemories('owner-a', 'channel-a', 101),
    (error: unknown) => error instanceof DurableMemoryRepositoryError && error.code === 'invalid_input',
  );
  assert.equal(calls, 0);
});

test('durable memory recall and archive mutations include owner and channel predicates', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const repository = new PostgresDurableMemoryRepository(fakePool((sql, values) => {
    calls.push({ sql, ...(values === undefined ? {} : { values }) });
    if (sql.includes('FROM channels AS channel')) return scopeOk;
    return { rows: [], rowCount: 1 };
  }));

  assert.equal(await repository.markRecalled('owner-a', 'channel-a', 'memory-1'), true);
  assert.equal(await repository.archiveMemory('owner-a', 'channel-a', 'memory-1'), true);
  const mutations = calls.filter((call) => call.sql.includes('UPDATE durable_memories'));
  assert.equal(mutations.length, 2);
  for (const mutation of mutations) {
    assert.match(mutation.sql, /id = \$1 AND owner_id = \$2 AND channel_id = \$3/);
    assert.deepEqual(mutation.values, ['memory-1', 'owner-a', 'channel-a']);
  }
});
