import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TwitchChatSendQueue,
  TwitchChatSendQueueError,
  type TwitchChatSendQueueRuntime,
} from './twitchChatSendQueue.js';
import type { TwitchChatSendInput, TwitchChatSendResult } from './helixChatSender.js';

function sent(id: string): TwitchChatSendResult {
  return { status: 'sent', messageId: id, isSent: true, dropReason: null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for queue');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function fakeClock(start = 0) {
  let current = start;
  const runtime: TwitchChatSendQueueRuntime = {
    now: () => current,
    sleep: async (milliseconds, signal) => {
      signal.throwIfAborted();
      current += milliseconds;
    },
  };
  return { runtime, now: () => current };
}

test('serializes sends in FIFO order and enforces the conservative per-account pace', async () => {
  const clock = fakeClock();
  const dispatched: Array<{ text: string; at: number }> = [];
  const queue = new TwitchChatSendQueue(async (input) => {
    dispatched.push({ text: input.message, at: clock.now() });
    return sent(input.message);
  }, {
    minIntervalMs: 1_000,
    maxMessagesInWindow: 20,
    windowMs: 30_000,
  }, clock.runtime);

  const results = await Promise.all([
    queue.enqueue({ message: 'first' }),
    queue.enqueue({ message: 'second' }),
    queue.enqueue({ message: 'third' }),
  ]);

  assert.deepEqual(results.map((result) => result.messageId), ['first', 'second', 'third']);
  assert.deepEqual(dispatched, [
    { text: 'first', at: 0 },
    { text: 'second', at: 1_000 },
    { text: 'third', at: 2_000 },
  ]);
  assert.equal(queue.getSnapshot().active, false);
  await queue.close();
});

test('enforces a rolling-window cap independently of the minimum interval', async () => {
  const clock = fakeClock(100);
  const dispatchedAt: number[] = [];
  const queue = new TwitchChatSendQueue(async () => {
    dispatchedAt.push(clock.now());
    return sent(String(dispatchedAt.length));
  }, {
    minIntervalMs: 0,
    maxMessagesInWindow: 2,
    windowMs: 5_000,
  }, clock.runtime);

  await Promise.all([
    queue.enqueue({ message: 'one' }),
    queue.enqueue({ message: 'two' }),
    queue.enqueue({ message: 'three' }),
  ]);

  assert.deepEqual(dispatchedAt, [100, 100, 5_100]);
  await queue.close();
});

test('rejects work when the bounded pending queue is full', async () => {
  const active = deferred<TwitchChatSendResult>();
  let sends = 0;
  const queue = new TwitchChatSendQueue(
    async (input) => {
      sends += 1;
      return sends === 1 ? active.promise : sent(input.message);
    },
    { maxPending: 1, minIntervalMs: 0 },
    fakeClock().runtime,
  );

  const first = queue.enqueue({ message: 'active' });
  await waitFor(() => queue.getSnapshot().active);
  const second = queue.enqueue({ message: 'pending' });

  await assert.rejects(
    queue.enqueue({ message: 'overflow' }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'queue_full',
  );

  active.resolve(sent('first'));
  assert.equal((await first).messageId, 'first');
  assert.equal((await second).messageId, 'pending');
  await queue.close();
});

test('cancels a queued message before it reaches Twitch', async () => {
  const active = deferred<TwitchChatSendResult>();
  const calls: string[] = [];
  const queue = new TwitchChatSendQueue(
    async (input) => {
      calls.push(input.message);
      return active.promise;
    },
    { minIntervalMs: 0 },
    fakeClock().runtime,
  );

  const first = queue.enqueue({ message: 'active' });
  await waitFor(() => queue.getSnapshot().active);

  const controller = new AbortController();
  const second = queue.enqueue({ message: 'cancelled before dispatch' }, { signal: controller.signal });
  controller.abort();

  await assert.rejects(second,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled');
  active.resolve(sent('active'));
  await first;
  assert.deepEqual(calls, ['active']);
  await queue.close();
});

test('cancels an active request through its AbortSignal', async () => {
  let observedAbort = false;
  let enteredTransport!: () => void;
  const transportEntered = new Promise<void>((resolve) => { enteredTransport = resolve; });
  const queue = new TwitchChatSendQueue(
    async (_input, signal) => new Promise<TwitchChatSendResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        observedAbort = true;
        reject(new Error('aborted'));
      }, { once: true });
      enteredTransport();
    }),
    { minIntervalMs: 0 },
    fakeClock().runtime,
  );

  const controller = new AbortController();
  const result = queue.enqueue({ message: 'active cancellation' }, { signal: controller.signal });
  await transportEntered;
  controller.abort();

  await assert.rejects(result,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled');
  assert.equal(observedAbort, true);
  await queue.close();
});

test('stops cleanly, aborts the active send and rejects pending messages', async () => {
  const active = deferred<TwitchChatSendResult>();
  let observedAbort = false;
  let enteredTransport!: () => void;
  const transportEntered = new Promise<void>((resolve) => { enteredTransport = resolve; });
  const queue = new TwitchChatSendQueue(
    async (_input, signal) => {
      signal.addEventListener('abort', () => {
        observedAbort = true;
        active.reject(new Error('stopped'));
      }, { once: true });
      enteredTransport();
      return active.promise;
    },
    { minIntervalMs: 0 },
    fakeClock().runtime,
  );

  const first = queue.enqueue({ message: 'active on shutdown' });
  await transportEntered;
  const second = queue.enqueue({ message: 'pending on shutdown' });
  const closing = queue.close();

  await assert.rejects(first,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled');
  await assert.rejects(second,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'closed');
  await closing;
  assert.equal(observedAbort, true);
  assert.deepEqual(queue.getSnapshot(), { pending: 0, active: false, closed: true });
});

test('a failed send does not poison the remaining FIFO queue', async () => {
  let calls = 0;
  const queue = new TwitchChatSendQueue(async () => {
    calls += 1;
    if (calls === 1) throw new Error('send failed');
    return sent('second-succeeded');
  }, { minIntervalMs: 0 }, fakeClock().runtime);

  const first = queue.enqueue({ message: 'first fails' });
  const second = queue.enqueue({ message: 'second succeeds' });

  await assert.rejects(first, /send failed/);
  assert.equal((await second).messageId, 'second-succeeded');
  assert.equal(calls, 2);
  await queue.close();
});

test('rejects submissions after queue shutdown and pre-aborted submissions', async () => {
  const queue = new TwitchChatSendQueue(async () => sent('unused'), {}, fakeClock().runtime);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(queue.enqueue({ message: 'pre-cancelled' }, { signal: controller.signal }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled');

  await queue.close();
  await assert.rejects(queue.enqueue({ message: 'after close' }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'closed');
});


test('rejects invalid chat input before consuming a queue slot', async () => {
  let calls = 0;
  const queue = new TwitchChatSendQueue(async () => {
    calls += 1;
    return sent('unexpected');
  }, {}, fakeClock().runtime);

  await assert.rejects(queue.enqueue({ message: '   ' }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'invalid_message');
  await assert.rejects(queue.enqueue({ message: 'x'.repeat(501) }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'invalid_message');
  await assert.rejects(queue.enqueue({ message: 'valid text', replyParentMessageId: ' ' }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'invalid_message');
  assert.equal(calls, 0);
  assert.deepEqual(queue.getSnapshot(), { pending: 0, active: false, closed: false });
  await queue.close();
});


test('uses the injected shared rate limiter before dispatch instead of the local clock limiter', async () => {
  const clock = fakeClock();
  let reservations = 0;
  const dispatchedAt: number[] = [];
  const rateLimiter = {
    async waitForSlot(signal: AbortSignal) { signal.throwIfAborted(); reservations += 1; },
  };
  const queue = new TwitchChatSendQueue(async () => {
    dispatchedAt.push(clock.now());
    return sent(String(dispatchedAt.length));
  }, { minIntervalMs: 1_000, maxMessagesInWindow: 20, windowMs: 30_000 }, clock.runtime, rateLimiter);

  await Promise.all([queue.enqueue({ message: 'first' }), queue.enqueue({ message: 'second' })]);
  assert.equal(reservations, 2);
  assert.deepEqual(dispatchedAt, [0, 0]);
  await queue.close();
});

test('fails closed without calling Twitch when the shared rate limiter is unavailable', async () => {
  let sends = 0;
  const queue = new TwitchChatSendQueue(
    async () => { sends += 1; return sent('must-not-send'); },
    {}, fakeClock().runtime,
    { waitForSlot: async () => { throw new Error('Redis unavailable'); } },
  );
  await assert.rejects(queue.enqueue({ message: 'blocked by missing coordination' }),
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'rate_limit_unavailable');
  assert.equal(sends, 0);
  await queue.close();
});


test('marks the exact transport handoff after the shared rate slot is reserved', async () => {
  const order: string[] = [];
  const limiter = {
    async waitForSlot() { order.push('slot_reserved'); },
  };
  const queue = new TwitchChatSendQueue(async (input) => {
    order.push('transport');
    return sent(input.message);
  }, { minIntervalMs: 0 }, fakeClock().runtime, limiter);

  const result = await queue.enqueue({ message: 'handoff' }, {
    onDispatchStart: () => { order.push('handoff'); },
  });

  assert.equal(result.status, 'sent');
  assert.deepEqual(order, ['slot_reserved', 'handoff', 'transport']);
  await queue.close();
});

test('awaits the durable handoff marker and does not call transport when fencing rejects it', async () => {
  const order: string[] = [];
  const queue = new TwitchChatSendQueue(async () => {
    order.push('transport');
    return sent('must-not-send');
  }, { minIntervalMs: 0 }, fakeClock().runtime, {
    async waitForSlot() { order.push('slot'); },
  });
  await assert.rejects(
    queue.enqueue({ message: 'fenced' }, {
      onDispatchStart: async () => {
        order.push('handoff-check');
        await Promise.resolve();
        throw new Error('lease lost');
      },
    }),
    /lease lost/,
  );
  assert.deepEqual(order, ['slot', 'handoff-check']);
  await queue.close();
});

test('does not report transport handoff when cancellation occurs during shared rate wait', async () => {
  const entered = deferred<void>();
  let handoffReported = false;
  const limiter = {
    async waitForSlot(signal: AbortSignal) {
      entered.resolve(undefined);
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort);
          reject(new Error('reservation wait aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    },
  };
  const queue = new TwitchChatSendQueue(async () => sent('unexpected'), {
    minIntervalMs: 0,
  }, fakeClock().runtime, limiter);
  const controller = new AbortController();
  const result = queue.enqueue({ message: 'cancel during reservation' }, {
    signal: controller.signal,
    onDispatchStart: () => { handoffReported = true; },
  });

  await entered.promise;
  controller.abort();
  await assert.rejects(result,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled');
  assert.equal(handoffReported, false);
  await queue.close();
});
