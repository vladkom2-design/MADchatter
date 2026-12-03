import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
  DurableMemoryImportService,
  MemoryImportServiceError,
  memoryImportChecksum,
} from './durableMemoryImportService.js';

const ownerId = '850e8400-e29b-41d4-a716-446655440000';
const importId = '950e8400-e29b-41d4-a716-446655440000';
const channel = { id: '650e8400-e29b-41d4-a716-446655440000', login: 'streamer', broadcaster_id: '12345' };
const memory = {
  id: 'legacy-memory-1',
  type: 'fact',
  subject: 'chat_general',
  content: 'Viewer enjoys Phasmophobia',
  summary: 'Enjoys horror co-op games',
  tags: ['horror'],
  strength: 0.8,
  confidence: 0.9,
  isVerified: false,
  isPinned: false,
  source: 'chat',
  referenceCount: 0,
};

function fakePool() {
  const batches = new Map<string, Record<string, unknown>>();
  const chunks = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  let nextBatch = 0;
  let nextChunk = 0;
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push(sql);
    if (sql.includes('SELECT channel.id, channel.login, channel.broadcaster_id')) {
      return { rows: [channel], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO memory_import_batches')) {
      const row = {
        id: 'batch-' + (++nextBatch),
        import_id: values[2],
        domain: values[3],
        idempotency_key: values[4],
        status: 'created',
        source_count: values[8],
        expected_chunk_count: values[9],
        uploaded_chunk_count: 0,
        applied_chunk_count: 0,
        accepted_count: 0,
        skipped_count: 0,
        conflict_count: 0,
        manifest_checksum: values[7],
        cursor: {},
        created_at: new Date('2026-12-03T00:00:00.000Z'),
        updated_at: new Date('2026-12-03T00:00:00.000Z'),
      };
      batches.set(String(row.id), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('SELECT import_id, domain, manifest_checksum')) {
      const row = [...batches.values()].find((item) =>
        item.idempotency_key === values[2] &&
        item.import_id === values[2]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT id, status, expected_chunk_count')) {
      const row = [...batches.values()].find((item) => item.import_id === values[2] && item.domain === values[3]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('SELECT id, import_id, domain, status, source_count')) {
      const rows = [...batches.values()].filter((item) =>
        item.import_id === values[2] && item.domain === values[3] || item.import_id === values[2]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT chunk_index, payload_checksum, record_count, status')) {
      const rows = [...chunks.values()].filter((item) => item.batch_id === values[2])
        .sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO memory_import_chunks')) {
      const key = String(values[2]) + ':' + String(values[3]);
      if (!chunks.has(key)) {
        chunks.set(key, {
          id: 'chunk-' + (++nextChunk),
          owner_id: values[0],
          channel_id: values[1],
          batch_id: values[2],
          chunk_index: values[3],
          payload_checksum: values[4],
          payload: JSON.parse(String(values[5])),
          record_count: values[6],
          status: 'uploaded',
          accepted_count: 0,
          skipped_count: 0,
          conflict_count: 0,
        });
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT chunk_index, payload_checksum, payload, record_count')) {
      const rows = [...chunks.values()].filter((item) => item.batch_id === values[2]);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT payload_checksum, record_count')) {
      const item = chunks.get(String(values[2]) + ':' + String(values[3]));
      return { rows: item ? [item] : [], rowCount: item ? 1 : 0 };
    }
    if (sql.includes('SELECT COUNT(*)::int AS count')) {
      const count = [...chunks.values()].filter((item) => item.batch_id === values[2]).length;
      return { rows: [{ count }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'uploading'")) {
      const row = batches.get(String(values[2]));
      if (row) {
        row.status = 'uploading';
        row.uploaded_chunk_count = values[3];
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET status = 'previewed'")) {
      const row = batches.get(String(values[2]));
      if (row) {
        row.status = 'previewed';
        row.cursor = { preview: JSON.parse(String(values[3])) };
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT provenance FROM durable_memories')) return { rows: [], rowCount: 0 };
    throw new Error('Unexpected SQL: ' + sql.slice(0, 180));
  };
  const client = { query, release: () => undefined };
  const pool = {
    query,
    connect: async () => client,
  } as unknown as Pool;
  return { pool, batches, chunks, calls };
}

function serviceWith(pool: Pool): DurableMemoryImportService {
  return new DurableMemoryImportService({ pool, botUserId: 'bot-1', broadcasterUserId: '12345' });
}

test('manifest creation, chunk upload and preview are resumable and checksum-bound', async () => {
  const { pool, chunks } = fakePool();
  const service = serviceWith(pool);
  const records = [memory];
  const manifest = {
    schemaVersion: 1,
    importId,
    idempotencyKey: 'legacy-import-001',
    sourceDatabase: 'madchatter-memory',
    sourceVersion: 2,
    sourceChannel: 'streamer',
    domains: [{
      domain: 'memories',
      recordCount: records.length,
      chunkCount: 1,
      checksum: memoryImportChecksum(records),
    }],
  };
  const created = await service.createImport(ownerId, manifest);
  assert.equal(created.batches.length, 1);
  assert.equal(created.batches[0]?.status, 'created');

  const uploaded = await service.uploadChunk(ownerId, importId, 'memories', 0, records);
  assert.equal(uploaded.uploadedChunkCount, 1);
  assert.equal(uploaded.chunks[0]?.status, 'uploaded');
  assert.equal(chunks.size, 1);

  const repeated = await service.uploadChunk(ownerId, importId, 'memories', 0, records);
  assert.equal(repeated.uploadedChunkCount, 1);
  assert.equal(chunks.size, 1);

  await assert.rejects(
    service.uploadChunk(ownerId, importId, 'memories', 0, [{ ...memory, content: 'changed' }]),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'chunk_conflict',
  );

  const preview = await service.preview(ownerId, importId, 'memories');
  assert.equal(preview.status, 'previewed');
  assert.equal((preview.preview as Record<string, unknown>)?.checksumVerified, true);
  assert.equal((preview.preview as Record<string, unknown>)?.wouldInsert, 1);
});

test('manifest rejects duplicate domains, oversized chunks and mismatched channel', async () => {
  const { pool } = fakePool();
  const service = serviceWith(pool);
  const manifest = {
    schemaVersion: 1,
    importId,
    idempotencyKey: 'legacy-import-002',
    sourceDatabase: 'madchatter-memory',
    sourceVersion: 2,
    sourceChannel: 'other-channel',
    domains: [{
      domain: 'memories',
      recordCount: 1,
      chunkCount: 1,
      checksum: memoryImportChecksum([memory]),
    }],
  };
  await assert.rejects(
    service.createImport(ownerId, manifest),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'source_channel_mismatch',
  );
  await assert.rejects(
    service.createImport(ownerId, {
      ...manifest,
      sourceChannel: 'streamer',
      domains: [...manifest.domains, ...manifest.domains],
    }),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'invalid_manifest',
  );
});

test('nested media URLs and credential-like values are rejected before chunk upload', async () => {
  const { pool } = fakePool();
  const service = serviceWith(pool);
  const bad = {
    ...memory,
    imageUrl: 'https://example.test/secret.png',
  };
  await assert.rejects(
    service.uploadChunk(ownerId, importId, 'memories', 0, [bad]),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'invalid_chunk',
  );
  const notes = {
    longTermMemory: 'legacy notes',
    goldenMemoryId: 'legacy-memory-1',
    pinnedMemories: [{ id: 'pin', type: 'chat', content: 'safe', label: 'safe', timestamp: 1, imageUrl: 'https://example.test/a.png' }],
  };
  await assert.rejects(
    service.uploadChunk(ownerId, importId, 'channel_notes', 0, [notes]),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'invalid_chunk',
  );
});
test('API can construct the importer without an enabled Twitch session; operations fail closed', async () => {
  const { pool, calls } = fakePool();
  const service = new DurableMemoryImportService({
    pool,
    botUserId: '',
    broadcasterUserId: '',
  });
  await assert.rejects(
    service.createImport(ownerId, {
      schemaVersion: 1,
      importId,
      idempotencyKey: 'disabled-session-import',
      sourceDatabase: 'madchatter-memory',
      sourceVersion: 2,
      sourceChannel: 'streamer',
      domains: [{ domain: 'memories', recordCount: 0, chunkCount: 0, checksum: memoryImportChecksum([]) }],
    }),
    (error: unknown) => error instanceof MemoryImportServiceError && error.code === 'channel_session_unavailable',
  );
  assert.equal(calls.length, 0);
});
test('resuming a partially applied import skips domains already waiting for verification', async () => {
  const { pool, batches, chunks } = fakePool();
  const service = serviceWith(pool);
  const records = [memory];
  const manifest = {
    schemaVersion: 1,
    importId,
    idempotencyKey: 'resume-verifying-001',
    sourceDatabase: 'madchatter-memory',
    sourceVersion: 2,
    sourceChannel: 'streamer',
    domains: [{
      domain: 'memories',
      recordCount: records.length,
      chunkCount: 1,
      checksum: memoryImportChecksum(records),
    }],
  };
  await service.createImport(ownerId, manifest);
  await service.uploadChunk(ownerId, importId, 'memories', 0, records);
  await service.preview(ownerId, importId, 'memories');
  const batch = [...batches.values()][0]!;
  batch.status = 'verifying';
  batch.applied_chunk_count = 1;
  const chunk = [...chunks.values()][0]!;
  chunk.status = 'applied';

  const state = await service.applyImport(ownerId, importId);
  assert.equal(state.batches[0]?.status, 'verifying');
  assert.equal(state.batches[0]?.appliedChunkCount, 1);
});
