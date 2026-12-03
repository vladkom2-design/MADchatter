import type { Pool, PoolClient } from 'pg';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';

export interface DurableMemoryMaintenanceSummary {
  schemaVersion: 1;
  ownerId: string;
  channelId: string;
  runAt: string;
  expiredMemories: number;
  decayedMemories: number;
  archivedWeakMemories: number;
  decayedJokes: number;
  fadedJokes: number;
  retiredJokes: number;
  archivedSessionEpisodes: number;
  deduplicatedMemories: number;
  deduplicatedJokes: number;
  deletedRows: 0;
}

export type DurableMemoryMaintenanceErrorCode =
  | 'invalid_session'
  | 'channel_scope_unavailable'
  | 'database_unavailable';

export class DurableMemoryMaintenanceError extends Error {
  override readonly name = 'DurableMemoryMaintenanceError';
  constructor(readonly code: DurableMemoryMaintenanceErrorCode) { super(code); }
}

export interface DurableMemoryMaintenanceOptions {
  pool: Pool;
  now?: () => Date;
  memoryHalfLifeDays?: number;
  jokeHalfLifeDays?: number;
  archiveMemoryBelowStrength?: number;
  fadeJokeBelowStrength?: number;
  retireJokeBelowStrength?: number;
  maxRowsPerDomain?: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asCount(value: unknown): number {
  const count = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function readCounts(row: Record<string, unknown> | undefined): {
  processed: number; archived: number; fading: number; retired: number;
} {
  return {
    processed: asCount(row?.processed),
    archived: asCount(row?.archived),
    fading: asCount(row?.fading),
    retired: asCount(row?.retired),
  };
}

export class DurableMemoryMaintenanceService {
  private readonly now: () => Date;
  private readonly memoryHalfLifeDays: number;
  private readonly jokeHalfLifeDays: number;
  private readonly archiveMemoryBelowStrength: number;
  private readonly fadeJokeBelowStrength: number;
  private readonly retireJokeBelowStrength: number;
  private readonly maxRowsPerDomain: number;

  constructor(private readonly options: DurableMemoryMaintenanceOptions) {
    this.now = options.now ?? (() => new Date());
    this.memoryHalfLifeDays = options.memoryHalfLifeDays ?? 90;
    this.jokeHalfLifeDays = options.jokeHalfLifeDays ?? 30;
    this.archiveMemoryBelowStrength = options.archiveMemoryBelowStrength ?? 0.025;
    this.fadeJokeBelowStrength = options.fadeJokeBelowStrength ?? 0.25;
    this.retireJokeBelowStrength = options.retireJokeBelowStrength ?? 0.05;
    this.maxRowsPerDomain = options.maxRowsPerDomain ?? 250;

    if (!Number.isSafeInteger(this.memoryHalfLifeDays) || this.memoryHalfLifeDays < 7 ||
        this.memoryHalfLifeDays > 3_650 ||
        !Number.isSafeInteger(this.jokeHalfLifeDays) || this.jokeHalfLifeDays < 1 ||
        this.jokeHalfLifeDays > 3_650 ||
        !Number.isFinite(this.archiveMemoryBelowStrength) || this.archiveMemoryBelowStrength < 0 ||
        this.archiveMemoryBelowStrength > 0.25 ||
        !Number.isFinite(this.fadeJokeBelowStrength) || this.fadeJokeBelowStrength < 0.05 ||
        this.fadeJokeBelowStrength > 0.9 ||
        !Number.isFinite(this.retireJokeBelowStrength) || this.retireJokeBelowStrength < 0 ||
        this.retireJokeBelowStrength >= this.fadeJokeBelowStrength ||
        !Number.isSafeInteger(this.maxRowsPerDomain) || this.maxRowsPerDomain < 1 ||
        this.maxRowsPerDomain > 2_000) {
      throw new DurableMemoryMaintenanceError('invalid_session');
    }
  }

  async runForSession(identity: RuntimeSessionIdentity): Promise<DurableMemoryMaintenanceSummary> {
    if (!identity || !UUID_PATTERN.test(identity.id) || !UUID_PATTERN.test(identity.channelId) ||
        !UUID_PATTERN.test(identity.twitchAccountId) || typeof identity.broadcasterUserId !== 'string' ||
        identity.broadcasterUserId.trim().length < 1 || identity.broadcasterUserId.length > 64 ||
        !Number.isSafeInteger(identity.generation) || identity.generation < 1 ||
        !identity.leaseOwner || identity.desiredState !== 'running') {
      throw new DurableMemoryMaintenanceError('invalid_session');
    }

    const runAt = this.now();
    if (!Number.isFinite(runAt.getTime())) throw new DurableMemoryMaintenanceError('invalid_session');
    const client: PoolClient = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const scope = await client.query(
        `SELECT channel.id, account.owner_id AS "ownerId"
           FROM channels AS channel
           JOIN channel_sessions AS session
             ON session.id = $1 AND session.channel_id = channel.id
           JOIN twitch_accounts AS account
             ON account.id = session.twitch_account_id
           JOIN app_users AS owner ON owner.id = account.owner_id
          WHERE channel.id = $2 AND account.id = $3
            AND channel.broadcaster_id = $4
            AND session.desired_state = 'running'
            AND session.generation = $5
            AND session.lease_owner = $6
            AND session.lease_until > $7
            AND owner.status = 'active'
            AND account.auth_status = 'active'
            AND account.revoked_at IS NULL
          LIMIT 1
          FOR SHARE OF channel, session, account, owner`,
        [identity.id, identity.channelId, identity.twitchAccountId,
          identity.broadcasterUserId, identity.generation, identity.leaseOwner, runAt],
      );
      const ownerId = scope.rows[0]?.ownerId;
      if (typeof ownerId !== 'string') throw new DurableMemoryMaintenanceError('channel_scope_unavailable');

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1::text || \':\' || $2::text, 0))',
        [ownerId, identity.channelId],
      );

      const expired = await client.query(
        `WITH candidates AS (
           SELECT id
             FROM durable_memories
            WHERE owner_id = $1 AND channel_id = $2
              AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= $3
            ORDER BY expires_at ASC, id ASC
            LIMIT $4
            FOR UPDATE SKIP LOCKED
         )
         UPDATE durable_memories AS memory
            SET status = 'archived', updated_at = $3
           FROM candidates
          WHERE memory.id = candidates.id`,
        [ownerId, identity.channelId, runAt, this.maxRowsPerDomain],
      );

      const memories = await client.query(
        `WITH candidates AS (
           SELECT id,
                  strength * power(
                    0.5::numeric,
                    GREATEST(0, EXTRACT(EPOCH FROM (
                      $3::timestamptz - COALESCE(last_decayed_at, created_at)
                    ))) / ($4::numeric * 86400)
                  ) AS next_strength
             FROM durable_memories
            WHERE owner_id = $1 AND channel_id = $2
              AND status = 'active' AND is_pinned = FALSE AND kind <> 'golden'
              AND (expires_at IS NULL OR expires_at > $3)
              AND (last_decayed_at IS NULL OR last_decayed_at <= $3 - INTERVAL '1 day')
            ORDER BY COALESCE(last_decayed_at, created_at) ASC, id ASC
            LIMIT $5
            FOR UPDATE SKIP LOCKED
         ),
         changed AS (
           UPDATE durable_memories AS memory
              SET strength = round(GREATEST(0, candidates.next_strength), 3),
                  last_decayed_at = $3,
                  status = CASE
                    WHEN candidates.next_strength <= $6 THEN 'archived'
                    ELSE memory.status
                  END,
                  updated_at = $3
             FROM candidates
            WHERE memory.id = candidates.id
           RETURNING memory.status
         )
         SELECT COUNT(*)::int AS processed,
                COUNT(*) FILTER (WHERE status = 'archived')::int AS archived
           FROM changed`,
        [ownerId, identity.channelId, runAt, this.memoryHalfLifeDays,
          this.maxRowsPerDomain, this.archiveMemoryBelowStrength],
      );
      const memoryCounts = readCounts(memories.rows[0] as Record<string, unknown> | undefined);

      const jokes = await client.query(
        `WITH candidates AS (
           SELECT id,
                  strength * power(
                    0.5::numeric,
                    GREATEST(0, EXTRACT(EPOCH FROM (
                      $3::timestamptz - COALESCE(last_decayed_at, last_used_at, origin_timestamp, created_at)
                    ))) / ($4::numeric * 86400)
                  ) AS next_strength
             FROM durable_inside_jokes
            WHERE owner_id = $1 AND channel_id = $2
              AND status IN ('active', 'fading')
              AND (last_decayed_at IS NULL OR last_decayed_at <= $3 - INTERVAL '1 day')
            ORDER BY COALESCE(last_decayed_at, last_used_at, origin_timestamp, created_at) ASC, id ASC
            LIMIT $5
            FOR UPDATE SKIP LOCKED
         ),
         changed AS (
           UPDATE durable_inside_jokes AS joke
              SET strength = round(GREATEST(0, candidates.next_strength), 3),
                  last_decayed_at = $3,
                  status = CASE
                    WHEN candidates.next_strength <= $6 THEN 'retired'
                    WHEN candidates.next_strength <= $7 THEN 'fading'
                    ELSE joke.status
                  END,
                  updated_at = $3
             FROM candidates
            WHERE joke.id = candidates.id
           RETURNING joke.status
         )
         SELECT COUNT(*)::int AS processed,
                COUNT(*) FILTER (WHERE status = 'fading')::int AS fading,
                COUNT(*) FILTER (WHERE status = 'retired')::int AS retired
           FROM changed`,
        [ownerId, identity.channelId, runAt, this.jokeHalfLifeDays,
          this.maxRowsPerDomain, this.retireJokeBelowStrength, this.fadeJokeBelowStrength],
      );
      const jokeCounts = readCounts(jokes.rows[0] as Record<string, unknown> | undefined);

      const archivedEpisodes = await client.query(
        `WITH candidates AS (
           SELECT id
             FROM durable_episodes
            WHERE owner_id = $1 AND channel_id = $2
              AND retention = 'session' AND state <> 'archived'
              AND session_key IS DISTINCT FROM $3
            ORDER BY ended_at ASC, id ASC
            LIMIT $4
            FOR UPDATE SKIP LOCKED
         )
         UPDATE durable_episodes AS episode
            SET state = 'archived', updated_at = $5
           FROM candidates
          WHERE episode.id = candidates.id`,
        [ownerId, identity.channelId, identity.id, this.maxRowsPerDomain, runAt],
      );

      const deduplicatedMemories = await client.query(
        `WITH ranked AS (
           SELECT id,
                  FIRST_VALUE(id) OVER (
                    PARTITION BY kind, memory_type, subject,
                      COALESCE(subject_user_id, ''), COALESCE(subject_login, ''),
                      lower(regexp_replace(btrim(content), '\\s+', ' ', 'g'))
                    ORDER BY is_pinned DESC, is_verified DESC, strength DESC,
                      confidence DESC, created_at ASC, id ASC
                  ) AS keeper_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY kind, memory_type, subject,
                      COALESCE(subject_user_id, ''), COALESCE(subject_login, ''),
                      lower(regexp_replace(btrim(content), '\\s+', ' ', 'g'))
                    ORDER BY is_pinned DESC, is_verified DESC, strength DESC,
                      confidence DESC, created_at ASC, id ASC
                  ) AS ordinal
             FROM durable_memories
            WHERE owner_id = $1 AND channel_id = $2 AND status = 'active'
         ),
         duplicates AS (
           SELECT id, keeper_id
             FROM ranked
            WHERE ordinal > 1
            ORDER BY id ASC
            LIMIT $3
         ),
         groups AS (
           SELECT keeper_id, array_agg(id) AS duplicate_ids
             FROM duplicates
            GROUP BY keeper_id
         ),
         merged AS (
           UPDATE durable_memories AS keeper
              SET tags = ARRAY(
                    SELECT DISTINCT tag
                      FROM (
                        SELECT unnest(source.tags) AS tag
                          FROM durable_memories AS source
                         WHERE source.id = keeper.id
                            OR source.id = ANY(groups.duplicate_ids)
                      ) AS merged_tags
                     ORDER BY tag
                  ),
                  strength = (
                    SELECT MAX(source.strength) FROM durable_memories AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  confidence = (
                    SELECT MAX(source.confidence) FROM durable_memories AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  is_verified = EXISTS (
                    SELECT 1 FROM durable_memories AS source
                     WHERE (source.id = keeper.id OR source.id = ANY(groups.duplicate_ids))
                       AND source.is_verified
                  ),
                  is_pinned = EXISTS (
                    SELECT 1 FROM durable_memories AS source
                     WHERE (source.id = keeper.id OR source.id = ANY(groups.duplicate_ids))
                       AND source.is_pinned
                  ),
                  reference_count = (
                    SELECT SUM(source.reference_count) FROM durable_memories AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  last_referenced_at = (
                    SELECT MAX(source.last_referenced_at) FROM durable_memories AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  updated_at = $4
             FROM groups
            WHERE keeper.id = groups.keeper_id
           RETURNING keeper.id
         ),
         archived AS (
           UPDATE durable_memories AS duplicate
              SET status = 'archived',
                  provenance = duplicate.provenance || jsonb_build_object(
                    'deduplicatedInto', duplicates.keeper_id,
                    'deduplicatedAt', $4
                  ),
                  updated_at = $4
             FROM duplicates
            WHERE duplicate.id = duplicates.id
           RETURNING duplicate.id
         )
         SELECT COUNT(*)::int AS archived FROM archived`,
        [ownerId, identity.channelId, this.maxRowsPerDomain, runAt],
      );

      const deduplicatedJokes = await client.query(
        `WITH normalized AS (
           SELECT id, owner_id, channel_id,
                  lower(regexp_replace(btrim(punchline), '\\s+', ' ', 'g')) AS punchline_key,
                  lower(regexp_replace(btrim(context), '\\s+', ' ', 'g')) AS context_key,
                  array_to_string(
                    ARRAY(
                      SELECT lower(participant)
                        FROM unnest(participants) AS participant
                       ORDER BY lower(participant)
                    ),
                    E'\\x1f'
                  ) AS participants_key
             FROM durable_inside_jokes
            WHERE owner_id = $1 AND channel_id = $2 AND status IN ('active', 'fading')
         ),
         ranked AS (
           SELECT id,
                  FIRST_VALUE(id) OVER (
                    PARTITION BY punchline_key, context_key, participants_key
                    ORDER BY (status = 'active') DESC, strength DESC, usage_count DESC, created_at ASC, id ASC
                  ) AS keeper_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY punchline_key, context_key, participants_key
                    ORDER BY (status = 'active') DESC, strength DESC, usage_count DESC, created_at ASC, id ASC
                  ) AS ordinal
             FROM normalized
             JOIN durable_inside_jokes USING (id)
         ),
         duplicates AS (
           SELECT id, keeper_id
             FROM ranked
            WHERE ordinal > 1
            ORDER BY id ASC
            LIMIT $3
         ),
         groups AS (
           SELECT keeper_id, array_agg(id) AS duplicate_ids
             FROM duplicates
            GROUP BY keeper_id
         ),
         merged AS (
           UPDATE durable_inside_jokes AS keeper
              SET strength = (
                    SELECT MAX(source.strength) FROM durable_inside_jokes AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  usage_count = (
                    SELECT SUM(source.usage_count) FROM durable_inside_jokes AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  last_used_at = (
                    SELECT MAX(source.last_used_at) FROM durable_inside_jokes AS source
                     WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                  ),
                  participants = ARRAY(
                    SELECT DISTINCT participant
                      FROM (
                        SELECT unnest(source.participants) AS participant
                          FROM durable_inside_jokes AS source
                         WHERE source.id = keeper.id OR source.id = ANY(groups.duplicate_ids)
                      ) AS merged_participants
                     ORDER BY participant
                  ),
                  updated_at = $4
             FROM groups
            WHERE keeper.id = groups.keeper_id
           RETURNING keeper.id
         ),
         archived AS (
           UPDATE durable_inside_jokes AS duplicate
              SET status = 'retired',
                  provenance = duplicate.provenance || jsonb_build_object(
                    'deduplicatedInto', duplicates.keeper_id,
                    'deduplicatedAt', $4
                  ),
                  updated_at = $4
             FROM duplicates
            WHERE duplicate.id = duplicates.id
           RETURNING duplicate.id
         )
         SELECT COUNT(*)::int AS retired FROM archived`,
        [ownerId, identity.channelId, this.maxRowsPerDomain, runAt],
      );

      const memoryDedupeCount = asCount((deduplicatedMemories.rows[0] as Record<string, unknown> | undefined)?.archived);
      const jokeDedupeCount = asCount((deduplicatedJokes.rows[0] as Record<string, unknown> | undefined)?.retired);
      const summary: DurableMemoryMaintenanceSummary = {
        schemaVersion: 1,
        ownerId,
        channelId: identity.channelId,
        runAt: runAt.toISOString(),
        expiredMemories: expired.rowCount ?? 0,
        decayedMemories: memoryCounts.processed,
        archivedWeakMemories: memoryCounts.archived,
        decayedJokes: jokeCounts.processed,
        fadedJokes: jokeCounts.fading,
        retiredJokes: jokeCounts.retired,
        archivedSessionEpisodes: archivedEpisodes.rowCount ?? 0,
        deduplicatedMemories: memoryDedupeCount,
        deduplicatedJokes: jokeDedupeCount,
        deletedRows: 0,
      };
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof DurableMemoryMaintenanceError) throw error;
      throw new DurableMemoryMaintenanceError('database_unavailable');
    } finally {
      client.release();
    }
  }
}
