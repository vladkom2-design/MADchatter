import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import express from 'express';
import { eq } from 'drizzle-orm';

import { closeDatabase, db, pool } from '../db/client.js';
import {
  appUsers,
  channels,
  channelSessions,
  outboxEvents,
  twitchAccounts,
  webSessions,
} from '../db/schema.js';
import { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import { createDashboardChatRouter } from './dashboardChatRouter.js';

const suffix = 'dashboard-' + randomUUID();
const twitchUserId = 'bot-' + suffix;
const broadcasterId = 'channel-' + suffix;
const login = 'bot_' + randomUUID().replace(/-/g, '').slice(0, 10);
const dashboardOrigin = 'http://dashboard.local.test';
const cookieName = '__Host-madchatter_session';
const sessionRepository = new BrowserSessionRepository(db, { ttlDays: 1 });
const controlToken = 'dashboard-runtime-integration-token-' + 'x'.repeat(24);

function cookiePair(secret: string): string {
  return cookieName + '=' + secret;
}

test('Dashboard SSE replays sanitized chat events and send command uses the authenticated Runtime bridge', async () => {
  let server: Server | undefined;
  let ownerId: string | null = null;
  let accountId: string | null = null;
  let channelId: string | null = null;
  let channelSessionId: string | null = null;
  let previousSessionId: string | null = null;
  let browserSessionId: string | null = null;
  let sessionSecret = '';
  let runtimeCalls = 0;

  try {
    const [owner] = await db.insert(appUsers).values({
      twitchUserId,
      login,
      displayName: 'Dashboard Integration Bot',
      role: 'owner',
      status: 'active',
    }).returning({ id: appUsers.id });
    assert.ok(owner);
    ownerId = owner.id;

    const [account] = await db.insert(twitchAccounts).values({
      ownerId,
      twitchUserId,
      login,
      displayName: 'Dashboard Integration Bot',
      scopes: ['user:read:chat', 'user:write:chat'],
      accessTokenCiphertext: Buffer.from('encrypted-access-placeholder'),
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-placeholder'),
      encryptionKeyVersion: 'integration-v1',
      authStatus: 'active',
    }).returning({ id: twitchAccounts.id });
    assert.ok(account);
    accountId = account.id;

    const [channel] = await db.insert(channels).values({
      broadcasterId,
      login: 'streamer_' + login,
      displayName: 'Dashboard Integration Streamer',
    }).returning({ id: channels.id });
    assert.ok(channel);
    channelId = channel.id;

    const [previousSession] = await db.insert(channelSessions).values({
      channelId,
      twitchAccountId: accountId,
      desiredState: 'stopped',
      runtimeStatus: 'stopped',
      chatStatus: 'disconnected',
      generation: 1,
      leaseOwner: 'dashboard-integration-previous',
      leaseUntil: new Date(Date.now() - 10_000),
      stoppedAt: new Date(Date.now() - 5_000),
      startedAt: new Date(Date.now() - 60_000),
    }).returning({ id: channelSessions.id });
    assert.ok(previousSession);
    previousSessionId = previousSession.id;

    const [session] = await db.insert(channelSessions).values({
      channelId,
      twitchAccountId: accountId,
      desiredState: 'running',
      runtimeStatus: 'running',
      chatStatus: 'connected',
      generation: 2,
      leaseOwner: 'dashboard-integration',
      leaseUntil: new Date(Date.now() + 60_000),
      startedAt: new Date(),
    }).returning({ id: channelSessions.id });
    assert.ok(session);
    channelSessionId = session.id;

    const browserSession = await sessionRepository.create(ownerId, 'MADchatter Dashboard integration test');
    sessionSecret = browserSession.secret;
    browserSessionId = browserSession.id;

    const message = {
      eventSubMessageId: 'event-' + suffix,
      messageId: 'message-' + suffix,
      broadcasterUserId: broadcasterId,
      broadcasterUserLogin: 'streamer',
      broadcasterUserName: 'Streamer',
      chatterUserId: 'viewer-' + suffix,
      chatterUserLogin: 'viewer',
      chatterUserName: 'Viewer',
      text: 'Hello from the durable outbox',
      fragments: [{
        type: 'text', text: 'Hello from the durable outbox',
        emoteId: null, cheermotePrefix: null, cheermoteBits: null, cheermoteTier: null,
        mentionUserId: null, mentionUserLogin: null, mentionUserName: null,
      }],
      color: '#AABBCC',
      badges: [{ setId: 'moderator', id: '1', info: '' }],
      messageType: 'text',
      timestamp: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      reply: null,
      isMe: false,
    };
    const previousMessage = {
      ...message,
      eventSubMessageId: 'previous-event-' + suffix,
      messageId: 'previous-message-' + suffix,
      text: 'Recovered message from the previous Runtime generation',
      timestamp: new Date(Date.now() - 20_000).toISOString(),
      receivedAt: new Date(Date.now() - 19_000).toISOString(),
    };
    await db.insert(outboxEvents).values({
      aggregateType: 'channel_session',
      aggregateId: previousSessionId,
      eventType: 'twitch.chat.message.received',
      createdAt: new Date(Date.now() - 2_000),
      payload: {
        sessionId: previousSessionId,
        generation: 1,
        eventSubMessageId: previousMessage.eventSubMessageId,
        chatMessageId: previousMessage.messageId,
        message: previousMessage,
      },
    });
    await db.insert(outboxEvents).values({
      aggregateType: 'channel_session',
      aggregateId: channelSessionId,
      eventType: 'twitch.chat.message.received',
      createdAt: new Date(Date.now() - 1_000),
      payload: {
        sessionId: channelSessionId,
        generation: 2,
        eventSubMessageId: message.eventSubMessageId,
        chatMessageId: message.messageId,
        message,
        accessToken: 'must-never-reach-dashboard',
        refreshToken: 'must-never-reach-dashboard',
      },
    });

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(createDashboardChatRouter({
      pool: pool,
      sessionRepository,
      sessionCookie: { name: 'madchatter_session', secure: true, ttlDays: 1 },
      dashboardOrigin,
      runtimeInternalUrl: 'http://runtime:8081',
      runtimeControlToken: controlToken,
      fetchImplementation: async (input, init) => {
        runtimeCalls += 1;
        assert.equal(String(input), 'http://runtime:8081/internal/chat/send');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + controlToken);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.ok(body.message === 'A Dashboard send' || body.message === 'A queued Dashboard send');
        if (body.message === 'A Dashboard send') {
          assert.equal(body.replyParentMessageId, 'parent-123');
        }
        assert.match(String(body.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        if (body.message === 'A queued Dashboard send') {
          return new Response(JSON.stringify({ status: 'queued', sendId: '11111111-1111-4111-8111-111111111111' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ status: 'sent', messageId: 'helix-message-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    }));

    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const cookie = cookiePair(sessionSecret);

    const blocked = await fetch(baseUrl + '/api/chat/events', {
      headers: { Origin: 'https://attacker.example', Cookie: cookie },
    });
    assert.equal(blocked.status, 403);

    const controller = new AbortController();
    const eventResponse = await fetch(baseUrl + '/api/chat/events', {
      headers: { Origin: dashboardOrigin, Cookie: cookie },
      signal: controller.signal,
    });
    assert.equal(eventResponse.status, 200);
    assert.match(eventResponse.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.ok(eventResponse.body);
    const reader = eventResponse.body.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const readUntilMessages = async (count: number) => {
      while ((received.match(/event: chat\.message/g) ?? []).length < count) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      return received;
    };
    const streamed = await Promise.race([
      readUntilMessages(2),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('SSE replay did not deliver both generations')), 5_000)),
    ]);
    assert.match(streamed, /event: session.status/);
    assert.equal((streamed.match(/event: chat\.message/g) ?? []).length, 2);
    assert.match(streamed, /Hello from the durable outbox/);
    assert.match(streamed, /Recovered message from the previous Runtime generation/);
    assert.equal(streamed.includes('must-never-reach-dashboard'), false);
    const cursorIds = [...streamed.matchAll(/^id: (.+)$/gm)].map((match) => match[1] ?? '');
    assert.equal(cursorIds.length, 2);
    assert.ok(cursorIds[0]?.startsWith(ownerId + '|'));
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const resumeController = new AbortController();
    const resumedResponse = await fetch(baseUrl + '/api/chat/events', {
      headers: {
        Origin: dashboardOrigin,
        Cookie: cookie,
        'Last-Event-ID': cursorIds[0] ?? '',
      },
      signal: resumeController.signal,
    });
    assert.equal(resumedResponse.status, 200);
    assert.ok(resumedResponse.body);
    const resumedReader = resumedResponse.body.getReader();
    const resumedDecoder = new TextDecoder();
    let resumedText = '';
    const resumedTask = (async () => {
      while (!resumedText.includes('event: chat.message')) {
        const chunk = await resumedReader.read();
        if (chunk.done) break;
        resumedText += resumedDecoder.decode(chunk.value, { stream: true });
      }
      return resumedText;
    })();
    const resumed = await Promise.race([
      resumedTask,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('SSE cursor replay did not deliver the next event')), 5_000)),
    ]);
    assert.match(resumed, /Hello from the durable outbox/);
    assert.equal(resumed.includes('Recovered message from the previous Runtime generation'), false);
    resumeController.abort();
    await resumedReader.cancel().catch(() => undefined);

    const sendResponse = await fetch(baseUrl + '/api/chat/messages', {
      method: 'POST',
      headers: {
        Origin: dashboardOrigin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'A Dashboard send', replyParentMessageId: 'parent-123' }),
    });
    assert.equal(sendResponse.status, 200);
    assert.deepEqual(await sendResponse.json(), { status: 'sent', messageId: 'helix-message-123' });
    assert.equal(runtimeCalls, 1);

    const queuedResponse = await fetch(baseUrl + '/api/chat/messages', {
      method: 'POST',
      headers: {
        Origin: dashboardOrigin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'A queued Dashboard send' }),
    });
    assert.equal(queuedResponse.status, 202);
    assert.deepEqual(await queuedResponse.json(), {
      status: 'queued',
      sendId: '11111111-1111-4111-8111-111111111111',
    });
    assert.equal(runtimeCalls, 2);

    const unauthenticated = await fetch(baseUrl + '/api/chat/messages', {
      method: 'POST',
      headers: { Origin: dashboardOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'must not send' }),
    });
    assert.equal(unauthenticated.status, 401);

    const csrfBlocked = await fetch(baseUrl + '/api/chat/messages', {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example',
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'must not send' }),
    });
    assert.equal(csrfBlocked.status, 403);
    assert.equal(runtimeCalls, 2);
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => error ? reject(error) : resolve()));
    }
    if (channelSessionId) await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, channelSessionId)).catch(() => undefined);
    if (previousSessionId) await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, previousSessionId)).catch(() => undefined);
    if (channelSessionId) await db.delete(channelSessions).where(eq(channelSessions.id, channelSessionId)).catch(() => undefined);
    if (previousSessionId) await db.delete(channelSessions).where(eq(channelSessions.id, previousSessionId)).catch(() => undefined);
    if (channelId) await db.delete(channels).where(eq(channels.id, channelId)).catch(() => undefined);
    if (browserSessionId) await db.delete(webSessions).where(eq(webSessions.id, browserSessionId)).catch(() => undefined);
    if (accountId) await db.delete(twitchAccounts).where(eq(twitchAccounts.id, accountId)).catch(() => undefined);
    if (ownerId) await db.delete(appUsers).where(eq(appUsers.id, ownerId)).catch(() => undefined);
    await closeDatabase();
  }
});
