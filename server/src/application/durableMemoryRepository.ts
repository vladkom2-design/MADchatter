import type { Pool } from 'pg';

export type DurableMemoryKind = 'long_term' | 'golden';
export type DurableMemorySource = 'manual' | 'chat' | 'audio' | 'visual' | 'inferred' | 'director' | 'transcript' | 'episode' | 'import' | 'system';
export type DurableMemoryType = 'fact' | 'trait' | 'story' | 'event' | 'preference' | 'opinion' | 'milestone';
export type DurableMemorySubject = 'streamer' | 'chatter' | 'chat_general' | 'bot_self';

export interface DurableMemory {
  id: string;
  kind: DurableMemoryKind;
  memoryType: DurableMemoryType;
  subject: DurableMemorySubject;
  subjectUserId: string | null;
  subjectLogin: string | null;
  content: string;
  context: string;
  summary: string;
  tags: string[];
  strength: number;
  confidence: number;
  isVerified: boolean;
  isPinned: boolean;
  status: 'active' | 'archived';
  sourceType: DurableMemorySource;
  sourceId: string | null;
  referenceCount: number;
  lastReferencedAt: string | null;
  lastDecayedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDurableMemoryInput {
  kind?: DurableMemoryKind;
  memoryType?: DurableMemoryType;
  subject?: DurableMemorySubject;
  subjectUserId?: string | null;
  subjectLogin?: string | null;
  content: string;
  context?: string;
  summary?: string;
  tags?: string[];
  strength?: number;
  confidence?: number;
  isVerified?: boolean;
  isPinned?: boolean;
  sourceType?: DurableMemorySource;
  sourceId?: string | null;
  provenance?: Record<string, unknown>;
  expiresAt?: string | null;
  lastDecayedAt?: string | null;
}

export class DurableMemoryRepositoryError extends Error {
  override readonly name = 'DurableMemoryRepositoryError';
  constructor(readonly code: 'invalid_input' | 'channel_scope_unavailable' | 'memory_not_found') {
    super(code);
  }
}

const SOURCE_TYPES: readonly DurableMemorySource[] =
  ['manual', 'chat', 'audio', 'visual', 'inferred', 'director', 'transcript', 'episode', 'import', 'system'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number, required = false): string | null {
  if (typeof value !== 'string') return required ? null : '';
  const normalized = value.trim();
  if ((required && !normalized) || normalized.length > maximum) return null;
  return normalized;
}

function boundedScore(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function parseInput(value: unknown): Required<Omit<CreateDurableMemoryInput, 'subjectUserId' | 'subjectLogin' | 'sourceId' | 'expiresAt'>> &
  Pick<CreateDurableMemoryInput, 'subjectUserId' | 'subjectLogin' | 'sourceId' | 'expiresAt'> | null {
  if (!isRecord(value)) return null;
  const allowed = new Set([
    'kind', 'memoryType', 'subject', 'subjectUserId', 'subjectLogin', 'content', 'context', 'summary', 'tags', 'strength',
    'confidence', 'isVerified', 'isPinned', 'sourceType', 'sourceId', 'provenance', 'expiresAt', 'lastDecayedAt',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return null;

  const content = boundedString(value.content, 4_000, true);
  const context = boundedString(value.context ?? '', 4_000);
  const summary = boundedString(value.summary ?? '', 1_000);
  const subjectUserId = value.subjectUserId === undefined || value.subjectUserId === null
    ? null : boundedString(value.subjectUserId, 64, true);
  const subjectLogin = value.subjectLogin === undefined || value.subjectLogin === null
    ? null : boundedString(value.subjectLogin, 100, true);
  const sourceId = value.sourceId === undefined || value.sourceId === null
    ? null : boundedString(value.sourceId, 200, true);
  const kind = value.kind ?? 'long_term';
  const memoryType = value.memoryType ?? 'fact';
  const subject = value.subject ?? 'chat_general';
  const sourceType = value.sourceType ?? 'manual';
  const tags = value.tags ?? [];
  const strength = boundedScore(value.strength, 0.5);
  const confidence = boundedScore(value.confidence, 0.5);
  const provenance = value.provenance ?? {};
  const expiresAt = value.expiresAt === undefined || value.expiresAt === null
    ? null : boundedString(value.expiresAt, 40, true);
  const lastDecayedAt = value.lastDecayedAt === undefined || value.lastDecayedAt === null
    ? null : boundedString(value.lastDecayedAt, 40, true);

  if (!content || context === null || summary === null || subjectUserId === null && value.subjectUserId != null ||
      subjectLogin === null && value.subjectLogin != null || sourceId === null && value.sourceId != null ||
      !['long_term', 'golden'].includes(String(kind)) ||
      !['fact', 'trait', 'story', 'event', 'preference', 'opinion', 'milestone'].includes(String(memoryType)) ||
      !['streamer', 'chatter', 'chat_general', 'bot_self'].includes(String(subject)) ||
      !SOURCE_TYPES.includes(sourceType as DurableMemorySource) ||
      !Array.isArray(tags) || tags.length > 20 ||
      tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 40) ||
      strength === null || confidence === null ||
      (value.isVerified !== undefined && typeof value.isVerified !== 'boolean') ||
      (value.isPinned !== undefined && typeof value.isPinned !== 'boolean') ||
      !isRecord(provenance) || JSON.stringify(provenance).length > 4_000 ||
      expiresAt === null && value.expiresAt != null ||
      lastDecayedAt === null && value.lastDecayedAt != null) return null;

  if ((expiresAt && !Number.isFinite(Date.parse(expiresAt))) ||
      (lastDecayedAt && !Number.isFinite(Date.parse(lastDecayedAt)))) return null;
  return {
    kind: kind as DurableMemoryKind,
    memoryType: memoryType as DurableMemoryType,
    subject: subject as DurableMemorySubject,
    subjectUserId,
    subjectLogin,
    content,
    context,
    summary,
    tags: tags.map((tag) => (tag as string).trim()),
    strength,
    confidence,
    isVerified: value.isVerified === true,
    isPinned: value.isPinned === true || kind === 'golden',
    sourceType: sourceType as DurableMemorySource,
    sourceId,
    provenance,
    expiresAt,
    lastDecayedAt,
  };
}

function toMemory(row: Record<string, unknown>): DurableMemory {
  return {
    id: String(row.id),
    kind: row.kind as DurableMemoryKind,
    memoryType: row.memory_type as DurableMemoryType,
    subject: row.subject as DurableMemorySubject,
    subjectUserId: row.subject_user_id == null ? null : String(row.subject_user_id),
    subjectLogin: row.subject_login == null ? null : String(row.subject_login),
    content: String(row.content),
    context: String(row.context ?? ''),
    summary: String(row.summary ?? ''),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    strength: Number(row.strength),
    confidence: Number(row.confidence),
    isVerified: row.is_verified === true,
    isPinned: row.is_pinned === true,
    status: row.status as 'active' | 'archived',
    sourceType: row.source_type as DurableMemorySource,
    sourceId: row.source_id == null ? null : String(row.source_id),
    referenceCount: Number(row.reference_count),
    lastReferencedAt: row.last_referenced_at ? new Date(row.last_referenced_at as string | Date).toISOString() : null,
    lastDecayedAt: row.last_decayed_at ? new Date(row.last_decayed_at as string | Date).toISOString() : null,
    expiresAt: row.expires_at ? new Date(row.expires_at as string | Date).toISOString() : null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  };
}

export class PostgresDurableMemoryRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * A channel is accessible only when an existing server-owned Twitch session
   * associates it with an active account belonging to the authenticated owner.
   * Browser-supplied owner/channel pairs are never trusted without this check.
   */
  private async assertChannelScope(ownerId: string, channelId: string): Promise<void> {
    const result = await this.pool.query(
      `SELECT 1
         FROM channels AS channel
         JOIN channel_sessions AS session ON session.channel_id = channel.id
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
        WHERE channel.id = $1 AND owner.id = $2
          AND owner.status = 'active' AND account.revoked_at IS NULL
          AND account.auth_status = 'active'
        LIMIT 1`,
      [channelId, ownerId],
    );
    if (result.rowCount !== 1) throw new DurableMemoryRepositoryError('channel_scope_unavailable');
  }

  async listMemories(ownerId: string, channelId: string, limit = 12): Promise<DurableMemory[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DurableMemoryRepositoryError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `SELECT id, kind, memory_type, subject, subject_user_id, subject_login, content, context, summary, tags,
              strength, confidence, is_verified, is_pinned, status, source_type,
              source_id, reference_count, last_referenced_at, last_decayed_at, expires_at, created_at, updated_at
         FROM durable_memories
        WHERE owner_id = $1 AND channel_id = $2 AND status = 'active'
          AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY is_pinned DESC, (kind = 'golden') DESC, strength DESC, updated_at DESC
        LIMIT $3`,
      [ownerId, channelId, limit],
    );
    return result.rows.map((row) => toMemory(row as Record<string, unknown>));
  }

  async createMemory(ownerId: string, channelId: string, value: unknown): Promise<DurableMemory> {
    const input = parseInput(value);
    if (!input) throw new DurableMemoryRepositoryError('invalid_input');
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `INSERT INTO durable_memories (
         owner_id, channel_id, kind, subject_user_id, subject_login, content, summary,
         tags, strength, confidence, is_verified, is_pinned, source_type, source_id,
         provenance, expires_at, memory_type, subject, context, last_decayed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19, $20)
       RETURNING id, kind, memory_type, subject, subject_user_id, subject_login, content, context, summary, tags,
                 strength, confidence, is_verified, is_pinned, status, source_type,
                 source_id, reference_count, last_referenced_at, last_decayed_at, expires_at, created_at, updated_at`,
      [
        ownerId, channelId, input.kind, input.subjectUserId, input.subjectLogin, input.content,
        input.summary, input.tags, input.strength, input.confidence, input.isVerified,
        input.isPinned, input.sourceType, input.sourceId, JSON.stringify(input.provenance), input.expiresAt,
        input.memoryType, input.subject, input.context, input.lastDecayedAt,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('durable_memory_insert_returned_no_row');
    return toMemory(row as Record<string, unknown>);
  }

  async markRecalled(ownerId: string, channelId: string, memoryId: string): Promise<boolean> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `UPDATE durable_memories
          SET reference_count = reference_count + 1,
              last_referenced_at = NOW(),
              updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND channel_id = $3
          AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())`,
      [memoryId, ownerId, channelId],
    );
    return result.rowCount === 1;
  }

  async archiveMemory(ownerId: string, channelId: string, memoryId: string): Promise<boolean> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `UPDATE durable_memories
          SET status = 'archived', updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND status = 'active'`,
      [memoryId, ownerId, channelId],
    );
    return result.rowCount === 1;
  }
}
