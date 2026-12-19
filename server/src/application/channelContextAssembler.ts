import type { Pool } from 'pg';
import type { OutboxDispatchEvent } from './outboxDispatcher.js';

export type ChannelContextAssemblyErrorCode =
  | 'invalid_event' | 'unsupported_event' | 'invalid_event_payload'
  | 'context_not_found' | 'database_unavailable';

export class ChannelContextAssemblyError extends Error {
  override readonly name = 'ChannelContextAssemblyError';
  constructor(readonly code: ChannelContextAssemblyErrorCode) {
    super('Channel context assembly failed: ' + code);
  }
}

export interface ChannelContextChatMessage {
  eventId: string;
  messageId: string;
  userId: string;
  login: string;
  displayName: string;
  role: 'streamer' | 'bot' | 'viewer';
  text: string;
  timestamp: string;
  replyTo: { login: string; text: string } | null;
}

export interface ChannelContextPersona {
  identityMode: 'admit' | 'custom';
  identityStory: string;
  activePersonaId: string | null;
  customDirectives: string;
  additionalInstructions: string;
  humorLevel: number;
  chaosLevel: number;
  activeProfiles: string[];
  primaryProfile: string;
  emoteDensity: 'minimal' | 'moderate' | 'heavy';
  toxicityFilter: 'family' | 'standard' | 'unfiltered';
  lengthPreference: string;
  generationMode: string;
}

export interface ChannelContextParticipation {
  profile: 'standard' | 'stream_companion';
  manualMode: 'auto' | 'quiet' | 'direct_only';
  awarenessEnabled: boolean;
  globalStop: boolean;
  quietUntil?: string | null;
  streamCompanionLimits: {
    messagesPerHour: 30;
    messagesPerTenMinutes: 8;
    openerCooldownMs: 90_000;
    followupCooldownMs: 15_000;
    maxFollowups: 2;
  } | null;
}

export interface ChannelContextTranscriptSegment {
  id: string;
  text: string;
  startedAt: string;
  endedAt: string;
}

export interface ChannelMemoryContext {
  schemaVersion: 1;
  contextBlock: string;
  estimatedTokens: number;
  counts: { memories: number; profiles: number; jokes: number; episodes: number };
}

export interface ChannelContext {
  schemaVersion: 4;
  /** Internal owner scope used only by server repositories; never forwarded to model prompts. */
  ownerId: string;
  memory: ChannelMemoryContext;
  event: {
    id: string;
    type: 'twitch.chat.message.received' | 'twitch.stream.transcript.finalized';
    createdAt: string;
    currentMessage: ChannelContextChatMessage | null;
    transcriptSegment: (ChannelContextTranscriptSegment & { speakerAttribution: 'unknown' }) | null;
    transcriptStreamId: string | null;
  };
  channel: { id: string; broadcasterId: string; login: string; displayName: string; language: string };
  session: { id: string; generation: number; startedAt: string | null; chatStatus: string };
  bot: { userId: string; login: string; displayName: string; authorizationStatus: 'active' | 'reauth_required' | 'revoked' };
  persona: ChannelContextPersona;
  participation: ChannelContextParticipation;
  recentChat: ChannelContextChatMessage[];
  /** Transient in-memory transcript text only; raw audio is never attached. */
  streamMedia?: { transcript: ChannelContextTranscriptSegment[] };
  streamMetadata: {
    availability: 'not_collected' | 'unknown' | 'offline' | 'live';
    observedAt: string | null;
    ageMs: number | null;
    streamId: string | null;
    title: string | null;
    category: string | null;
    gameId: string | null;
    startedAt: string | null;
    viewerCount: number | null;
    language: string | null;
    tags: string[];
    channelTitle: string | null;
    channelCategory: string | null;
    channelCategoryId: string | null;
    broadcasterLanguage: string | null;
    channelTags: string[];
    contentClassificationLabels: string[];
  };
  limits: { maxRecentMessages: number; maxMessageCharacters: number; maxTotalChatCharacters: number };
  ai: { enabled: boolean };
  settings: { configured: boolean; updatedAt: string | null };
}

export interface ChannelContextAssemblerConfig { maxRecentMessages?: number; maxStreamMetadataAgeMs?: number; }

interface ChannelSettingsRow {
  ownerId: string;
  sessionId: string;
  generation: number | string;
  sessionStartedAt: Date | string | null;
  chatStatus: string;
  channelId: string;
  broadcasterId: string;
  channelLogin: string;
  channelDisplayName: string;
  language: string | null;
  personaConfig: unknown;
  participationConfig: unknown;
  aiConfig: unknown;
  settingsUpdatedAt: Date | string | null;
  botUserId: string;
  botLogin: string;
  botDisplayName: string;
  botAuthStatus: string;
  botRevokedAt: Date | string | null;
  streamStatus?: string | null;
  streamObservedAt?: Date | string | null;
  streamId?: string | null;
  streamTitle?: string | null;
  streamCategoryId?: string | null;
  streamCategoryName?: string | null;
  streamLanguage?: string | null;
  streamStartedAt?: Date | string | null;
  viewerCount?: number | string | null;
  streamTags?: string[] | null;
  channelTitle?: string | null;
  channelCategoryId?: string | null;
  channelCategoryName?: string | null;
  broadcasterLanguage?: string | null;
  channelTags?: string[] | null;
  contentClassificationLabels?: string[] | null;
}
interface RecentOutboxRow { id: string; createdAt: Date | string; payload: unknown; }
interface ParsedEvent {
  sessionId: string;
  generation: number;
  eventType: 'twitch.chat.message.received' | 'twitch.stream.transcript.finalized';
  message: Record<string, unknown> | null;
  transcriptSegment: ChannelContextTranscriptSegment | null;
  transcriptStreamId: string | null;
  createdAt: string;
}

const CHAT_EVENT_TYPE = 'twitch.chat.message.received';
const TRANSCRIPT_EVENT_TYPE = 'twitch.stream.transcript.finalized';
const MAX_TRANSCRIPT_SEGMENT_AGE_MS = 90_000;
const MAX_TRANSCRIPT_SEGMENT_DURATION_MS = 60_000;
const DEFAULT_MAX_RECENT_MESSAGES = 25;
const MAX_RECENT_MESSAGES = 50;
const MAX_MESSAGE_CHARACTERS = 1_200;
const MAX_TOTAL_CHAT_CHARACTERS = 12_000;
const MAX_PERSONA_TEXT = 4_000;
const DEFAULT_MAX_STREAM_METADATA_AGE_MS = 180_000;
const MAX_STREAM_TAGS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch { return null; }
}
function boundedText(value: unknown, maximum: number, fallback = ''): string {
  return typeof value === 'string' ? value.trim().slice(0, maximum) : fallback;
}
function requiredText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
function finiteInteger(value: unknown, minimum: number, maximum: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}
function validEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}
function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseEvent(event: OutboxDispatchEvent): ParsedEvent {
  if (
    !event || typeof event.id !== 'string' || !event.id.trim() ||
    typeof event.aggregateId !== 'string' || !event.aggregateId.trim() ||
    typeof event.createdAt !== 'string'
  ) throw new ChannelContextAssemblyError('invalid_event');
  if (event.aggregateType !== 'channel_session' ||
      (event.eventType !== CHAT_EVENT_TYPE && event.eventType !== TRANSCRIPT_EVENT_TYPE)) {
    throw new ChannelContextAssemblyError('unsupported_event');
  }
  const createdAt = toIso(event.createdAt);
  const payload = asRecord(event.payload);
  const generation = payload?.generation;
  if (!createdAt || !payload || payload.sessionId !== event.aggregateId ||
      !Number.isSafeInteger(generation) || Number(generation) < 1) {
    throw new ChannelContextAssemblyError('invalid_event_payload');
  }

  if (event.eventType === CHAT_EVENT_TYPE) {
    const message = asRecord(payload.message);
    if (!message) throw new ChannelContextAssemblyError('invalid_event_payload');
    return {
      sessionId: event.aggregateId,
      generation: Number(generation),
      eventType: CHAT_EVENT_TYPE,
      message,
      transcriptSegment: null,
      transcriptStreamId: null,
      createdAt,
    };
  }

  const streamId = requiredText(payload.streamId);
  const rawSegment = asRecord(payload.segment);
  const segmentId = requiredText(rawSegment?.id);
  const text = requiredText(rawSegment?.text);
  const startedAt = toIso(typeof rawSegment?.startedAt === 'string' ? rawSegment.startedAt : null);
  const endedAt = toIso(typeof rawSegment?.endedAt === 'string' ? rawSegment.endedAt : null);
  if (!streamId || streamId.length > 100 || !rawSegment || !segmentId ||
      !/^[A-Za-z0-9._:-]{1,80}$/.test(segmentId) || !text || text.length > MAX_MESSAGE_CHARACTERS ||
      !startedAt || !endedAt) {
    throw new ChannelContextAssemblyError('invalid_event_payload');
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  const ageMs = Date.now() - endMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs ||
      endMs - startMs > MAX_TRANSCRIPT_SEGMENT_DURATION_MS ||
      ageMs < -10_000 || ageMs > MAX_TRANSCRIPT_SEGMENT_AGE_MS) {
    throw new ChannelContextAssemblyError('invalid_event_payload');
  }
  return {
    sessionId: event.aggregateId,
    generation: Number(generation),
    eventType: TRANSCRIPT_EVENT_TYPE,
    message: null,
    transcriptSegment: {
      id: segmentId,
      text: text.slice(0, MAX_MESSAGE_CHARACTERS),
      startedAt,
      endedAt,
    },
    transcriptStreamId: streamId,
    createdAt,
  };
}

function normalizePersona(value: unknown): ChannelContextPersona {
  const outer = asRecord(value) ?? {};
  const config = asRecord(outer.config) ?? outer;
  const profiles = Array.isArray(config.activeProfiles)
    ? config.activeProfiles.filter((item): item is string =>
        typeof item === 'string' && item.trim().length > 0)
      .slice(0, 12).map((item) => item.trim().slice(0, 60))
    : ['Hype', 'Analyst', 'Gremlin'];
  return {
    identityMode: validEnum(outer.botIdentityMode, ['admit', 'custom'] as const, 'admit'),
    identityStory: boundedText(outer.botIdentityStory ?? outer.identityStory, MAX_PERSONA_TEXT),
    activePersonaId: boundedText(outer.activePersonaId, 120) || null,
    customDirectives: boundedText(config.customDirectives, MAX_PERSONA_TEXT),
    additionalInstructions: boundedText(config.additionalInstructions, MAX_PERSONA_TEXT),
    humorLevel: finiteInteger(config.humorLevel, 0, 100, 50),
    chaosLevel: finiteInteger(config.chaosLevel, 0, 100, 50),
    activeProfiles: profiles,
    primaryProfile: boundedText(config.primaryProfile, 60) || profiles[0] || 'Hype',
    emoteDensity: validEnum(config.emoteDensity, ['minimal', 'moderate', 'heavy'] as const, 'moderate'),
    toxicityFilter: validEnum(config.toxicityFilter, ['family', 'standard', 'unfiltered'] as const, 'standard'),
    lengthPreference: boundedText(config.lengthPreference, 40) || 'short',
    generationMode: boundedText(config.generationMode, 40) || 'chat',
  };
}

function normalizeParticipation(value: unknown): ChannelContextParticipation {
  const config = asRecord(value) ?? {};
  const profile = validEnum(config.profile ?? config.participationProfile,
    ['standard', 'stream_companion'] as const, 'standard');
  const awareness = config.awarenessEnabled ?? config.participationAwarenessEnabled;
  const globalStop = config.globalStop ?? config.botsGlobalStop;
  const quietUntil = typeof config.quietUntil === 'string' && Number.isFinite(Date.parse(config.quietUntil))
    ? config.quietUntil : null;
  return {
    profile,
    manualMode: validEnum(config.manualMode ?? config.participationManualMode,
      ['auto', 'quiet', 'direct_only'] as const, 'auto'),
    awarenessEnabled: typeof awareness === 'boolean' ? awareness : true,
    globalStop: typeof globalStop === 'boolean' ? globalStop : false,
    quietUntil,
    streamCompanionLimits: profile === 'stream_companion' ? {
      messagesPerHour: 30,
      messagesPerTenMinutes: 8,
      openerCooldownMs: 90_000,
      followupCooldownMs: 15_000,
      maxFollowups: 2,
    } : null,
  };
}

function normalizeChatMessage(
  value: unknown, eventId: string, fallbackTimestamp: string, broadcasterId: string, botUserId: string,
): ChannelContextChatMessage | null {
  const message = asRecord(value);
  if (!message) return null;
  const messageBroadcasterId = requiredText(message.broadcasterUserId);
  if (!messageBroadcasterId || messageBroadcasterId !== broadcasterId) return null;
  const messageId = requiredText(message.messageId);
  const userId = requiredText(message.chatterUserId);
  const login = requiredText(message.chatterUserLogin);
  const displayName = requiredText(message.chatterUserName);
  const content = requiredText(message.text);
  const timestamp = toIso(typeof message.timestamp === 'string' ? message.timestamp : fallbackTimestamp);
  if (!messageId || !userId || !login || !displayName || !content || !timestamp) return null;
  const reply = asRecord(message.reply);
  const parentLogin = requiredText(reply?.parentUserLogin);
  const parentText = requiredText(reply?.parentMessageBody);
  return {
    eventId,
    messageId: messageId.slice(0, 200),
    userId: userId.slice(0, 200),
    login: login.slice(0, 100),
    displayName: displayName.slice(0, 100),
    role: userId === broadcasterId ? 'streamer' : userId === botUserId ? 'bot' : 'viewer',
    text: content.slice(0, MAX_MESSAGE_CHARACTERS),
    timestamp,
    replyTo: parentLogin && parentText
      ? { login: parentLogin.slice(0, 100), text: parentText.slice(0, 500) }
      : null,
  };
}

function normalizeStreamMetadata(
  row: ChannelSettingsRow,
  maxAgeMs: number,
): ChannelContext['streamMetadata'] {
  const observedAt = toIso(row.streamObservedAt ?? null);
  if (!observedAt || (row.streamStatus !== 'live' && row.streamStatus !== 'offline')) {
    return {
      availability: 'not_collected', observedAt: null, ageMs: null, streamId: null,
      title: null, category: null, gameId: null, startedAt: null, viewerCount: null,
      language: null, tags: [], channelTitle: null, channelCategory: null,
      channelCategoryId: null, broadcasterLanguage: null, channelTags: [],
      contentClassificationLabels: [],
    };
  }
  const timestamp = Date.parse(observedAt);
  const ageMs = Date.now() - timestamp;
  if (!Number.isFinite(timestamp) || ageMs < -30_000 || ageMs > maxAgeMs) {
    return {
      availability: 'unknown', observedAt, ageMs: Number.isFinite(ageMs) ? Math.max(0, ageMs) : null,
      streamId: null, title: null, category: null, gameId: null, startedAt: null,
      viewerCount: null, language: null, tags: [], channelTitle: null,
      channelCategory: null, channelCategoryId: null, broadcasterLanguage: null,
      channelTags: [], contentClassificationLabels: [],
    };
  }
  const live = row.streamStatus === 'live';
  const safeList = (value: string[] | null | undefined, maxLength: number) =>
    Array.isArray(value) ? value.filter(item => typeof item === 'string').slice(0, MAX_STREAM_TAGS)
      .map(item => item.trim().replace(/\s+/g, ' ').slice(0, maxLength)).filter(Boolean) : [];
  const viewerCount = row.viewerCount === null || row.viewerCount === undefined
    ? null : Number(row.viewerCount);
  return {
    availability: row.streamStatus,
    observedAt,
    ageMs: Math.max(0, ageMs),
    streamId: live ? boundedText(row.streamId, 100) : null,
    title: live ? boundedText(row.streamTitle, 500) : null,
    category: live ? boundedText(row.streamCategoryName, 200) : null,
    gameId: live ? boundedText(row.streamCategoryId, 100) : null,
    startedAt: live ? toIso(row.streamStartedAt ?? null) : null,
    viewerCount: live && viewerCount !== null && Number.isSafeInteger(viewerCount) && viewerCount >= 0 ? viewerCount : null,
    language: live ? boundedText(row.streamLanguage, 20) : null,
    tags: live ? safeList(row.streamTags, 50) : [],
    channelTitle: boundedText(row.channelTitle, 500),
    channelCategory: boundedText(row.channelCategoryName, 200),
    channelCategoryId: boundedText(row.channelCategoryId, 100),
    broadcasterLanguage: boundedText(row.broadcasterLanguage, 20),
    channelTags: safeList(row.channelTags, 50),
    contentClassificationLabels: safeList(row.contentClassificationLabels, 80),
  };
}

export class ChannelContextAssembler {
  private readonly maxRecentMessages: number;
  private readonly maxStreamMetadataAgeMs: number;
  constructor(private readonly pool: Pool, config: ChannelContextAssemblerConfig = {}) {
    this.maxRecentMessages = config.maxRecentMessages ?? DEFAULT_MAX_RECENT_MESSAGES;
    this.maxStreamMetadataAgeMs = config.maxStreamMetadataAgeMs ?? DEFAULT_MAX_STREAM_METADATA_AGE_MS;
    if (!Number.isSafeInteger(this.maxRecentMessages) ||
        this.maxRecentMessages < 1 || this.maxRecentMessages > MAX_RECENT_MESSAGES ||
        !Number.isSafeInteger(this.maxStreamMetadataAgeMs) || this.maxStreamMetadataAgeMs < 30_000 || this.maxStreamMetadataAgeMs > 900_000) {
      throw new Error('Invalid channel context assembler configuration');
    }
  }

  async assemble(event: OutboxDispatchEvent): Promise<ChannelContext> {
    const parsed = parseEvent(event);
    const broadcasterId = parsed.message ? requiredText(parsed.message.broadcasterUserId) : null;
    if (parsed.eventType === CHAT_EVENT_TYPE && !broadcasterId) throw new ChannelContextAssemblyError('invalid_event_payload');

    let contextResult;
    try {
      contextResult = await this.pool.query<ChannelSettingsRow>(
        `SELECT
           owner.id AS "ownerId",
           session.id AS "sessionId",
           session.generation AS "generation",
           session.started_at AS "sessionStartedAt",
           session.chat_status AS "chatStatus",
           channel.id AS "channelId",
           channel.broadcaster_id AS "broadcasterId",
           channel.login AS "channelLogin",
           channel.display_name AS "channelDisplayName",
           settings.language AS "language",
           settings.persona_config AS "personaConfig",
           settings.participation_config AS "participationConfig",
           settings.ai_config AS "aiConfig",
           settings.updated_at AS "settingsUpdatedAt",
           account.twitch_user_id AS "botUserId",
           account.login AS "botLogin",
           account.display_name AS "botDisplayName",
           account.auth_status AS "botAuthStatus",
           account.revoked_at AS "botRevokedAt",
           stream_meta.stream_status AS "streamStatus",
           stream_meta.observed_at AS "streamObservedAt",
           stream_meta.stream_id AS "streamId",
           stream_meta.stream_title AS "streamTitle",
           stream_meta.stream_category_id AS "streamCategoryId",
           stream_meta.stream_category_name AS "streamCategoryName",
           stream_meta.stream_language AS "streamLanguage",
           stream_meta.stream_started_at AS "streamStartedAt",
           stream_meta.viewer_count AS "viewerCount",
           stream_meta.stream_tags AS "streamTags",
           stream_meta.channel_title AS "channelTitle",
           stream_meta.channel_category_id AS "channelCategoryId",
           stream_meta.channel_category_name AS "channelCategoryName",
           stream_meta.broadcaster_language AS "broadcasterLanguage",
           stream_meta.channel_tags AS "channelTags",
           stream_meta.content_classification_labels AS "contentClassificationLabels"
         FROM channel_sessions AS session
         JOIN channels AS channel ON channel.id = session.channel_id
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
         LEFT JOIN channel_stream_snapshots AS stream_meta
           ON stream_meta.channel_id = channel.id
          AND stream_meta.session_id = session.id
          AND stream_meta.session_generation = session.generation
         WHERE session.id = $1 AND session.generation = $2
           AND ($3::text IS NULL OR channel.broadcaster_id = $3)
           AND owner.status = 'active'
         LIMIT 1`,
        [parsed.sessionId, parsed.generation, broadcasterId],
      );
    } catch { throw new ChannelContextAssemblyError('database_unavailable'); }

    const row = contextResult.rows[0];
    if (!row) throw new ChannelContextAssemblyError('context_not_found');
    const currentMessage = parsed.message
      ? normalizeChatMessage(parsed.message, event.id, parsed.createdAt, row.broadcasterId, row.botUserId)
      : null;
    if (parsed.eventType === CHAT_EVENT_TYPE && !currentMessage) {
      throw new ChannelContextAssemblyError('invalid_event_payload');
    }
    if (parsed.eventType === TRANSCRIPT_EVENT_TYPE &&
        (row.streamStatus !== 'live' || row.streamId !== parsed.transcriptStreamId)) {
      throw new ChannelContextAssemblyError('context_not_found');
    }

    let recentResult;
    try {
      recentResult = await this.pool.query<RecentOutboxRow>(
        `SELECT id, created_at AS "createdAt", payload
           FROM outbox_events
          WHERE aggregate_type = 'channel_session' AND aggregate_id = $1
            AND event_type = $2
            AND (created_at, id) < ($3::timestamptz, $4::uuid)
          ORDER BY created_at DESC, id DESC
          LIMIT $5`,
        [parsed.sessionId, CHAT_EVENT_TYPE, parsed.createdAt, event.id,
          Math.max(1, this.maxRecentMessages - (currentMessage ? 1 : 0))],
      );
    } catch { throw new ChannelContextAssemblyError('database_unavailable'); }

    const olderMessages = recentResult.rows
      .map((recent) => normalizeChatMessage(
        asRecord(recent.payload)?.message, recent.id, parsed.createdAt, row.broadcasterId, row.botUserId,
      ))
      .filter((message): message is ChannelContextChatMessage => message !== null)
      .reverse();
    const recentChat = (currentMessage ? [...olderMessages, currentMessage] : olderMessages)
      .slice(-this.maxRecentMessages);
    let characterCount = recentChat.reduce((total, message) => total + message.text.length, 0);
    while (recentChat.length > 1 && characterCount > MAX_TOTAL_CHAT_CHARACTERS) {
      const removed = recentChat.shift();
      characterCount -= removed?.text.length ?? 0;
    }

    const authorizationStatus = row.botRevokedAt !== null
      ? 'revoked'
      : row.botAuthStatus === 'reauth_required' ? 'reauth_required' : 'active';

    return {
      schemaVersion: 4,
      ownerId: row.ownerId,
      memory: { schemaVersion: 1, contextBlock: '', estimatedTokens: 0, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } },
      event: {
        id: event.id,
        type: parsed.eventType,
        createdAt: parsed.createdAt,
        currentMessage,
        transcriptSegment: parsed.transcriptSegment
          ? { ...parsed.transcriptSegment, speakerAttribution: 'unknown' as const }
          : null,
        transcriptStreamId: parsed.transcriptStreamId,
      },
      channel: {
        id: row.channelId,
        broadcasterId: row.broadcasterId,
        login: boundedText(row.channelLogin, 100),
        displayName: boundedText(row.channelDisplayName, 100),
        language: boundedText(row.language, 20) || 'ru',
      },
      session: {
        id: row.sessionId, generation: Number(row.generation),
        startedAt: toIso(row.sessionStartedAt),
        chatStatus: boundedText(row.chatStatus, 40) || 'unknown',
      },
      bot: {
        userId: boundedText(row.botUserId, 200),
        login: boundedText(row.botLogin, 100),
        displayName: boundedText(row.botDisplayName, 100),
        authorizationStatus,
      },
      persona: normalizePersona(row.personaConfig),
      participation: normalizeParticipation(row.participationConfig),
      ai: { enabled: asRecord(row.aiConfig)?.enabled === true },
      recentChat,
      streamMetadata: normalizeStreamMetadata(row, this.maxStreamMetadataAgeMs),
      limits: {
        maxRecentMessages: this.maxRecentMessages,
        maxMessageCharacters: MAX_MESSAGE_CHARACTERS,
        maxTotalChatCharacters: MAX_TOTAL_CHAT_CHARACTERS,
      },
      settings: { configured: row.settingsUpdatedAt !== null, updatedAt: toIso(row.settingsUpdatedAt) },
    };
  }
}
