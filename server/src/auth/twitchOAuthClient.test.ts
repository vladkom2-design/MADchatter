import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_TWITCH_SCOPES,
  TWITCH_AUTHORIZATION_ENDPOINT,
  TWITCH_HELIX_USERS_ENDPOINT,
  TWITCH_REVOKE_ENDPOINT,
  TWITCH_TOKEN_ENDPOINT,
  TWITCH_VALIDATE_ENDPOINT,
  TwitchOAuthClient,
  TwitchOAuthError,
  type TwitchFetch,
} from './twitchOAuthClient.js';

const config = {
  clientId: 'madchatter-client-id',
  clientSecret: 'server-only-client-secret',
  redirectUri: 'https://app.example.test/auth/twitch/callback',
};

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFetch(response: Response, capture?: (url: string, init?: RequestInit) => void): TwitchFetch {
  return async (input, init) => {
    capture?.(String(input), init);
    return response;
  };
}

function tokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    access_token: 'access-token-secret-value',
    refresh_token: 'refresh-token-secret-value',
    expires_in: 14_400,
    scope: [...DEFAULT_TWITCH_SCOPES],
    token_type: 'bearer',
    ...overrides,
  };
}

test('buildAuthorizationUrl uses confidential Authorization Code Grant and configured scopes', () => {
  const client = new TwitchOAuthClient(config);
  const url = new URL(client.buildAuthorizationUrl('random-one-time-state'));

  assert.equal(url.origin + url.pathname, TWITCH_AUTHORIZATION_ENDPOINT);
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('redirect_uri'), config.redirectUri);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'user:read:chat user:write:chat');
  assert.equal(url.searchParams.get('state'), 'random-one-time-state');
  assert.equal(url.searchParams.get('force_verify'), 'true');
  assert.equal(url.searchParams.has('client_secret'), false);
});

test('authorization URL builder rejects empty and oversized state', () => {
  const client = new TwitchOAuthClient(config);
  assert.throws(() => client.buildAuthorizationUrl(' '), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'invalid_argument');
  assert.throws(() => client.buildAuthorizationUrl('s'.repeat(513)), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'invalid_argument');
});

test('constructor rejects insecure non-loopback redirect URIs and invalid configuration', () => {
  assert.throws(() => new TwitchOAuthClient({ ...config, redirectUri: 'http://example.test/callback' }),
    (error: unknown) => error instanceof TwitchOAuthError && error.code === 'invalid_configuration');
  assert.throws(() => new TwitchOAuthClient({ ...config, redirectUri: 'https://example.test/callback#fragment' }),
    (error: unknown) => error instanceof TwitchOAuthError && error.code === 'invalid_configuration');
  assert.throws(() => new TwitchOAuthClient({ ...config, clientSecret: ' ' }),
    (error: unknown) => error instanceof TwitchOAuthError && error.code === 'invalid_configuration');
});

test('authorization code exchange is URL-encoded and keeps client secret server-side', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(jsonResponse(tokenResponse()), (url, init) => {
      capturedUrl = url;
      capturedInit = init;
    }),
  );

  const tokens = await client.exchangeAuthorizationCode('code with +/ symbols');

  assert.equal(capturedUrl, TWITCH_TOKEN_ENDPOINT);
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(capturedInit?.headers && new Headers(capturedInit.headers).get('content-type'), 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(String(capturedInit?.body));
  assert.equal(body.get('client_id'), config.clientId);
  assert.equal(body.get('client_secret'), config.clientSecret);
  assert.equal(body.get('code'), 'code with +/ symbols');
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('redirect_uri'), config.redirectUri);
  assert.equal(tokens.accessToken, 'access-token-secret-value');
  assert.equal(tokens.refreshToken, 'refresh-token-secret-value');
  assert.equal(tokens.expiresIn, 14_400);
});

test('refresh request uses the old refresh token and returns the replacement token', async () => {
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(jsonResponse(tokenResponse({
      access_token: 'rotated-access-token',
      refresh_token: 'rotated-refresh-token',
    })), (_url, init) => { capturedInit = init; }),
  );

  const tokens = await client.refreshAccessToken('previous-refresh-token');
  const body = new URLSearchParams(String(capturedInit?.body));

  assert.equal(capturedInit?.method, 'POST');
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'previous-refresh-token');
  assert.equal(tokens.accessToken, 'rotated-access-token');
  assert.equal(tokens.refreshToken, 'rotated-refresh-token');
});

test('validate checks Client ID, user token identity and required scopes', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(jsonResponse({
      client_id: config.clientId,
      user_id: '123456789',
      login: 'madchatter_bot',
      scopes: [...DEFAULT_TWITCH_SCOPES],
      expires_in: 14_000,
    }), (url, init) => {
      capturedUrl = url;
      capturedInit = init;
    }),
  );

  const result = await client.validateAccessToken('access-token-secret-value');
  assert.equal(capturedUrl, TWITCH_VALIDATE_ENDPOINT);
  assert.equal(capturedInit?.method, 'GET');
  assert.equal(new Headers(capturedInit?.headers).get('authorization'), 'OAuth access-token-secret-value');
  assert.equal(result.userId, '123456789');
  assert.equal(result.login, 'madchatter_bot');
  assert.deepEqual(result.scopes, [...DEFAULT_TWITCH_SCOPES]);
});

test('validate rejects a token issued for a different Twitch app', async () => {
  const client = new TwitchOAuthClient(config, createFetch(jsonResponse({
    client_id: 'another-client-id',
    user_id: '123456789',
    login: 'madchatter_bot',
    scopes: [...DEFAULT_TWITCH_SCOPES],
    expires_in: 14_000,
  })));

  await assert.rejects(client.validateAccessToken('token'), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'client_id_mismatch');
});

test('validate rejects app access tokens without a Twitch user identity', async () => {
  const client = new TwitchOAuthClient(config, createFetch(jsonResponse({
    client_id: config.clientId,
    user_id: null,
    login: null,
    scopes: [],
    expires_in: 14_000,
  })));

  await assert.rejects(client.validateAccessToken('app-token'), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'not_a_user_token');
});

test('validate rejects tokens that lack required chat scopes', async () => {
  const client = new TwitchOAuthClient(config, createFetch(jsonResponse({
    client_id: config.clientId,
    user_id: '123456789',
    login: 'madchatter_bot',
    scopes: ['user:read:chat'],
    expires_in: 14_000,
  })));

  await assert.rejects(client.validateAccessToken('token'), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'missing_required_scopes');
});

test('Helix user lookup sends Client-Id and Bearer headers and returns profile metadata', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(jsonResponse({
      data: [{
        id: '123456789',
        login: 'madchatter_bot',
        display_name: 'MADchatter Bot',
        profile_image_url: 'https://cdn.example.test/avatar.png',
      }],
    }), (url, init) => {
      capturedUrl = url;
      capturedInit = init;
    }),
  );

  const user = await client.getCurrentUser('access-token-secret-value');
  assert.equal(capturedUrl, TWITCH_HELIX_USERS_ENDPOINT);
  assert.equal(new Headers(capturedInit?.headers).get('authorization'), 'Bearer access-token-secret-value');
  assert.equal(new Headers(capturedInit?.headers).get('client-id'), config.clientId);
  assert.deepEqual(user, {
    id: '123456789',
    login: 'madchatter_bot',
    displayName: 'MADchatter Bot',
    profileImageUrl: 'https://cdn.example.test/avatar.png',
  });
});

test('revoke sends only the access token required by Twitch', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(new Response(null, { status: 200 }), (url, init) => {
      capturedUrl = url;
      capturedInit = init;
    }),
  );

  await client.revokeAccessToken('access-token-secret-value');
  const body = new URLSearchParams(String(capturedInit?.body));
  assert.equal(capturedUrl, TWITCH_REVOKE_ENDPOINT);
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(body.get('client_id'), config.clientId);
  assert.equal(body.get('token'), 'access-token-secret-value');
  assert.equal(body.has('refresh_token'), false);
});

test('token parser rejects malformed responses and missing refresh token', async () => {
  const client = new TwitchOAuthClient(config, createFetch(jsonResponse(tokenResponse({
    refresh_token: undefined,
  }))));

  await assert.rejects(client.exchangeAuthorizationCode('code'), (error: unknown) =>
    error instanceof TwitchOAuthError && error.code === 'invalid_response');
});

test('refresh distinguishes an invalid/expired refresh token without exposing provider body', async () => {
  const providerSecret = 'provider-response-must-not-leak';
  const client = new TwitchOAuthClient(config, createFetch(
    new Response(JSON.stringify({ message: providerSecret }), { status: 400 }),
  ));

  await assert.rejects(client.refreshAccessToken('refresh-secret'), (error: unknown) => {
    assert.ok(error instanceof TwitchOAuthError);
    assert.equal(error.code, 'invalid_refresh_token');
    assert.equal(error.status, 400);
    assert.equal(error.message.includes(providerSecret), false);
    return true;
  });
});

test('upstream errors and network errors are sanitized', async () => {
  const secretBody = 'never-copy-provider-body-into-errors';
  const upstreamClient = new TwitchOAuthClient(config, createFetch(
    new Response(secretBody, { status: 503 }),
  ));
  await assert.rejects(upstreamClient.exchangeAuthorizationCode('code'), (error: unknown) => {
    assert.ok(error instanceof TwitchOAuthError);
    assert.equal(error.code, 'upstream_unavailable');
    assert.equal(error.message.includes(secretBody), false);
    return true;
  });

  const networkClient = new TwitchOAuthClient(config, async () => {
    throw new Error('network exception containing a secret token');
  });
  await assert.rejects(networkClient.exchangeAuthorizationCode('code'), (error: unknown) => {
    assert.ok(error instanceof TwitchOAuthError);
    assert.equal(error.code, 'network_error');
    assert.equal(error.message.includes('secret token'), false);
    return true;
  });
});

test('validate classifies HTTP 401 as an invalid access token for reactive refresh', async () => {
  const client = new TwitchOAuthClient(config, createFetch(
    new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 }),
  ));

  await assert.rejects(client.validateAccessToken('expired-access-token'), (error: unknown) =>
    error instanceof TwitchOAuthError &&
      error.code === 'invalid_access_token' &&
      error.status === 401);
});


test('Helix broadcaster lookup is constrained to the configured Twitch user id', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const client = new TwitchOAuthClient(
    config,
    createFetch(jsonResponse({
      data: [{
        id: 'broadcaster-123',
        login: 'streamer',
        display_name: 'Streamer',
        profile_image_url: 'https://cdn.example.test/streamer.png',
      }],
    }), (url, init) => {
      capturedUrl = url;
      capturedInit = init;
    }),
  );

  const user = await client.getUserById('access-token-secret-value', 'broadcaster-123');
  assert.equal(new URL(capturedUrl).searchParams.get('id'), 'broadcaster-123');
  assert.equal(new Headers(capturedInit?.headers).get('authorization'), 'Bearer access-token-secret-value');
  assert.deepEqual(user, {
    id: 'broadcaster-123',
    login: 'streamer',
    displayName: 'Streamer',
    profileImageUrl: 'https://cdn.example.test/streamer.png',
  });
});
