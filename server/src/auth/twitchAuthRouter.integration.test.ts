import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import express from 'express';
import { Redis } from 'ioredis';

import { closeDatabase, db } from '../db/client.js';
import { appUsers, twitchAccounts, webSessions } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { TwitchOAuthClient } from './twitchOAuthClient.js';
import { OAuthStateStore } from './oauthStateStore.js';
import { TwitchAccountRepository } from './twitchAccountRepository.js';
import { BrowserSessionRepository } from './browserSessionRepository.js';
import { createTwitchAuthRouter } from './router.js';

const twitchUserId = 'test-router-' + randomUUID();
const twitchLogin = 'madchatter_router_' + randomUUID().replace(/-/g, '').slice(0, 10);
const accessToken = 'route-access-secret-' + randomUUID();
const refreshToken = 'route-refresh-secret-' + randomUUID();
const dashboardOrigin = 'http://dashboard.local.test';
const tokenEndpoint = 'https://id.twitch.tv/oauth2/token';
const validateEndpoint = 'https://id.twitch.tv/oauth2/validate';
const usersEndpoint = 'https://api.twitch.tv/helix/users';
const revokeEndpoint = 'https://id.twitch.tv/oauth2/revoke';
const cookieConfig = { name: 'madchatter_session', secure: true, ttlDays: 1 };

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function extractCookiePair(value: string): string {
  return value.split(';', 1)[0] ?? '';
}

test('Twitch OAuth routes keep tokens server-side and issue only an HttpOnly browser session', async () => {
  const redisUrl = process.env.REDIS_URL;
  assert.ok(redisUrl, 'REDIS_URL must be provided by the integration environment');

  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  let server: Server | undefined;
  let revokeCalls = 0;
  let revokeStatus = 200;

  const fakeTwitchFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === revokeEndpoint) {
      revokeCalls += 1;
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get('client_id'), 'route-test-client-id');
      assert.equal(body.get('token'), accessToken);
      return new Response(null, { status: revokeStatus });
    }
    if (url === tokenEndpoint) {
      return jsonResponse({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 14_400,
        scope: ['user:read:chat', 'user:write:chat'],
        token_type: 'bearer',
      });
    }
    if (url === validateEndpoint) {
      return jsonResponse({
        client_id: 'route-test-client-id',
        user_id: twitchUserId,
        login: twitchLogin,
        scopes: ['user:read:chat', 'user:write:chat'],
        expires_in: 14_000,
      });
    }
    if (url === usersEndpoint) {
      return jsonResponse({
        data: [{
          id: twitchUserId,
          login: twitchLogin,
          display_name: 'MADchatter Route Test',
          profile_image_url: 'https://cdn.example.test/router-test.png',
        }],
      });
    }
    return new Response(null, { status: 404 });
  };

  const oauthClient = new TwitchOAuthClient({
    clientId: 'route-test-client-id',
    clientSecret: 'route-test-client-secret',
    redirectUri: 'http://127.0.0.1:8080/auth/twitch/callback',
  }, fakeTwitchFetch);
  const accountRepository = new TwitchAccountRepository(db, {
    encryptionKey: Buffer.alloc(32, 0x62),
    keyVersion: 'route-test-v1',
  });
  const sessionRepository = new BrowserSessionRepository(db, { ttlDays: 1 });
  const stateRedisClient: ConstructorParameters<typeof OAuthStateStore>[0] = {
    set: async (key, value, expiryMode, ttlSeconds, condition) => {
      const result = await redis.set(key, value, expiryMode, ttlSeconds, condition);
      return result === 'OK' ? 'OK' : null;
    },
    get: (key) => redis.get(key),
    eval: async (script, numberOfKeys, key, expectedValue) => {
      const result = await redis.eval(script, numberOfKeys, key, expectedValue);
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };
  const stateStore = new OAuthStateStore(stateRedisClient);

  try {
    await redis.ping();
    const app = express();
    app.use(createTwitchAuthRouter({
      oauthClient,
      accountRepository,
      sessionRepository,
      stateStore,
      database: db,
      sessionCookie: cookieConfig,
      oauthStateCookie: { secure: true },
      allowedOrigins: [dashboardOrigin],
      dashboardOrigin,
    }));

    server = createServer(app).listen(0);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = 'http://127.0.0.1:' + address.port;

    const blockedStart = await fetch(baseUrl + '/api/auth/twitch/start', {
      redirect: 'manual',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(blockedStart.status, 403);

    const startResponse = await fetch(baseUrl + '/api/auth/twitch/start', {
      redirect: 'manual',
      headers: { Origin: dashboardOrigin },
    });
    assert.equal(startResponse.status, 302);

    const authorizationUrl = new URL(startResponse.headers.get('location') ?? '');
    assert.equal(authorizationUrl.origin, 'https://id.twitch.tv');
    assert.equal(authorizationUrl.searchParams.get('response_type'), 'code');
    assert.equal(authorizationUrl.searchParams.has('client_secret'), false);
    const state = authorizationUrl.searchParams.get('state');
    assert.ok(state);

    const startCookies = startResponse.headers.getSetCookie();
    const stateCookieHeader = startCookies.find(value =>
      value.startsWith('__Host-madchatter_oauth_binding='));
    assert.ok(stateCookieHeader);
    const stateCookiePair = extractCookiePair(stateCookieHeader);

    const callbackUrl = baseUrl + '/auth/twitch/callback?' +
      new URLSearchParams({ code: 'route-test-authorization-code', state }).toString();
    const callbackResponse = await fetch(callbackUrl, {
      headers: { Cookie: stateCookiePair },
    });
    assert.equal(callbackResponse.status, 200);
    const callbackHtml = await callbackResponse.text();
    assert.match(callbackHtml, /OAUTH_AUTH_SUCCESS/);
    assert.ok(callbackHtml.includes(dashboardOrigin));
    assert.equal(callbackHtml.includes(accessToken), false);
    assert.equal(callbackHtml.includes(refreshToken), false);
    assert.equal(callbackHtml.includes('route-test-authorization-code'), false);

    const callbackCookies = callbackResponse.headers.getSetCookie();
    const sessionCookieHeader = callbackCookies.find(value =>
      value.startsWith('__Host-madchatter_session='));
    assert.ok(sessionCookieHeader);
    assert.match(sessionCookieHeader, /; HttpOnly/);
    assert.match(sessionCookieHeader, /; Secure/);
    assert.match(sessionCookieHeader, /; SameSite=Lax/);
    assert.match(sessionCookieHeader, /; Path=\//);
    const sessionCookiePair = extractCookiePair(sessionCookieHeader);
    const sessionSecret = sessionCookiePair.split('=', 2)[1] ?? '';
    assert.equal(callbackHtml.includes(sessionSecret), false);

    const meResponse = await fetch(baseUrl + '/api/me', {
      headers: { Cookie: sessionCookiePair },
    });
    assert.equal(meResponse.status, 200);
    const meBody = await meResponse.text();
    const me = JSON.parse(meBody) as {
      user: { id: string; login: string };
      botAccount: { twitchUserId: string; login: string; scopes: string[] };
      session: { expiresAt: string };
    };

    assert.equal(me.user.login, twitchLogin);
    assert.equal(me.botAccount.twitchUserId, twitchUserId);
    assert.equal(me.botAccount.login, twitchLogin);
    assert.deepEqual(me.botAccount.scopes, ['user:read:chat', 'user:write:chat']);
    assert.ok(me.session.expiresAt);
    assert.equal(meBody.includes(accessToken), false);
    assert.equal(meBody.includes(refreshToken), false);
    assert.equal(meBody.includes(sessionSecret), false);
    assert.equal(meBody.includes('accessToken'), false);
    assert.equal(meBody.includes('refreshToken'), false);

    const blockedDisconnect = await fetch(baseUrl + '/api/auth/twitch/disconnect', {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example',
        Cookie: sessionCookiePair,
      },
    });
    assert.equal(blockedDisconnect.status, 403);
    assert.equal(revokeCalls, 0);

    // A transient Twitch outage must not clear locally stored credentials.
    revokeStatus = 503;
    const temporaryDisconnectFailure = await fetch(baseUrl + '/api/auth/twitch/disconnect', {
      method: 'POST',
      headers: {
        Origin: dashboardOrigin,
        Cookie: sessionCookiePair,
      },
    });
    assert.equal(temporaryDisconnectFailure.status, 503);
    assert.equal(revokeCalls, 1);

    const stillConnectedMe = await fetch(baseUrl + '/api/me', {
      headers: { Cookie: sessionCookiePair },
    });
    assert.equal(stillConnectedMe.status, 200);
    const stillConnectedBody = await stillConnectedMe.json() as { botAccount: { twitchUserId: string } | null };
    assert.equal(stillConnectedBody.botAccount?.twitchUserId, twitchUserId);

    // A bad client ID (404) is not evidence that the stored access token is
    // invalid; keep local credentials so the operator can fix configuration.
    revokeStatus = 404;
    const invalidClientDisconnect = await fetch(baseUrl + '/api/auth/twitch/disconnect', {
      method: 'POST',
      headers: { Origin: dashboardOrigin, Cookie: sessionCookiePair },
    });
    assert.equal(invalidClientDisconnect.status, 503);
    assert.equal(revokeCalls, 2);

    const stillConnectedAfterClientError = await fetch(baseUrl + '/api/me', {
      headers: { Cookie: sessionCookiePair },
    });
    const stillConnectedAfterClientBody = await stillConnectedAfterClientError.json() as { botAccount: { twitchUserId: string } | null };
    assert.equal(stillConnectedAfterClientBody.botAccount?.twitchUserId, twitchUserId);

    // HTTP 400 is Twitch's documented response for a valid client ID and an
    // already-invalid access token; local disconnect can safely complete.
    revokeStatus = 400;
    const disconnectResponse = await fetch(baseUrl + '/api/auth/twitch/disconnect', {
      method: 'POST',
      headers: {
        Origin: dashboardOrigin,
        Cookie: sessionCookiePair,
      },
    });
    assert.equal(disconnectResponse.status, 200);
    const disconnectBody = await disconnectResponse.text();
    assert.deepEqual(JSON.parse(disconnectBody), { success: true, disconnected: true });
    assert.equal(disconnectBody.includes(accessToken), false);
    assert.equal(disconnectBody.includes(refreshToken), false);
    assert.equal(revokeCalls, 3);

    const repeatedDisconnect = await fetch(baseUrl + '/api/auth/twitch/disconnect', {
      method: 'POST',
      headers: { Origin: dashboardOrigin, Cookie: sessionCookiePair },
    });
    assert.equal(repeatedDisconnect.status, 200);
    assert.deepEqual(await repeatedDisconnect.json(), { success: true, disconnected: false });
    assert.equal(revokeCalls, 3);

    const afterDisconnectMe = await fetch(baseUrl + '/api/me', {
      headers: { Cookie: sessionCookiePair },
    });
    assert.equal(afterDisconnectMe.status, 200);
    const afterDisconnectMeBody = await afterDisconnectMe.json() as { botAccount: unknown };
    assert.equal(afterDisconnectMeBody.botAccount, null);

    const logoutResponse = await fetch(baseUrl + '/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: dashboardOrigin,
        Cookie: sessionCookiePair,
      },
    });
    assert.equal(logoutResponse.status, 200);
    const logoutCookies = logoutResponse.headers.getSetCookie();
    assert.ok(logoutCookies.some(value =>
      value.startsWith('__Host-madchatter_session=') && value.includes('Max-Age=0')));

    const afterLogout = await fetch(baseUrl + '/api/me', {
      headers: { Cookie: sessionCookiePair },
    });
    assert.equal(afterLogout.status, 401);

    const wrongOriginLogout = await fetch(baseUrl + '/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example',
        Cookie: sessionCookiePair,
      },
    });
    assert.equal(wrongOriginLogout.status, 403);
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve());
      });
    }

    const [owner] = await db
      .select({ id: appUsers.id })
      .from(appUsers)
      .where(eq(appUsers.twitchUserId, twitchUserId))
      .limit(1)
      .catch(() => []);
    if (owner) {
      await db.delete(webSessions).where(eq(webSessions.ownerId, owner.id)).catch(() => undefined);
      await db.delete(twitchAccounts).where(eq(twitchAccounts.twitchUserId, twitchUserId)).catch(() => undefined);
      await db.delete(appUsers).where(eq(appUsers.id, owner.id)).catch(() => undefined);
    }

    if (redis.status === 'ready') await redis.quit();
    else redis.disconnect();
    await closeDatabase();
  }
});
