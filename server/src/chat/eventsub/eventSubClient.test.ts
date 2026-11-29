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

function streamMetadataNotification(
  eventSubId: string,
  type: 'stream.online' | 'stream.offline' | 'channel.update' = 'stream.online',
  broadcasterUserId = 'broadcaster-1',
  versionOverride?: string,
) {
  const version = versionOverride ?? (type === 'channel.update' ? '2' : '1');
  return {
    metadata: {
      message_id: eventSubId,
      message_type: 'notification',
      subscription_type: type,
      subscription_version: version,
      message_timestamp: '2026-11-29T00:00:00.000Z',
    },
    payload: {
      subscription: { id: 'metadata-subscription', type, version, status: 'enabled' },
      event: { broadcaster_user_id: broadcasterUserId },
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
  subscribeStreamMetadata?: (sessionId: string) => Promise<void>;
  onChatMessage?: (message: NormalizedTwitchChatMessage, signal: AbortSignal) => Promise<void> | void;
  onStreamMetadataEvent?: (event: import('../streamMetadata.js').TwitchStreamMetadataEvent, signal: AbortSignal) => Promise<void> | void;
  onFreshSessionReady?: () => void;
  onRevocation?: (value: { subscriptionId: string; subscriptionType: string; status: string }) => void;
  reconnectBaseDelayMs?: number;
  processingDrainTimeoutMs?: number;
} = {}) {
  const sockets: FakeSocket[] = [];
  const subscriptions: string[] = [];
  const streamMetadataSubscriptions: string[] = [];
  const messages: NormalizedTwitchChatMessage[] = [];
  const streamMetadataEvents: import('../streamMetadata.js').TwitchStreamMetadataEvent[] = [];
  let freshSessionsReady = 0;
  const revocations: Array<{ subscriptionId: string; subscriptionType: string; status: string }> = [];
  const states: string[] = [];

  const client = new TwitchEventSubClient({
    botUserId: 'bot-1',
    broadcasterUserId: 'broadcaster-1',
    reconnectBaseDelayMs: overrides.reconnectBaseDelayMs ?? 5,
    reconnectMaxDelayMs: 20,
    welcomeTimeoutMs: 500,
    subscriptionTimeoutMs: 500,
    processingDrainTimeoutMs: overrides.processingDrainTimeoutMs ?? 15_000,
  }, {
    createChatMessageSubscription: async (sessionId) => {
      subscriptions.push(sessionId);
      await overrides.subscribe?.(sessionId);
    },
    createStreamMetadataSubscriptions: async (sessionId) => {
      streamMetadataSubscriptions.push(sessionId);
      await overrides.subscribeStreamMetadata?.(sessionId);
    },
    onChatMessage: async (message, signal) => {
      messages.push(message);
      await overrides.onChatMessage?.(message, signal);
    },
    onStreamMetadataEvent: async (event, signal) => {
      streamMetadataEvents.push(event);
      await overrides.onStreamMetadataEvent?.(event, signal);
    },
    onFreshSessionReady: () => {
      freshSessionsReady += 1;
      overrides.onFreshSessionReady?.();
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

  return { client, sockets, subscriptions, streamMetadataSubscriptions, messages, streamMetadataEvents, freshSessionsReady: () => freshSessionsReady, revocations, states };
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


test('subscribes to stream metadata events and dispatches only valid notifications for the configured broadcaster', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata'));
  await started;

  assert.deepEqual(h.streamMetadataSubscriptions, ['session-metadata']);
  assert.equal(h.freshSessionsReady(), 1);

  h.sockets[0]!.message(streamMetadataNotification('metadata-online-1', 'stream.online'));
  h.sockets[0]!.message(streamMetadataNotification('metadata-offline-1', 'stream.offline'));
  h.sockets[0]!.message(streamMetadataNotification('metadata-update-1', 'channel.update'));
  await waitFor(() => h.streamMetadataEvents.length === 3);

  h.sockets[0]!.message(streamMetadataNotification('metadata-online-1', 'stream.online'));
  h.sockets[0]!.message(streamMetadataNotification('metadata-wrong-broadcaster', 'stream.online', 'other-channel'));
  h.sockets[0]!.message(streamMetadataNotification('metadata-wrong-version', 'channel.update', 'broadcaster-1', '1'));
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(h.streamMetadataEvents.map(event => [event.eventSubMessageId, event.eventType]), [
    ['metadata-online-1', 'stream.online'],
    ['metadata-offline-1', 'stream.offline'],
    ['metadata-update-1', 'channel.update'],
  ]);
  await h.client.stop();
});

test('fresh reconnect recreates metadata subscriptions and requests reconciliation; graceful handoff does neither', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('metadata-session-1'));
  await started;
  assert.equal(h.freshSessionsReady(), 1);

  h.sockets[0]!.message({
    metadata: { message_id: 'metadata-handoff', message_type: 'session_reconnect' },
    payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv?token=metadata-handoff' } },
  });
  await waitFor(() => h.sockets.length === 2);
  h.sockets[1]!.message(welcome('metadata-session-2'));
  await waitFor(() => h.client.getState() === 'connected' && h.sockets[0]!.sentClose.length === 1);
  assert.deepEqual(h.streamMetadataSubscriptions, ['metadata-session-1']);
  assert.equal(h.freshSessionsReady(), 1);

  h.sockets[1]!.serverClose(1006);
  await waitFor(() => h.sockets.length === 3);
  h.sockets[2]!.message(welcome('metadata-session-3'));
  await waitFor(() => h.client.getState() === 'connected' && h.streamMetadataSubscriptions.length === 2);
  assert.deepEqual(h.streamMetadataSubscriptions, ['metadata-session-1', 'metadata-session-3']);
  assert.equal(h.freshSessionsReady(), 2);
  await h.client.stop();
});

test('metadata subscription revocation is surfaced without disconnecting the chat session', async () => {
  const h = createHarness();
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata-revocation'));
  await started;
  h.sockets[0]!.message({
    metadata: {
      message_id: 'metadata-revocation-1',
      message_type: 'revocation',
      subscription_type: 'stream.online',
      subscription_version: '1',
    },
    payload: { subscription: { id: 'metadata-subscription', type: 'stream.online', status: 'version_removed' } },
  });
  await waitFor(() => h.revocations.length === 1);
  assert.equal(h.client.getState(), 'connected');
  assert.equal(h.revocations[0]?.subscriptionType, 'stream.online');
  await h.client.stop();
});


test('slow metadata reconciliation does not block chat notification processing', async () => {
  let releaseMetadata!: () => void;
  let metadataEntered!: () => void;
  const entered = new Promise<void>(resolve => { metadataEntered = resolve; });
  const metadataGate = new Promise<void>(resolve => { releaseMetadata = resolve; });
  const h = createHarness({
    onStreamMetadataEvent: async () => {
      metadataEntered();
      await metadataGate;
    },
  });
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata-nonblocking'));
  await started;

  h.sockets[0]!.message(streamMetadataNotification('metadata-slow-event', 'stream.online'));
  await entered;
  h.sockets[0]!.message(chatNotification('chat-during-metadata-reconcile', 'chat-during-metadata'));

  // The metadata callback remains pending, but chat must continue on its own
  // serialized queue instead of waiting for the Helix reconciliation.
  await waitFor(() => h.messages.length === 1);
  assert.equal(h.messages[0]?.messageId, 'chat-during-metadata');
  releaseMetadata();
  await h.client.stop();
});

test('metadata subscription failure does not disconnect the existing Twitch chat session', async () => {
  const h = createHarness({
    subscribeStreamMetadata: async () => {
      throw Object.assign(new Error('metadata subscription temporarily unavailable'), { code: 'rate_limited' });
    },
  });
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata-subscription-failure'));
  await started;
  await waitFor(() => h.client.getState() === 'connected');

  h.sockets[0]!.message(chatNotification('chat-continues-with-metadata-polling'));
  await waitFor(() => h.messages.length === 1);
  assert.equal(h.messages[0]?.messageId, 'chat-message-1');
  assert.equal(h.client.getState(), 'connected');
  await h.client.stop();
});

test('failed metadata reconciliation does not poison the EventSub dedupe cache', async () => {
  let calls = 0;
  const h = createHarness({
    onStreamMetadataEvent: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('temporary Helix failure'), { code: 'rate_limited' });
    },
  });
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata-retry'));
  await started;
  const notification = streamMetadataNotification('metadata-retry-same-id', 'stream.online');
  h.sockets[0]!.message(notification);
  await waitFor(() => calls === 1);
  h.sockets[0]!.message(notification);
  await waitFor(() => calls === 2);
  assert.equal(h.streamMetadataEvents.length, 2);
  await h.client.stop();
});

test('Runtime stop drains or aborts the independent metadata callback queue', async () => {
  let callbackSignal: AbortSignal | undefined;
  let metadataEntered!: () => void;
  const entered = new Promise<void>(resolve => { metadataEntered = resolve; });
  const h = createHarness({
    processingDrainTimeoutMs: 100,
    onStreamMetadataEvent: async (_event, signal) => {
      callbackSignal = signal;
      metadataEntered();
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        if (signal.aborted) resolve();
      });
    },
  });
  const started = h.client.start();
  h.sockets[0]!.message(welcome('session-metadata-stop'));
  await started;
  h.sockets[0]!.message(streamMetadataNotification('metadata-stop-event', 'stream.online'));
  await entered;
  await h.client.stop();
  assert.equal(callbackSignal?.aborted, true);
  assert.equal(h.client.getState(), 'stopped');
});
