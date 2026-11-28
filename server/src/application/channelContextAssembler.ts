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
  streamCompanionLimits: {
    messagesPerHour: 30;
    messagesPerTenMinutes: 8;
    openerCooldownMs: 90_000;
    followupCooldownMs: 15_000;
    maxFollowups: 2;
  } | null;
}

export interface ChannelContext {
  schemaVersion: 1;
  event: { id: string; type: 'twitch.chat.message.received'; createdAt: string; currentMessage: ChannelContextChatMessage };
  channel: { id: string; broadcasterId: string; login: string; displayName: string; language: string };
  session: { id: string; generation: number; startedAt: string | null; chatStatus: string };
  bot: { userId: string; login: string; displayName: string; authorizationStatus: 'active' | 'reauth_required' | 'revoked' };
  persona: ChannelContextPersona;
  participation: ChannelContextParticipation;
  recentChat: ChannelContextChatMessage[];
  streamMetadata: {
    availability: 'not_collected';
    title: null;
    category: null;
    gameId: null;
    startedAt: null;
    viewerCount: null;
  };
  limits: { maxRecentMessages: number; maxMessageCharacters: number; maxTotalChatCharacters: number };
  ai: { enabled: boolean };
  settings: { configured: boolean; updatedAt: string | null };
}

export interface ChannelContextAssemblerConfig { maxRecentMessages?: number; }

interface ChannelSettingsRow {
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
}
interface RecentOutboxRow { id: string; createdAt: Date | string; payload: unknown; }
interface ParsedEvent { sessionId: string; generation: number; message: Record<string, unknown>; createdAt: string; }

const CHAT_EVENT_TYPE = 'twitch.chat.message.received';
const DEFAULT_MAX_RECENT_MESSAGES = 25;
const MAX_RECENT_MESSAGES = 50;
const MAX_MESSAGE_CHARACTERS = 1_200;
const MAX_TOTAL_CHAT_CHARACTERS = 12_000;
const MAX_PERSONA_TEXT = 4_000;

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
  if (event.aggregateType !== 'channel_session' || event.eventType !== CHAT_EVENT_TYPE) {
    throw new ChannelContextAssemblyError('unsupported_event');
  }
  const createdAt = toIso(event.createdAt);
  const payload = asRecord(event.payload);
  const message = payload ? asRecord(payload.message) : null;
  const generation = payload?.generation;
  if (!createdAt || !payload || payload.sessionId !== event.aggregateId ||
      !Number.isSafeInteger(generation) || Number(generation) < 1 || !message) {
    throw new ChannelContextAssemblyError('invalid_event_payload');
  }
  return { sessionId: event.aggregateId, generation: Number(generation), message, createdAt };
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
  return {
    profile,
    manualMode: validEnum(config.manualMode ?? config.participationManualMode,
      ['auto', 'quiet', 'direct_only'] as const, 'auto'),
    awarenessEnabled: typeof awareness === 'boolean' ? awareness : true,
    globalStop: typeof globalStop === 'boolean' ? globalStop : false,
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

export class ChannelContextAssembler {
  private readonly maxRecentMessages: number;
  constructor(private readonly pool: Pool, config: ChannelContextAssemblerConfig = {}) {
    this.maxRecentMessages = config.maxRecentMessages ?? DEFAULT_MAX_RECENT_MESSAGES;
    if (!Number.isSafeInteger(this.maxRecentMessages) ||
        this.maxRecentMessages < 1 || this.maxRecentMessages > MAX_RECENT_MESSAGES) {
      throw new Error('Invalid channel context assembler configuration');
    }
  }

  async assemble(event: OutboxDispatchEvent): Promise<ChannelContext> {
    const parsed = parseEvent(event);
    const broadcasterId = requiredText(parsed.message.broadcasterUserId);
    if (!broadcasterId) throw new ChannelContextAssemblyError('invalid_event_payload');

    let contextResult;
    try {
      contextResult = await this.pool.query<ChannelSettingsRow>(
        `SELECT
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
           account.revoked_at AS "botRevokedAt"
         FROM channel_sessions AS session
         JOIN channels AS channel ON channel.id = session.channel_id
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
         JOIN app_users AS owner ON owner.id = account.owner_id
         LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
         WHERE session.id = $1 AND session.generation = $2
           AND channel.broadcaster_id = $3 AND owner.status = 'active'
         LIMIT 1`,
        [parsed.sessionId, parsed.generation, broadcasterId],
      );
    } catch { throw new ChannelContextAssemblyError('database_unavailable'); }

    const row = contextResult.rows[0];
    if (!row) throw new ChannelContextAssemblyError('context_not_found');
    const currentMessage = normalizeChatMessage(
      parsed.message, event.id, parsed.createdAt, row.broadcasterId, row.botUserId,
    );
    if (!currentMessage) throw new ChannelContextAssemblyError('invalid_event_payload');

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
        [parsed.sessionId, CHAT_EVENT_TYPE, parsed.createdAt, event.id, this.maxRecentMessages - 1],
      );
    } catch { throw new ChannelContextAssemblyError('database_unavailable'); }

    const olderMessages = recentResult.rows
      .map((recent) => normalizeChatMessage(
        asRecord(recent.payload)?.message, recent.id, parsed.createdAt, row.broadcasterId, row.botUserId,
      ))
      .filter((message): message is ChannelContextChatMessage => message !== null)
      .reverse();
    const recentChat = [...olderMessages, currentMessage].slice(-this.maxRecentMessages);
    let characterCount = recentChat.reduce((total, message) => total + message.text.length, 0);
    while (recentChat.length > 1 && characterCount > MAX_TOTAL_CHAT_CHARACTERS) {
      const removed = recentChat.shift();
      characterCount -= removed?.text.length ?? 0;
    }

    const authorizationStatus = row.botRevokedAt !== null
      ? 'revoked'
      : row.botAuthStatus === 'reauth_required' ? 'reauth_required' : 'active';

    return {
      schemaVersion: 1,
      event: { id: event.id, type: CHAT_EVENT_TYPE, createdAt: parsed.createdAt, currentMessage },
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
      streamMetadata: {
        availability: 'not_collected', title: null, category: null,
        gameId: null, startedAt: null, viewerCount: null,
      },
      limits: {
        maxRecentMessages: this.maxRecentMessages,
        maxMessageCharacters: MAX_MESSAGE_CHARACTERS,
        maxTotalChatCharacters: MAX_TOTAL_CHAT_CHARACTERS,
      },
      settings: { configured: row.settingsUpdatedAt !== null, updatedAt: toIso(row.settingsUpdatedAt) },
    };
  }
}
