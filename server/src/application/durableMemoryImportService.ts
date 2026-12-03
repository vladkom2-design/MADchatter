import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type MemoryImportDomain =
  | 'memories' | 'profiles' | 'jokes' | 'personality' | 'episodes' | 'channel_notes' | 'links';
export type MemoryImportSourceDatabase =
  | 'madchatter-memory' | 'madchatter-channels' | 'madchatter-unified-export';

export interface MemoryImportManifestDomain {
  domain: MemoryImportDomain;
  recordCount: number;
  chunkCount: number;
  checksum: string;
}

export interface MemoryImportManifest {
  schemaVersion: 1;
  importId: string;
  idempotencyKey: string;
  sourceDatabase: MemoryImportSourceDatabase;
  sourceVersion: number;
  sourceChannel: string;
  domains: MemoryImportManifestDomain[];
}

export interface MemoryImportBatchReadModel {
  id: string;
  importId: string;
  domain: MemoryImportDomain;
  status: string;
  sourceCount: number;
  expectedChunkCount: number;
  uploadedChunkCount: number;
  appliedChunkCount: number;
  acceptedCount: number;
  skippedCount: number;
  conflictCount: number;
  manifestChecksum: string;
  createdAt: string;
  updatedAt: string;
  preview: Record<string, unknown> | null;
  chunks: Array<{
    index: number;
    checksum: string;
    recordCount: number;
    status: string;
    acceptedCount: number;
    skippedCount: number;
    conflictCount: number;
  }>;
}

export interface MemoryImportReadModel {
  schemaVersion: 1;
  importId: string;
  channel: string;
  batches: MemoryImportBatchReadModel[];
}

export interface MemoryImportOptions {
  pool: Pool;
  botUserId: string;
  broadcasterUserId: string;
  maxChunkRecords?: number;
  maxChunkBytes?: number;
  maxImportRecords?: number;
}

export type MemoryImportErrorCode =
  | 'invalid_manifest' | 'channel_session_unavailable' | 'source_channel_mismatch'
  | 'import_idempotency_conflict' | 'import_not_found' | 'domain_not_found'
  | 'invalid_chunk' | 'chunk_conflict' | 'chunk_upload_closed'
  | 'chunk_incomplete' | 'manifest_checksum_mismatch' | 'invalid_source_record'
  | 'duplicate_source_record' | 'database_unavailable';

export class MemoryImportServiceError extends Error {
  override readonly name = 'MemoryImportServiceError';
  constructor(readonly code: MemoryImportErrorCode) { super(code); }
}

interface ChannelRow {
  id: string;
  login: string;
  broadcaster_id: string;
}

interface BatchRow {
  id: string;
  import_id: string;
  domain: MemoryImportDomain;
  status: string;
  source_count: number;
  expected_chunk_count: number;
  uploaded_chunk_count: number;
  applied_chunk_count: number;
  accepted_count: number;
  skipped_count: number;
  conflict_count: number;
  manifest_checksum: string;
  created_at: Date | string;
  updated_at: Date | string;
  cursor: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
const DOMAINS: readonly MemoryImportDomain[] = [
  'memories', 'profiles', 'jokes', 'personality', 'episodes', 'channel_notes', 'links',
];
const SOURCE_DATABASES: readonly MemoryImportSourceDatabase[] = [
  'madchatter-memory', 'madchatter-channels', 'madchatter-unified-export',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) result[key] = canonicalValue(value[key]);
  return result;
}

export function canonicalMemoryImportJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function memoryImportChecksum(value: unknown): string {
  return createHash('sha256').update(canonicalMemoryImportJson(value)).digest('hex');
}

function boundedText(value: unknown, maximum: number, required = false): string | null {
  if (typeof value !== 'string') return required ? null : '';
  const text = value.trim();
  return (required && !text) || text.length > maximum ? null : text;
}

function containsForbiddenImportKey(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (Array.isArray(value)) return value.some((item) => containsForbiddenImportKey(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) =>
    /token|secret|api.?key|authorization|transcript|screenshot|imageurl|access.?token|refresh.?token/i.test(key) ||
    containsForbiddenImportKey(child, depth + 1));
}

function safeJsonSize(value: unknown): number {
  try { return Buffer.byteLength(canonicalMemoryImportJson(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
}

function parseManifest(value: unknown, maxRecords: number): MemoryImportManifest | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || !UUID_PATTERN.test(String(value.importId ?? '')) ||
      typeof value.idempotencyKey !== 'string' || !IDEMPOTENCY_PATTERN.test(value.idempotencyKey) ||
      !SOURCE_DATABASES.includes(value.sourceDatabase as MemoryImportSourceDatabase) ||
      !Number.isSafeInteger(value.sourceVersion) || Number(value.sourceVersion) < 1 ||
      Number(value.sourceVersion) > 10 || !boundedText(value.sourceChannel, 100, true) ||
      !Array.isArray(value.domains) || value.domains.length < 1 || value.domains.length > DOMAINS.length) return null;
  const seen = new Set<MemoryImportDomain>();
  let totalRecords = 0;
  const domains: MemoryImportManifestDomain[] = [];
  for (const raw of value.domains) {
    if (!isRecord(raw) || !DOMAINS.includes(raw.domain as MemoryImportDomain) ||
        seen.has(raw.domain as MemoryImportDomain) ||
        !Number.isSafeInteger(raw.recordCount) || Number(raw.recordCount) < 0 ||
        Number(raw.recordCount) > maxRecords ||
        !Number.isSafeInteger(raw.chunkCount) || Number(raw.chunkCount) < 0 ||
        Number(raw.chunkCount) > 10_000 ||
        typeof raw.checksum !== 'string' || !CHECKSUM_PATTERN.test(raw.checksum)) return null;
    const recordCount = Number(raw.recordCount);
    const chunkCount = Number(raw.chunkCount);
    if (chunkCount !== Math.ceil(recordCount / 100)) return null;
    seen.add(raw.domain as MemoryImportDomain);
    totalRecords += recordCount;
    domains.push({
      domain: raw.domain as MemoryImportDomain,
      recordCount,
      chunkCount,
      checksum: raw.checksum,
    });
  }
  if (totalRecords > maxRecords) return null;
  return {
    schemaVersion: 1,
    importId: String(value.importId).toLowerCase(),
    idempotencyKey: value.idempotencyKey,
    sourceDatabase: value.sourceDatabase as MemoryImportSourceDatabase,
    sourceVersion: Number(value.sourceVersion),
    sourceChannel: String(value.sourceChannel).trim().toLowerCase(),
    domains,
  };
}

function recordSourceId(domain: MemoryImportDomain, record: unknown): string | null {
  if (!isRecord(record)) return null;
  if (domain === 'personality') return 'personality';
  if (domain === 'channel_notes') return 'channel_notes';
  if (domain === 'profiles') return boundedText(record.username, 100, true)?.toLowerCase() ?? null;
  return boundedText(record.id, 200, true);
}

function validateImportRecord(domain: MemoryImportDomain, value: unknown): boolean {
  if (!isRecord(value) || safeJsonSize(value) > 32_000) return false;
  const keys = Object.keys(value);
  // Never import credentials, raw media, screenshot URLs, or raw transcript fields.
  if (keys.some((key) => /token|secret|api.?key|authorization|transcript|screenshot|imageurl|access.?token|refresh.?token/i.test(key))) return false;
  const text = (key: string, max: number, required = false) => boundedText(value[key], max, required) !== null;
  const list = (key: string, maxItems: number, maxText: number) => {
    const item = value[key];
    return item === undefined || (Array.isArray(item) && item.length <= maxItems &&
      item.every((entry) => typeof entry === 'string' && entry.trim().length <= maxText));
  };
  if (domain === 'memories') {
    return text('id', 200, true) && text('content', 4_000, true) &&
      text('type', 40, true) && text('subject', 40, true) &&
      typeof value.confidence === 'number' && Number.isFinite(value.confidence) && value.confidence >= 0 && value.confidence <= 1 &&
      typeof value.strength === 'number' && Number.isFinite(value.strength) && value.strength >= 0 && value.strength <= 1 &&
      list('tags', 50, 80);
  }
  if (domain === 'profiles') {
    return text('username', 100, true) &&
      Number.isFinite(Number(value.firstSeenAt ?? 0)) && Number.isFinite(Number(value.lastSeenAt ?? 0)) &&
      list('traits', 30, 80) && list('interests', 30, 100) &&
      list('knownFacts', 30, 500) && list('sharedJokes', 30, 500) &&
      (value.interactionHistory === undefined || (Array.isArray(value.interactionHistory) &&
        value.interactionHistory.length <= 100 && value.interactionHistory.every((entry) =>
          isRecord(entry) && Number.isFinite(Number(entry.timestamp)) &&
          typeof entry.type === 'string' && entry.type.length <= 40 &&
          typeof entry.summary === 'string' && entry.summary.length <= 500)));
  }
  if (domain === 'jokes') {
    return text('id', 200, true) && text('punchline', 1_000, true) &&
      text('context', 2_000) && list('participants', 30, 100) &&
      (value.variations === undefined || (Array.isArray(value.variations) && value.variations.length <= 50 &&
        value.variations.every((entry) => isRecord(entry) && typeof entry.text === 'string' &&
          entry.text.length <= 1_000 && Number.isFinite(Number(entry.timestamp)))));
  }
  if (domain === 'personality') {
    return keys.length <= 30 && safeJsonSize(value) <= 16_000;
  }
  if (domain === 'episodes') {
    return text('id', 200, true) && text('title', 300, true) && text('summary', 4_000, true) &&
      Array.isArray(value.participants) && value.participants.length <= 30 &&
      list('topics', 30, 100) &&
      Number.isFinite(Number(value.startedAt)) && Number.isFinite(Number(value.endedAt));
  }
  if (domain === 'channel_notes') {
    return text('longTermMemory', 20_000) &&
      Array.isArray(value.pinnedMemories) && value.pinnedMemories.length <= 200 &&
      text('goldenMemoryId', 200) && value.pinnedMemories.every((entry) =>
        isRecord(entry) && textValue(entry.id, 200, true) && textValue(entry.content, 4_000, true) &&
        textValue(entry.type, 40, true) && textValue(entry.label, 200));
  }
  if (domain === 'links') {
    return text('id', 200, true) && text('sourceMemoryId', 200, true) &&
      text('targetMemoryId', 200, true) &&
      ['related', 'supports', 'contradicts', 'callback'].includes(String(value.relation));
  }
  return false;
}

function textValue(value: unknown, maximum: number, required = false): boolean {
  return boundedText(value, maximum, required) !== null;
}


function fingerprintImportRow(domain: MemoryImportDomain, row: Record<string, unknown>): string {
  const date = (key: string) => {
    const value = row[key];
    if (value == null) return null;
    const parsed = value instanceof Date ? value : new Date(String(value));
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  };
  const number = (key: string) => row[key] == null ? null : Number(row[key]);
  const array = (key: string) => Array.isArray(row[key]) ? row[key] : [];
  let value: Record<string, unknown>;
  if (domain === 'memories') {
    value = {
      kind: row.kind, memory_type: row.memory_type, subject: row.subject,
      subject_user_id: row.subject_user_id, subject_login: row.subject_login,
      content: row.content, context: row.context, summary: row.summary, tags: array('tags'),
      strength: number('strength'), confidence: number('confidence'),
      is_verified: row.is_verified, is_pinned: row.is_pinned, status: row.status,
      source_type: row.source_type, reference_count: row.reference_count,
      last_referenced_at: date('last_referenced_at'), last_decayed_at: date('last_decayed_at'),
      expires_at: date('expires_at'),
    };
  } else if (domain === 'profiles') {
    value = {
      twitch_user_id: row.twitch_user_id, username: row.username, display_name: row.display_name,
      first_seen_at: date('first_seen_at'), last_seen_at: date('last_seen_at'),
      total_messages: row.total_messages, messages_this_session: row.messages_this_session,
      relationship: row.relationship, traits: array('traits'), interests: array('interests'),
      known_facts: array('known_facts'), shared_jokes: array('shared_jokes'),
      interaction_history: row.interaction_history, notes: row.notes, is_vip: row.is_vip,
      rapport_score: number('rapport_score'), is_blocked: row.is_blocked,
    };
  } else if (domain === 'jokes') {
    value = {
      origin: row.origin, origin_timestamp: date('origin_timestamp'), punchline: row.punchline,
      context: row.context, participants: array('participants'), variations: row.variations,
      strength: number('strength'), usage_count: row.usage_count, status: row.status,
      last_used_at: date('last_used_at'), last_decayed_at: date('last_decayed_at'),
    };
  } else if (domain === 'personality') {
    value = { state: row.state };
  } else if (domain === 'episodes') {
    value = {
      session_key: row.session_key, title: row.title, summary: row.summary, topics: array('topics'),
      participants: row.participants, kind: row.kind, started_at: date('started_at'),
      ended_at: date('ended_at'), significance: number('significance'), confidence: number('confidence'),
      human_evidence: row.human_evidence, streamer_involved: row.streamer_involved,
      agent_role: row.agent_role, evidence_moment_ids: array('evidence_moment_ids'),
      evidence_lines: array('evidence_lines'), related_episode_ids: array('related_episode_ids'),
      event_data: row.event_data, is_pinned: row.is_pinned, retention: row.retention, state: row.state,
    };
  } else if (domain === 'channel_notes') {
    value = {
      long_term_memory: row.long_term_memory, pinned_memories: row.pinned_memories,
      golden_memory_id: row.golden_memory_id,
    };
  } else {
    value = { source_memory_id: row.source_memory_id, target_memory_id: row.target_memory_id, relation: row.relation };
  }
  return memoryImportChecksum(value);
}

function legacyMillisToDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function legacyDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const parsed = typeof value === 'number' ? new Date(value) : new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function legacyNumber(value: unknown, fallback: number, min = 0, max = 1): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function legacyTextArray(value: unknown, maxItems: number, maxText: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string')
    .slice(0, maxItems).map((item) => item.trim().slice(0, maxText)).filter(Boolean);
}

function mapBatch(row: BatchRow, chunks: Array<Record<string, unknown>>): MemoryImportBatchReadModel {
  const cursor = isRecord(row.cursor) ? row.cursor : {};
  const rawPreview = cursor.preview;
  return {
    id: row.id,
    importId: row.import_id,
    domain: row.domain,
    status: row.status,
    sourceCount: row.source_count,
    expectedChunkCount: row.expected_chunk_count,
    uploadedChunkCount: row.uploaded_chunk_count,
    appliedChunkCount: row.applied_chunk_count,
    acceptedCount: row.accepted_count,
    skippedCount: row.skipped_count,
    conflictCount: row.conflict_count,
    manifestChecksum: row.manifest_checksum,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    preview: isRecord(rawPreview) ? rawPreview : null,
    chunks: chunks.map((chunk) => ({
      index: Number(chunk.chunk_index),
      checksum: String(chunk.payload_checksum),
      recordCount: Number(chunk.record_count),
      status: String(chunk.status),
      acceptedCount: Number(chunk.accepted_count),
      skippedCount: Number(chunk.skipped_count),
      conflictCount: Number(chunk.conflict_count),
    })),
  };
}

export class DurableMemoryImportService {
  private readonly maxChunkRecords: number;
  private readonly maxChunkBytes: number;
  private readonly maxImportRecords: number;

  constructor(private readonly options: MemoryImportOptions) {
    this.maxChunkRecords = options.maxChunkRecords ?? 100;
    this.maxChunkBytes = options.maxChunkBytes ?? 256 * 1024;
    this.maxImportRecords = options.maxImportRecords ?? 100_000;
    if (!options.botUserId || !options.broadcasterUserId ||
        !Number.isSafeInteger(this.maxChunkRecords) || this.maxChunkRecords < 1 || this.maxChunkRecords > 100 ||
        !Number.isSafeInteger(this.maxChunkBytes) || this.maxChunkBytes < 1_024 || this.maxChunkBytes > 512 * 1024 ||
        !Number.isSafeInteger(this.maxImportRecords) || this.maxImportRecords < 1 || this.maxImportRecords > 1_000_000) {
      throw new MemoryImportServiceError('invalid_manifest');
    }
  }

  private async resolveChannel(ownerId: string): Promise<ChannelRow> {
    const result = await this.options.pool.query<ChannelRow>(
      `SELECT channel.id, channel.login, channel.broadcaster_id
         FROM channels AS channel
         JOIN channel_sessions AS session ON session.channel_id = channel.id
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
        WHERE owner.id = $1 AND owner.status = 'active'
          AND account.twitch_user_id = $2 AND account.auth_status = 'active'
          AND account.revoked_at IS NULL AND channel.broadcaster_id = $3
        ORDER BY session.created_at DESC
        LIMIT 1`,
      [ownerId, this.options.botUserId, this.options.broadcasterUserId],
    );
    const channel = result.rows[0];
    if (!channel) throw new MemoryImportServiceError('channel_session_unavailable');
    return channel;
  }

  async createImport(ownerId: string, value: unknown): Promise<MemoryImportReadModel> {
    const manifest = parseManifest(value, this.maxImportRecords);
    if (!manifest) throw new MemoryImportServiceError('invalid_manifest');
    const channel = await this.resolveChannel(ownerId);
    if (channel.login.toLowerCase() !== manifest.sourceChannel) {
      throw new MemoryImportServiceError('source_channel_mismatch');
    }
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      for (const domain of manifest.domains) {
        const idempotencyKey = manifest.idempotencyKey + ':' + domain.domain;
        const inserted = await client.query(
          `INSERT INTO memory_import_batches (
             owner_id, channel_id, import_id, domain, idempotency_key,
             source_database, source_version, manifest_checksum, status,
             source_count, expected_chunk_count
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'created', $9, $10)
           ON CONFLICT (owner_id, channel_id, idempotency_key) DO NOTHING
           RETURNING id, import_id, domain, manifest_checksum, source_count, expected_chunk_count`,
          [ownerId, channel.id, manifest.importId, domain.domain, idempotencyKey,
            manifest.sourceDatabase, manifest.sourceVersion, domain.checksum,
            domain.recordCount, domain.chunkCount],
        );
        if (inserted.rowCount !== 1) {
          const existing = await client.query(
            `SELECT import_id, domain, manifest_checksum, source_count, expected_chunk_count
               FROM memory_import_batches
              WHERE owner_id = $1 AND channel_id = $2 AND idempotency_key = $3
              LIMIT 1`,
            [ownerId, channel.id, idempotencyKey],
          );
          const row = existing.rows[0];
          if (!row || row.import_id !== manifest.importId || row.domain !== domain.domain ||
              row.manifest_checksum !== domain.checksum ||
              Number(row.source_count) !== domain.recordCount ||
              Number(row.expected_chunk_count) !== domain.chunkCount) {
            throw new MemoryImportServiceError('import_idempotency_conflict');
          }
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof MemoryImportServiceError) throw error;
      throw new MemoryImportServiceError('database_unavailable');
    } finally {
      client.release();
    }
    return this.readImport(ownerId, manifest.importId);
  }

  async uploadChunk(ownerId: string, importId: string, domainValue: string, chunkIndex: number, recordsValue: unknown): Promise<MemoryImportBatchReadModel> {
    if (!UUID_PATTERN.test(importId) || !DOMAINS.includes(domainValue as MemoryImportDomain) ||
        !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 9_999 ||
        !Array.isArray(recordsValue) || recordsValue.length < 1 ||
        recordsValue.length > this.maxChunkRecords || recordsValue.some((record) => !validateImportRecord(domainValue as MemoryImportDomain, record)) ||
        safeJsonSize(recordsValue) > this.maxChunkBytes) {
      throw new MemoryImportServiceError('invalid_chunk');
    }
    const channel = await this.resolveChannel(ownerId);
    const records = recordsValue;
    const checksum = memoryImportChecksum(records);
    const client = await this.options.pool.connect();
    let batchId = '';
    try {
      await client.query('BEGIN');
      const batchResult = await client.query(
        `SELECT id, status, expected_chunk_count
           FROM memory_import_batches
          WHERE owner_id = $1 AND channel_id = $2 AND import_id = $3 AND domain = $4
          LIMIT 1 FOR UPDATE`,
        [ownerId, channel.id, importId.toLowerCase(), domainValue],
      );
      const batch = batchResult.rows[0];
      if (!batch) throw new MemoryImportServiceError('domain_not_found');
      batchId = String(batch.id);
      if (!['created', 'uploading', 'paused'].includes(String(batch.status))) {
        throw new MemoryImportServiceError('chunk_upload_closed');
      }
      if (chunkIndex >= Number(batch.expected_chunk_count)) throw new MemoryImportServiceError('invalid_chunk');
      await client.query(
        `INSERT INTO memory_import_chunks (
           owner_id, channel_id, batch_id, chunk_index, payload_checksum, payload, record_count, status
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'uploaded')
         ON CONFLICT (batch_id, chunk_index) DO NOTHING`,
        [ownerId, channel.id, batchId, chunkIndex, checksum, JSON.stringify(records), records.length],
      );
      const existing = await client.query(
        `SELECT payload_checksum, record_count
           FROM memory_import_chunks
          WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3 AND chunk_index = $4
          LIMIT 1`,
        [ownerId, channel.id, batchId, chunkIndex],
      );
      if (!existing.rows[0] || existing.rows[0].payload_checksum !== checksum ||
          Number(existing.rows[0].record_count) !== records.length) {
        throw new MemoryImportServiceError('chunk_conflict');
      }
      const count = await client.query(
        `SELECT COUNT(*)::int AS count
           FROM memory_import_chunks
          WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3`,
        [ownerId, channel.id, batchId],
      );
      await client.query(
        `UPDATE memory_import_batches
            SET status = 'uploading', uploaded_chunk_count = $4, updated_at = NOW()
          WHERE owner_id = $1 AND channel_id = $2 AND id = $3`,
        [ownerId, channel.id, batchId, Number(count.rows[0]?.count ?? 0)],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof MemoryImportServiceError) throw error;
      throw new MemoryImportServiceError('database_unavailable');
    } finally {
      client.release();
    }
    return this.readBatch(ownerId, importId, domainValue as MemoryImportDomain);
  }

  async readImport(ownerId: string, importId: string): Promise<MemoryImportReadModel> {
    if (!UUID_PATTERN.test(importId)) throw new MemoryImportServiceError('invalid_manifest');
    const channel = await this.resolveChannel(ownerId);
    const result = await this.options.pool.query<BatchRow>(
      `SELECT id, import_id, domain, status, source_count, expected_chunk_count,
              uploaded_chunk_count, applied_chunk_count, accepted_count, skipped_count,
              conflict_count, manifest_checksum, created_at, updated_at, cursor
         FROM memory_import_batches
        WHERE owner_id = $1 AND channel_id = $2 AND import_id = $3
        ORDER BY domain ASC`,
      [ownerId, channel.id, importId.toLowerCase()],
    );
    if (!result.rows.length) throw new MemoryImportServiceError('import_not_found');
    const batches: MemoryImportBatchReadModel[] = [];
    for (const row of result.rows) {
      const chunkResult = await this.options.pool.query(
        `SELECT chunk_index, payload_checksum, record_count, status,
                accepted_count, skipped_count, conflict_count
           FROM memory_import_chunks
          WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3
          ORDER BY chunk_index ASC`,
        [ownerId, channel.id, row.id],
      );
      batches.push(mapBatch(row, chunkResult.rows as Array<Record<string, unknown>>));
    }
    return {
      schemaVersion: 1,
      importId: importId.toLowerCase(),
      channel: channel.login,
      batches,
    };
  }

  async readBatch(ownerId: string, importId: string, domain: MemoryImportDomain): Promise<MemoryImportBatchReadModel> {
    const result = await this.readImport(ownerId, importId);
    const batch = result.batches.find((item) => item.domain === domain);
    if (!batch) throw new MemoryImportServiceError('domain_not_found');
    return batch;
  }

  async preview(ownerId: string, importId: string, domainValue: string): Promise<MemoryImportBatchReadModel> {
    if (!UUID_PATTERN.test(importId) || !DOMAINS.includes(domainValue as MemoryImportDomain)) {
      throw new MemoryImportServiceError('invalid_manifest');
    }
    const domain = domainValue as MemoryImportDomain;
    const channel = await this.resolveChannel(ownerId);
    const batchResult = await this.options.pool.query<BatchRow>(
      `SELECT id, import_id, domain, status, source_count, expected_chunk_count,
              uploaded_chunk_count, applied_chunk_count, accepted_count, skipped_count,
              conflict_count, manifest_checksum, created_at, updated_at, cursor
         FROM memory_import_batches
        WHERE owner_id = $1 AND channel_id = $2 AND import_id = $3 AND domain = $4
        LIMIT 1`,
      [ownerId, channel.id, importId.toLowerCase(), domain],
    );
    const batch = batchResult.rows[0];
    if (!batch) throw new MemoryImportServiceError('domain_not_found');
    if (!['created', 'uploading', 'uploaded', 'previewed', 'paused'].includes(batch.status)) {
      throw new MemoryImportServiceError('chunk_upload_closed');
    }
    const chunks = await this.options.pool.query(
      `SELECT chunk_index, payload_checksum, payload, record_count
         FROM memory_import_chunks
        WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3
        ORDER BY chunk_index ASC`,
      [ownerId, channel.id, batch.id],
    );
    if (chunks.rows.length !== batch.expected_chunk_count ||
        chunks.rows.some((chunk, index) => Number(chunk.chunk_index) !== index) ||
        chunks.rows.reduce((total, chunk) => total + Number(chunk.record_count), 0) !== batch.source_count) {
      throw new MemoryImportServiceError('chunk_incomplete');
    }
    const allRecords = chunks.rows.flatMap((chunk) => {
      const payload = Array.isArray(chunk.payload) ? chunk.payload : [];
      if (memoryImportChecksum(payload) !== chunk.payload_checksum) return [];
      return payload;
    });
    if (allRecords.length !== batch.source_count || memoryImportChecksum(allRecords) !== batch.manifest_checksum) {
      throw new MemoryImportServiceError('manifest_checksum_mismatch');
    }
    const sourceIds = allRecords.map((record) => recordSourceId(domain, record));
    if (sourceIds.some((id) => !id)) throw new MemoryImportServiceError('invalid_source_record');
    if (new Set(sourceIds).size !== sourceIds.length) throw new MemoryImportServiceError('duplicate_source_record');
    let noOpCount = 0;
    let conflictCount = 0;
    let insertCount = 0;
    const conflictIds: string[] = [];
    for (let index = 0; index < (sourceIds as string[]).length; index++) {
      const id = (sourceIds as string[])[index]!;
      const exists = await this.findExisting(ownerId, channel.id, domain, id, allRecords[index]!);
      if (exists === 'same') noOpCount++;
      else if (exists === 'conflict') {
        conflictCount++;
        if (conflictIds.length < 50) conflictIds.push(id);
      } else insertCount++;
    }
    const preview = {
      domain,
      sourceCount: allRecords.length,
      checksumVerified: true,
      wouldInsert: insertCount,
      wouldSkip: noOpCount,
      conflicts: conflictCount,
      conflictSourceIds: conflictIds,
      previewedAt: new Date().toISOString(),
      sourceRecordIds: (sourceIds as string[]).slice(0, 100),
    };
    await this.options.pool.query(
      `UPDATE memory_import_batches
          SET status = 'previewed', cursor = cursor || jsonb_build_object('preview', $4::jsonb),
              updated_at = NOW()
        WHERE owner_id = $1 AND channel_id = $2 AND id = $3`,
      [ownerId, channel.id, batch.id, JSON.stringify(preview)],
    );
    return this.readBatch(ownerId, importId, domain);
  }


  async applyImport(ownerId: string, importId: string): Promise<MemoryImportReadModel> {
    if (!UUID_PATTERN.test(importId)) throw new MemoryImportServiceError('invalid_manifest');
    const current = await this.readImport(ownerId, importId);
    const order: MemoryImportDomain[] = ['channel_notes', 'memories', 'profiles', 'personality', 'jokes', 'episodes', 'links'];
    for (const domain of order) {
      const batch = current.batches.find((item) => item.domain === domain);
      if (!batch || batch.status === 'completed' || batch.status === 'rolled_back') continue;
      if (batch.status !== 'previewed' && batch.status !== 'applying' && batch.status !== 'paused') {
        throw new MemoryImportServiceError('chunk_upload_closed');
      }
      for (const chunk of batch.chunks) {
        if (chunk.status !== 'applied') await this.applyChunk(ownerId, batch.id, domain, chunk.index);
      }
      const channel = await this.resolveChannel(ownerId);
      await this.options.pool.query(
        'UPDATE memory_import_batches SET status = $4, updated_at = NOW() ' +
        'WHERE owner_id = $1 AND channel_id = $2 AND id = $3 AND applied_chunk_count = expected_chunk_count',
        [ownerId, channel.id, batch.id, 'verifying'],
      );
    }
    return this.readImport(ownerId, importId);
  }

  private async applyChunk(
    ownerId: string, batchId: string, domain: MemoryImportDomain, chunkIndex: number,
  ): Promise<void> {
    const channel = await this.resolveChannel(ownerId);
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))",
        [ownerId, channel.id],
      );
      const batchResult = await client.query(
        'SELECT id, status FROM memory_import_batches ' +
        'WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND domain = $4 LIMIT 1 FOR UPDATE',
        [batchId, ownerId, channel.id, domain],
      );
      const batch = batchResult.rows[0];
      if (!batch) throw new MemoryImportServiceError('domain_not_found');
      if (!['previewed', 'applying', 'paused'].includes(String(batch.status))) {
        throw new MemoryImportServiceError('chunk_upload_closed');
      }
      const chunkResult = await client.query(
        'SELECT id, payload, payload_checksum, record_count, status FROM memory_import_chunks ' +
        'WHERE batch_id = $1 AND owner_id = $2 AND channel_id = $3 AND chunk_index = $4 LIMIT 1 FOR UPDATE',
        [batchId, ownerId, channel.id, chunkIndex],
      );
      const chunk = chunkResult.rows[0];
      if (!chunk) throw new MemoryImportServiceError('chunk_incomplete');
      if (chunk.status === 'applied') {
        await client.query('COMMIT');
        return;
      }
      const records = Array.isArray(chunk.payload) ? chunk.payload : [];
      if (records.length !== Number(chunk.record_count) || memoryImportChecksum(records) !== chunk.payload_checksum) {
        throw new MemoryImportServiceError('manifest_checksum_mismatch');
      }
      let acceptedCount = 0;
      let skippedCount = 0;
      let conflictCount = 0;
      for (const record of records) {
        const sourceId = recordSourceId(domain, record);
        if (!sourceId || !validateImportRecord(domain, record)) {
          throw new MemoryImportServiceError('invalid_source_record');
        }
        const prior = await client.query(
          'SELECT action FROM memory_import_operations ' +
          'WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3 AND domain = $4 AND source_record_id = $5 LIMIT 1',
          [ownerId, channel.id, batchId, domain, sourceId],
        );
        if (prior.rows[0]) {
          const action = String(prior.rows[0].action);
          if (action === 'inserted') acceptedCount++;
          else if (action === 'skipped') skippedCount++;
          else conflictCount++;
          continue;
        }
        const existing = await this.findExisting(ownerId, channel.id, domain, sourceId, record, client);
        if (existing === 'same') {
          await this.insertOperation(client, ownerId, channel.id, batchId, String(chunk.id), domain, sourceId, null, 'skipped', null);
          skippedCount++;
          continue;
        }
        if (existing === 'conflict') {
          await this.insertOperation(client, ownerId, channel.id, batchId, String(chunk.id), domain, sourceId, null, 'conflict', null);
          conflictCount++;
          continue;
        }
        try {
          const inserted = await this.insertImportedRecord(client, ownerId, channel.id, batchId, domain, sourceId, record);
          if (!inserted) {
            await this.insertOperation(client, ownerId, channel.id, batchId, String(chunk.id), domain, sourceId, null, 'conflict', null);
            conflictCount++;
            continue;
          }
          await this.insertOperation(client, ownerId, channel.id, batchId, String(chunk.id), domain, sourceId, inserted.targetId, 'inserted', inserted.fingerprint);
          acceptedCount++;
        } catch (error) {
          if (isRecord(error) && error.code === '23505') {
            await this.insertOperation(client, ownerId, channel.id, batchId, String(chunk.id), domain, sourceId, null, 'conflict', null);
            conflictCount++;
          } else throw error;
        }
      }
      await client.query(
        'UPDATE memory_import_chunks SET status = $4, accepted_count = $5, skipped_count = $6, ' +
        'conflict_count = $7, applied_at = NOW(), updated_at = NOW() ' +
        'WHERE id = $1 AND owner_id = $2 AND channel_id = $3',
        [chunk.id, ownerId, channel.id, 'applied', acceptedCount, skippedCount, conflictCount],
      );
      await client.query(
        'UPDATE memory_import_batches SET status = $4, ' +
        'accepted_count = (SELECT COALESCE(SUM(accepted_count), 0) FROM memory_import_chunks WHERE batch_id = $3), ' +
        'skipped_count = (SELECT COALESCE(SUM(skipped_count), 0) FROM memory_import_chunks WHERE batch_id = $3), ' +
        'conflict_count = (SELECT COALESCE(SUM(conflict_count), 0) FROM memory_import_chunks WHERE batch_id = $3), ' +
        'applied_chunk_count = (SELECT COUNT(*) FROM memory_import_chunks WHERE batch_id = $3 AND status = $5), updated_at = NOW() ' +
        'WHERE id = $3 AND owner_id = $1 AND channel_id = $2',
        [ownerId, channel.id, batchId, 'applying', 'applied'],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof MemoryImportServiceError) throw error;
      throw new MemoryImportServiceError('database_unavailable');
    } finally {
      client.release();
    }
  }

  private async insertOperation(
    client: PoolClient, ownerId: string, channelId: string, batchId: string,
    chunkId: string, domain: MemoryImportDomain, sourceId: string, targetId: string | null,
    action: 'inserted' | 'skipped' | 'conflict', fingerprint: string | null,
  ): Promise<void> {
    await client.query(
      "INSERT INTO memory_import_operations " +
      "(owner_id, channel_id, batch_id, chunk_id, domain, source_record_id, target_record_id, action, " +
      "resulting_hash, applied_at, rollback_state) " +
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, " +
      "CASE WHEN $8 = 'inserted' THEN NOW() ELSE NULL END, " +
      "CASE WHEN $8 = 'inserted' THEN 'pending' ELSE 'not_required' END)",
      [ownerId, channelId, batchId, chunkId, domain, sourceId, targetId, action, fingerprint],
    );
  }

  private async insertImportedRecord(
    client: PoolClient, ownerId: string, channelId: string, batchId: string,
    domain: MemoryImportDomain, sourceId: string, raw: unknown,
  ): Promise<{ targetId: string; fingerprint: string } | null> {
    if (!isRecord(raw)) return null;
    const sourceHash = memoryImportChecksum(raw);
    const provenance = JSON.stringify({
      source: 'indexeddb_import', sourceHash, importedFromId: sourceId, importBatchId: batchId,
    });
    let row: Record<string, unknown> | undefined;
    if (domain === 'memories') {
      const notes = await client.query(
        'SELECT golden_memory_id FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 LIMIT 1',
        [ownerId, channelId],
      );
      const isGolden = notes.rows[0]?.golden_memory_id === sourceId;
      const pinnedRows = Array.isArray(notes.rows[0]?.pinned_memories) ? notes.rows[0].pinned_memories as Array<Record<string, unknown>> : [];
      const isPinnedFromChannel = pinnedRows.some((item) => item.id === sourceId);
      const subjectInput = String(raw.subject ?? 'chat_general');
      const subject = subjectInput === 'viewer' ? 'chatter' :
        ['streamer', 'chatter', 'chat_general', 'bot_self'].includes(subjectInput) ? subjectInput : 'chat_general';
      const memoryType = ['fact', 'trait', 'story', 'event', 'preference', 'opinion', 'milestone'].includes(String(raw.type))
        ? String(raw.type) : 'fact';
      const sourceType = ['manual', 'chat', 'audio', 'visual', 'inferred', 'director', 'transcript', 'episode', 'import', 'system'].includes(String(raw.source))
        ? String(raw.source) : 'chat';
      const result = await client.query(
        'INSERT INTO durable_memories ' +
        '(owner_id, channel_id, kind, memory_type, subject, subject_user_id, subject_login, content, context, summary, ' +
        'tags, strength, confidence, is_verified, is_pinned, source_type, source_id, provenance, reference_count, ' +
        'last_referenced_at, last_decayed_at, expires_at, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19, $20, $21, $22, $23) ' +
        'RETURNING *',
        [
          ownerId, channelId, isGolden ? 'golden' : 'long_term', memoryType, subject,
          raw.subjectUsername ?? null, raw.content, raw.context ?? '', raw.summary ?? '',
          legacyTextArray(raw.tags, 50, 80), legacyNumber(raw.strength, 0.5), legacyNumber(raw.confidence, 0.65),
          legacyBoolean(raw.isVerified), isGolden || isPinnedFromChannel || legacyBoolean(raw.isPinned), sourceType,
          sourceId, provenance, Math.max(0, Math.floor(legacyNumber(raw.referenceCount, 0, 0, 1_000_000))),
          legacyDate(raw.lastReferencedAt), legacyDate(raw.lastDecayedAt), legacyDate(raw.expiresAt), sourceId, batchId,
        ],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    } else if (domain === 'profiles') {
      const username = String(raw.username).trim();
      const syntheticId = typeof raw.twitchUserId === 'string' && raw.twitchUserId.trim()
        ? raw.twitchUserId.trim().slice(0, 64)
        : 'legacy:' + createHash('sha256').update(username.toLowerCase()).digest('hex').slice(0, 40);
      const history = Array.isArray(raw.interactionHistory) ? raw.interactionHistory.map((entry) => ({
        timestamp: legacyDate((entry as Record<string, unknown>).timestamp)?.toISOString() ?? new Date(0).toISOString(),
        type: String((entry as Record<string, unknown>).type ?? '').slice(0, 40),
        summary: String((entry as Record<string, unknown>).summary ?? '').slice(0, 500),
      })) : [];
      const result = await client.query(
        'INSERT INTO durable_user_profiles ' +
        '(owner_id, channel_id, twitch_user_id, username, display_name, first_seen_at, last_seen_at, total_messages, messages_this_session, ' +
        'relationship, rapport_score, traits, interests, known_facts, shared_jokes, interaction_history, notes, is_vip, is_blocked, provenance, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19::jsonb, $20, $21) ' +
        'RETURNING *',
        [
          ownerId, channelId, syntheticId, username, String(raw.displayName ?? username).slice(0, 100),
          legacyMillisToDate(raw.firstSeenAt), legacyMillisToDate(raw.lastSeenAt),
          Math.max(0, Math.floor(legacyNumber(raw.totalMessages, 0, 0, 2_000_000_000))),
          ['stranger', 'acquaintance', 'regular', 'friend', 'inner_circle'].includes(String(raw.relationship)) ? raw.relationship : 'stranger',
          legacyNumber(raw.rapportScore, 50, 0, 100), legacyTextArray(raw.traits, 30, 80),
          legacyTextArray(raw.interests, 30, 100), legacyTextArray(raw.knownFacts, 30, 500),
          legacyTextArray(raw.sharedJokes, 30, 500), JSON.stringify(history),
          boundedText(raw.notes, 4_000) ?? '', legacyBoolean(raw.isVip), legacyBoolean(raw.isBlocked),
          provenance, sourceId, batchId,
        ],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    } else if (domain === 'jokes') {
      const result = await client.query(
        'INSERT INTO durable_inside_jokes ' +
        '(owner_id, channel_id, origin, origin_timestamp, punchline, context, participants, variations, strength, usage_count, status, ' +
        'provenance, last_used_at, last_decayed_at, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::jsonb, $13, $14, $15, $16) RETURNING *',
        [
          ownerId, channelId, boundedText(raw.origin, 500) ?? '',
          legacyMillisToDate(raw.originTimestamp), String(raw.punchline), boundedText(raw.context, 2_000) ?? '',
          legacyTextArray(raw.participants, 30, 100),
          JSON.stringify(Array.isArray(raw.variations) ? raw.variations.map((entry) => ({
            text: String((entry as Record<string, unknown>).text).slice(0, 1_000),
            timestamp: legacyMillisToDate((entry as Record<string, unknown>).timestamp)?.toISOString() ?? new Date(0).toISOString(),
          })) : []),
          legacyNumber(raw.strength, 0.5), Math.max(0, Math.floor(legacyNumber(raw.usageCount, 0, 0, 2_000_000_000))),
          ['active', 'fading', 'retired'].includes(String(raw.status)) ? raw.status : 'active',
          provenance, legacyMillisToDate(raw.lastUsedAt), legacyMillisToDate(raw.lastDecayedAt), sourceId, batchId,
        ],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    } else if (domain === 'personality') {
      const result = await client.query(
        'INSERT INTO durable_personality_states ' +
        '(owner_id, channel_id, state, state_version, import_batch_id, provenance, updated_at) ' +
        'VALUES ($1, $2, $3::jsonb, 1, $4, $5::jsonb, NOW()) RETURNING state',
        [ownerId, channelId, JSON.stringify(raw), batchId, provenance],
      );
      row = { state: result.rows[0]?.state };
    } else if (domain === 'episodes') {
      const started = legacyMillisToDate(raw.startedAt);
      const ended = legacyMillisToDate(raw.endedAt);
      if (!started || !ended || ended < started) return null;
      const participants = Array.isArray(raw.participants) ? raw.participants.map((entry) => ({
        type: ['streamer', 'viewer', 'bot', 'system'].includes(String((entry as Record<string, unknown>).type))
          ? (entry as Record<string, unknown>).type : 'system',
        displayName: String((entry as Record<string, unknown>).displayName ?? '').slice(0, 100),
      })) : [];
      const result = await client.query(
        'INSERT INTO durable_episodes ' +
        '(owner_id, channel_id, session_key, title, summary, topics, participants, kind, started_at, ended_at, significance, confidence, ' +
        'human_evidence, streamer_involved, agent_role, evidence_moment_ids, evidence_lines, related_episode_ids, event_data, is_pinned, retention, state, provenance, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19::jsonb, $20, $21, $22, $23::jsonb, $24, $25) RETURNING *',
        [
          ownerId, channelId, boundedText(raw.sessionId, 200) ?? null,
          String(raw.title).slice(0, 300), String(raw.summary).slice(0, 4_000),
          legacyTextArray(raw.topics, 30, 100), JSON.stringify(participants),
          ['conversation', 'shared_joke', 'milestone', 'conflict', 'achievement', 'callback', 'stream_event', 'relationship', 'agent_interaction', 'other'].includes(String(raw.kind)) ? raw.kind : 'other',
          started, ended, legacyNumber(raw.significance, 0.5), legacyNumber(raw.confidence, 0.65),
          raw.humanEvidence !== false, legacyBoolean(raw.streamerInvolved),
          raw.agentRole == null ? null : JSON.stringify(raw.agentRole),
          legacyTextArray(raw.evidenceMomentIds, 100, 200), legacyTextArray(raw.evidenceLines, 100, 500),
          legacyTextArray(raw.relatedEpisodeIds, 100, 200), raw.eventData == null ? null : JSON.stringify(raw.eventData),
          legacyBoolean(raw.pinned), raw.retention === 'session' ? 'session' : 'persistent',
          ['open', 'retained', 'compacted', 'archived'].includes(String(raw.state)) ? raw.state : 'retained',
          provenance, sourceId, batchId,
        ],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    } else if (domain === 'channel_notes') {
      const pinned = (raw.pinnedMemories as Array<Record<string, unknown>>).map((item) => ({
        id: item.id, type: item.type, content: item.content, label: item.label,
        timestamp: item.timestamp,
      }));
      const result = await client.query(
        'INSERT INTO durable_channel_memory_notes ' +
        '(owner_id, channel_id, long_term_memory, pinned_memories, golden_memory_id, provenance, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8) RETURNING *',
        [
          ownerId, channelId, boundedText(raw.longTermMemory, 20_000) ?? '',
          JSON.stringify(pinned), raw.goldenMemoryId ?? null, provenance, sourceId, batchId,
        ],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    } else if (domain === 'links') {
      const source = await client.query(
        'SELECT id FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1',
        [ownerId, channelId, raw.sourceMemoryId],
      );
      const target = await client.query(
        'SELECT id FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1',
        [ownerId, channelId, raw.targetMemoryId],
      );
      if (!source.rows[0] || !target.rows[0]) return null;
      const result = await client.query(
        'INSERT INTO durable_memory_links ' +
        '(owner_id, channel_id, source_memory_id, target_memory_id, relation, imported_from_id, import_batch_id) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
        [ownerId, channelId, source.rows[0].id, target.rows[0].id, raw.relation, sourceId, batchId],
      );
      row = result.rows[0] as Record<string, unknown> | undefined;
    }
    if (!row) return null;
    const targetId = domain === 'personality' ? 'personality' : domain === 'channel_notes' ? channelId : String(row.id);
    return { targetId, fingerprint: fingerprintImportRow(domain, row) };
  }

  async verifyImport(ownerId: string, importId: string): Promise<MemoryImportReadModel> {
    if (!UUID_PATTERN.test(importId)) throw new MemoryImportServiceError('invalid_manifest');
    const channel = await this.resolveChannel(ownerId);
    const result = await this.options.pool.query(
      'SELECT id, domain, expected_chunk_count, applied_chunk_count, status FROM memory_import_batches ' +
      'WHERE owner_id = $1 AND channel_id = $2 AND import_id = $3 ORDER BY domain ASC',
      [ownerId, channel.id, importId.toLowerCase()],
    );
    if (!result.rows.length) throw new MemoryImportServiceError('import_not_found');
    for (const batch of result.rows) {
      if (Number(batch.expected_chunk_count) !== Number(batch.applied_chunk_count) ||
          (batch.status !== 'verifying' && batch.status !== 'completed')) {
        throw new MemoryImportServiceError('chunk_incomplete');
      }
      const ops = await this.options.pool.query(
        "SELECT id, domain, target_record_id, resulting_hash FROM memory_import_operations " +
        "WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3 AND action = 'inserted' AND rollback_state = 'pending'",
        [ownerId, channel.id, batch.id],
      );
      for (const operation of ops.rows) {
        const current = await this.loadImportedRow(
          ownerId, channel.id, String(batch.id), String(operation.domain), String(operation.target_record_id),
        );
        const valid = current !== null &&
          fingerprintImportRow(operation.domain as MemoryImportDomain, current) === operation.resulting_hash;
        if (!valid) {
          await this.options.pool.query(
            "UPDATE memory_import_operations SET rollback_state = 'conflict', " +
            "rollback_conflict_code = 'destination_changed_before_verify', updated_at = NOW() " +
            "WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND rollback_state = 'pending'",
            [operation.id, ownerId, channel.id],
          );
        }
      }
      const counts = await this.options.pool.query(
        "SELECT COUNT(*) FILTER (WHERE action = 'inserted')::int AS accepted, " +
        "COUNT(*) FILTER (WHERE action = 'skipped')::int AS skipped, " +
        "COUNT(*) FILTER (WHERE action = 'conflict')::int AS conflicts " +
        "FROM memory_import_operations WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3",
        [ownerId, channel.id, batch.id],
      );
      await this.options.pool.query(
        "UPDATE memory_import_batches SET status = 'completed', verified_at = NOW(), " +
        "accepted_count = $4, skipped_count = $5, conflict_count = $6, updated_at = NOW() " +
        "WHERE id = $3 AND owner_id = $1 AND channel_id = $2",
        [ownerId, channel.id, batch.id,
          Number(counts.rows[0]?.accepted ?? 0), Number(counts.rows[0]?.skipped ?? 0),
          Number(counts.rows[0]?.conflicts ?? 0)],
      );
    }
    return this.readImport(ownerId, importId);
  }

  async rollbackImport(ownerId: string, importId: string): Promise<MemoryImportReadModel> {
    if (!UUID_PATTERN.test(importId)) throw new MemoryImportServiceError('invalid_manifest');
    const channel = await this.resolveChannel(ownerId);
    const batches = await this.options.pool.query(
      'SELECT id, domain FROM memory_import_batches WHERE owner_id = $1 AND channel_id = $2 AND import_id = $3 ORDER BY domain ASC',
      [ownerId, channel.id, importId.toLowerCase()],
    );
    if (!batches.rows.length) throw new MemoryImportServiceError('import_not_found');
    const priority: Record<string, number> = {
      links: 0, episodes: 1, jokes: 2, profiles: 3, memories: 4, channel_notes: 5, personality: 6,
    };
    const ordered = [...batches.rows].sort((a, b) => priority[String(a.domain)] - priority[String(b.domain)]);
    for (const batch of ordered) {
      const operations = await this.options.pool.query(
        "SELECT id, domain, target_record_id, resulting_hash FROM memory_import_operations " +
        "WHERE owner_id = $1 AND channel_id = $2 AND batch_id = $3 AND action = 'inserted' AND rollback_state = 'pending' " +
        "ORDER BY created_at DESC, id DESC",
        [ownerId, channel.id, batch.id],
      );
      for (const operation of operations.rows) {
        const rolledBack = await this.rollbackOne(
          ownerId, channel.id, String(batch.id), String(operation.id), String(operation.domain),
          String(operation.target_record_id), String(operation.resulting_hash),
        );
        void rolledBack;
      }
      await this.options.pool.query(
        "UPDATE memory_import_batches SET status = 'rolled_back', rolled_back_at = NOW(), " +
        "conflict_count = (SELECT COUNT(*) FROM memory_import_operations WHERE batch_id = $3 AND " +
        "(action = 'conflict' OR rollback_state = 'conflict')), updated_at = NOW() " +
        "WHERE id = $3 AND owner_id = $1 AND channel_id = $2",
        [ownerId, channel.id, batch.id],
      );
    }
    return this.readImport(ownerId, importId);
  }

  private async rollbackOne(
    ownerId: string, channelId: string, batchId: string, operationId: string,
    domain: string, targetId: string, expectedHash: string,
  ): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))",
        [ownerId, channelId],
      );
      const opResult = await client.query(
        "SELECT rollback_state FROM memory_import_operations " +
        "WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND batch_id = $4 LIMIT 1 FOR UPDATE",
        [operationId, ownerId, channelId, batchId],
      );
      if (!opResult.rows[0] || opResult.rows[0].rollback_state !== 'pending') {
        await client.query('COMMIT');
        return;
      }
      const current = await this.loadImportedRowWithClient(
        client, ownerId, channelId, batchId, domain, targetId,
      );
      const currentHash = current ? fingerprintImportRow(domain as MemoryImportDomain, current) : null;
      if (currentHash === null || currentHash === expectedHash) {
        const deleted = await this.deleteImportedRowWithClient(
          client, ownerId, channelId, batchId, domain, targetId,
        );
        if (deleted || currentHash === null) {
          await client.query(
            "UPDATE memory_import_operations SET rollback_state = 'rolled_back', rolled_back_at = NOW(), updated_at = NOW() " +
            "WHERE id = $1 AND owner_id = $2 AND channel_id = $3",
            [operationId, ownerId, channelId],
          );
        } else {
          await this.markRollbackConflict(client, operationId, ownerId, channelId);
        }
      } else {
        await this.markRollbackConflict(client, operationId, ownerId, channelId);
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new MemoryImportServiceError('database_unavailable');
    } finally {
      client.release();
    }
  }

  private async markRollbackConflict(client: PoolClient, operationId: string, ownerId: string, channelId: string): Promise<void> {
    await client.query(
      "UPDATE memory_import_operations SET rollback_state = 'conflict', rollback_conflict_code = 'destination_modified', updated_at = NOW() " +
      "WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND rollback_state = 'pending'",
      [operationId, ownerId, channelId],
    );
  }

  private async loadImportedRowWithClient(
    client: PoolClient, ownerId: string, channelId: string, batchId: string, domainValue: string, targetId: string,
  ): Promise<Record<string, unknown> | null> {
    const domain = domainValue as MemoryImportDomain;
    const statements: Record<string, string> = {
      memories: 'SELECT * FROM durable_memories WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      profiles: 'SELECT * FROM durable_user_profiles WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      jokes: 'SELECT * FROM durable_inside_jokes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      episodes: 'SELECT * FROM durable_episodes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      links: 'SELECT * FROM durable_memory_links WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      personality: 'SELECT state FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3 LIMIT 1 FOR UPDATE',
      channel_notes: 'SELECT * FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3 LIMIT 1 FOR UPDATE',
    };
    const sql = statements[domain];
    if (!sql) return null;
    const values = domain === 'personality' || domain === 'channel_notes'
      ? [ownerId, channelId, batchId] : [targetId, ownerId, channelId, batchId];
    const result = await client.query(sql, values);
    return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  private async deleteImportedRowWithClient(
    client: PoolClient, ownerId: string, channelId: string, batchId: string, domainValue: string, targetId: string,
  ): Promise<boolean> {
    const domain = domainValue as MemoryImportDomain;
    const statements: Record<string, string> = {
      memories: 'DELETE FROM durable_memories WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      profiles: 'DELETE FROM durable_user_profiles WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      jokes: 'DELETE FROM durable_inside_jokes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      episodes: 'DELETE FROM durable_episodes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      links: 'DELETE FROM durable_memory_links WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      personality: 'DELETE FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3',
      channel_notes: 'DELETE FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3',
    };
    const sql = statements[domain];
    if (!sql) return false;
    const values = domain === 'personality' || domain === 'channel_notes'
      ? [ownerId, channelId, batchId] : [targetId, ownerId, channelId, batchId];
    const result = await client.query(sql, values);
    return result.rowCount === 1;
  }

  async exportDomain(
    ownerId: string, domainValue: string, cursor: string | undefined, requestedLimit: number,
  ): Promise<Record<string, unknown>> {
    if (!DOMAINS.includes(domainValue as MemoryImportDomain) ||
        (cursor !== undefined && !UUID_PATTERN.test(cursor)) ||
        !Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
      throw new MemoryImportServiceError('invalid_manifest');
    }
    const domain = domainValue as MemoryImportDomain;
    const channel = await this.resolveChannel(ownerId);
    const limit = requestedLimit + 1;
    let rawRows: Array<Record<string, unknown>> = [];
    if (domain === 'memories') {
      const result = await this.options.pool.query(
        'SELECT id, COALESCE(imported_from_id, id::text) AS source_id, kind, memory_type, subject, subject_user_id, subject_login, ' +
        'content, context, summary, tags, strength, confidence, is_verified, is_pinned, status, source_type, reference_count, ' +
        'last_referenced_at, last_decayed_at, expires_at, created_at, updated_at FROM durable_memories ' +
        'WHERE owner_id = $1 AND channel_id = $2 AND ($3::uuid IS NULL OR id > $3::uuid) ORDER BY id ASC LIMIT $4',
        [ownerId, channel.id, cursor ?? null, limit],
      );
      rawRows = result.rows;
    } else if (domain === 'profiles') {
      const result = await this.options.pool.query(
        'SELECT id, twitch_user_id, COALESCE(imported_from_id, username) AS source_id, username, display_name, first_seen_at, last_seen_at, ' +
        'total_messages, relationship, traits, interests, known_facts, shared_jokes, interaction_history, notes, is_vip, rapport_score, is_blocked ' +
        'FROM durable_user_profiles WHERE owner_id = $1 AND channel_id = $2 AND ($3::uuid IS NULL OR id > $3::uuid) ORDER BY id ASC LIMIT $4',
        [ownerId, channel.id, cursor ?? null, limit],
      );
      rawRows = result.rows;
    } else if (domain === 'jokes') {
      const result = await this.options.pool.query(
        'SELECT id, COALESCE(imported_from_id, id::text) AS source_id, origin, origin_timestamp, punchline, context, participants, variations, ' +
        'strength, usage_count, status, last_used_at, last_decayed_at, created_at, updated_at FROM durable_inside_jokes ' +
        'WHERE owner_id = $1 AND channel_id = $2 AND ($3::uuid IS NULL OR id > $3::uuid) ORDER BY id ASC LIMIT $4',
        [ownerId, channel.id, cursor ?? null, limit],
      );
      rawRows = result.rows;
    } else if (domain === 'episodes') {
      const result = await this.options.pool.query(
        'SELECT id, COALESCE(imported_from_id, id::text) AS source_id, session_key, title, summary, topics, participants, kind, ' +
        'started_at, ended_at, significance, confidence, human_evidence, streamer_involved, agent_role, evidence_moment_ids, evidence_lines, ' +
        'related_episode_ids, event_data, is_pinned, retention, state, provenance, recall_count FROM durable_episodes ' +
        'WHERE owner_id = $1 AND channel_id = $2 AND ($3::uuid IS NULL OR id > $3::uuid) ORDER BY id ASC LIMIT $4',
        [ownerId, channel.id, cursor ?? null, limit],
      );
      rawRows = result.rows;
    } else if (domain === 'personality') {
      const result = await this.options.pool.query(
        'SELECT 0::int AS _order, state FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 LIMIT 1',
        [ownerId, channel.id],
      );
      rawRows = result.rows;
    } else if (domain === 'channel_notes') {
      const result = await this.options.pool.query(
        'SELECT 0::int AS _order, long_term_memory, pinned_memories, golden_memory_id FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 LIMIT 1',
        [ownerId, channel.id],
      );
      rawRows = result.rows;
    } else {
      const result = await this.options.pool.query(
        'SELECT link.id, COALESCE(link.imported_from_id, link.id::text) AS source_id, ' +
        'COALESCE(source.imported_from_id, source.id::text) AS source_memory_id, COALESCE(target.imported_from_id, target.id::text) AS target_memory_id, link.relation ' +
        'FROM durable_memory_links AS link JOIN durable_memories AS source ON source.id = link.source_memory_id ' +
        'JOIN durable_memories AS target ON target.id = link.target_memory_id ' +
        'WHERE link.owner_id = $1 AND link.channel_id = $2 AND ($3::uuid IS NULL OR link.id > $3::uuid) ORDER BY link.id ASC LIMIT $4',
        [ownerId, channel.id, cursor ?? null, limit],
      );
      rawRows = result.rows;
    }
    const hasMore = rawRows.length > requestedLimit;
    const pageRows = hasMore ? rawRows.slice(0, requestedLimit) : rawRows;
    const records = pageRows.map((row) => {
      if (domain === 'memories') return {
        id: row.source_id, type: row.memory_type, subject: row.subject,
        ...(row.subject_login ? { subjectUsername: row.subject_login } : {}),
        content: row.content, context: row.context, summary: row.summary, tags: row.tags,
        strength: Number(row.strength), confidence: Number(row.confidence), isVerified: row.is_verified,
        isPinned: row.is_pinned, source: row.source_type, referenceCount: row.reference_count,
        lastReferencedAt: row.last_referenced_at ? new Date(row.last_referenced_at as Date).getTime() : null,
        lastDecayedAt: row.last_decayed_at ? new Date(row.last_decayed_at as Date).getTime() : null,
        expiresAt: row.expires_at ? new Date(row.expires_at as Date).getTime() : null,
        createdAt: new Date(row.created_at as Date).getTime(), updatedAt: new Date(row.updated_at as Date).getTime(),
      };
      if (domain === 'profiles') return {
        username: row.source_id, twitchUserId: row.twitch_user_id, displayName: row.display_name,
        firstSeenAt: row.first_seen_at ? new Date(row.first_seen_at as Date).getTime() : 0,
        lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at as Date).getTime() : 0,
        totalMessages: row.total_messages, relationship: row.relationship,
        traits: row.traits, interests: row.interests, knownFacts: row.known_facts,
        sharedJokes: row.shared_jokes, interactionHistory: row.interaction_history,
        notes: row.notes, isVip: row.is_vip, rapportScore: Number(row.rapport_score), isBlocked: row.is_blocked,
      };
      if (domain === 'jokes') return {
        id: row.source_id, origin: row.origin,
        originTimestamp: row.origin_timestamp ? new Date(row.origin_timestamp as Date).getTime() : null,
        punchline: row.punchline, context: row.context, participants: row.participants,
        variations: row.variations, strength: Number(row.strength), usageCount: row.usage_count,
        status: row.status, lastUsedAt: row.last_used_at ? new Date(row.last_used_at as Date).getTime() : null,
        lastDecayedAt: row.last_decayed_at ? new Date(row.last_decayed_at as Date).getTime() : null,
      };
      if (domain === 'episodes') return {
        id: row.source_id, sessionId: row.session_key, title: row.title, summary: row.summary,
        topics: row.topics, participants: row.participants, kind: row.kind,
        startedAt: new Date(row.started_at as Date).getTime(), endedAt: new Date(row.ended_at as Date).getTime(),
        significance: Number(row.significance), confidence: Number(row.confidence),
        humanEvidence: row.human_evidence, streamerInvolved: row.streamer_involved, agentRole: row.agent_role,
        evidenceMomentIds: row.evidence_moment_ids, evidenceLines: row.evidence_lines,
        relatedEpisodeIds: row.related_episode_ids, eventData: row.event_data, pinned: row.is_pinned,
        retention: row.retention, state: row.state, recallCount: row.recall_count,
      };
      if (domain === 'personality') return isRecord(row.state) ? row.state : {};
      if (domain === 'channel_notes') return {
        longTermMemory: row.long_term_memory,
        pinnedMemories: Array.isArray(row.pinned_memories) ? (row.pinned_memories as Array<Record<string, unknown>>)
          .map(({ id, type, content, label, timestamp }) => ({ id, type, content, label, timestamp })) : [],
        goldenMemoryId: row.golden_memory_id,
      };
      return { id: row.source_id, sourceMemoryId: row.source_memory_id, targetMemoryId: row.target_memory_id, relation: row.relation };
    });
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]!.id) : null;
    return { schemaVersion: 1, domain, channel: channel.login, records, nextCursor };
  }

  private async loadImportedRowWithClient(
    client: PoolClient, ownerId: string, channelId: string, batchId: string,
    domainValue: string, targetId: string,
  ): Promise<Record<string, unknown> | null> {
    const domain = domainValue as MemoryImportDomain;
    const statements: Record<string, string> = {
      memories: 'SELECT * FROM durable_memories WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      profiles: 'SELECT * FROM durable_user_profiles WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      jokes: 'SELECT * FROM durable_inside_jokes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      episodes: 'SELECT * FROM durable_episodes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      links: 'SELECT * FROM durable_memory_links WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4 LIMIT 1 FOR UPDATE',
      personality: 'SELECT state FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3 LIMIT 1 FOR UPDATE',
      channel_notes: 'SELECT * FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3 LIMIT 1 FOR UPDATE',
    };
    const sql = statements[domain];
    if (!sql) return null;
    const values = domain === 'personality' || domain === 'channel_notes'
      ? [ownerId, channelId, batchId] : [targetId, ownerId, channelId, batchId];
    const result = await client.query(sql, values);
    return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  private async deleteImportedRowWithClient(
    client: PoolClient, ownerId: string, channelId: string, batchId: string,
    domainValue: string, targetId: string,
  ): Promise<boolean> {
    const domain = domainValue as MemoryImportDomain;
    const statements: Record<string, string> = {
      memories: 'DELETE FROM durable_memories WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      profiles: 'DELETE FROM durable_user_profiles WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      jokes: 'DELETE FROM durable_inside_jokes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      episodes: 'DELETE FROM durable_episodes WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      links: 'DELETE FROM durable_memory_links WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND import_batch_id = $4',
      personality: 'DELETE FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3',
      channel_notes: 'DELETE FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 AND import_batch_id = $3',
    };
    const sql = statements[domain];
    if (!sql) return false;
    const values = domain === 'personality' || domain === 'channel_notes'
      ? [ownerId, channelId, batchId] : [targetId, ownerId, channelId, batchId];
    const result = await client.query(sql, values);
    return result.rowCount === 1;
  }

  private async findExisting(
    ownerId: string,
    channelId: string,
    domain: MemoryImportDomain,
    sourceId: string,
    record: unknown,
    client?: PoolClient,
  ): Promise<'none' | 'same' | 'conflict'> {
    let queryText: string | null = null;
    let values: unknown[] = [ownerId, channelId, sourceId];
    if (domain === 'memories') queryText = 'SELECT provenance FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    if (domain === 'profiles') {
      queryText = 'SELECT provenance FROM durable_user_profiles WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    }
    if (domain === 'jokes') queryText = 'SELECT provenance FROM durable_inside_jokes WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    if (domain === 'episodes') queryText = 'SELECT provenance FROM durable_episodes WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    if (domain === 'links') queryText = 'SELECT provenance FROM durable_memory_links WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    if (domain === 'personality') {
      queryText = 'SELECT provenance AS provenance FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 LIMIT 1';
      values = [ownerId, channelId];
    }
    if (domain === 'channel_notes') {
      queryText = 'SELECT provenance FROM durable_channel_memory_notes WHERE owner_id = $1 AND channel_id = $2 LIMIT 1';
      values = [ownerId, channelId];
    }
    if (!queryText) return 'none';
    const query = client ? client.query.bind(client) : this.options.pool.query.bind(this.options.pool);
    const result = await query(queryText, values);
    const row = result.rows[0];
    if (row) {
      const provenance = isRecord(row.provenance) ? row.provenance : {};
      const sourceHash = memoryImportChecksum(record);
      return provenance.sourceHash === sourceHash ? 'same' : 'conflict';
    }
    if (domain === 'profiles') {
      const natural = await query(
        'SELECT id FROM durable_user_profiles WHERE owner_id = $1 AND channel_id = $2 AND lower(username) = lower($3) LIMIT 1',
        [ownerId, channelId, sourceId],
      );
      if (natural.rows[0]) return 'conflict';
    }
    if (domain === 'links' && isRecord(record)) {
      const natural = await query(
        'SELECT id FROM durable_memory_links WHERE owner_id = $1 AND channel_id = $2 AND ' +
        'source_memory_id = (SELECT id FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3) AND ' +
        'target_memory_id = (SELECT id FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $4) AND relation = $5 LIMIT 1',
        [ownerId, channelId, record.sourceMemoryId, record.targetMemoryId, record.relation],
      );
      if (natural.rows[0]) return 'conflict';
    }
    return 'none';
  }
}
