import type { Pool } from 'pg';

export type MemoryRelationship = 'stranger' | 'acquaintance' | 'regular' | 'friend' | 'inner_circle';
export type MemoryJokeStatus = 'active' | 'fading' | 'retired';
export type MemoryEpisodeKind =
  | 'conversation' | 'shared_joke' | 'milestone' | 'conflict' | 'achievement'
  | 'callback' | 'stream_event' | 'relationship' | 'agent_interaction' | 'other';
export type MemoryEpisodeState = 'open' | 'retained' | 'compacted' | 'archived';

export interface DurableProfileInput {
  twitchUserId: string;
  username: string;
  displayName?: string;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  totalMessages?: number;
  messagesThisSession?: number;
  relationship?: MemoryRelationship;
  rapportScore?: number;
  traits?: string[];
  interests?: string[];
  knownFacts?: string[];
  sharedJokes?: string[];
  interactionHistory?: Array<{ timestamp: string; type: string; summary: string }>;
  notes?: string;
  isVip?: boolean;
  isBlocked?: boolean;
  provenance?: Record<string, unknown>;
  importedFromId?: string | null;
}

export interface DurableJokeInput {
  origin?: string;
  originTimestamp?: string | null;
  punchline: string;
  context?: string;
  participants?: string[];
  variations?: Array<{ text: string; timestamp: string }>;
  usageCount?: number;
  lastUsedAt?: string | null;
  lastDecayedAt?: string | null;
  strength?: number;
  status?: MemoryJokeStatus;
  provenance?: Record<string, unknown>;
  importedFromId?: string | null;
}

export interface DurableEpisodeInput {
  sessionKey?: string | null;
  title: string;
  summary: string;
  topics?: string[];
  participants?: Array<{ type: 'streamer' | 'viewer' | 'bot' | 'system'; displayName: string }>;
  kind?: MemoryEpisodeKind;
  startedAt: string;
  endedAt: string;
  significance?: number;
  confidence?: number;
  humanEvidence?: boolean;
  streamerInvolved?: boolean;
  agentRole?: { botNames: string[]; sends: number } | null;
  evidenceMomentIds?: string[];
  evidenceLines?: string[];
  relatedEpisodeIds?: string[];
  eventData?: Record<string, unknown> | null;
  retention?: 'persistent' | 'session';
  state?: MemoryEpisodeState;
  isPinned?: boolean;
  provenance?: Record<string, unknown>;
  importedFromId?: string | null;
}

export class DurableMemoryDomainError extends Error {
  override readonly name = 'DurableMemoryDomainError';
  constructor(readonly code: 'invalid_input' | 'channel_scope_unavailable' | 'record_not_found') {
    super(code);
  }
}

const RELATIONSHIPS: readonly MemoryRelationship[] =
  ['stranger', 'acquaintance', 'regular', 'friend', 'inner_circle'];
const JOKE_STATUSES: readonly MemoryJokeStatus[] = ['active', 'fading', 'retired'];
const EPISODE_KINDS: readonly MemoryEpisodeKind[] = [
  'conversation', 'shared_joke', 'milestone', 'conflict', 'achievement',
  'callback', 'stream_event', 'relationship', 'agent_interaction', 'other',
];
const EPISODE_STATES: readonly MemoryEpisodeState[] = ['open', 'retained', 'compacted', 'archived'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function boundedText(value: unknown, max: number, required = false): string | null {
  if (typeof value !== 'string') return required ? null : '';
  const text = value.trim();
  return text.length > max || (required && !text) ? null : text;
}
function boundedArray(value: unknown, maxItems: number, maxText: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const items = value.map((item) => boundedText(item, maxText, true));
  return items.some((item) => item === null) ? null : items as string[];
}
function finiteNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}
function boundedScore(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}
function isoOrNull(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}
function boundedJson(value: unknown, maxBytes: number): Record<string, unknown> | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  try { return JSON.stringify(value).length <= maxBytes ? value : null; } catch { return null; }
}

export class PostgresDurableMemoryDomainRepository {
  constructor(private readonly pool: Pool) {}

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
    if (result.rowCount !== 1) throw new DurableMemoryDomainError('channel_scope_unavailable');
  }

  async listProfiles(ownerId: string, channelId: string, limit = 50): Promise<Record<string, unknown>[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DurableMemoryDomainError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `SELECT twitch_user_id AS "twitchUserId", username, display_name AS "displayName",
              first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt",
              total_messages AS "totalMessages", messages_this_session AS "messagesThisSession",
              relationship, rapport_score AS "rapportScore", traits, interests,
              known_facts AS "knownFacts", shared_jokes AS "sharedJokes",
              interaction_history AS "interactionHistory", notes, is_vip AS "isVip",
              is_blocked AS "isBlocked", provenance, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM durable_user_profiles
        WHERE owner_id = $1 AND channel_id = $2
        ORDER BY last_seen_at DESC NULLS LAST, updated_at DESC
        LIMIT $3`,
      [ownerId, channelId, limit],
    );
    return result.rows.map((row) => ({
      ...row,
      rapportScore: finiteNumber(row.rapportScore, 50),
    }));
  }

  async upsertProfile(ownerId: string, channelId: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(value)) throw new DurableMemoryDomainError('invalid_input');
    const allowed = new Set([
      'twitchUserId', 'username', 'displayName', 'firstSeenAt', 'lastSeenAt',
      'totalMessages', 'messagesThisSession', 'relationship', 'rapportScore', 'traits',
      'interests', 'knownFacts', 'sharedJokes', 'interactionHistory', 'notes',
      'isVip', 'isBlocked', 'provenance', 'importedFromId',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw new DurableMemoryDomainError('invalid_input');
    const twitchUserId = boundedText(value.twitchUserId, 64, true);
    const username = boundedText(value.username, 100, true);
    const displayName = boundedText(value.displayName ?? '', 100);
    const firstSeenAt = isoOrNull(value.firstSeenAt);
    const lastSeenAt = isoOrNull(value.lastSeenAt);
    const traits = boundedArray(value.traits, 30, 60);
    const interests = boundedArray(value.interests, 30, 80);
    const knownFacts = boundedArray(value.knownFacts, 30, 300);
    const sharedJokes = boundedArray(value.sharedJokes, 30, 300);
    const notes = boundedText(value.notes ?? '', 4_000);
    const provenance = boundedJson(value.provenance, 4_000);
    const importedFromId = value.importedFromId == null ? null : boundedText(value.importedFromId, 200, true);
    const relationship = value.relationship ?? 'stranger';
    const rapportScore = value.rapportScore ?? 50;
    const totalMessages = value.totalMessages ?? 0;
    const messagesThisSession = value.messagesThisSession ?? 0;
    const history = value.interactionHistory ?? [];
    const booleansValid = ['isVip', 'isBlocked'].every((key) => value[key] === undefined || typeof value[key] === 'boolean');
    const numberValid = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    if (!twitchUserId || !username || displayName === null || firstSeenAt === undefined || lastSeenAt === undefined ||
        !traits || !interests || !knownFacts || !sharedJokes || notes === null || !provenance ||
        value.importedFromId != null && importedFromId === null || !RELATIONSHIPS.includes(relationship as MemoryRelationship) ||
        typeof rapportScore !== 'number' || !Number.isFinite(rapportScore) || rapportScore < 0 || rapportScore > 100 ||
        !numberValid(totalMessages) || !numberValid(messagesThisSession) || !Array.isArray(history) || history.length > 50 ||
        !history.every((item) => isRecord(item) && typeof item.type === 'string' && item.type.length <= 40 &&
          typeof item.summary === 'string' && item.summary.length <= 500 && isoOrNull(item.timestamp) !== undefined && isoOrNull(item.timestamp) !== null) ||
        !booleansValid) throw new DurableMemoryDomainError('invalid_input');
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `INSERT INTO durable_user_profiles (
         owner_id, channel_id, twitch_user_id, username, display_name, first_seen_at, last_seen_at,
         total_messages, messages_this_session, relationship, rapport_score, traits, interests,
         known_facts, shared_jokes, interaction_history, notes, is_vip, is_blocked, provenance, imported_from_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, $19, $20::jsonb, $21)
       ON CONFLICT (owner_id, channel_id, twitch_user_id) DO UPDATE SET
         username = EXCLUDED.username, display_name = EXCLUDED.display_name,
         first_seen_at = COALESCE(durable_user_profiles.first_seen_at, EXCLUDED.first_seen_at),
         last_seen_at = GREATEST(durable_user_profiles.last_seen_at, EXCLUDED.last_seen_at),
         total_messages = EXCLUDED.total_messages, messages_this_session = EXCLUDED.messages_this_session,
         relationship = EXCLUDED.relationship, rapport_score = EXCLUDED.rapport_score,
         traits = EXCLUDED.traits, interests = EXCLUDED.interests, known_facts = EXCLUDED.known_facts,
         shared_jokes = EXCLUDED.shared_jokes, interaction_history = EXCLUDED.interaction_history,
         notes = EXCLUDED.notes, is_vip = EXCLUDED.is_vip, is_blocked = EXCLUDED.is_blocked,
         provenance = EXCLUDED.provenance, updated_at = NOW()
       RETURNING id, twitch_user_id AS "twitchUserId", username, display_name AS "displayName",
                 first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt",
                 total_messages AS "totalMessages", messages_this_session AS "messagesThisSession",
                 relationship, rapport_score AS "rapportScore", traits, interests,
                 known_facts AS "knownFacts", shared_jokes AS "sharedJokes",
                 interaction_history AS "interactionHistory", notes, is_vip AS "isVip",
                 is_blocked AS "isBlocked", provenance, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [
        ownerId, channelId, twitchUserId, username, displayName, firstSeenAt, lastSeenAt,
        totalMessages, messagesThisSession, relationship, rapportScore, traits, interests,
        knownFacts, sharedJokes, JSON.stringify(history), notes, value.isVip === true,
        value.isBlocked === true, JSON.stringify(provenance), importedFromId,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('durable_profile_upsert_returned_no_row');
    return row;
  }

  async savePersonality(
    ownerId: string, channelId: string, state: Record<string, unknown>, provenance: Record<string, unknown> = {},
  ): Promise<void> {
    if (!isRecord(state) || JSON.stringify(state).length > 16_000 || !isRecord(provenance) ||
        JSON.stringify(provenance).length > 4_000) throw new DurableMemoryDomainError('invalid_input');
    await this.assertChannelScope(ownerId, channelId);
    await this.pool.query(
      `INSERT INTO durable_personality_states (owner_id, channel_id, state, provenance, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, NOW())
       ON CONFLICT (owner_id, channel_id) DO UPDATE SET
         state = EXCLUDED.state, provenance = EXCLUDED.provenance, state_version = durable_personality_states.state_version + 1,
         updated_at = NOW()`,
      [ownerId, channelId, JSON.stringify(state), JSON.stringify(provenance)],
    );
  }

  async readPersonality(ownerId: string, channelId: string): Promise<Record<string, unknown> | null> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `SELECT state, state_version AS "stateVersion", provenance, updated_at AS "updatedAt"
         FROM durable_personality_states WHERE owner_id = $1 AND channel_id = $2 LIMIT 1`,
      [ownerId, channelId],
    );
    return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  async createJoke(ownerId: string, channelId: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(value)) throw new DurableMemoryDomainError('invalid_input');
    const allowed = new Set([
      'origin', 'originTimestamp', 'punchline', 'context', 'participants', 'variations',
      'usageCount', 'lastUsedAt', 'lastDecayedAt', 'strength', 'status', 'provenance', 'importedFromId',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw new DurableMemoryDomainError('invalid_input');
    const origin = boundedText(value.origin ?? '', 500);
    const originTimestamp = isoOrNull(value.originTimestamp);
    const punchline = boundedText(value.punchline, 1_000, true);
    const context = boundedText(value.context ?? '', 2_000);
    const participants = boundedArray(value.participants, 30, 100);
    const variations = value.variations ?? [];
    const usageCount = value.usageCount ?? 0;
    const lastUsedAt = isoOrNull(value.lastUsedAt);
    const lastDecayedAt = isoOrNull(value.lastDecayedAt);
    const strength = boundedScore(value.strength, 0.5);
    const status = value.status ?? 'active';
    const provenance = boundedJson(value.provenance, 4_000);
    const importedFromId = value.importedFromId == null ? null : boundedText(value.importedFromId, 200, true);
    if (origin === null || originTimestamp === undefined || !punchline || context === null || !participants ||
        !Array.isArray(variations) || variations.length > 30 ||
        !variations.every((item) => isRecord(item) && boundedText(item.text, 500, true) !== null &&
          isoOrNull(item.timestamp) !== undefined && isoOrNull(item.timestamp) !== null) ||
        typeof usageCount !== 'number' || !Number.isSafeInteger(usageCount) || usageCount < 0 ||
        lastUsedAt === undefined || lastDecayedAt === undefined || strength === null ||
        !JOKE_STATUSES.includes(status as MemoryJokeStatus) || !provenance || value.importedFromId != null && importedFromId === null) {
      throw new DurableMemoryDomainError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `INSERT INTO durable_inside_jokes (
         owner_id, channel_id, origin, origin_timestamp, punchline, context, participants,
         variations, usage_count, last_used_at, last_decayed_at, strength, status,
         provenance, imported_from_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14::jsonb, $15)
       RETURNING id, origin, origin_timestamp AS "originTimestamp", punchline, context,
                 participants, variations, usage_count AS "usageCount", last_used_at AS "lastUsedAt",
                 last_decayed_at AS "lastDecayedAt", strength, status, provenance,
                 imported_from_id AS "importedFromId", created_at AS "createdAt"`,
      [
        ownerId, channelId, origin, originTimestamp, punchline, context, participants,
        JSON.stringify(variations), usageCount, lastUsedAt, lastDecayedAt, strength,
        status, JSON.stringify(provenance), importedFromId,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('durable_joke_insert_returned_no_row');
    return row;
  }

  async createEpisode(ownerId: string, channelId: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(value)) throw new DurableMemoryDomainError('invalid_input');
    const allowed = new Set([
      'sessionKey', 'title', 'summary', 'topics', 'participants', 'kind', 'startedAt', 'endedAt',
      'significance', 'confidence', 'humanEvidence', 'streamerInvolved', 'agentRole',
      'evidenceMomentIds', 'evidenceLines', 'relatedEpisodeIds', 'eventData', 'retention',
      'state', 'isPinned', 'provenance', 'importedFromId',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw new DurableMemoryDomainError('invalid_input');
    const sessionKey = value.sessionKey == null ? null : boundedText(value.sessionKey, 200, true);
    const title = boundedText(value.title, 300, true);
    const summary = boundedText(value.summary, 4_000, true);
    const topics = boundedArray(value.topics, 30, 80);
    const evidenceMomentIds = boundedArray(value.evidenceMomentIds, 100, 200);
    const evidenceLines = boundedArray(value.evidenceLines, 30, 500);
    const relatedEpisodeIds = boundedArray(value.relatedEpisodeIds, 50, 200);
    const startedAt = isoOrNull(value.startedAt);
    const endedAt = isoOrNull(value.endedAt);
    const significance = boundedScore(value.significance, 0.5);
    const confidence = boundedScore(value.confidence, 0.5);
    const kind = value.kind ?? 'other';
    const retention = value.retention ?? 'persistent';
    const state = value.state ?? 'retained';
    const provenance = boundedJson(value.provenance, 4_000);
    const agentRole = value.agentRole === undefined || value.agentRole === null ? null : boundedJson(value.agentRole, 1_000);
    const eventData = value.eventData === undefined || value.eventData === null ? null : boundedJson(value.eventData, 2_000);
    const participants = value.participants ?? [];
    const importedFromId = value.importedFromId == null ? null : boundedText(value.importedFromId, 200, true);
    if (sessionKey === null && value.sessionKey != null || !title || !summary || !topics || !evidenceMomentIds ||
        !evidenceLines || !relatedEpisodeIds || startedAt === undefined || !startedAt ||
        endedAt === undefined || !endedAt || Date.parse(endedAt) < Date.parse(startedAt) ||
        significance === null || confidence === null || !EPISODE_KINDS.includes(kind as MemoryEpisodeKind) ||
        !['persistent', 'session'].includes(String(retention)) || !EPISODE_STATES.includes(state as MemoryEpisodeState) ||
        !provenance || agentRole === null && value.agentRole != null || eventData === null && value.eventData != null ||
        !Array.isArray(participants) || participants.length > 30 ||
        !participants.every((item) => isRecord(item) &&
          ['streamer', 'viewer', 'bot', 'system'].includes(String(item.type)) &&
          boundedText(item.displayName, 100, true) !== null) ||
        (value.humanEvidence !== undefined && typeof value.humanEvidence !== 'boolean') ||
        (value.streamerInvolved !== undefined && typeof value.streamerInvolved !== 'boolean') ||
        (value.isPinned !== undefined && typeof value.isPinned !== 'boolean') ||
        value.importedFromId != null && importedFromId === null) throw new DurableMemoryDomainError('invalid_input');

    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `INSERT INTO durable_episodes (
         owner_id, channel_id, session_key, title, summary, topics, participants, kind,
         started_at, ended_at, significance, confidence, human_evidence, streamer_involved,
         agent_role, evidence_moment_ids, evidence_lines, related_episode_ids, event_data,
         retention, state, is_pinned, provenance, imported_from_id
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14,
         $15::jsonb, $16, $17, $18, $19::jsonb, $20, $21, $22, $23::jsonb, $24
       )
       RETURNING id, session_key AS "sessionKey", title, summary, topics, participants, kind,
                 started_at AS "startedAt", ended_at AS "endedAt", significance, confidence,
                 human_evidence AS "humanEvidence", streamer_involved AS "streamerInvolved",
                 agent_role AS "agentRole", evidence_moment_ids AS "evidenceMomentIds",
                 evidence_lines AS "evidenceLines", related_episode_ids AS "relatedEpisodeIds",
                 event_data AS "eventData", retention, state, is_pinned AS "isPinned",
                 provenance, imported_from_id AS "importedFromId", recall_count AS "recallCount",
                 created_at AS "createdAt", last_recalled_at AS "lastRecalledAt"`,
      [
        ownerId, channelId, sessionKey, title, summary, topics, JSON.stringify(participants),
        kind, startedAt, endedAt, significance, confidence, value.humanEvidence !== false,
        value.streamerInvolved === true, agentRole ? JSON.stringify(agentRole) : null,
        evidenceMomentIds, evidenceLines, relatedEpisodeIds, eventData ? JSON.stringify(eventData) : null,
        retention, state, value.isPinned === true, JSON.stringify(provenance), importedFromId,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('durable_episode_insert_returned_no_row');
    return row;
  }

  async listJokes(ownerId: string, channelId: string, limit = 12): Promise<Record<string, unknown>[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new DurableMemoryDomainError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `SELECT id, origin, origin_timestamp AS "originTimestamp", punchline, context,
              participants, variations, usage_count AS "usageCount", last_used_at AS "lastUsedAt",
              last_decayed_at AS "lastDecayedAt", strength, status, provenance,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM durable_inside_jokes
        WHERE owner_id = $1 AND channel_id = $2 AND status <> 'retired'
        ORDER BY (status = 'active') DESC, strength DESC, last_used_at DESC NULLS LAST
        LIMIT $3`,
      [ownerId, channelId, limit],
    );
    return result.rows;
  }

  async listEpisodes(
    ownerId: string, channelId: string, currentSessionKey?: string, limit = 12,
  ): Promise<Record<string, unknown>[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        (currentSessionKey !== undefined && (typeof currentSessionKey !== 'string' || currentSessionKey.length > 200))) {
      throw new DurableMemoryDomainError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `SELECT id, session_key AS "sessionKey", title, summary, topics, participants, kind,
              started_at AS "startedAt", ended_at AS "endedAt", significance, confidence,
              human_evidence AS "humanEvidence", streamer_involved AS "streamerInvolved",
              agent_role AS "agentRole", evidence_moment_ids AS "evidenceMomentIds",
              evidence_lines AS "evidenceLines", related_episode_ids AS "relatedEpisodeIds",
              event_data AS "eventData", retention, state, is_pinned AS "isPinned",
              provenance, recall_count AS "recallCount", last_recalled_at AS "lastRecalledAt",
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM durable_episodes
        WHERE owner_id = $1 AND channel_id = $2
          AND state IN ('retained', 'compacted')
          AND (retention = 'persistent' OR (retention = 'session' AND session_key = $3))
        ORDER BY is_pinned DESC, significance DESC, ended_at DESC
        LIMIT $4`,
      [ownerId, channelId, currentSessionKey ?? null, limit],
    );
    return result.rows.map((row) => ({
      ...row,
      significance: finiteNumber(row.significance, 0.5),
      confidence: finiteNumber(row.confidence, 0.5),
    }));
  }

  async markEpisodeRecalled(ownerId: string, channelId: string, episodeId: string): Promise<boolean> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `UPDATE durable_episodes
          SET recall_count = recall_count + 1, last_recalled_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND channel_id = $3
          AND state IN ('retained', 'compacted')`,
      [episodeId, ownerId, channelId],
    );
    return result.rowCount === 1;
  }

  async retireJoke(ownerId: string, channelId: string, jokeId: string): Promise<boolean> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `UPDATE durable_inside_jokes
          SET status = 'retired', updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND status <> 'retired'`,
      [jokeId, ownerId, channelId],
    );
    return result.rowCount === 1;
  }

  async archiveEpisode(ownerId: string, channelId: string, episodeId: string): Promise<boolean> {
    await this.assertChannelScope(ownerId, channelId);
    const result = await this.pool.query(
      `UPDATE durable_episodes
          SET state = 'archived', updated_at = NOW()
        WHERE id = $1 AND owner_id = $2 AND channel_id = $3 AND state <> 'archived'`,
      [episodeId, ownerId, channelId],
    );
    return result.rowCount === 1;
  }

  async createMemoryLink(
    ownerId: string, channelId: string,
    sourceMemoryId: string, targetMemoryId: string,
    relation: 'related' | 'supports' | 'contradicts' | 'callback',
  ): Promise<void> {
    if (!sourceMemoryId || !targetMemoryId || sourceMemoryId === targetMemoryId ||
        !['related', 'supports', 'contradicts', 'callback'].includes(relation)) {
      throw new DurableMemoryDomainError('invalid_input');
    }
    await this.assertChannelScope(ownerId, channelId);
    await this.pool.query(
      `INSERT INTO durable_memory_links (owner_id, channel_id, source_memory_id, target_memory_id, relation)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_id, channel_id, source_memory_id, target_memory_id, relation) DO NOTHING`,
      [ownerId, channelId, sourceMemoryId, targetMemoryId, relation],
    );
  }
}
