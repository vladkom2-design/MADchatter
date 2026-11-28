import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TWITCH_SEND_CHAT_MESSAGE_ENDPOINT,
  TwitchChatSendError,
  TwitchHelixChatSender,
} from './helixChatSender.js';
import type { TwitchFetch } from '../auth/twitchOAuthClient.js';
import { TwitchTokenLifecycleError } from '../auth/tokenLifecycleService.js';

const config = {
  clientId: 'madchatter-client-id',
  broadcasterUserId: 'broadcaster-1',
  senderUserId: 'bot-1',
  requestTimeoutMs: 2_000,
};

function sentResponse(messageId = 'sent-message-1', status = 200): Response {
  return new Response(JSON.stringify({
    data: [{ message_id: messageId, is_sent: true, drop_reason: null }],
  }), { status, headers: { 'content-type': 'application/json' } });
}

function createTokenLifecycle(accessToken = 'bot-access-token') {
  return {
    async getAccessToken(userId: string) {
      assert.equal(userId, config.senderUserId);
      return accessToken;
    },
    async refreshAfterUnauthorized() {
      throw new Error('unexpected refresh');
    },
  };
}

test('sends a chat message through Helix with the server-owned bot identity', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const fetcher: TwitchFetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return sentResponse();
  };
  const sender = new TwitchHelixChatSender(config, createTokenLifecycle(), fetcher);

  const result = await sender.sendMessage({ message: 'Hello Twitch!' });

  assert.equal(capturedUrl, TWITCH_SEND_CHAT_MESSAGE_ENDPOINT);
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(new Headers(capturedInit?.headers).get('authorization'), 'Bearer bot-access-token');
  assert.equal(new Headers(capturedInit?.headers).get('client-id'), config.clientId);
  assert.equal(new Headers(capturedInit?.headers).get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    broadcaster_id: config.broadcasterUserId,
    sender_id: config.senderUserId,
    message: 'Hello Twitch!',
  });
  assert.deepEqual(result, {
    status: 'sent',
    messageId: 'sent-message-1',
    isSent: true,
    dropReason: null,
  });
});

test('sends a threaded reply with reply_parent_message_id', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const fetcher: TwitchFetch = async (_input, init) => {
    capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return sentResponse('reply-message-1');
  };
  const sender = new TwitchHelixChatSender(config, createTokenLifecycle(), fetcher);

  const result = await sender.sendMessage({
    message: 'Replying to you',
    replyParentMessageId: 'parent-message-123',
  });

  assert.equal(capturedBodies[0]?.reply_parent_message_id, 'parent-message-123');
  assert.equal(result.status, 'sent');
});

test('refreshes once after HTTP 401 and retries with the rotated user token', async () => {
  let requests = 0;
  let refreshCalls = 0;
  const fetcher: TwitchFetch = async (_input, init) => {
    requests += 1;
    const authorization = new Headers(init?.headers).get('authorization');
    if (requests === 1) {
      assert.equal(authorization, 'Bearer expired-token');
      return new Response(JSON.stringify({ message: 'expired' }), { status: 401 });
    }
    assert.equal(authorization, 'Bearer rotated-token');
    return sentResponse('after-refresh');
  };
  const tokens = {
    async getAccessToken() { return 'expired-token'; },
    async refreshAfterUnauthorized(userId: string, rejected: string) {
      refreshCalls += 1;
      assert.equal(userId, config.senderUserId);
      assert.equal(rejected, 'expired-token');
      return 'rotated-token';
    },
  };
  const sender = new TwitchHelixChatSender(config, tokens, fetcher);

  const result = await sender.sendMessage({ message: 'Retry after 401' });

  assert.equal(result.status, 'sent');
  assert.equal(requests, 2);
  assert.equal(refreshCalls, 1);
});

test('does not perform a second refresh when the retried request is still unauthorized', async () => {
  let requests = 0;
  let refreshCalls = 0;
  const sender = new TwitchHelixChatSender(config, {
    async getAccessToken() { return 'expired'; },
    async refreshAfterUnauthorized() {
      refreshCalls += 1;
      return 'rotated';
    },
  }, async () => {
    requests += 1;
    return new Response(null, { status: 401 });
  });

  await assert.rejects(
    sender.sendMessage({ message: 'One retry only' }),
    (error: unknown) => error instanceof TwitchChatSendError && error.code === 'unauthorized',
  );
  assert.equal(requests, 2);
  assert.equal(refreshCalls, 1);
});

test('returns Twitch drop reasons as an ordinary non-sent result without retrying', async () => {
  let requests = 0;
  const sender = new TwitchHelixChatSender(config, createTokenLifecycle(), async () => {
    requests += 1;
    return new Response(JSON.stringify({
      data: [{
        message_id: '',
        is_sent: false,
        drop_reason: {
          code: 'automod_held',
          message: 'Your message has been held for review by AutoMod.',
        },
      }],
    }), { status: 200 });
  });

  const result = await sender.sendMessage({ message: 'Potentially filtered text' });

  assert.deepEqual(result, {
    status: 'dropped',
    messageId: null,
    isSent: false,
    dropReason: {
      code: 'automod_held',
      message: 'Your message has been held for review by AutoMod.',
    },
  });
  assert.equal(requests, 1);
});

test('maps HTTP failures to safe typed errors without copying provider response bodies', async () => {
  const secretBody = 'provider diagnostic with a private token';
  const sender = new TwitchHelixChatSender(config, createTokenLifecycle(), async () =>
    new Response(JSON.stringify({ message: secretBody }), { status: 429 }),
  );

  await assert.rejects(
    sender.sendMessage({ message: 'Rate limited' }),
    (error: unknown) => {
      assert.ok(error instanceof TwitchChatSendError);
      assert.equal(error.code, 'rate_limited');
      assert.equal(error.status, 429);
      assert.equal(error.message.includes(secretBody), false);
      return true;
    },
  );
});

test('rejects empty or over-500-character messages and invalid reply ids before network access', async () => {
  let requests = 0;
  const sender = new TwitchHelixChatSender(config, createTokenLifecycle(), async () => {
    requests += 1;
    return sentResponse();
  });

  await assert.rejects(sender.sendMessage({ message: '   ' }),
    (error: unknown) => error instanceof TwitchChatSendError && error.code === 'invalid_argument');
  await assert.rejects(sender.sendMessage({ message: 'x'.repeat(501) }),
    (error: unknown) => error instanceof TwitchChatSendError && error.code === 'message_too_large');
  await assert.rejects(sender.sendMessage({ message: 'Valid', replyParentMessageId: ' ' }),
    (error: unknown) => error instanceof TwitchChatSendError && error.code === 'invalid_argument');
  assert.equal(requests, 0);

  const exactly500 = '🙂'.repeat(500);
  assert.equal([...(exactly500)].length, 500);
  assert.equal((await sender.sendMessage({ message: exactly500 })).status, 'sent');
  assert.equal(requests, 1);
});

test('propagates active request cancellation and does not refresh on abort', async () => {
  let refreshCalls = 0;
  const fetcher: TwitchFetch = async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const sender = new TwitchHelixChatSender(config, {
    async getAccessToken() { return 'valid-token'; },
    async refreshAfterUnauthorized() {
      refreshCalls += 1;
      return 'unexpected';
    },
  }, fetcher);


  const controller = new AbortController();
  const operation = sender.sendMessage({ message: 'Cancel me' }, controller.signal);
  controller.abort();

  await assert.rejects(operation,
    (error: unknown) => error instanceof TwitchChatSendError &&
      (error.code === 'request_aborted' || error.code === 'network_error'));
  assert.equal(refreshCalls, 0);
});


test('preserves reauthorization state instead of reporting it as a generic HTTP unauthorized error', async () => {
  const sender = new TwitchHelixChatSender(config, {
    async getAccessToken() { throw new TwitchTokenLifecycleError('reauth_required'); },
    async refreshAfterUnauthorized() { throw new Error('must not refresh'); },
  }, async () => {
    throw new Error('network must not be called');
  });

  await assert.rejects(
    sender.sendMessage({ message: 'Requires reauthorization' }),
    (error: unknown) =>
      error instanceof TwitchChatSendError &&
      error.code === 'reauth_required' &&
      error.status === 401,
  );
});


test('preserves reauthorization-required state during the reactive 401 refresh', async () => {
  const sender = new TwitchHelixChatSender(config, {
    async getAccessToken() { return 'expired-access'; },
    async refreshAfterUnauthorized() { throw new TwitchTokenLifecycleError('reauth_required'); },
  }, async () => new Response(null, { status: 401 }));

  await assert.rejects(
    sender.sendMessage({ message: 'Requires reauthorization after Twitch 401' }),
    (error: unknown) =>
      error instanceof TwitchChatSendError &&
      error.code === 'reauth_required' &&
      error.status === 401,
  );
});
