import type { NormalizedTwitchChatMessage } from './eventsub/chatMessage.js';

export interface DashboardChatEvent {
  sessionId: string;
  generation: number;
  eventSubMessageId: string;
  chatMessageId: string;
  message: NormalizedTwitchChatMessage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 256) : null;
}

function normalizeMessage(value: unknown): NormalizedTwitchChatMessage | null {
  if (!isRecord(value)) return null;
  const required = [
    value.eventSubMessageId, value.messageId, value.broadcasterUserId,
    value.broadcasterUserLogin, value.broadcasterUserName, value.chatterUserId,
    value.chatterUserLogin, value.chatterUserName, value.text, value.timestamp,
    value.receivedAt, value.messageType,
  ];
  if (!required.every((item) => isString(item) && item.trim().length > 0 && item.length <= 2_000) ||
      typeof value.isMe !== 'boolean') return null;
  if ([value.eventSubMessageId, value.messageId, value.broadcasterUserId, value.chatterUserId]
      .some((item) => (item as string).length > 256)) return null;
  if (!Number.isFinite(Date.parse(value.timestamp as string)) ||
      !Number.isFinite(Date.parse(value.receivedAt as string))) return null;

  const fragments = Array.isArray(value.fragments)
    ? value.fragments.slice(0, 100).flatMap((fragment) => {
        if (!isRecord(fragment) || !isString(fragment.type) || !isString(fragment.text)) return [];
        return [{
          type: fragment.type.slice(0, 40),
          text: fragment.text.slice(0, 2_000),
          emoteId: nullableString(fragment.emoteId),
          cheermotePrefix: nullableString(fragment.cheermotePrefix),
          cheermoteBits: Number.isSafeInteger(fragment.cheermoteBits) ? fragment.cheermoteBits as number : null,
          cheermoteTier: Number.isSafeInteger(fragment.cheermoteTier) ? fragment.cheermoteTier as number : null,
          mentionUserId: nullableString(fragment.mentionUserId),
          mentionUserLogin: nullableString(fragment.mentionUserLogin),
          mentionUserName: nullableString(fragment.mentionUserName),
        }];
      })
    : [];

  const badges = Array.isArray(value.badges)
    ? value.badges.slice(0, 50).flatMap((badge) => {
        if (!isRecord(badge) || !isString(badge.setId) || !isString(badge.id)) return [];
        return [{ setId: badge.setId.slice(0, 80), id: badge.id.slice(0, 80), info: isString(badge.info) ? badge.info.slice(0, 200) : '' }];
      })
    : [];

  let reply: NormalizedTwitchChatMessage['reply'] = null;
  if (isRecord(value.reply)) {
    const keys = [
      value.reply.parentMessageId, value.reply.parentMessageBody,
      value.reply.parentUserId, value.reply.parentUserLogin, value.reply.parentUserName,
    ];
    if (keys.every(isString)) {
      reply = {
        parentMessageId: value.reply.parentMessageId as string,
        parentMessageBody: (value.reply.parentMessageBody as string).slice(0, 2_000),
        parentUserId: value.reply.parentUserId as string,
        parentUserLogin: value.reply.parentUserLogin as string,
        parentUserName: value.reply.parentUserName as string,
      };
    }
  }

  return {
    eventSubMessageId: value.eventSubMessageId as string,
    messageId: value.messageId as string,
    broadcasterUserId: value.broadcasterUserId as string,
    broadcasterUserLogin: value.broadcasterUserLogin as string,
    broadcasterUserName: value.broadcasterUserName as string,
    chatterUserId: value.chatterUserId as string,
    chatterUserLogin: value.chatterUserLogin as string,
    chatterUserName: value.chatterUserName as string,
    text: (value.text as string).slice(0, 2_000),
    fragments,
    color: typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color) ? value.color : null,
    badges,
    messageType: (value.messageType as string).slice(0, 80),
    timestamp: value.timestamp as string,
    receivedAt: value.receivedAt as string,
    reply,
    isMe: value.isMe,
  };
}

/**
 * Projects the durable outbox payload onto the public Dashboard contract.
 * Unknown keys (including credentials accidentally added by a future producer)
 * are never forwarded.
 */
export function toDashboardChatEvent(payload: unknown): DashboardChatEvent | null {
  if (!isRecord(payload) || typeof payload.sessionId !== 'string' || !UUID_PATTERN.test(payload.sessionId) ||
      !Number.isSafeInteger(payload.generation) || (payload.generation as number) < 1 ||
      typeof payload.eventSubMessageId !== 'string' || payload.eventSubMessageId.length < 1 || payload.eventSubMessageId.length > 256 ||
      typeof payload.chatMessageId !== 'string' || payload.chatMessageId.length < 1 || payload.chatMessageId.length > 256) {
    return null;
  }
  const message = normalizeMessage(payload.message);
  if (!message || message.eventSubMessageId !== payload.eventSubMessageId ||
      message.messageId !== payload.chatMessageId) return null;
  return {
    sessionId: payload.sessionId,
    generation: payload.generation as number,
    eventSubMessageId: payload.eventSubMessageId,
    chatMessageId: payload.chatMessageId,
    message,
  };
}

export interface DashboardSseCursor {
  ownerId: string;
  createdAt: string;
  eventId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function parseDashboardSseCursor(value: string | undefined): DashboardSseCursor | null {
  if (!value || value.length > 180) return null;
  const parts = value.split('|');
  if (parts.length !== 3) return null;
  const [ownerId, createdAt, eventId] = parts;
  if (!ownerId || !createdAt || !eventId ||
      !UUID_PATTERN.test(ownerId) || !UUID_PATTERN.test(eventId) ||
      !CURSOR_TIME_PATTERN.test(createdAt) || !Number.isFinite(Date.parse(createdAt))) {
    return null;
  }
  return { ownerId, createdAt, eventId };
}

export function formatDashboardSseCursor(cursor: DashboardSseCursor): string {
  return cursor.ownerId + '|' + cursor.createdAt + '|' + cursor.eventId;
}
