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
  channelDecisions,
  channelSettings,
  channels,
  channelSessions,
  outboxEvents,
  responseSendIntents,
  twitchAccounts,
  webSessions,
} from '../db/schema.js';
import { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import { createDashboardApplicationRouter } from './dashboardApplicationRouter.js';

const suffix = randomUUID().replaceAll('-', '');
const origin = 'http://dashboard.application.test';
const cookieName = '__Host-madchatter_session';
const sessionRepository = new BrowserSessionRepository(db, { ttlDays: 1 });

function cookiePair(secret: string): string {
  return cookieName + '=' + secret;
}

test('Dashboard application API is owner-scoped, persists allowlisted settings and exposes sanitized read models', async () => {
  let server: Server | undefined;
  const ownerId = randomUUID();
  const otherOwnerId = randomUUID();
  const accountId = randomUUID();
  const channelId = randomUUID();
  const sessionId = randomUUID();
  const eventId = randomUUID();
  const malformedEventId = randomUUID();
  const shadowEventId = randomUUID();
  let malformedDecisionId: string | null = null;
  let browserSessionId: string | null = null;
  let otherBrowserSessionId: string | null = null;
  let secret = '';
  let otherSecret = '';

  try {
    await db.insert(appUsers).values({
      id: ownerId,
      twitchUserId: 'owner-' + suffix,
      login: 'owner_' + suffix.slice(0, 10),
      displayName: 'Application Owner',
      role: 'owner',
      status: 'active',
    });
    await db.insert(appUsers).values({
      id: otherOwnerId,
      twitchUserId: 'other-owner-' + suffix,
      login: 'other_' + suffix.slice(0, 10),
      displayName: 'Other Application Owner',
      role: 'owner',
      status: 'active',
    });
    await db.insert(twitchAccounts).values({
      id: accountId,
      ownerId,
      twitchUserId: 'bot-' + suffix,
      login: 'madchatter_' + suffix.slice(0, 8),
      displayName: 'MADchatter',
      scopes: ['user:read:chat', 'user:write:chat'],
      accessTokenCiphertext: Buffer.from('encrypted-access-placeholder'),
      refreshTokenCiphertext: Buffer.from('encrypted-refresh-placeholder'),
      encryptionKeyVersion: 'integration-v1',
      authStatus: 'active',
    });
    await db.insert(channels).values({
      id: channelId,
      broadcasterId: 'broadcaster-' + suffix,
      login: 'streamer_' + suffix.slice(0, 10),
      displayName: 'Application Channel',
    });
    await db.insert(channelSessions).values({
      id: sessionId,
      channelId,
      twitchAccountId: accountId,
      desiredState: 'running',
      runtimeStatus: 'running',
      chatStatus: 'connected',
      generation: 7,
      leaseOwner: 'application-integration',
      leaseUntil: new Date(Date.now() + 60_000),
      startedAt: new Date(),
    });
    await db.insert(outboxEvents).values({
      id: eventId,
      aggregateType: 'channel_session',
      aggregateId: sessionId,
      eventType: 'twitch.chat.message.received',
      payload: { sessionId, generation: 7, message: { messageId: 'integration-message' } },
    });
    await db.insert(channelSettings).values({
      channelId,
      language: 'ru',
      personaConfig: {
        botIdentityMode: 'admit',
        botIdentityStory: 'A regular viewer.',
        apiKey: 'must-never-be-returned',
        internalDebugPayload: { secret: 'must-never-be-returned' },
      },
      participationConfig: { manualMode: 'auto', globalStop: false, awarenessEnabled: true },
      aiConfig: { enabled: false, provider: 'disabled', apiKey: 'must-never-be-returned' },
    });
    const [decision] = await db.insert(channelDecisions).values({
      outboxEventId: eventId,
      channelSessionId: sessionId,
      sessionGeneration: 7,
      status: 'suppressed',
      action: 'deliberate_silence',
      confidence: '0.910',
      reasonCode: 'deliberate_silence',
      decisionPayload: {
        prompt: 'must-never-be-returned',
        candidateText: 'private shadow draft must never be returned',
        provider: { name: 'openai', model: 'gpt-test' },
        usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 },
        wouldSend: true,
      },
    }).returning({ id: channelDecisions.id });
    assert.ok(decision);
    await db.insert(responseSendIntents).values({
      decisionId: decision.id,
      outboxEventId: eventId,
      channelSessionId: sessionId,
      sessionGeneration: 7,
      message: 'generated private response must never be returned',
      contentHash: 'a'.repeat(64),
      status: 'sent',
      attemptCount: 1,
      twitchMessageId: 'helix-message-' + suffix,
      sentAt: new Date(),
    });

    const browserSession = await sessionRepository.create(ownerId, 'application integration');
    browserSessionId = browserSession.id;
    secret = browserSession.secret;
    const otherBrowserSession = await sessionRepository.create(otherOwnerId, 'other owner integration');
    otherBrowserSessionId = otherBrowserSession.id;
    otherSecret = otherBrowserSession.secret;

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(createDashboardApplicationRouter({
      pool,
      sessionRepository,
      sessionCookie: { name: cookieName, secure: true, ttlDays: 1 },
      dashboardOrigin: origin,
      applicationEnabled: true,
      decisionRuntimeEnabled: true,
      mediaEnabled: true,
      allowTextOnlyDegradedMode: true,
    }));
    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const cookie = cookiePair(secret);

    const blockedOrigin = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: 'https://attacker.example', Cookie: cookie },
    });
    assert.equal(blockedOrigin.status, 403);

    const unauthenticated = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: origin },
    });
    assert.equal(unauthenticated.status, 401);

    const otherOwnerStateResponse = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: origin, Cookie: cookiePair(otherSecret) },
    });
    assert.equal(otherOwnerStateResponse.status, 200);
    const otherOwnerState = await otherOwnerStateResponse.json() as Record<string, any>;
    assert.equal(otherOwnerState.available, false);
    assert.equal(otherOwnerState.usageSummary.evaluations, 0);
    assert.equal(otherOwnerState.usageSummary.inputTokens, null);
    assert.deepEqual(otherOwnerState.decisions, []);
    assert.deepEqual(otherOwnerState.sendIntents, []);

    const otherOwnerUpdate = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookiePair(otherSecret), 'Content-Type': 'application/json' },
      body: JSON.stringify({ participation: { globalStop: true } }),
    });
    assert.equal(otherOwnerUpdate.status, 409);

    const initial = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: origin, Cookie: cookie },
    });
    assert.equal(initial.status, 200);
    const initialState = await initial.json() as Record<string, any>;
    assert.deepEqual(initialState.deployment, {
      globalAiEnabled: true,
      applicationMode: 'shadow',
      decisionRuntimeEnabled: true,
      mediaEnabled: true,
      visionEnabled: false,
      allowTextOnlyDegradedMode: true,
    });
    assert.equal(initialState.session.available, true);
    assert.equal(initialState.session.generation, 7);
    assert.equal(initialState.automation.enabled, false);
    assert.equal(initialState.automation.reason, 'channel_ai_disabled');
    assert.equal(initialState.settings.aiEnabled, false);
    assert.equal(initialState.decisions[0].reasonCode, 'deliberate_silence');
    assert.equal(initialState.decisions[0].providerName, 'openai');
    assert.equal(initialState.decisions[0].model, 'gpt-test');
    assert.deepEqual(initialState.decisions[0].usage, { inputTokens: 123, outputTokens: 45, totalTokens: 168 });
    assert.equal(initialState.decisions[0].wouldSend, true);
    assert.equal(initialState.usageSummary.evaluations, 1);
    assert.equal(initialState.usageSummary.inputTokens, 123);
    assert.equal(initialState.usageSummary.outputTokens, 45);
    assert.equal(initialState.usageSummary.totalTokens, 168);
    assert.equal(initialState.usageSummary.sent, 1);
    assert.equal(initialState.sendIntents[0].status, 'sent');
    const serialized = JSON.stringify(initialState);
    assert.equal(serialized.includes('generated private response'), false);
    assert.equal(serialized.includes('must-never-be-returned'), false);
    assert.equal(serialized.includes('decisionPayload'), false);
    assert.equal(serialized.includes('private shadow draft'), false);

    await db.insert(outboxEvents).values({
      id: shadowEventId,
      aggregateType: 'channel_session',
      aggregateId: sessionId,
      eventType: 'twitch.chat.message.received',
      payload: { sessionId, generation: 7, message: { messageId: 'shadow-usage-message' } },
    });
    await db.insert(channelDecisions).values({
      outboxEventId: shadowEventId,
      channelSessionId: sessionId,
      sessionGeneration: 7,
      status: 'suppressed',
      action: 'short_reaction',
      confidence: '0.900',
      reasonCode: 'shadow_mode',
      decisionPayload: {
        provider: { name: 'openai', model: 'gpt-test' },
        usage: null,
        wouldSend: true,
        contentHash: 'b'.repeat(64),
      },
    });

    // One invalid usage record must not poison valid token aggregates.
    await db.insert(outboxEvents).values({
      id: malformedEventId,
      aggregateType: 'channel_session',
      aggregateId: sessionId,
      eventType: 'twitch.chat.message.received',
      payload: { sessionId, generation: 7, message: { messageId: 'malformed-usage-message' } },
    });
    const [malformedDecision] = await db.insert(channelDecisions).values({
      outboxEventId: malformedEventId,
      channelSessionId: sessionId,
      sessionGeneration: 7,
      status: 'indeterminate',
      action: 'deliberate_silence',
      confidence: '0.500',
      reasonCode: 'usage_fixture',
      decisionPayload: {
        provider: { name: 'openai', model: 'gpt-test' },
        usage: { inputTokens: 12.5, outputTokens: 'unknown', totalTokens: -1 },
        wouldSend: false,
      },
    }).returning({ id: channelDecisions.id });
    assert.ok(malformedDecision);
    malformedDecisionId = malformedDecision.id;

    const mixedUsageResponse = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: origin, Cookie: cookie },
    });
    assert.equal(mixedUsageResponse.status, 200);
    const mixedUsageState = await mixedUsageResponse.json() as Record<string, any>;
    assert.equal(mixedUsageState.usageSummary.evaluations, 3);
    assert.equal(mixedUsageState.usageSummary.shadowWouldSend, 1);
    assert.equal(mixedUsageState.usageSummary.suppressed, 1,
      'indeterminate and shadow records are not counted as policy suppressions');
    assert.equal(mixedUsageState.usageSummary.inputTokens, 123,
      'malformed input usage is ignored while a valid sample remains');
    assert.equal(mixedUsageState.usageSummary.outputTokens, 45);
    assert.equal(mixedUsageState.usageSummary.totalTokens, 168);
    const malformedProjection = mixedUsageState.decisions.find(
      (row: Record<string, unknown>) => row.id === malformedDecisionId,
    );
    assert.deepEqual(malformedProjection.usage, {
      inputTokens: null, outputTokens: null, totalTokens: null,
    });

    // If no valid sample remains, totals are unknown (null), never fabricated zeroes.
    await pool.query(
      'UPDATE channel_decisions SET decision_payload = $2::jsonb WHERE id = $1',
      [decision.id, JSON.stringify({
        provider: { name: 'openai', model: 'gpt-test' },
        usage: null,
        wouldSend: true,
      })],
    );
    const nullUsageResponse = await fetch(baseUrl + '/api/application/state', {
      headers: { Origin: origin, Cookie: cookie },
    });
    assert.equal(nullUsageResponse.status, 200);
    const nullUsageState = await nullUsageResponse.json() as Record<string, any>;
    assert.equal(nullUsageState.usageSummary.inputTokens, null);
    assert.equal(nullUsageState.usageSummary.outputTokens, null);
    assert.equal(nullUsageState.usageSummary.totalTokens, null);
    const nullUsageProjection = nullUsageState.decisions.find(
      (row: Record<string, unknown>) => row.id === decision.id,
    );
    assert.equal(nullUsageProjection.usage, null);

    const quietUntil = new Date(Date.now() + 15 * 60_000).toISOString();
    const saved = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        persona: { identityMode: 'custom', identityStory: 'Server-side persona', humorLevel: 68 },
        participation: {
          profile: 'stream_companion',
          manualMode: 'direct_only', globalStop: false, awarenessEnabled: false, quietUntil,
        },
        ai: { enabled: true },
      }),
    });
    assert.equal(saved.status, 200);
    const savedState = await saved.json() as Record<string, any>;
    assert.equal(savedState.settings.persona.botIdentityMode, 'custom');
    assert.equal(savedState.settings.persona.botIdentityStory, 'Server-side persona');
    assert.equal(savedState.settings.persona.humorLevel, 68);
    assert.equal(savedState.settings.participation.profile, 'stream_companion');
    assert.equal(savedState.settings.participation.manualMode, 'direct_only');
    assert.equal(savedState.settings.participation.globalStop, false);
    assert.equal(savedState.settings.participation.awarenessEnabled, false);
    assert.equal(savedState.settings.participation.quietUntil, quietUntil);
    assert.equal(savedState.settings.aiEnabled, true);
    assert.equal(savedState.automation.enabled, true);

    const stopped = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ participation: { globalStop: true } }),
    });
    assert.equal(stopped.status, 200);
    const stoppedState = await stopped.json() as Record<string, any>;
    assert.equal(stoppedState.automation.enabled, false);
    assert.equal(stoppedState.automation.reason, 'global_stop');

    const invalid = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ aiConfig: { enabled: true, apiKey: 'nope' } }),
    });
    assert.equal(invalid.status, 400);

    const invalidQuietWindow = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        participation: { quietUntil: new Date(Date.now() + 25 * 60 * 60_000).toISOString() },
      }),
    });
    assert.equal(invalidQuietWindow.status, 400);

    const csrfBlocked = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: 'https://attacker.example', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ participation: { globalStop: false } }),
    });
    assert.equal(csrfBlocked.status, 403);

    const persisted = await pool.query<{
      global_stop: boolean;
      profile: string;
      manual_mode: string;
      awareness_enabled: boolean;
      quiet_until: string | null;
      identity_story: string;
    }>(
      `SELECT participation_config->>'globalStop' = 'true' AS global_stop,
              participation_config->>'profile' AS profile,
              participation_config->>'manualMode' AS manual_mode,
              participation_config->>'awarenessEnabled' = 'false' AS awareness_enabled,
              participation_config->>'quietUntil' AS quiet_until,
              persona_config->>'botIdentityStory' AS identity_story
         FROM channel_settings WHERE channel_id = $1`,
      [channelId],
    );
    assert.equal(persisted.rows[0]?.global_stop, true);
    assert.equal(persisted.rows[0]?.profile, 'stream_companion');
    assert.equal(persisted.rows[0]?.manual_mode, 'direct_only');
    assert.equal(persisted.rows[0]?.awareness_enabled, true);
    assert.equal(persisted.rows[0]?.quiet_until, quietUntil);
    assert.equal(persisted.rows[0]?.identity_story, 'Server-side persona');

    const resumed = await fetch(baseUrl + '/api/application/settings', {
      method: 'PUT',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ participation: { quietUntil: null } }),
    });
    assert.equal(resumed.status, 200);
    const resumedState = await resumed.json() as Record<string, any>;
    assert.equal(resumedState.settings.participation.quietUntil, null);
  } finally {
    if (server) await new Promise<void>((resolve, reject) =>
      server!.close((error) => error ? reject(error) : resolve()));
    await db.delete(responseSendIntents).where(eq(responseSendIntents.channelSessionId, sessionId)).catch(() => undefined);
    await db.delete(channelDecisions).where(eq(channelDecisions.channelSessionId, sessionId)).catch(() => undefined);
    await db.delete(channelSettings).where(eq(channelSettings.channelId, channelId)).catch(() => undefined);
    await db.delete(channelSessions).where(eq(channelSessions.id, sessionId)).catch(() => undefined);
    await db.delete(outboxEvents).where(eq(outboxEvents.id, shadowEventId)).catch(() => undefined);
    await db.delete(outboxEvents).where(eq(outboxEvents.id, malformedEventId)).catch(() => undefined);
    await db.delete(outboxEvents).where(eq(outboxEvents.id, eventId)).catch(() => undefined);
    await db.delete(channels).where(eq(channels.id, channelId)).catch(() => undefined);
    if (browserSessionId) await db.delete(webSessions).where(eq(webSessions.id, browserSessionId)).catch(() => undefined);
    if (otherBrowserSessionId) await db.delete(webSessions).where(eq(webSessions.id, otherBrowserSessionId)).catch(() => undefined);
    await db.delete(twitchAccounts).where(eq(twitchAccounts.id, accountId)).catch(() => undefined);
    await db.delete(appUsers).where(eq(appUsers.id, otherOwnerId)).catch(() => undefined);
    await db.delete(appUsers).where(eq(appUsers.id, ownerId)).catch(() => undefined);
    await closeDatabase();
  }
});
