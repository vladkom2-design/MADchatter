import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
  DurableMemoryExtractionService,
  MemoryExtractionServiceError,
  parseMemoryExtractionRequest,
} from './durableMemoryExtractionService.js';

const sourceA = '550e8400-e29b-41d4-a716-446655440000';
const sourceB = '550e8400-e29b-41d4-a716-446655440001';

function fakePool(handler: (sql: string, values?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number }): Pool {
  return { query: async (sql: string, values?: unknown[]) => handler(sql, values) } as unknown as Pool;
}

test('memory extraction request parser requires unique bounded UUID source IDs and idempotency key', () => {
  const valid = { schemaVersion: 1, idempotencyKey: 'chat-window-2026-12-03', sourceEventIds: [sourceA, sourceB] };
  assert.deepEqual(parseMemoryExtractionRequest(valid), valid);
  assert.equal(parseMemoryExtractionRequest({ ...valid, sourceEventIds: [sourceA, sourceA] }), null);
  assert.equal(parseMemoryExtractionRequest({ ...valid, idempotencyKey: 'short' }), null);
  assert.equal(parseMemoryExtractionRequest({ ...valid, extra: true }), null);
  assert.equal(parseMemoryExtractionRequest({ ...valid, sourceEventIds: Array.from({ length: 41 }, () => sourceA) }), null);
});

test('global AI kill switch prevents extraction before any database or provider access', async () => {
  let queries = 0;
  const service = new DurableMemoryExtractionService({
    pool: fakePool(() => { queries++; return { rows: [], rowCount: 0 }; }),
    generationProviderRepository: null,
    applicationEnabled: false,
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
    createGateway: () => { throw new Error('provider gateway must not be constructed'); },
  });
  await assert.rejects(
    service.execute('owner-1', { schemaVersion: 1, idempotencyKey: 'extract-window-01', sourceEventIds: [sourceA] }),
    (error: unknown) => error instanceof MemoryExtractionServiceError && error.code === 'ai_application_disabled',
  );
  assert.equal(queries, 0);
});

test('channel AI opt-in is required before reading source events or contacting a provider', async () => {
  let queries = 0;
  let gatewayCreated = false;
  const service = new DurableMemoryExtractionService({
    pool: fakePool((sql) => {
      queries++;
      assert.match(sql, /FROM channels AS channel/);
      return { rows: [{ id: 'channel-1', broadcaster_id: 'broadcaster-1', login: 'streamer', display_name: 'Streamer', ai_config: { enabled: false } }], rowCount: 1 };
    }),
    generationProviderRepository: { loadForOwner: async () => { throw new Error('provider must not be loaded'); } },
    applicationEnabled: true,
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
    createGateway: () => { gatewayCreated = true; throw new Error('gateway must not be constructed'); },
  });
  await assert.rejects(
    service.execute('owner-1', { schemaVersion: 1, idempotencyKey: 'extract-window-02', sourceEventIds: [sourceA] }),
    (error: unknown) => error instanceof MemoryExtractionServiceError && error.code === 'channel_ai_disabled',
  );
  assert.equal(queries, 1);
  assert.equal(gatewayCreated, false);
});

test('malformed extraction body is rejected before database access', async () => {
  let queries = 0;
  const service = new DurableMemoryExtractionService({
    pool: fakePool(() => { queries++; return { rows: [], rowCount: 0 }; }),
    generationProviderRepository: null,
    applicationEnabled: true,
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
  });
  await assert.rejects(
    service.execute('owner-1', { schemaVersion: 1, idempotencyKey: 'extract-window-03', sourceEventIds: ['not-a-uuid'] }),
    (error: unknown) => error instanceof MemoryExtractionServiceError && error.code === 'invalid_request',
  );
  assert.equal(queries, 0);
});
