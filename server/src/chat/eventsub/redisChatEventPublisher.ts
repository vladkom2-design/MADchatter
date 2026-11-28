import type { NormalizedTwitchChatMessage } from './chatMessage.js';

export const TWITCH_CHAT_EVENT_STREAM_KEY = 'madchatter:twitch:chat:events';

const PUBLISH_ONCE_SCRIPT = [
  "if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end",
  "redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[2], '*',",
  "  'eventsub_message_id', ARGV[3],",
  "  'chat_message_id', ARGV[4],",
  "  'payload', ARGV[1])",
  "redis.call('SET', KEYS[2], '1', 'EX', ARGV[5])",
  "return 1",
].join('\n');

export interface TwitchChatEventStreamRedisClient {
  eval(
    script: string,
    numberOfKeys: number,
    streamKey: string,
    dedupeKey: string,
    payloadJson: string,
    maxLength: string,
    eventSubMessageId: string,
    chatMessageId: string,
    dedupeTtlSeconds: string,
  ): Promise<number | string>;
}

export interface TwitchChatEventPublisherConfig {
  streamKey?: string;
  dedupeKeyPrefix?: string;
  maxLength?: number;
  dedupeTtlSeconds?: number;
}

export type TwitchChatEventPublishErrorCode = 'invalid_configuration' | 'invalid_event' | 'redis_unavailable';

export class TwitchChatEventPublishError extends Error {
  readonly code: TwitchChatEventPublishErrorCode;

  constructor(code: TwitchChatEventPublishErrorCode) {
    super('Twitch chat event publish failed: ' + code);
    this.name = 'TwitchChatEventPublishError';
    this.code = code;
  }
}

/**
 * Publishes normalized chat messages to a bounded Redis Stream. XADD and
 * the EventSub message-id dedupe marker execute in one Lua transaction, so
 * a process crash cannot mark an event consumed without appending it.
 *
 * Stage 5.3 will attach a consumer group and dispatch stream records into the
 * application chat pipeline. No browser process participates in this path.
 */
export class TwitchChatEventStreamPublisher {
  private readonly streamKey: string;
  private readonly dedupeKeyPrefix: string;
  private readonly maxLength: number;
  private readonly dedupeTtlSeconds: number;

  constructor(
    private readonly redis: TwitchChatEventStreamRedisClient,
    config: TwitchChatEventPublisherConfig = {},
  ) {
    this.streamKey = config.streamKey ?? TWITCH_CHAT_EVENT_STREAM_KEY;
    this.dedupeKeyPrefix = config.dedupeKeyPrefix ?? 'madchatter:twitch:chat:dedupe:';
    this.maxLength = config.maxLength ?? 10_000;
    this.dedupeTtlSeconds = config.dedupeTtlSeconds ?? 86_400;

    if (
      !this.streamKey.trim() ||
      !this.dedupeKeyPrefix.trim() ||
      !Number.isSafeInteger(this.maxLength) || this.maxLength < 100 ||
      !Number.isSafeInteger(this.dedupeTtlSeconds) || this.dedupeTtlSeconds < 60
    ) {
      throw new TwitchChatEventPublishError('invalid_configuration');
    }
  }

  async publish(message: NormalizedTwitchChatMessage): Promise<{ published: boolean }> {
    if (
      !message ||
      typeof message.eventSubMessageId !== 'string' ||
      message.eventSubMessageId.trim().length === 0 ||
      typeof message.messageId !== 'string' ||
      message.messageId.trim().length === 0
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
        String(this.maxLength),
        message.eventSubMessageId,
        message.messageId,
        String(this.dedupeTtlSeconds),
      );
      return { published: Number(result) === 1 };
    } catch {
      throw new TwitchChatEventPublishError('redis_unavailable');
    }
  }
}
