import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { DurableMemoryDomainError, PostgresDurableMemoryDomainRepository } from './durableMemoryDomainRepository.js';

function fakePool(
  handler: (sql: string, values?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number },
): Pool {
  return { query: async (sql: string, values?: unknown[]) => handler(sql, values) } as unknown as Pool;
}

const scopeOk = { rows: [{ '?column?': 1 }], rowCount: 1 };

test('memory domain repository rejects an owner/channel mismatch before a profile write', async () => {
  let calls = 0;
  const repository = new PostgresDurableMemoryDomainRepository(fakePool(() => {
    calls++;
    return { rows: [], rowCount: 0 };
  }));
  await assert.rejects(
    repository.upsertProfile('owner-a', 'channel-b', { twitchUserId: '123', username: 'viewer' }),
    (error: unknown) => error instanceof DurableMemoryDomainError && error.code === 'channel_scope_unavailable',
  );
  assert.equal(calls, 1);
});

test('memory domain repository rejects unbounded profile collections before database access', async () => {
  let calls = 0;
  const repository = new PostgresDurableMemoryDomainRepository(fakePool(() => {
    calls++;
    return scopeOk;
  }));
  await assert.rejects(
    repository.upsertProfile('owner-a', 'channel-a', {
      twitchUserId: '123',
      username: 'viewer',
      knownFacts: Array.from({ length: 31 }, (_, index) => 'fact-' + index),
    }),
    (error: unknown) => error instanceof DurableMemoryDomainError && error.code === 'invalid_input',
  );
  assert.equal(calls, 0);
});

test('memory domain repository stores personality state only after owner/channel scope validation', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const repository = new PostgresDurableMemoryDomainRepository(fakePool((sql, values) => {
    calls.push({ sql, ...(values === undefined ? {} : { values }) });
    return scopeOk;
  }));
  await repository.savePersonality('owner-a', 'channel-a', { mood: 'gremlin', comfortLevel: 70 });
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.sql, /FROM channels AS channel/);
  assert.match(calls[1]!.sql, /INSERT INTO durable_personality_states/);
  assert.deepEqual(calls[1]!.values?.slice(0, 2), ['owner-a', 'channel-a']);
});

test('memory domain repository bounds episode evidence and validates chronology before writes', async () => {
  let calls = 0;
  const repository = new PostgresDurableMemoryDomainRepository(fakePool(() => {
    calls++;
    return scopeOk;
  }));
  await assert.rejects(
    repository.createEpisode('owner-a', 'channel-a', {
      title: 'Impossible episode',
      summary: 'bad chronology',
      startedAt: '2026-12-03T02:00:00.000Z',
      endedAt: '2026-12-03T01:00:00.000Z',
    }),
    (error: unknown) => error instanceof DurableMemoryDomainError && error.code === 'invalid_input',
  );
  assert.equal(calls, 0);
});

test('memory domain links are written with owner and channel scope', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const repository = new PostgresDurableMemoryDomainRepository(fakePool((sql, values) => {
    calls.push({ sql, ...(values === undefined ? {} : { values }) });
    return scopeOk;
  }));
  await repository.createMemoryLink('owner-a', 'channel-a', 'memory-1', 'memory-2', 'supports');
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.sql, /INSERT INTO durable_memory_links/);
  assert.deepEqual(calls[1]!.values, ['owner-a', 'channel-a', 'memory-1', 'memory-2', 'supports']);
});

test('memory domain repository normalizes PostgreSQL numeric columns for retrieval', async () => {
  const repository = new PostgresDurableMemoryDomainRepository(fakePool((sql) => {
    if (sql.includes('FROM channels AS channel')) return scopeOk;
    if (sql.includes('FROM durable_user_profiles')) {
      return { rows: [{ username: 'viewer', rapportScore: '73.50' }], rowCount: 1 };
    }
    if (sql.includes('FROM durable_episodes')) {
      return { rows: [{ title: 'raid', significance: '0.875', confidence: '0.925' }], rowCount: 1 };
    }
    throw new Error('unexpected query');
  }));

  const profiles = await repository.listProfiles('owner-a', 'channel-a');
  const episodes = await repository.listEpisodes('owner-a', 'channel-a', 'session-a');
  assert.equal(profiles[0]?.rapportScore, 73.5);
  assert.equal(typeof profiles[0]?.rapportScore, 'number');
  assert.equal(episodes[0]?.significance, 0.875);
  assert.equal(episodes[0]?.confidence, 0.925);
  assert.equal(typeof episodes[0]?.significance, 'number');
});
