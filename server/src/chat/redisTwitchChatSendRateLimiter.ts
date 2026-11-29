import { randomUUID } from 'node:crypto';

export interface RedisTwitchChatSendRateLimitRedisClient {
  eval(script: string, numberOfKeys: number, key: string, minIntervalMs: number,
    maxMessagesInWindow: number, windowMs: number, reservationId: string, ttlMs: number): Promise<unknown>;
}

export interface RedisTwitchChatSendRateLimiterRuntime {
  createReservationId(): string;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export type RedisTwitchChatSendRateLimiterErrorCode = 'invalid_configuration' | 'unavailable' | 'invalid_response';

export class RedisTwitchChatSendRateLimiterError extends Error {
  readonly code: RedisTwitchChatSendRateLimiterErrorCode;
  constructor(code: RedisTwitchChatSendRateLimiterErrorCode) {
    super('Redis Twitch send rate limiter failed: ' + code);
    this.name = 'RedisTwitchChatSendRateLimiterError';
    this.code = code;
  }
}

export interface RedisTwitchChatSendRateLimiterConfig {
  key: string;
  minIntervalMs: number;
  maxMessagesInWindow: number;
  windowMs: number;
  requestTimeoutMs?: number;
}

const RESERVE_SEND_SLOT_SCRIPT = "local key = KEYS[1]\nlocal min_interval_ms = tonumber(ARGV[1])\nlocal max_messages = tonumber(ARGV[2])\nlocal window_ms = tonumber(ARGV[3])\nlocal reservation_id = ARGV[4]\nlocal ttl_ms = tonumber(ARGV[5])\n\n-- Redis server time is authoritative across Runtime hosts.\nlocal redis_time = redis.call('TIME')\nlocal now_ms = tonumber(redis_time[1]) * 1000 + math.floor(tonumber(redis_time[2]) / 1000)\nlocal cutoff = now_ms - window_ms\nredis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)\n\nlocal next_allowed_at = now_ms\nlocal latest = redis.call('ZREVRANGE', key, 0, 0, 'WITHSCORES')\nif #latest == 2 then\n  next_allowed_at = math.max(next_allowed_at, tonumber(latest[2]) + min_interval_ms)\nend\n\nlocal count = redis.call('ZCARD', key)\nif count >= max_messages then\n  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')\n  if #oldest == 2 then\n    next_allowed_at = math.max(next_allowed_at, tonumber(oldest[2]) + window_ms)\n  end\nend\n\nlocal delay_ms = math.max(0, next_allowed_at - now_ms)\nif delay_ms > 0 then return math.max(1, math.ceil(delay_ms)) end\n\n-- Reserve before Twitch dispatch, including eventual drops and timeouts.\nredis.call('ZADD', key, now_ms, reservation_id)\nredis.call('PEXPIRE', key, ttl_ms)\nreturn 0";

const defaultRuntime: RedisTwitchChatSendRateLimiterRuntime = {
  createReservationId: randomUUID,
  sleep: (milliseconds, signal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('cancelled')); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
    const onAbort = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(new Error('cancelled')); };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }),
};

/** Per-bot atomic send reservations shared across Runtime processes and restarts. */
export class RedisTwitchChatSendRateLimiter {
  private readonly ttlMs: number;
  private readonly requestTimeoutMs: number;
  constructor(
    private readonly redis: RedisTwitchChatSendRateLimitRedisClient,
    private readonly config: RedisTwitchChatSendRateLimiterConfig,
    private readonly runtime: RedisTwitchChatSendRateLimiterRuntime = defaultRuntime,
  ) {
    const ttlMs = config.windowMs + config.minIntervalMs + 1_000;
    const requestTimeoutMs = config.requestTimeoutMs ?? 3_000;
    if (!config.key.trim() || config.key.length > 512 ||
      !Number.isSafeInteger(config.minIntervalMs) || config.minIntervalMs < 0 ||
      !Number.isSafeInteger(config.maxMessagesInWindow) || config.maxMessagesInWindow < 1 ||
      !Number.isSafeInteger(config.windowMs) || config.windowMs < 1_000 ||
      !Number.isSafeInteger(ttlMs) ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 30_000) {
      throw new RedisTwitchChatSendRateLimiterError('invalid_configuration');
    }
    this.ttlMs = ttlMs;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async waitForSlot(signal: AbortSignal): Promise<void> {
    const reservationId = this.runtime.createReservationId();
    if (!reservationId.trim() || reservationId.length > 256) {
      throw new RedisTwitchChatSendRateLimiterError('invalid_configuration');
    }
    while (true) {
      signal.throwIfAborted();
      let result: unknown;
      try { result = await this.evaluate(signal, reservationId); }
      catch (error) {
        if (signal.aborted) throw error;
        throw new RedisTwitchChatSendRateLimiterError('unavailable');
      }
      const delayMs = typeof result === 'number' ? result
        : typeof result === 'string' && result.trim() ? Number(result) : Number.NaN;
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
        throw new RedisTwitchChatSendRateLimiterError('invalid_response');
      }
      if (delayMs === 0) return;
      await this.runtime.sleep(delayMs, signal);
    }
  }

  private evaluate(signal: AbortSignal, reservationId: string): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const finish = (error: unknown, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (error !== null) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('Redis reservation timed out')), this.requestTimeoutMs);
      const onAbort = () => finish(new Error('cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      try {
        void this.redis.eval(RESERVE_SEND_SLOT_SCRIPT, 1, this.config.key,
          this.config.minIntervalMs, this.config.maxMessagesInWindow,
          this.config.windowMs, reservationId, this.ttlMs).then(
          (value) => finish(null, value),
          (error: unknown) => finish(error instanceof Error ? error : new Error('Redis command failed')),
        );
      } catch (error) { finish(error instanceof Error ? error : new Error('Redis command failed')); }
    });
  }
}
