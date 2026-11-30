import type { NormalizedTwitchChatMessage } from './chatMessage.js';

export const TWITCH_CHAT_EVENT_STREAM_KEY = 'madchatter:twitch:chat:events';

const PUBLISH_ONCE_SCRIPT = [
  "if redis.call('EXISTS', KEYS[2]) == 1 then",
  "  local existing_id = redis.call('GET', KEYS[2])",
  "  if existing_id and #redis.call('XRANGE', KEYS[1], existing_id, existing_id) > 0 then return 0 end",
  "  redis.call('DEL', KEYS[2])",
  "end",
  "local stream_id = redis.call('XADD', KEYS[1], '*',",
  "  'eventsub_message_id', ARGV[2],",
  "  'chat_message_id', ARGV[3],",
  "  'session_id', ARGV[4],",
  "  'generation', ARGV[5],",
  "  'lease_owner', ARGV[6],",
  "  'workload_grant_id', ARGV[7],",
  "  'workload_owner_id', ARGV[8],",
  "  'fencing_token', ARGV[9],",
  "  'received_at', ARGV[10],",
  "  'payload', ARGV[1])",
  "redis.call('SET', KEYS[2], stream_id, 'EX', ARGV[11])",
  "return 1",
].join('\n');

export interface TwitchChatEventStreamRedisClient {
  eval(
    script: string,
    numberOfKeys: number,
    streamKey: string,
    dedupeKey: string,
    payloadJson: string,
    eventSubMessageId: string,
    chatMessageId: string,
    sessionId: string,
    generation: string,
    leaseOwner: string,
    workloadGrantId: string,
    workloadOwnerId: string,
    fencingToken: string,
    receivedAt: string,
    dedupeTtlSeconds: string,
  ): Promise<number | string>;
}

export interface TwitchChatEventPublishContext {
  sessionId: string;
  generation: number;
  leaseOwner: string;
  workloadLease: { grantId: string; ownerId: string; fencingToken: string };
}

export interface TwitchChatEventPublisherConfig {
  streamKey?: string;
  dedupeKeyPrefix?: string;
  dedupeTtlSeconds?: number;
}

export type TwitchChatEventPublishErrorCode = 'invalid_configuration' | 'invalid_event' | 'redis_unavailable';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FENCING_TOKEN_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

export class TwitchChatEventPublishError extends Error {
  readonly code: TwitchChatEventPublishErrorCode;

  constructor(code: TwitchChatEventPublishErrorCode) {
    super('Twitch chat event publish failed: ' + code);
    this.name = 'TwitchChatEventPublishError';
    this.code = code;
  }
}

/**
 * Publishes normalized chat messages to a Redis Stream. XADD and
 * the EventSub message-id dedupe marker execute in one Lua transaction, so
 * a process crash cannot mark an event consumed without appending it.
 *
 * Runtime's consumer group uses this stream as a delivery/wakeup path. The
 * canonical accepted event is also written transactionally to PostgreSQL
 * inbox/outbox, so Redis trimming cannot erase the primary application record.
 */
export class TwitchChatEventStreamPublisher {
  private readonly streamKey: string;
  private readonly dedupeKeyPrefix: string;
  private readonly dedupeTtlSeconds: number;

  constructor(
    private readonly redis: TwitchChatEventStreamRedisClient,
    config: TwitchChatEventPublisherConfig = {},
  ) {
    this.streamKey = config.streamKey ?? TWITCH_CHAT_EVENT_STREAM_KEY;
    this.dedupeKeyPrefix = config.dedupeKeyPrefix ?? 'madchatter:twitch:chat:dedupe:';
    this.dedupeTtlSeconds = config.dedupeTtlSeconds ?? 86_400;

    if (
      !this.streamKey.trim() ||
      !this.dedupeKeyPrefix.trim() ||
      !Number.isSafeInteger(this.dedupeTtlSeconds) || this.dedupeTtlSeconds < 60
    ) {
      throw new TwitchChatEventPublishError('invalid_configuration');
    }
  }

  async publish(
    message: NormalizedTwitchChatMessage,
    context: TwitchChatEventPublishContext,
  ): Promise<{ published: boolean }> {
    if (
      !message ||
      typeof message.eventSubMessageId !== 'string' ||
      message.eventSubMessageId.trim().length === 0 ||
      typeof message.messageId !== 'string' ||
      message.messageId.trim().length === 0 ||
      !context ||
      typeof context.sessionId !== 'string' || context.sessionId.trim().length === 0 ||
      !Number.isSafeInteger(context.generation) || context.generation < 1 ||
      typeof context.leaseOwner !== 'string' || context.leaseOwner.trim().length === 0 ||
      !context.workloadLease ||
      !UUID_PATTERN.test(context.workloadLease.grantId) ||
      typeof context.workloadLease.ownerId !== 'string' ||
      context.workloadLease.ownerId.trim().length === 0 ||
      context.workloadLease.ownerId.length > 200 ||
      typeof context.workloadLease.fencingToken !== 'string' ||
      !FENCING_TOKEN_PATTERN.test(context.workloadLease.fencingToken) ||
      BigInt(context.workloadLease.fencingToken) > MAX_BIGINT ||
      typeof message.receivedAt !== 'string' ||
      !Number.isFinite(Date.parse(message.receivedAt)) ||
      new Date(message.receivedAt).toISOString() !== message.receivedAt
    ) {
      throw new TwitchChatEventPublishError('invalid_event');
    }

    let payloadJson: string;
    try {
      payloadJson = JSON.stringify(message);
    } catch {
      throw new TwitchChatEventPublishError('invalid_event');
    }

    try {
      const result = await this.redis.eval(
        PUBLISH_ONCE_SCRIPT,
        2,
        this.streamKey,
        this.dedupeKeyPrefix + message.eventSubMessageId,
        payloadJson,
        message.eventSubMessageId,
        message.messageId,
        context.sessionId,
        String(context.generation),
        context.leaseOwner,
        context.workloadLease.grantId,
        context.workloadLease.ownerId,
        context.workloadLease.fencingToken,
        message.receivedAt,
        String(this.dedupeTtlSeconds),
      );
      return { published: Number(result) === 1 };
    } catch {
      throw new TwitchChatEventPublishError('redis_unavailable');
    }
  }
}
