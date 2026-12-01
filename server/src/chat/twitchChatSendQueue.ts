import type {
  TwitchChatSendInput,
  TwitchChatSendResult,
} from './helixChatSender.js';

export type TwitchChatSendQueueErrorCode =
  | 'invalid_configuration'
  | 'invalid_message'
  | 'queue_full'
  | 'closed'
  | 'cancelled'
  | 'rate_limit_unavailable'
  | 'send_claim_lost'
  | 'send_result_unknown';

export class TwitchChatSendQueueError extends Error {
  readonly code: TwitchChatSendQueueErrorCode;

  constructor(code: TwitchChatSendQueueErrorCode) {
    super('Twitch chat send queue failed: ' + code);
    this.name = 'TwitchChatSendQueueError';
    this.code = code;
  }
}

export interface TwitchChatSendQueueConfig {
  maxPending?: number;
  minIntervalMs?: number;
  maxMessagesInWindow?: number;
  windowMs?: number;
}

export interface TwitchChatSendQueueSnapshot {
  pending: number;
  active: boolean;
  closed: boolean;
}

export type TwitchChatSendOperation = (
  input: TwitchChatSendInput,
  signal: AbortSignal,
) => Promise<TwitchChatSendResult>;

export interface TwitchChatSendRateLimiter {
  waitForSlot(signal: AbortSignal): Promise<void>;
}

export interface TwitchChatSendQueueRuntime {
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

interface QueueItem {
  input: TwitchChatSendInput;
  controller: AbortController;
  resolve(value: TwitchChatSendResult): void;
  reject(error: Error): void;
  externalSignal?: AbortSignal;
  abortListener?: () => void;
  active: boolean;
  settled: boolean;
  onDispatchStart?: () => void | Promise<void>;
}

const defaultRuntime: TwitchChatSendQueueRuntime = {
  now: () => Date.now(),
  sleep: (milliseconds, signal) => new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    if (milliseconds <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new TwitchChatSendQueueError('cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    // Close the race where the signal aborts after the first check but before
    // the abort listener is registered.
    if (signal.aborted) onAbort();
  }),
};

/**
 * Single-Runtime FIFO queue. The Runtime is the sole owner of the bot
 * identity in the MVP, so one queue serializes every outgoing chat message
 * for that identity. The conservative default is <= 1 message/sec and
 * <= 20 messages per 30 seconds; it intentionally stays below moderator
 * maximums rather than trying to saturate Twitch's higher buckets.
 */
export class TwitchChatSendQueue {
  private readonly maxPending: number;
  private readonly minIntervalMs: number;
  private readonly maxMessagesInWindow: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly pendingItems: QueueItem[] = [];
  private readonly dispatchedAt: number[] = [];
  private activeItem: QueueItem | null = null;
  private pumpTask: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly sendOperation: TwitchChatSendOperation,
    config: TwitchChatSendQueueConfig = {},
    runtime: TwitchChatSendQueueRuntime = defaultRuntime,
    private readonly rateLimiter?: TwitchChatSendRateLimiter,
  ) {
    this.maxPending = config.maxPending ?? 500;
    this.minIntervalMs = config.minIntervalMs ?? 1_000;
    this.maxMessagesInWindow = config.maxMessagesInWindow ?? 20;
    this.windowMs = config.windowMs ?? 30_000;
    this.now = runtime.now;
    this.sleep = runtime.sleep;

    if (
      !Number.isSafeInteger(this.maxPending) || this.maxPending < 1 ||
      !Number.isSafeInteger(this.minIntervalMs) || this.minIntervalMs < 0 ||
      !Number.isSafeInteger(this.maxMessagesInWindow) || this.maxMessagesInWindow < 1 ||
      !Number.isSafeInteger(this.windowMs) || this.windowMs < 1_000
    ) {
      throw new TwitchChatSendQueueError('invalid_configuration');
    }
  }

  getSnapshot(): TwitchChatSendQueueSnapshot {
    return {
      pending: this.pendingItems.length,
      active: this.activeItem !== null,
      closed: this.closed,
    };
  }

  enqueue(
    input: TwitchChatSendInput,
    options: { signal?: AbortSignal; onDispatchStart?: () => void | Promise<void> } = {},
  ): Promise<TwitchChatSendResult> {
    if (this.closed) return Promise.reject(new TwitchChatSendQueueError('closed'));
    if (!input || typeof input.message !== 'string' || input.message.trim().length === 0 ||
        [...input.message].length > 500 ||
        (input.replyParentMessageId !== undefined &&
          (typeof input.replyParentMessageId !== 'string' || input.replyParentMessageId.trim().length === 0))) {
      return Promise.reject(new TwitchChatSendQueueError('invalid_message'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new TwitchChatSendQueueError('cancelled'));
    }
    if (this.pendingItems.length >= this.maxPending) {
      return Promise.reject(new TwitchChatSendQueueError('queue_full'));
    }

    return new Promise<TwitchChatSendResult>((resolve, reject) => {
      const item: QueueItem = {
        input: { ...input },
        controller: new AbortController(),
        resolve,
        reject,
        active: false,
        settled: false,
        ...(options.onDispatchStart ? { onDispatchStart: options.onDispatchStart } : {}),
      };

      if (options.signal) {
        item.externalSignal = options.signal;
        item.abortListener = () => this.cancelItem(item);
        options.signal.addEventListener('abort', item.abortListener, { once: true });
      }

      this.pendingItems.push(item);
      this.startPump();
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.pumpTask?.catch(() => undefined);
      return;
    }
    this.closed = true;

    for (const item of this.pendingItems.splice(0)) {
      this.settleReject(item, new TwitchChatSendQueueError('closed'));
    }
    this.activeItem?.controller.abort();
    await this.pumpTask?.catch(() => undefined);
  }

  private startPump(): void {
    if (this.pumpTask || this.closed) return;
    const task = this.runLoop();
    this.pumpTask = task;
    void task.finally(() => {
      if (this.pumpTask === task) this.pumpTask = null;
      if (!this.closed && this.pendingItems.length > 0) this.startPump();
    });
  }

  private async runLoop(): Promise<void> {
    while (!this.closed && this.pendingItems.length > 0) {
      const item = this.pendingItems.shift();
      if (!item || item.settled) continue;
      if (item.controller.signal.aborted) {
        this.settleReject(item, new TwitchChatSendQueueError('cancelled'));
        continue;
      }

      item.active = true;
      this.activeItem = item;
      try {
        if (this.rateLimiter) {
          try {
            await this.rateLimiter.waitForSlot(item.controller.signal);
          } catch {
            if (item.controller.signal.aborted) {
              throw new TwitchChatSendQueueError('cancelled');
            }
            // Fail closed rather than falling back to process-local state.
            throw new TwitchChatSendQueueError('rate_limit_unavailable');
          }
        } else {
          await this.waitForRateSlot(item.controller.signal);
        }
        item.controller.signal.throwIfAborted();
        if (this.closed) throw new TwitchChatSendQueueError('closed');

        // A shared limiter records its reservation atomically before dispatch.
        if (!this.rateLimiter) this.dispatchedAt.push(this.now());
        // Durable sender ownership must be persisted before the HTTP request is
        // allowed to begin. A rejected callback blocks the network side effect.
        await item.onDispatchStart?.();
        item.controller.signal.throwIfAborted();
        const result = await this.sendOperation(item.input, item.controller.signal);
        this.settleResolve(item, result);
      } catch (error) {
        if (item.controller.signal.aborted) {
          this.settleReject(item, new TwitchChatSendQueueError('cancelled'));
        } else {
          this.settleReject(
            item,
            error instanceof Error ? error : new Error('Twitch chat send operation failed'),
          );
        }
      } finally {
        item.active = false;
        this.removeAbortListener(item);
        if (this.activeItem === item) this.activeItem = null;
      }
    }
  }

  private async waitForRateSlot(signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      const now = this.now();
      this.pruneDispatched(now);

      let nextAllowedAt = this.dispatchedAt.length > 0
        ? (this.dispatchedAt[this.dispatchedAt.length - 1] ?? now) + this.minIntervalMs
        : now;

      if (this.dispatchedAt.length >= this.maxMessagesInWindow) {
        const oldestInWindow = this.dispatchedAt[0] ?? now;
        nextAllowedAt = Math.max(nextAllowedAt, oldestInWindow + this.windowMs);
      }

      const delayMs = Math.max(0, nextAllowedAt - now);
      if (delayMs === 0) return;
      await this.sleep(delayMs, signal);
    }
  }

  private pruneDispatched(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.dispatchedAt.length > 0 && (this.dispatchedAt[0] ?? now) <= cutoff) {
      this.dispatchedAt.shift();
    }
  }

  private cancelItem(item: QueueItem): void {
    if (item.settled) return;
    item.controller.abort();

    if (!item.active) {
      const index = this.pendingItems.indexOf(item);
      if (index >= 0) this.pendingItems.splice(index, 1);
      this.settleReject(item, new TwitchChatSendQueueError('cancelled'));
    }
  }

  private removeAbortListener(item: QueueItem): void {
    if (item.externalSignal && item.abortListener) {
      item.externalSignal.removeEventListener('abort', item.abortListener);
    }
    delete item.externalSignal;
    delete item.abortListener;
  }

  private settleResolve(item: QueueItem, value: TwitchChatSendResult): void {
    if (item.settled) return;
    item.settled = true;
    this.removeAbortListener(item);
    item.resolve(value);
  }

  private settleReject(item: QueueItem, error: Error): void {
    if (item.settled) return;
    item.settled = true;
    this.removeAbortListener(item);
    item.reject(error);
  }
}
