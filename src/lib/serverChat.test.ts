import assert from 'node:assert/strict';
import { SendCancelledError } from './sendCancellation';
import test from 'node:test';

import {
  connectServerChat,
  sendServerChatMessage,
  ServerChatRequestError,
  type ServerChatEventSource,
  type ServerChatEventSourceFactory,
} from './serverChat';

class FakeEventSource implements ServerChatEventSource {
  readonly listeners = new Map<string, Set<EventListener>>();
  closed = false;

  constructor(
    readonly url: string,
    readonly init: EventSourceInit,
  ) {}

  addEventListener(type: string, listener: EventListener): void {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, value: unknown): void {
    const event = { data: JSON.stringify(value) } as MessageEvent<string>;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  emitRaw(type: string, data: string): void {
    const event = { data } as MessageEvent<string>;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function makeMessage(text = 'hello') {
  return {
    eventSubMessageId: 'event-1',
    messageId: 'message-1',
    broadcasterUserId: 'channel-1',
    broadcasterUserLogin: 'streamer',
    broadcasterUserName: 'Streamer',
    chatterUserId: 'viewer-1',
    chatterUserLogin: 'viewer',
    chatterUserName: 'Viewer',
    text,
    fragments: [{
      type: 'text', text,
      emoteId: null, cheermotePrefix: null, cheermoteBits: null, cheermoteTier: null,
      mentionUserId: null, mentionUserLogin: null, mentionUserName: null,
    }],
    color: null,
    badges: [],
    messageType: 'text',
    timestamp: '2026-11-28T12:00:00.000Z',
    receivedAt: '2026-11-28T12:00:01.000Z',
    reply: null,
    isMe: false,
  };
}

function makeEvent() {
  const message = makeMessage();
  return {
    sessionId: '8bb5a64e-2b9d-4c0a-a890-00ef2efad1a1',
    generation: 1,
    eventSubMessageId: message.eventSubMessageId,
    chatMessageId: message.messageId,
    message,
  };
}

function createSourceFactory() {
  let source: FakeEventSource | null = null;
  const factory: ServerChatEventSourceFactory = (url, init) => {
    source = new FakeEventSource(url, init);
    return source;
  };
  return { factory, getSource: () => source };
}

test('connectServerChat uses credentialed native SSE and dispatches sanitized server events', () => {
  const { factory, getSource } = createSourceFactory();
  const messages: unknown[] = [];
  const statuses: unknown[] = [];
  const warnings: string[] = [];
  const authExpired: string[] = [];

  const connection = connectServerChat({
    onMessage: (event) => messages.push(event),
    onStatus: (status) => statuses.push(status),
    onWarning: (code) => warnings.push(code),
    onAuthExpired: (code) => authExpired.push(code),
  }, { eventSourceFactory: factory });

  const source = getSource();
  assert.ok(source);
  assert.equal(source.url, '/api/chat/events');
  assert.equal(source.init.withCredentials, true);

  source.emit('chat.message', makeEvent());
  source.emit('session.status', {
    available: true,
    sessionId: makeEvent().sessionId,
    generation: 1,
    runtimeStatus: 'running',
    chatStatus: 'connected',
    leaseUntil: '2026-11-28T12:00:30.000Z',
  });
  source.emit('server.warning', { code: 'temporarily_unavailable' });

  assert.equal(messages.length, 1);
  assert.equal(statuses.length, 1);
  assert.deepEqual(warnings, ['temporarily_unavailable']);

  source.emit('auth.expired', { code: 'session_expired' });
  assert.deepEqual(authExpired, ['session_expired']);
  assert.equal(source.closed, true);
  connection.close();
});

test('connectServerChat ignores malformed or mismatched message payloads', () => {
  const { factory, getSource } = createSourceFactory();
  const messages: unknown[] = [];
  const connection = connectServerChat({
    onMessage: (message) => messages.push(message),
    onStatus: () => undefined,
  }, { eventSourceFactory: factory });
  const source = getSource();
  assert.ok(source);

  source.emitRaw('chat.message', '{bad json');
  const invalid = makeEvent();
  invalid.chatMessageId = 'different-id';
  source.emit('chat.message', invalid);

  assert.equal(messages.length, 0);
  connection.close();
});

test('sendServerChatMessage sends only message data with cookie credentials and returns Helix outcome', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const result = await sendServerChatMessage(
    { message: 'Hello Twitch', replyParentMessageId: 'parent-123' },
    {
      apiBaseUrl: 'https://api.example.test',
      fetchImplementation: async (input, init) => {
        requestUrl = String(input);
        requestInit = init;
        return new Response(JSON.stringify({ status: 'sent', messageId: 'helix-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );

  assert.equal(requestUrl, 'https://api.example.test/api/chat/messages');
  assert.equal(requestInit?.method, 'POST');
  assert.equal(requestInit?.credentials, 'include');
  assert.equal(new Headers(requestInit?.headers).get('authorization'), null);
  const sentBody = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
  assert.deepEqual({ message: sentBody.message, replyParentMessageId: sentBody.replyParentMessageId }, {
    message: 'Hello Twitch',
    replyParentMessageId: 'parent-123',
  });
  assert.match(String(sentBody.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(result, { status: 'sent', messageId: 'helix-123' });
});

test('sendServerChatMessage preserves sanitized Twitch drop results', async () => {
  const result = await sendServerChatMessage(
    { message: 'blocked by automod' },
    {
      fetchImplementation: async () => new Response(JSON.stringify({
        status: 'dropped',
        dropReason: { code: 'automod', message: 'Blocked by AutoMod' },
      }), { status: 200 }),
    },
  );
  assert.deepEqual(result, {
    status: 'dropped',
    dropReason: { code: 'automod', message: 'Blocked by AutoMod' },
  });
});

test('sendServerChatMessage validates the message length before making a request', async () => {
  let fetchCalls = 0;
  await assert.rejects(
    sendServerChatMessage(
      { message: 'я'.repeat(501) },
      { fetchImplementation: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      } },
    ),
    (error: unknown) => error instanceof ServerChatRequestError && error.code === 'invalid_message',
  );
  assert.equal(fetchCalls, 0);
});

test('sendServerChatMessage returns safe API error codes without exposing credentials', async () => {
  await assert.rejects(
    sendServerChatMessage({ message: 'Hello' }, {
      fetchImplementation: async () => new Response(JSON.stringify({
        error: { code: 'chat_session_unavailable', message: 'Нет активной серверной сессии чата.' },
      }), { status: 409 }),
    }),
    (error: unknown) => error instanceof ServerChatRequestError &&
      error.code === 'chat_session_unavailable' && error.status === 409,
  );
});


test("aborted send requests remain cancellation and are not rewritten as API outages", async () => {
  const controller = new AbortController();
  await assert.rejects(
    sendServerChatMessage(
      { message: "cancel this request" },
      {
        signal: controller.signal,
        fetchImplementation: async () => {
          controller.abort();
          throw new DOMException("The operation was aborted", "AbortError");
        },
      },
    ),
    SendCancelledError,
  );
});


test('sendServerChatMessage returns accepted durable queue state from HTTP 202', async () => {
  const result = await sendServerChatMessage({ message: 'Accepted into the durable lane' }, {
    fetchImplementation: async () => new Response(JSON.stringify({
      status: 'queued',
      sendId: '11111111-1111-4111-8111-111111111111',
    }), { status: 202 }),
  });
  assert.deepEqual(result, {
    status: 'queued',
    sendId: '11111111-1111-4111-8111-111111111111',
  });
});

