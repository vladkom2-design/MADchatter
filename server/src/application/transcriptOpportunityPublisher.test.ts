import assert from 'node:assert/strict';
import test from 'node:test';

import type { Pool } from 'pg';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { MediaTranscriptSegment } from '../media/mediaWorkerClient.js';
import { TranscriptOpportunityPublisher } from './transcriptOpportunityPublisher.js';

const session: RuntimeSessionIdentity = {
  id: '00000000-0000-4000-8000-000000000001',
  channelId: '00000000-0000-4000-8000-000000000002',
  twitchAccountId: '00000000-0000-4000-8000-000000000003',
  broadcasterUserId: 'broadcaster-1',
  generation: 7,
  leaseOwner: 'runtime-owner-1',
  leaseUntil: new Date('2026-12-19T10:00:00.000Z'),
  desiredState: 'running',
};

function segment(nowMs: number, patch: Partial<MediaTranscriptSegment> = {}): MediaTranscriptSegment {
  return {
    id: 'tr_segment_1',
    text: 'Стример комментирует текущий игровой момент.',
    startedAt: new Date(nowMs - 8_000).toISOString(),
    endedAt: new Date(nowMs - 3_000).toISOString(),
    latencyMs: 120,
    ...patch,
  };
}

function fakePool(
  onQuery: (sql: string, values: unknown[]) => { rows: Array<{ scope_count: number; inserted_count: number }> },
): Pick<Pool, 'query'> {
  return {
    query: async (sql: string, values: unknown[]) => onQuery(sql, values),
  } as unknown as Pick<Pool, 'query'>;
}

test('publisher creates a durable, fenced transcript opportunity with a deterministic id', async () => {
  const nowMs = Date.parse('2026-12-19T10:00:00.000Z');
  const inserted = new Set<string>();
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const pool = fakePool((sql, values) => {
    calls.push({ sql, values });
    const records = JSON.parse(String(values[5])) as Array<{ id: string; segment_id: string; segment_text: string }>;
    let count = 0;
    for (const record of records) {
      if (!inserted.has(record.id)) {
        inserted.add(record.id);
        count += 1;
      }
    }
    return { rows: [{ scope_count: 1, inserted_count: count }] };
  });
  const publisher = new TranscriptOpportunityPublisher(pool, session, { now: () => nowMs });

  const result = await publisher.pollOnce('stream-123', async () => [segment(nowMs)]);

  assert.deepEqual(result, {
    scopeMatched: true,
    observed: 1,
    published: 1,
    duplicates: 0,
    stale: 0,
    invalid: 0,
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /twitch.stream.transcript.finalized/);
  assert.match(calls[0]!.sql, /session.lease_owner = \$3/);
  assert.match(calls[0]!.sql, /snapshot.stream_id = \$5/);
  assert.match(calls[0]!.sql, /ON CONFLICT \(id\) DO NOTHING/);
  assert.equal(calls[0]!.values[0], session.id);
  assert.equal(calls[0]!.values[1], session.generation);
  assert.equal(calls[0]!.values[2], session.leaseOwner);
  assert.equal(calls[0]!.values[3], session.broadcasterUserId);
  const records = JSON.parse(String(calls[0]!.values[5])) as Array<{ id: string; segment_text: string }>;
  assert.match(records[0]!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(records[0]!.segment_text, 'Стример комментирует текущий игровой момент.');
});

test('polling the same transcript segment again is idempotent and does not create another opportunity', async () => {
  const nowMs = Date.parse('2026-12-19T10:00:00.000Z');
  const inserted = new Set<string>();
  const pool = fakePool((_sql, values) => {
    const records = JSON.parse(String(values[5])) as Array<{ id: string }>;
    let count = 0;
    for (const record of records) {
      if (!inserted.has(record.id)) {
        inserted.add(record.id);
        count += 1;
      }
    }
    return { rows: [{ scope_count: 1, inserted_count: count }] };
  });
  const publisher = new TranscriptOpportunityPublisher(pool, session, { now: () => nowMs });
  const read = async () => [segment(nowMs)];

  const first = await publisher.pollOnce('stream-123', read);
  const second = await publisher.pollOnce('stream-123', read);

  assert.equal(first.published, 1);
  assert.equal(second.published, 0);
  assert.equal(second.duplicates, 1);
  assert.equal(publisher.getSnapshot().published, 1);
  assert.equal(publisher.getSnapshot().duplicates, 1);
});

test('stale, oversized, malformed and duplicate segment evidence is discarded before PostgreSQL', async () => {
  const nowMs = Date.parse('2026-12-19T10:00:00.000Z');
  let databaseCalls = 0;
  const pool = fakePool(() => {
    databaseCalls += 1;
    return { rows: [{ scope_count: 1, inserted_count: 0 }] };
  });
  const publisher = new TranscriptOpportunityPublisher(pool, session, { now: () => nowMs });
  const valid = segment(nowMs);
  const segments = [
    valid,
    valid,
    segment(nowMs, { id: 'tr_stale', endedAt: new Date(nowMs - 120_000).toISOString() }),
    segment(nowMs, { id: 'tr_long', startedAt: new Date(nowMs - 90_000).toISOString() }),
    segment(nowMs, { id: 'tr_empty', text: '   ' }),
    segment(nowMs, { id: 'tr_future', endedAt: new Date(nowMs + 30_000).toISOString() }),
  ];

  const result = await publisher.pollOnce('stream-123', async () => segments);

  assert.equal(databaseCalls, 1);
  assert.equal(result.observed, 6);
  assert.equal(result.stale, 2);
  assert.equal(result.invalid, 3);
  assert.equal(result.duplicates, 0);
  assert.equal(result.published, 0);
});

test('publisher refuses to write when Runtime session or active stream scope is no longer current', async () => {
  const nowMs = Date.parse('2026-12-19T10:00:00.000Z');
  let sql = '';
  const pool = fakePool((query) => {
    sql = query;
    return { rows: [{ scope_count: 0, inserted_count: 0 }] };
  });
  const publisher = new TranscriptOpportunityPublisher(pool, session, { now: () => nowMs });

  const result = await publisher.pollOnce('old-stream', async () => [segment(nowMs)]);

  assert.equal(result.scopeMatched, false);
  assert.equal(result.published, 0);
  assert.equal(result.duplicates, 0);
  assert.equal(publisher.getSnapshot().scopeRejected, 1);
  assert.match(sql, /session.lease_until > NOW()/);
  assert.match(sql, /snapshot.observed_at >= NOW() - INTERVAL '180 seconds'/);
});

test('overlapping timer ticks share one in-flight Media Worker transcript read', async () => {
  const nowMs = Date.parse('2026-12-19T10:00:00.000Z');
  const pool = fakePool(() => ({ rows: [{ scope_count: 1, inserted_count: 1 }] }));
  const publisher = new TranscriptOpportunityPublisher(pool, session, { now: () => nowMs });
  let readCount = 0;
  let resolveRead: ((segments: MediaTranscriptSegment[]) => void) | null = null;
  const read = () => {
    readCount += 1;
    return new Promise<MediaTranscriptSegment[]>((resolve) => { resolveRead = resolve; });
  };

  const first = publisher.pollOnce('stream-123', read);
  const second = publisher.pollOnce('stream-123', read);
  assert.equal(readCount, 1);
  resolveRead?.([segment(nowMs)]);
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.published, 1);
  assert.deepEqual(secondResult, firstResult);
  assert.equal(publisher.getSnapshot().polls, 1);
});
