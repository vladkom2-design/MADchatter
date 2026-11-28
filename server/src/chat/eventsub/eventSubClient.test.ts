import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TwitchEventSubClient,
  TWITCH_EVENTSUB_WEBSOCKET_URL,
  type TwitchEventSubSocket,
  type TwitchEventSubSocketClose,
  type TwitchEventSubSocketMessage,
} from './eventSubClient.js';
import type { NormalizedTwitchChatMessage } from './chatMessage.js';

class FakeSocket implements TwitchEventSubSocket {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: TwitchEventSubSocketMessage) => void) | null = null;
  onclose: ((event: TwitchEventSubSocketClose) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sentClose: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly url: string) {}

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  malformed(text: string): void {
    this.onmessage?.({ data: text });
  }

  serverClose(code = 1006, reason = 'network lost'): void {
    this.onclose?.({ code, reason });
  }

  close(code?: number, reason?: string): void {
    this.sentClose.push({
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    });
  }
}

function welcome(sessionId: string, keepaliveSeconds = 10) {
  return {
    metadata: { message_id: 'welcome-' + sessionId, message_type: 'session_welcome' },
    payload: {
      session: {
        id: sessionId,
        status: 'connected',
        keepalive_timeout_seconds: keepaliveSeconds,
        reconnect_url: null,
        connected_at: new Date().toISOString(),
      },
    },
  };
}

function chatNotification(eventSubId: string, messageId = 'chat-message-1') {
  return {
    metadata: {
      message_id: eventSubId,
      message_type: 'notification',
      subscription_type: 'channel.chat.message',
      subscription_version: '1',
      message_timestamp: '2026-11-28T01:00:00.000Z',
    },
    payload: {
      subscription: {
        id: 'subscription-1',
        type: 'channel.chat.message',
        version: '1',
        status: 'enabled',
      },
      event: {
        broadcaster_user_id: 'broadcaster-1',
        broadcaster_user_login: 'streamer',
        broadcaster_user_name: 'Streamer',
        chatter_user_id: 'viewer-1',
        chatter_user_login: 'viewer',
        chatter_user_name: 'Viewer',
        message_id: messageId,
        message: { text: 'Hello from EventSub', fragments: [{ type: 'text', text: 'Hello from EventSub' }] },
        color: '#9147FF',
        badges: [],
        message_type: 'text',
      },
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for EventSub state');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createHarness(overrides: {
  subscribe?: (sessionId: string) => Promise<void>;
  onChatMessage?: (message: NormalizedTwitchChatMessage, signal: AbortSignal) => Promise<void> | void;
  onRevocation?: (value: { subscriptionId: string; subscriptionType: string; status: string }) => void;
  reconnectBaseDelayMs?: number;
} = {}) {
  const sockets: FakeSocket[] = [];
  const subscriptions: string[] = [];
  const messages: NormalizedTwitchChatMessage[] = [];
  const revocations: Array<{ subscriptionId: string; subscriptionType: string; status: string }> = [];
  const states: string[] = [];

  const client = new TwitchEventSubClient({
    botUserId: 'bot-1',
    broadcasterUserId: 'broadcaster-1',
    reconnectBaseDelayMs: overrides.reconnectBaseDelayMs ?? 5,
    reconnectMaxDelayMs: 20,
    welcomeTimeoutMs: 500,
    subscriptionTimeoutMs: 500,
  }, {
    createChatMessageSubscription: async (sessionId) => {
      subscriptions.push(sessionId);
      await overrides.subscribe?.(sessionId);
    },
    onChatMessage: async (message, signal) => {
      messages.push(message);
      await overrides.onChatMessage?.(message, signal);
    },
    onRevocation: (value) => {
      revocations.push(value);
      overrides.onRevocation?.(value);
    },
    onStateChange: (state) => states.push(state),
  }, (url) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  });

  return { client, sockets, subscriptions, messages, revocations, states };
}

test('connects, waits for welcome and subscribes using the returned session id', async () => {
  const h = createHarness();
  const started = h.client.start();
  assert.equal(h.sockets[0]?.url, TWITCH_EVENTSUB_WEBSOCKET_URL);
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  assert.deepEqual(h.subscriptions, ['session-1']);
  assert.equal(h.client.getState(), 'connected');
  await h.client.stop();
  assert.equal(h.client.getState(), 'stopped');
});

test('normalizes incoming chat and deduplicates replayed EventSub message ids', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.message(chatNotification('eventsub-notification-1'));
  await waitFor(() => h.messages.length === 1);
  h.sockets[0]!.message(chatNotification('eventsub-notification-1'));
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.messageId, 'chat-message-1');
  assert.equal(h.messages[0]?.timestamp, '2026-11-28T01:00:00.000Z');
  assert.equal(h.messages[0]?.text, 'Hello from EventSub');
  assert.equal(h.messages[0]?.broadcasterUserId, 'broadcaster-1');
  await h.client.stop();
});

test('handles Twitch graceful reconnect without recreating subscriptions', async () => {
  const h = createHarness();
  const started = h.client.start();
  const oldSocket = h.sockets[0]!;
  oldSocket.message(welcome('session-1'));
  await started;

  oldSocket.message({
    metadata: { message_id: 'reconnect-1', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv?keepalive_timeout_seconds=10' } },
  });
  await waitFor(() => h.sockets.length === 2);
  const replacement = h.sockets[1]!;
  assert.equal(replacement.url, 'wss://eventsub.wss.twitch.tv?keepalive_timeout_seconds=10');

  replacement.message(welcome('session-2'));
  await waitFor(() => h.client.getState() === 'connected' && oldSocket.sentClose.length === 1);

  assert.deepEqual(h.subscriptions, ['session-1']);
  replacement.message(chatNotification('eventsub-notification-after-handoff', 'chat-after-handoff'));
  await waitFor(() => h.messages.length === 1);
  assert.equal(h.messages[0]?.messageId, 'chat-after-handoff');
  await h.client.stop();
});

test('unexpected connection loss creates a fresh session and subscribes again', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.serverClose(1006);
  await waitFor(() => h.sockets.length === 2);
  h.sockets[1]!.message(welcome('session-2'));
  await waitFor(() => h.client.getState() === 'connected' && h.subscriptions.length === 2);

  assert.deepEqual(h.subscriptions, ['session-1', 'session-2']);
  await h.client.stop();
});

test('subscription revocation is surfaced and stops automatic reconnect', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.message({
    metadata: {
      message_id: 'revocation-1',
      message_type: 'revocation',
      subscription_type: 'channel.chat.message',
      subscription_version: '1',
    },
    payload: {
      subscription: {
        id: 'subscription-1',
        type: 'channel.chat.message',
        status: 'authorization_revoked',
      },
    },
  });
  await waitFor(() => h.client.getState() === 'revoked');

  assert.deepEqual(h.revocations, [{
    subscriptionId: 'subscription-1',
    subscriptionType: 'channel.chat.message',
    status: 'authorization_revoked',
  }]);
  assert.equal(h.sockets.length, 1);
});

test('malformed frames and messages for another subscription are ignored', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.malformed('{not-json');
  h.sockets[0]!.message({
    metadata: { message_id: 'other-event', message_type: 'notification', subscription_type: 'channel.follow' },
    payload: { event: {} },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.messages.length, 0);
  await h.client.stop();
});


test('rejects reconnect URLs outside the official EventSub WebSocket host and resumes through the fixed endpoint', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.message({
    metadata: { message_id: 'reconnect-untrusted', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://evil.twitch.tv/ws?token=untrusted' } },
  });

  await waitFor(() => h.sockets.length === 2);
  assert.equal(h.sockets[1]?.url, TWITCH_EVENTSUB_WEBSOCKET_URL);
  h.sockets[1]!.message(welcome('session-2'));
  await waitFor(() => h.client.getState() === 'connected' && h.subscriptions.length === 2);

  assert.deepEqual(h.subscriptions, ['session-1', 'session-2']);
  await h.client.stop();
});


test('accepts Twitch documented reconnect URLs without an explicit /ws path and preserves the URL unchanged', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  const reconnectUrl = 'wss://eventsub.wss.twitch.tv?opaque_reconnect_token=keep-exactly';
  h.sockets[0]!.message({
    metadata: { message_id: 'reconnect-root-path', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: reconnectUrl } },
  });

  await waitFor(() => h.sockets.length === 2);
  assert.equal(h.sockets[1]?.url, reconnectUrl);
  h.sockets[1]!.message(welcome('session-2'));
  await waitFor(() => h.client.getState() === 'connected' && h.sockets[0]!.sentClose.length === 1);
  assert.deepEqual(h.subscriptions, ['session-1']);
  await h.client.stop();
});

test('rejects EventSub reconnect URLs on non-standard ports even on the official hostname', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-1'));
  await started;

  h.sockets[0]!.message({
    metadata: { message_id: 'reconnect-untrusted-port', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv:444/ws?token=x' } },
  });

  await waitFor(() => h.sockets.length === 2);
  assert.equal(h.sockets[1]?.url, TWITCH_EVENTSUB_WEBSOCKET_URL);
  h.sockets[1]!.message(welcome('session-2'));
  await waitFor(() => h.client.getState() === 'connected' && h.subscriptions.length === 2);
  await h.client.stop();
});


test('keeps the active session healthy when a graceful reconnect candidate closes before Welcome', async () => {
  const h = createHarness();
  const started = h.client.start();
  const active = h.sockets[0]!;
  active.message(welcome('session-1'));
  await started;

  active.message({
    metadata: { message_id: 'reconnect-candidate-fails', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv?token=graceful-handoff' } },
  });
  await waitFor(() => h.sockets.length === 2);
  h.sockets[1]!.serverClose(1006, 'candidate connection failed');

  await waitFor(() => h.client.getState() === 'connected');
  active.message(chatNotification('message-after-candidate-failed', 'chat-after-candidate-failed'));
  await waitFor(() => h.messages.length === 1);
  assert.equal(h.messages[0]?.messageId, 'chat-after-candidate-failed');
  assert.deepEqual(h.subscriptions, ['session-1']);
  await h.client.stop();
});


test('retries after the initial WebSocket constructor throws transiently', async () => {
  const sockets: FakeSocket[] = [];
  let factoryCalls = 0;
  const client = new TwitchEventSubClient({
    botUserId: 'bot-1',
    broadcasterUserId: 'broadcaster-1',
    reconnectBaseDelayMs: 5,
    reconnectMaxDelayMs: 20,
    welcomeTimeoutMs: 500,
  }, {
    createChatMessageSubscription: async () => undefined,
    onChatMessage: () => undefined,
  }, (url) => {
    factoryCalls += 1;
    if (factoryCalls === 1) throw new Error('temporary constructor failure');
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  });

  await assert.rejects(client.start(), /temporary constructor failure/);
  await waitFor(() => sockets.length === 1);
  sockets[0]!.message(welcome('session-after-retry'));
  await waitFor(() => client.getState() === 'connected');
  assert.equal(factoryCalls, 2);
  await client.stop();
});

test('preserves the current socket if constructing the graceful handoff socket throws', async () => {
  const sockets: FakeSocket[] = [];
  let factoryCalls = 0;
  const messages: NormalizedTwitchChatMessage[] = [];
  const subscriptions: string[] = [];
  const client = new TwitchEventSubClient({
    botUserId: 'bot-1',
    broadcasterUserId: 'broadcaster-1',
    reconnectBaseDelayMs: 5,
    reconnectMaxDelayMs: 20,
    welcomeTimeoutMs: 500,
  }, {
    createChatMessageSubscription: async (id) => { subscriptions.push(id); },
    onChatMessage: (message) => { messages.push(message); },
  }, (url) => {
    factoryCalls += 1;
    if (factoryCalls === 2) throw new Error('temporary handoff constructor failure');
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  });

  const started = client.start();
  sockets[0]!.message(welcome('session-1'));
  await started;

  sockets[0]!.message({
    metadata: { message_id: 'reconnect-create-fails', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv?token=handoff' } },
  });
  await waitFor(() => client.getState() === 'connected');

  sockets[0]!.message(chatNotification('message-after-handoff-constructor-failed'));
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0]?.messageId, 'chat-message-1');

  sockets[0]!.serverClose(4004, 'graceful reconnect expired');
  await waitFor(() => sockets.length === 2);
  sockets[1]!.message(welcome('session-2'));
  await waitFor(() => client.getState() === 'connected' && subscriptions.length === 2);
  assert.equal(factoryCalls, 3);
  await client.stop();
});


test('Runtime stop aborts an in-flight durable EventSub callback without marking it processed', async () => {
  const h = createHarness();
  let callbackSignal: AbortSignal | undefined;
  let enteredCallback!: () => void;
  const entered = new Promise<void>((resolve) => { enteredCallback = resolve; });
  const client = new TwitchEventSubClient({
    botUserId: 'bot-1',
    broadcasterUserId: 'broadcaster-1',
    welcomeTimeoutMs: 500,
    processingDrainTimeoutMs: 100,
  }, {
    createChatMessageSubscription: async () => undefined,
    onChatMessage: async (_message, signal) => {
      callbackSignal = signal;
      enteredCallback();
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        if (signal.aborted) resolve();
      });
      throw new Error('callback cancelled by Runtime stop');
    },
  }, (url) => {
    const socket = new FakeSocket(url);
    h.sockets.push(socket);
    return socket;
  });

  const started = client.start();
  h.sockets[0]!.message(welcome('session-stop-abort'));
  await started;
  h.sockets[0]!.message(chatNotification('stop-abort-message'));
  await entered;
  assert.equal(callbackSignal?.aborted, false);

  await client.stop();
  assert.equal(callbackSignal?.aborted, true);
  assert.equal(client.getState(), 'stopped');
});


test('processes frames already queued before an unexpected WebSocket close', async () => {
  let releaseFirst!: () => void;
  let firstEntered!: () => void;
  const firstStarted = new Promise<void>((resolve) => { firstEntered = resolve; });
  let secondCompleted = false;
  const h = createHarness({
    onChatMessage: async (message) => {
      if (message.messageId === 'first-before-close') {
        firstEntered();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      } else if (message.messageId === 'second-before-close') {
        secondCompleted = true;
      }
    },
  });
  const started = h.client.start();
  const socket = h.sockets[0]!;
  socket.message(welcome('session-queued-close'));
  await started;

  socket.message(chatNotification('queued-first-event', 'first-before-close'));
  await firstStarted;
  const secondFrameReceivedAt = Date.now();
  socket.message(chatNotification('queued-second-event', 'second-before-close'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  socket.serverClose(1006, 'close while notification queue is busy');

  releaseFirst();
  await waitFor(() => secondCompleted);
  assert.deepEqual(h.messages.map(item => item.messageId), [
    'first-before-close',
    'second-before-close',
  ]);
  const secondMessage = h.messages.find(item => item.messageId === 'second-before-close');
  assert.ok(secondMessage);
  assert.ok(
    new Date(secondMessage.receivedAt).getTime() < secondFrameReceivedAt + 150,
    'receivedAt must be captured at the WebSocket frame boundary, not after queue delay',
  );
  await h.client.stop();
});
