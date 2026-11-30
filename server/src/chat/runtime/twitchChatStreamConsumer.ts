import type { NormalizedTwitchChatMessage } from '../eventsub/chatMessage.js';
import type {
  TwitchChatEventContext,
  TwitchChatEventPipeline,
  TwitchChatPipelineAcceptResult,
} from './postgresTwitchChatEventPipeline.js';

export interface RedisStreamCommandClient {
  call(command: string, ...args: Array<string | number>): Promise<unknown>;
}

export interface TwitchChatStreamConsumerConfig {
  streamKey: string;
  groupName?: string;
  consumerName: string;
  deadLetterStreamKey?: string;
  batchSize?: number;
  blockMs?: number;
  claimMinIdleMs?: number;
  retryDelayMs?: number;
}

export interface TwitchChatStreamConsumerLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface TwitchChatStreamConsumerSnapshot {
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
  processed: number;
  duplicates: number;
  staleGeneration: number;
  deadLettered: number;
  failures: number;
  lastErrorCode: string | null;
  lastProcessedAt: string | null;
}

type StreamFields = Record<string, string>;
interface StreamEntry { id: string; fields: StreamFields; }
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FENCING_TOKEN_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

const noopLogger: TwitchChatStreamConsumerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const ACK_AND_DELETE_SCRIPT = [
  "local acknowledged = redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])",
  "if acknowledged == 1 then redis.call('XDEL', KEYS[1], ARGV[2]) end",
  "return acknowledged",
].join('\n');

const DEAD_LETTER_SCRIPT = [
  "redis.call('XADD', KEYS[2], '*',",
  "  'source_stream_id', ARGV[2], 'error_code', ARGV[3], 'payload', ARGV[4])",
  "local acknowledged = redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])",
  "if acknowledged == 1 then redis.call('XDEL', KEYS[1], ARGV[2]) end",
  "return acknowledged",
].join('\n');

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseFields(value: unknown): StreamFields | null {
  const values = asArray(value);
  if (values.length % 2 !== 0) return null;
  const fields: StreamFields = {};
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const fieldValue = values[index + 1];
    if (typeof key !== 'string' || typeof fieldValue !== 'string') return null;
    fields[key] = fieldValue;
  }
  return fields;
}

function parseEntries(value: unknown): StreamEntry[] {
  return asArray(value).flatMap((raw) => {
    const parts = asArray(raw);
    const id = parts[0];
    const fields = parseFields(parts[1]);
    return typeof id === 'string' && fields ? [{ id, fields }] : [];
  });
}

function parseAutoClaim(value: unknown): { cursor: string; entries: StreamEntry[] } {
  const parts = asArray(value);
  return {
    cursor: typeof parts[0] === 'string' ? parts[0] : '0-0',
    entries: parseEntries(parts[1]),
  };
}

function parseReadGroup(value: unknown): StreamEntry[] {
  const streams = asArray(value);
  return streams.flatMap((raw) => {
    const parts = asArray(raw);
    return parseEntries(parts[1]);
  });
}

function isChatMessage(value: unknown): value is NormalizedTwitchChatMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Partial<NormalizedTwitchChatMessage>;
  return typeof message.eventSubMessageId === 'string' && message.eventSubMessageId.trim().length > 0 &&
    typeof message.messageId === 'string' && message.messageId.trim().length > 0 &&
    typeof message.broadcasterUserId === 'string' &&
    typeof message.chatterUserId === 'string' &&
    typeof message.text === 'string' &&
    typeof message.receivedAt === 'string' &&
    Number.isFinite(Date.parse(message.receivedAt));
}

function safeCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code).slice(0, 100);
  }
  return 'event_processing_failed';
}

export class TwitchChatStreamConsumer {
  private readonly groupName: string;
  private readonly deadLetterStreamKey: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly claimMinIdleMs: number;
  private readonly retryDelayMs: number;
  private running = false;
  private loopTask: Promise<void> | null = null;
  private state: TwitchChatStreamConsumerSnapshot['state'] = 'stopped';
  private processed = 0;
  private duplicates = 0;
  private staleGeneration = 0;
  private deadLettered = 0;
  private failures = 0;
  private lastErrorCode: string | null = null;
  private lastProcessedAt: string | null = null;
  private readonly logger: TwitchChatStreamConsumerLogger;

  constructor(
    private readonly redis: RedisStreamCommandClient,
    private readonly pipeline: TwitchChatEventPipeline,
    private readonly config: TwitchChatStreamConsumerConfig,
    logger: TwitchChatStreamConsumerLogger = noopLogger,
  ) {
    this.groupName = config.groupName ?? 'madchatter:twitch:chat:runtime-v1';
    this.deadLetterStreamKey = config.deadLetterStreamKey ?? config.streamKey + ':dead-letter';
    this.batchSize = config.batchSize ?? 10;
    this.blockMs = config.blockMs ?? 1_000;
    this.claimMinIdleMs = config.claimMinIdleMs ?? 30_000;
    this.retryDelayMs = config.retryDelayMs ?? 1_000;
    this.logger = logger;

    if (
      !config.streamKey.trim() ||
      !config.consumerName.trim() ||
      !this.groupName.trim() ||
      !this.deadLetterStreamKey.trim() ||
      !Number.isSafeInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 100 ||
      !Number.isSafeInteger(this.blockMs) || this.blockMs < 100 || this.blockMs > 5_000 ||
      !Number.isSafeInteger(this.claimMinIdleMs) || this.claimMinIdleMs < 1_000 ||
      !Number.isSafeInteger(this.retryDelayMs) || this.retryDelayMs < 100
    ) {
      throw new Error('Invalid Twitch chat stream consumer configuration');
    }
  }

  getSnapshot(): TwitchChatStreamConsumerSnapshot {
    return {
      state: this.state,
      processed: this.processed,
      duplicates: this.duplicates,
      staleGeneration: this.staleGeneration,
      deadLettered: this.deadLettered,
      failures: this.failures,
      lastErrorCode: this.lastErrorCode,
      lastProcessedAt: this.lastProcessedAt,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.state = 'starting';
    try {
      await this.redis.call(
        'XGROUP', 'CREATE', this.config.streamKey, this.groupName, '0-0', 'MKSTREAM',
      );
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) throw error;
    }
    this.running = true;
    this.state = 'running';
    this.loopTask = this.runLoop();
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loopTask) return;
    this.state = 'stopping';
    this.running = false;
    await this.loopTask?.catch(() => undefined);
    this.loopTask = null;
    this.state = 'stopped';
  }

  private async runLoop(): Promise<void> {
    let claimCursor = '0-0';
    while (this.running) {
      try {
        const claimed = parseAutoClaim(await this.redis.call(
          'XAUTOCLAIM',
          this.config.streamKey,
          this.groupName,
          this.config.consumerName,
          this.claimMinIdleMs,
          claimCursor,
          'COUNT',
          this.batchSize,
        ));
        claimCursor = claimed.cursor;
        for (const entry of claimed.entries) {
          if (!this.running) break;
          await this.processEntry(entry);
        }
        if (!this.running) break;
        if (claimCursor !== '0-0') continue;

        const response = await this.redis.call(
          'XREADGROUP',
          'GROUP', this.groupName, this.config.consumerName,
          'COUNT', this.batchSize,
          'BLOCK', this.blockMs,
          'STREAMS', this.config.streamKey, '>',
        );
        for (const entry of parseReadGroup(response)) {
          if (!this.running) break;
          await this.processEntry(entry);
        }
      } catch (error) {
        if (!this.running) break;
        this.failures += 1;
        this.lastErrorCode = safeCode(error);
        this.state = 'error';
        this.logger.error(
          { errorCode: this.lastErrorCode },
          'Twitch chat stream consumer loop failed; pending entries will be retried',
        );
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
        if (this.running) this.state = 'running';
      }
    }
  }

  private async processEntry(entry: StreamEntry): Promise<void> {
    const payloadJson = entry.fields.payload ?? '';
    let message: NormalizedTwitchChatMessage;
    let context: TwitchChatEventContext;
    try {
      const payload: unknown = JSON.parse(payloadJson);
      if (!isChatMessage(payload)) throw new Error('invalid_chat_message');
      const generation = Number(entry.fields.generation);
      if (
        !entry.fields.session_id ||
        !entry.fields.lease_owner ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        !entry.fields.workload_grant_id ||
        !UUID_PATTERN.test(entry.fields.workload_grant_id) ||
        !entry.fields.workload_owner_id ||
        entry.fields.workload_owner_id.length > 200 ||
        !entry.fields.fencing_token ||
        !FENCING_TOKEN_PATTERN.test(entry.fields.fencing_token) ||
        BigInt(entry.fields.fencing_token) > MAX_BIGINT ||
        !entry.fields.received_at ||
        !Number.isFinite(Date.parse(entry.fields.received_at)) ||
        new Date(entry.fields.received_at).toISOString() !== entry.fields.received_at ||
        payload.receivedAt !== entry.fields.received_at ||
        payload.eventSubMessageId !== entry.fields.eventsub_message_id ||
        payload.messageId !== entry.fields.chat_message_id
      ) {
        throw new Error('invalid_stream_envelope');
      }
      message = payload;
      context = {
        sessionId: entry.fields.session_id,
        generation,
        leaseOwner: entry.fields.lease_owner,
        receivedAt: entry.fields.received_at,
        workloadLease: {
          grantId: entry.fields.workload_grant_id,
          ownerId: entry.fields.workload_owner_id,
          fencingToken: entry.fields.fencing_token,
        },
      };
    } catch {
      await this.redis.call(
        'EVAL',
        DEAD_LETTER_SCRIPT,
        2,
        this.config.streamKey,
        this.deadLetterStreamKey,
        this.groupName,
        entry.id,
        'invalid_event_envelope',
        payloadJson,
      );
      this.deadLettered += 1;
      return;
    }

    // Leave the Redis entry pending on any database/pipeline failure. XAUTOCLAIM
    // will transfer it after the idle threshold; PostgreSQL inbox makes replay safe.
    const result: TwitchChatPipelineAcceptResult = await this.pipeline.accept(message, context);
    // ACK and XDEL happen in one Redis script and only after the PostgreSQL
    // inbox/outbox transaction has committed. A crash before this point leaves
    // the entry recoverable in the consumer group's pending list.
    await this.redis.call(
      'EVAL',
      ACK_AND_DELETE_SCRIPT,
      1,
      this.config.streamKey,
      this.groupName,
      entry.id,
    );

    if (result === 'duplicate') this.duplicates += 1;
    else if (result === 'stale_generation') this.staleGeneration += 1;
    else this.processed += 1;
    this.lastProcessedAt = new Date().toISOString();
    this.lastErrorCode = null;
  }
}
