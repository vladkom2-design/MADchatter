import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { AIProviderGatewayError } from './providerGateway.js';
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


const extractionRunId = '650e8400-e29b-41d4-a716-446655440000';

function createExtractionHarness() {
  let runExists = false;
  let status: 'queued' | 'running' | 'completed' | 'failed' | 'indeterminate' = 'queued';
  let requestHash = '';
  let indeterminateAt: Date | null = null;
  let resultCounts: Record<string, number> = { memories: 0, profiles: 0, jokes: 0, episodes: 0 };
  let providerName: string | null = null;
  let modelName: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let safeErrorCode: string | null = null;
  let savedMemories = 0;
  let providerCalls = 0;
  let sourceEventsAvailable = true;
  let sourceEventReads = 0;
  const createdAt = new Date('2026-12-03T02:00:00.000Z');
  const sourceRow = {
    id: sourceA,
    session_id: '750e8400-e29b-41d4-a716-446655440000',
    created_at: new Date('2026-12-03T01:58:00.000Z'),
    broadcaster_id: 'broadcaster-1',
    payload: {
      message: {
        broadcasterUserId: 'broadcaster-1',
        chatterUserId: 'viewer-1',
        chatterUserLogin: 'viewer',
        chatterUserName: 'Viewer',
        text: 'В Phasmophobia снова было страшно',
        timestamp: '2026-12-03T01:58:00.000Z',
      },
    },
  };
  const runRow = () => ({
    id: extractionRunId,
    status,
    result_counts: resultCounts,
    provider_name: providerName,
    model_name: modelName,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    safe_error_code: safeErrorCode,
    created_at: createdAt,
    started_at: status === 'queued' ? null : createdAt,
    completed_at: status === 'completed' || status === 'failed' || status === 'indeterminate' ? new Date() : null,
    indeterminate_at: indeterminateAt,
    lease_until: status === 'running' ? new Date(Date.now() + 120_000) : null,
  });
  const query = async (sql: string, values?: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normalized.startsWith('select channel.id,')) {
      return {
        rows: [{
          id: '850e8400-e29b-41d4-a716-446655440000',
          broadcaster_id: 'broadcaster-1',
          login: 'streamer',
          display_name: 'Streamer',
          ai_config: { enabled: true },
        }],
        rowCount: 1,
      };
    }
    if (normalized.startsWith("update memory_extraction_runs set status = 'indeterminate'")) {
      if (status === 'running') {
        status = 'indeterminate';
        indeterminateAt = new Date();
      }
      return { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('select event.id,')) {
      sourceEventReads++;
      return sourceEventsAvailable ? { rows: [sourceRow], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('insert into memory_extraction_runs')) {
      if (runExists) return { rows: [], rowCount: 0 };
      runExists = true;
      requestHash = String(values?.[3] ?? '');
      return { rows: [{ id: extractionRunId, request_hash: requestHash, status, lease_until: null }], rowCount: 1 };
    }
    if (normalized.startsWith('select id, request_hash, status, lease_until from memory_extraction_runs')) {
      return runExists ? { rows: [{ id: extractionRunId, request_hash: requestHash, status, lease_until: null }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('select id, status, result_counts,')) {
      return runExists ? { rows: [runRow()], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('update memory_extraction_runs set request_hash')) {
      requestHash = String(values?.[2] ?? requestHash);
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("update memory_extraction_runs set status = 'running'")) {
      if (status !== 'queued') return { rows: [], rowCount: 0 };
      status = 'running';
      return { rows: [{ id: extractionRunId }], rowCount: 1 };
    }
    if (normalized.startsWith('update memory_extraction_runs set status = $3')) {
      status = String(values?.[2]) as typeof status;
      safeErrorCode = String(values?.[3] ?? '');
      indeterminateAt = status === 'indeterminate' ? new Date() : null;
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith('insert into durable_memories')) {
      savedMemories++;
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("update memory_extraction_runs set status = 'completed'")) {
      status = 'completed';
      resultCounts = JSON.parse(String(values?.[2])) as Record<string, number>;
      providerName = String(values?.[4] ?? '');
      modelName = String(values?.[5] ?? '');
      inputTokens = values?.[6] == null ? null : Number(values[6]);
      outputTokens = values?.[7] == null ? null : Number(values[7]);
      safeErrorCode = null;
      claimToken = null;
      return { rows: [], rowCount: 1 };
    }
    if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
      return { rows: [], rowCount: 0 };
    }
    throw new Error('Unexpected extraction test query: ' + normalized.slice(0, 180));
  };
  const pool = {
    query: (sql: string, values?: unknown[]) => query(sql, values),
    connect: async () => ({
      query: (sql: string, values?: unknown[]) => query(sql, values),
      release: () => undefined,
    }),
  } as unknown as Pool;
  const generationProviderRepository = {
    loadForOwner: async () => ({
      configuration: { provider: 'openai', model: 'test-model', apiKey: 'test-only' },
    }),
  };
  const output = {
    memories: [{
      memoryType: 'preference',
      subject: 'chat_general',
      subjectUserId: null,
      subjectLogin: null,
      content: 'В недавнем эфире обсуждалась Phasmophobia.',
      summary: 'Обсуждалась Phasmophobia.',
      tags: ['Phasmophobia'],
      strength: 0.75,
      confidence: 0.9,
    }],
    profiles: [],
    jokes: [],
    episodes: [],
  };
  const createService = (generate: () => Promise<{
    provider: 'openai';
    model: string;
    text: string;
    json?: unknown;
    usage: { inputTokens: number; outputTokens: number; totalTokens: number };
    finishReason: string;
  }>) => new DurableMemoryExtractionService({
    pool,
    generationProviderRepository: generationProviderRepository as never,
    applicationEnabled: true,
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
    createGateway: () => ({
      generate: async () => {
        providerCalls++;
        return generate();
      },
    }),
  });
  return {
    pool,
    output,
    createService,
    get savedMemories() { return savedMemories; },
    get providerCalls() { return providerCalls; },
    get sourceEventReads() { return sourceEventReads; },
    setSourceEventsAvailable(value: boolean) { sourceEventsAvailable = value; },
    get status() { return status; },
  };
}

test('explicit extraction persists validated memories transactionally and reuses the idempotent result', async () => {
  const harness = createExtractionHarness();
  const providerResult = {
    provider: 'openai' as const,
    model: 'test-model',
    text: '{"memories":[...]}',
    json: harness.output,
    usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180 },
    finishReason: 'stop',
  };
  const service = harness.createService(async () => providerResult);
  const input = {
    schemaVersion: 1,
    idempotencyKey: 'explicit-memory-window-001',
    sourceEventIds: [sourceA],
  };

  const first = await service.execute('owner-1', input);
  harness.setSourceEventsAvailable(false);
  const second = await service.execute('owner-1', input);

  assert.equal(first.status, 'completed');
  assert.equal(first.resultCounts.memories, 1);
  assert.equal(first.provider, 'openai');
  assert.equal(first.model, 'test-model');
  assert.deepEqual(first.usage, { inputTokens: 120, outputTokens: 60 });
  assert.equal(second.id, first.id);
  assert.equal(second.status, 'completed');
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.sourceEventReads, 1, 'a completed idempotent replay must not reload retained source events');
  assert.equal(harness.savedMemories, 1);
});

test('ambiguous provider timeout becomes indeterminate and is never automatically retried', async () => {
  const harness = createExtractionHarness();
  const service = harness.createService(async () => {
    throw new AIProviderGatewayError('timeout', 'simulated timeout', true);
  });
  const input = {
    schemaVersion: 1,
    idempotencyKey: 'explicit-memory-window-002',
    sourceEventIds: [sourceA],
  };

  const first = await service.execute('owner-1', input);
  harness.setSourceEventsAvailable(false);
  const second = await service.execute('owner-1', input);

  assert.equal(first.status, 'indeterminate');
  assert.equal(first.safeErrorCode, 'timeout');
  assert.equal(second.status, 'indeterminate');
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.sourceEventReads, 1, 'an indeterminate replay must not depend on retained source events');
  assert.equal(harness.savedMemories, 0);
});
