import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TWITCH_EVENTSUB_SUBSCRIPTIONS_ENDPOINT,
  TwitchEventSubApiClient,
  TwitchEventSubApiError,
} from './eventSubApiClient.js';
import type { TwitchFetch } from '../../auth/twitchOAuthClient.js';
import { TwitchTokenLifecycleError } from '../../auth/tokenLifecycleService.js';

const config = { clientId: 'madchatter-client-id', requestTimeoutMs: 2_000 };

function subscriptionResponse(
  status = 202,
  type = 'channel.chat.message',
  version = '1',
): Response {
  return new Response(JSON.stringify({
    data: [{
      id: 'subscription-1',
      status: 'enabled',
      type,
      version,
      cost: 1,
    }],
  }), { status, headers: { 'content-type': 'application/json' } });
}

test('creates channel.chat.message subscription with a user token and the active WebSocket session', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const fetcher: TwitchFetch = async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return subscriptionResponse();
  };
  const tokens = {
    async getAccessToken(userId: string) {
      assert.equal(userId, 'bot-1');
      return 'user-access-token';
    },
    async refreshAfterUnauthorized() {
      throw new Error('must not refresh');
    },
  };
  const client = new TwitchEventSubApiClient(config, tokens, fetcher);

  const subscription = await client.createChatMessageSubscription({
    sessionId: 'eventsub-session-1',
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
  });

  assert.equal(requestUrl, TWITCH_EVENTSUB_SUBSCRIPTIONS_ENDPOINT);
  assert.equal(new Headers(requestInit?.headers).get('authorization'), 'Bearer user-access-token');
  assert.equal(new Headers(requestInit?.headers).get('client-id'), config.clientId);
  assert.equal(requestInit?.method, 'POST');
  const body = JSON.parse(String(requestInit?.body)) as {
    type: string;
    version: string;
    condition: { broadcaster_user_id: string; user_id: string };
    transport: { method: string; session_id: string };
  };
  assert.equal(body.type, 'channel.chat.message');
  assert.equal(body.version, '1');
  assert.deepEqual(body.condition, { broadcaster_user_id: 'broadcaster-1', user_id: 'bot-1' });
  assert.deepEqual(body.transport, { method: 'websocket', session_id: 'eventsub-session-1' });
  assert.deepEqual(subscription, {
    id: 'subscription-1',
    status: 'enabled',
    type: 'channel.chat.message',
    version: '1',
  });
});

test('refreshes only once after HTTP 401 and retries with the rotated token', async () => {
  let requests = 0;
  let refreshCalls = 0;
  const fetcher: TwitchFetch = async (_input, init) => {
    requests += 1;
    const token = new Headers(init?.headers).get('authorization');
    if (requests === 1) {
      assert.equal(token, 'Bearer expired-token');
      return new Response(JSON.stringify({ message: 'expired' }), { status: 401 });
    }
    assert.equal(token, 'Bearer rotated-token');
    return subscriptionResponse();
  };
  const tokens = {
    async getAccessToken() { return 'expired-token'; },
    async refreshAfterUnauthorized(userId: string, rejected: string) {
      refreshCalls += 1;
      assert.equal(userId, 'bot-1');
      assert.equal(rejected, 'expired-token');
      return 'rotated-token';
    },
  };
  const client = new TwitchEventSubApiClient(config, tokens, fetcher);

  await client.createChatMessageSubscription({
    sessionId: 'session',
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
  });

  assert.equal(requests, 2);
  assert.equal(refreshCalls, 1);
});

test('does not expose Twitch response bodies and does not retry forbidden subscriptions', async () => {
  const providerSecret = 'provider-body-that-must-not-leak';
  let requests = 0;
  const fetcher: TwitchFetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ message: providerSecret }), { status: 403 });
  };
  const tokens = {
    async getAccessToken() { return 'access-token'; },
    async refreshAfterUnauthorized() { throw new Error('must not refresh'); },
  };
  const client = new TwitchEventSubApiClient(config, tokens, fetcher);

  await assert.rejects(
    client.createChatMessageSubscription({
      sessionId: 'session',
      broadcasterUserId: 'broadcaster-1',
      botUserId: 'bot-1',
    }),
    (error: unknown) => {
      assert.ok(error instanceof TwitchEventSubApiError);
      assert.equal(error.code, 'forbidden');
      assert.equal(error.message.includes(providerSecret), false);
      return true;
    },
  );
  assert.equal(requests, 1);
});

test('rejects malformed or disabled subscription responses', async () => {
  const tokens = {
    async getAccessToken() { return 'access-token'; },
    async refreshAfterUnauthorized() { return 'rotated-token'; },
  };
  const client = new TwitchEventSubApiClient(config, tokens, async () => new Response(
    JSON.stringify({ data: [{ id: 'subscription-1', type: 'channel.chat.message', version: '1', status: 'authorization_revoked' }] }),
    { status: 202 },
  ));

  await assert.rejects(
    client.createChatMessageSubscription({
      sessionId: 'session',
      broadcasterUserId: 'broadcaster-1',
      botUserId: 'bot-1',
    }),
    (error: unknown) => error instanceof TwitchEventSubApiError && error.code === 'invalid_response',
  );
});


test('preserves reauthorization-required state when creating an EventSub subscription', async () => {
  const tokens = {
    async getAccessToken() { throw new TwitchTokenLifecycleError('reauth_required'); },
    async refreshAfterUnauthorized() { throw new Error('must not refresh'); },
  };
  const client = new TwitchEventSubApiClient(config, tokens, async () => {
    throw new Error('HTTP must not be called without a valid token');
  });

  await assert.rejects(
    client.createChatMessageSubscription({
      sessionId: 'session',
      broadcasterUserId: 'broadcaster-1',
      botUserId: 'bot-1',
    }),
    (error: unknown) =>
      error instanceof TwitchEventSubApiError &&
      error.code === 'reauth_required' &&
      error.status === 401,
  );
});

test('preserves reauthorization-required state when a 401 refresh is rejected', async () => {
  const client = new TwitchEventSubApiClient(config, {
    async getAccessToken() { return 'expired'; },
    async refreshAfterUnauthorized() { throw new TwitchTokenLifecycleError('reauth_required'); },
  }, async () => new Response(null, { status: 401 }));

  await assert.rejects(
    client.createChatMessageSubscription({
      sessionId: 'session',
      broadcasterUserId: 'broadcaster-1',
      botUserId: 'bot-1',
    }),
    (error: unknown) =>
      error instanceof TwitchEventSubApiError &&
      error.code === 'reauth_required' &&
      error.status === 401,
  );
});


test('creates all three stream metadata subscriptions with correct versions and the active WebSocket session', async () => {
  const requests: Array<{ body: Record<string, unknown>; authorization: string | null }> = [];
  const tokens = {
    async getAccessToken(userId: string) {
      assert.equal(userId, 'bot-1');
      return 'user-access-token';
    },
    async refreshAfterUnauthorized() {
      throw new Error('must not refresh');
    },
  };
  const expected = [
    { type: 'stream.online', version: '1' },
    { type: 'stream.offline', version: '1' },
    { type: 'channel.update', version: '2' },
  ];
  const client = new TwitchEventSubApiClient(config, tokens, async (_input, init) => {
    requests.push({
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    const body = JSON.parse(String(init?.body)) as { type: string; version: string };
    return subscriptionResponse(202, body.type, body.version);
  });

  const created = await client.createStreamMetadataSubscriptions({
    sessionId: 'eventsub-session-7-2',
    broadcasterUserId: 'broadcaster-1',
    botUserId: 'bot-1',
  });

  assert.deepEqual(requests.map(item => item.body), expected.map(item => ({
    ...item,
    condition: { broadcaster_user_id: 'broadcaster-1' },
    transport: { method: 'websocket', session_id: 'eventsub-session-7-2' },
  })));
  assert.deepEqual(requests.map(item => item.authorization), [
    'Bearer user-access-token', 'Bearer user-access-token', 'Bearer user-access-token',
  ]);
  assert.deepEqual(created.map(item => ({ type: item.type, version: item.version, status: item.status })), [
    { type: 'stream.online', version: '1', status: 'enabled' },
    { type: 'stream.offline', version: '1', status: 'enabled' },
    { type: 'channel.update', version: '2', status: 'enabled' },
  ]);
});

test('rejects a metadata subscription response with the wrong type or version', async () => {
  const client = new TwitchEventSubApiClient(config, {
    async getAccessToken() { return 'access-token'; },
    async refreshAfterUnauthorized() { return 'rotated-token'; },
  }, async () => subscriptionResponse(202, 'channel.update', '1'));

  await assert.rejects(
    client.createStreamMetadataSubscriptions({
      sessionId: 'session',
      broadcasterUserId: 'broadcaster-1',
      botUserId: 'bot-1',
    }),
    (error: unknown) => error instanceof TwitchEventSubApiError && error.code === 'invalid_response',
  );
});
