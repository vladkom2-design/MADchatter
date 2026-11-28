export interface TwitchChatBadge {
  setId: string;
  id: string;
  info: string;
}

export interface TwitchChatFragment {
  type: string;
  text: string;
  emoteId: string | null;
  cheermotePrefix: string | null;
  cheermoteBits: number | null;
  cheermoteTier: number | null;
  mentionUserId: string | null;
  mentionUserLogin: string | null;
  mentionUserName: string | null;
}

export interface TwitchChatReply {
  parentMessageId: string;
  parentMessageBody: string;
  parentUserId: string;
  parentUserLogin: string;
  parentUserName: string;
}

export interface NormalizedTwitchChatMessage {
  eventSubMessageId: string;
  messageId: string;
  broadcasterUserId: string;
  broadcasterUserLogin: string;
  broadcasterUserName: string;
  chatterUserId: string;
  chatterUserLogin: string;
  chatterUserName: string;
  text: string;
  fragments: TwitchChatFragment[];
  color: string | null;
  badges: TwitchChatBadge[];
  messageType: string;
  timestamp: string;
  receivedAt: string;
  reply: TwitchChatReply | null;
  isMe: boolean;
}

export type TwitchChatMessageParseErrorCode =
  | 'invalid_event'
  | 'invalid_message'
  | 'invalid_identity'
  | 'wrong_broadcaster';

export class TwitchChatMessageParseError extends Error {
  readonly code: TwitchChatMessageParseErrorCode;

  constructor(code: TwitchChatMessageParseErrorCode) {
    super('Twitch chat message parse failed: ' + code);
    this.name = 'TwitchChatMessageParseError';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeFragments(value: unknown): TwitchChatFragment[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((fragment) => {
    const emote = isRecord(fragment.emote) ? fragment.emote : null;
    const cheermote = isRecord(fragment.cheermote) ? fragment.cheermote : null;
    const mention = isRecord(fragment.mention) ? fragment.mention : null;
    return {
      type: nonEmptyString(fragment.type) ? fragment.type : 'text',
      text: optionalString(fragment.text),
      emoteId: emote && nonEmptyString(emote.id) ? emote.id : null,
      cheermotePrefix: cheermote && nonEmptyString(cheermote.prefix) ? cheermote.prefix : null,
      cheermoteBits: cheermote && Number.isSafeInteger(cheermote.bits) ? cheermote.bits as number : null,
      cheermoteTier: cheermote && Number.isSafeInteger(cheermote.tier) ? cheermote.tier as number : null,
      mentionUserId: mention && nonEmptyString(mention.user_id) ? mention.user_id : null,
      mentionUserLogin: mention && nonEmptyString(mention.user_login) ? mention.user_login : null,
      mentionUserName: mention && nonEmptyString(mention.user_name) ? mention.user_name : null,
    };
  });
}

function normalizeBadges(value: unknown): TwitchChatBadge[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).flatMap((badge) => {
    if (!nonEmptyString(badge.set_id) || !nonEmptyString(badge.id)) return [];
    return [{
      setId: badge.set_id,
      id: badge.id,
      info: optionalString(badge.info),
    }];
  });
}

function normalizeReply(value: unknown): TwitchChatReply | null {
  if (!isRecord(value)) return null;
  const keys = [
    value.parent_message_id,
    value.parent_message_body,
    value.parent_user_id,
    value.parent_user_login,
    value.parent_user_name,
  ];
  if (!keys.every(nonEmptyString)) return null;
  return {
    parentMessageId: value.parent_message_id as string,
    parentMessageBody: value.parent_message_body as string,
    parentUserId: value.parent_user_id as string,
    parentUserLogin: value.parent_user_login as string,
    parentUserName: value.parent_user_name as string,
  };
}

export function normalizeChannelChatMessage(
  value: unknown,
  options: {
    eventSubMessageId: string;
    expectedBroadcasterUserId: string;
    expectedBotUserId: string;
    receivedAt?: Date;
    messageTimestamp?: string;
  },
): NormalizedTwitchChatMessage {
  if (!isRecord(value)) throw new TwitchChatMessageParseError('invalid_event');
  if (
    !nonEmptyString(options.eventSubMessageId) ||
    !nonEmptyString(options.expectedBroadcasterUserId) ||
    !nonEmptyString(options.expectedBotUserId)
  ) {
    throw new TwitchChatMessageParseError('invalid_identity');
  }

  const message = isRecord(value.message) ? value.message : null;
  const messageId = value.message_id;
  const text = message?.text;
  if (!message || !nonEmptyString(messageId) || !nonEmptyString(text)) {
    throw new TwitchChatMessageParseError('invalid_message');
  }

  const broadcasterUserId = value.broadcaster_user_id;
  const broadcasterUserLogin = value.broadcaster_user_login;
  const broadcasterUserName = value.broadcaster_user_name;
  const chatterUserId = value.chatter_user_id;
  const chatterUserLogin = value.chatter_user_login;
  const chatterUserName = value.chatter_user_name;
  // Twitch puts the event time on the EventSub envelope metadata, not inside event.
  const timestampValue = options.messageTimestamp ?? value.timestamp;

  if (broadcasterUserId !== options.expectedBroadcasterUserId) {
    throw new TwitchChatMessageParseError('wrong_broadcaster');
  }
  if (
    !nonEmptyString(broadcasterUserId) ||
    !nonEmptyString(broadcasterUserLogin) ||
    !nonEmptyString(broadcasterUserName) ||
    !nonEmptyString(chatterUserId) ||
    !nonEmptyString(chatterUserLogin) ||
    !nonEmptyString(chatterUserName)
  ) {
    throw new TwitchChatMessageParseError('invalid_identity');
  }

  const receivedAt = options.receivedAt ?? new Date();
  if (!nonEmptyString(timestampValue)) {
    throw new TwitchChatMessageParseError('invalid_event');
  }
  const timestamp = new Date(timestampValue);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new TwitchChatMessageParseError('invalid_event');
  }

  return {
    eventSubMessageId: options.eventSubMessageId,
    messageId,
    broadcasterUserId,
    broadcasterUserLogin,
    broadcasterUserName,
    chatterUserId,
    chatterUserLogin,
    chatterUserName,
    text,
    fragments: normalizeFragments(message.fragments),
    color: typeof value.color === 'string' && value.color.length > 0 ? value.color : null,
    badges: normalizeBadges(value.badges),
    messageType: nonEmptyString(value.message_type) ? value.message_type : 'text',
    timestamp: timestamp.toISOString(),
    receivedAt: receivedAt.toISOString(),
    reply: normalizeReply(value.reply),
    isMe: chatterUserId === options.expectedBotUserId,
  };
}

/**
 * Process-local bounded dedupe. Durable cross-restart dedupe is intentionally
 * owned by the Runtime inbox in Stage 5.3, where the actual message consumer
 * and its database transaction are introduced.
 */
export class EventSubMessageDeduplicator {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60 * 1_000,
    private readonly maxEntries = 10_000,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 ||
        !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Invalid EventSub deduplicator configuration');
    }
  }

  has(messageId: string, now = Date.now()): boolean {
    this.prune(now);
    const expiresAt = this.seen.get(messageId);
    return expiresAt !== undefined && expiresAt > now;
  }

  add(messageId: string, now = Date.now()): void {
    this.prune(now);
    if (this.seen.has(messageId)) this.seen.delete(messageId);
    this.seen.set(messageId, now + this.ttlMs);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  clear(): void {
    this.seen.clear();
  }

  private prune(now: number): void {
    for (const [id, expiresAt] of this.seen) {
      if (expiresAt > now) break;
      this.seen.delete(id);
    }
  }
}
