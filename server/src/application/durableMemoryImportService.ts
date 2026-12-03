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
    if (!['uploading', 'uploaded', 'previewed', 'paused'].includes(batch.status)) {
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
    let existingCount = 0;
    for (const id of sourceIds as string[]) {
      const exists = await this.findExisting(ownerId, channel.id, domain, id, allRecords[sourceIds.indexOf(id)]!);
      if (exists !== 'none') existingCount++;
    }
    const preview = {
      domain,
      sourceCount: allRecords.length,
      checksumVerified: true,
      existingCount,
      wouldInsert: allRecords.length - existingCount,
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

  private async findExisting(
    ownerId: string,
    channelId: string,
    domain: MemoryImportDomain,
    sourceId: string,
    record: unknown,
  ): Promise<'none' | 'same' | 'conflict'> {
    let queryText: string | null = null;
    let values: unknown[] = [ownerId, channelId, sourceId];
    if (domain === 'memories') queryText = 'SELECT provenance FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
    if (domain === 'profiles') {
      queryText = 'SELECT provenance FROM durable_user_profiles WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = $3 LIMIT 1';
      const natural = await this.options.pool.query(
        'SELECT provenance FROM durable_user_profiles WHERE owner_id = $1 AND channel_id = $2 AND lower(username) = lower($3) LIMIT 1',
        [ownerId, channelId, sourceId],
      );
      if (natural.rows[0]) return 'conflict';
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
    const result = await this.options.pool.query(queryText, values);
    const row = result.rows[0];
    if (!row) return 'none';
    const provenance = isRecord(row.provenance) ? row.provenance : {};
    const sourceHash = memoryImportChecksum(record);
    return provenance.sourceHash === sourceHash ? 'same' : 'conflict';
  }
}
