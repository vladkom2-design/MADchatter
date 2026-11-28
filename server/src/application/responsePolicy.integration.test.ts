import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import {
  ResponseDecisionRepository,
} from './responsePolicy.js';
import type { ChannelContext } from './channelContextAssembler.js';
import type { ChannelDecisionPipelineResult } from './channelDecisionPipeline.js';
import {
  PostgresResponseIntentDispatcher,
} from '../chat/runtime/responseIntentDispatcher.js';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { TwitchChatSendQueue } from '../chat/twitchChatSendQueue.js';
import type { TwitchChatSendResult } from '../chat/helixChatSender.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerId = randomUUID();
const accountId = randomUUID();
const channelId = randomUUID();
const sessionId = randomUUID();
const eventIds: string[] = [];
const sessionGeneration = 11;
const workerId = 'application-' + suffix;
const runtimeWorkerId = 'runtime-' + suffix;

function contextFor(eventId: string, index: number, patch: {
  profile?: 'standard' | 'stream_companion';
  manualMode?: 'auto' | 'quiet' | 'direct_only';
  globalStop?: boolean;
  text?: string;
} = {}): ChannelContext {
  const message = {
    eventId: 'eventsub-' + index,
    messageId: 'chat-message-' + index,
    userId: 'viewer-' + index,
    login: 'viewer' + index,
    displayName: 'Viewer ' + index,
    role: 'viewer' as const,
    text: patch.text ?? 'A new moment ' + index,
    timestamp: new Date().toISOString(),
    replyTo: null,
  };
  return {
    schemaVersion: 1,
    event: {
      id: eventId,
      type: 'twitch.chat.message.received',
      createdAt: new Date().toISOString(),
      currentMessage: message,
    },
    channel: { id: channelId, broadcasterId: 'broadcaster-' + suffix,
      login: 'streamer' + suffix.slice(0, 8), displayName: 'Streamer', language: 'en' },
    session: { id: sessionId, generation: sessionGeneration,
      startedAt: new Date(Date.now() - 60_000).toISOString(), chatStatus: 'connected' },
    bot: { userId: 'bot-' + suffix, login: 'madchatter', displayName: 'MADchatter',
      authorizationStatus: 'active' },
    persona: {
      identityMode: 'admit', identityStory: 'A regular viewer.', activePersonaId: null,
      customDirectives: '', additionalInstructions: '', humorLevel: 50, chaosLevel: 40,
      activeProfiles: [], primaryProfile: 'Regular', emoteDensity: 'moderate',
      toxicityFilter: 'standard', lengthPreference: 'short', generationMode: 'chat',
    },
    participation: {
      profile: patch.profile ?? 'standard', manualMode: patch.manualMode ?? 'auto',
      awarenessEnabled: true, globalStop: patch.globalStop ?? false,
      streamCompanionLimits: patch.profile === 'stream_companion' ? {
        messagesPerHour: 30, messagesPerTenMinutes: 8, openerCooldownMs: 90_000,
        followupCooldownMs: 15_000, maxFollowups: 2,
      } : null,
    },
    recentChat: [message],
    streamMetadata: { availability: 'not_collected', title: null, category: null,
      gameId: null, startedAt: null, viewerCount: null },
    limits: { maxRecentMessages: 25, maxMessageCharacters: 1200, maxTotalChatCharacters: 12000 },
    settings: { configured: true, updatedAt: new Date().toISOString() },
  };
}

function pipelineResult(context: ChannelContext, message: string): ChannelDecisionPipelineResult {
  return {
    eventId: context.event.id, status: 'completed', source: 'model', skipReason: null,
    decision: {
      action: 'short_reaction', confidence: 0.94, reason: 'A concise reply fits the context.',
      responseIntent: 'React naturally to the new moment.',
      nextEvaluationMs: 60_000, evidenceMessageIds: [context.event.currentMessage.messageId],
    },
    generation: { status: 'generated', candidates: [message] },
    provider: { name: 'openai', model: 'integration-fixture' },
    usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 },
  };
}

async function insertEvent(index: number): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb)`,
    [id, sessionId, JSON.stringify({ sessionId, generation: sessionGeneration,
      message: { messageId: 'chat-message-' + index, broadcasterUserId: 'broadcaster-' + suffix } })],
  );
  eventIds.push(id);
  return id;
}

async function beginAndComplete(
  repository: ResponseDecisionRepository,
  index: number,
  message: string,
): Promise<{ context: ChannelContext; decisionId: string; intentId: string | null }> {
  const eventId = await insertEvent(index);
  const context = contextFor(eventId, index);
  const claim = await repository.beginEvaluation({
    eventId, sessionId, generation: sessionGeneration, broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(claim.status, 'claimed');
  if (claim.status !== 'claimed') throw new Error('test fixture could not claim evaluation');
  const completion = await repository.completeEvaluation({
    context, result: pipelineResult(context, message),
  });
  if (completion.status === 'lease_lost') throw new Error('unexpected decision lease loss');
  return {
    context,
    decisionId: completion.decisionId,
    intentId: completion.status === 'intent_created' ? completion.intentId : null,
  };
}

after(async () => {
  await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  if (eventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  }
  await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('PostgreSQL response policy is idempotent, revalidates controls and hands off one-shot intents to Runtime', async () => {
  await pool.query(
    `INSERT INTO app_users (id, twitch_user_id, login, display_name)
     VALUES ($1, $2, $3, 'Integration Owner')`,
    [ownerId, 'owner-' + suffix, 'owner' + suffix.slice(0, 8)],
  );
  await pool.query(
    `INSERT INTO twitch_accounts (
       id, owner_id, twitch_user_id, login, display_name, scopes,
       access_token_ciphertext, refresh_token_ciphertext, encryption_key_version
     ) VALUES ($1, $2, $3, 'madchatter', 'MADchatter', ARRAY['user:write:chat'],
               $4, $5, 'test-v1')`,
    [accountId, ownerId, 'bot-' + suffix, Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  await pool.query(
    `INSERT INTO channels (id, broadcaster_id, login, display_name)
     VALUES ($1, $2, $3, 'Integration Channel')`,
    [channelId, 'broadcaster-' + suffix, 'channel' + suffix.slice(0, 8)],
  );
  await pool.query(
    `INSERT INTO channel_settings (channel_id, language, persona_config, participation_config)
     VALUES ($1, 'en', '{}'::jsonb, $2::jsonb)`,
    [channelId, JSON.stringify({ globalStop: false, manualMode: 'auto' })],
  );
  await pool.query(
    `INSERT INTO channel_sessions (
       id, channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, $3, 'running', 'running', 'connected',
               $4, $5, NOW() + INTERVAL '30 seconds', NOW())`,
    [sessionId, channelId, accountId, sessionGeneration, runtimeWorkerId],
  );

  const repository = new ResponseDecisionRepository(pool, {
    workerId, minimumConfidence: 0.65, minimumIntervalMs: 1_000,
    companionMinimumIntervalMs: 90_000, messagesPerTenMinutes: 8, messagesPerHour: 30,
  });

  const firstEventId = await insertEvent(1);
  const firstContext = contextFor(firstEventId, 1);
  const firstClaim = await repository.beginEvaluation({
    eventId: firstEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(firstClaim.status, 'claimed');
  if (firstClaim.status !== 'claimed') throw new Error('first decision claim failed');

  const concurrentClaim = await repository.beginEvaluation({
    eventId: firstEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
    workerId: 'second-worker-' + suffix,
  });
  assert.deepEqual(concurrentClaim, { status: 'in_progress' });

  const firstCompletion = await repository.completeEvaluation({
    context: firstContext, result: pipelineResult(firstContext, 'That was clean.'),
  });
  assert.equal(firstCompletion.status, 'intent_created');
  if (firstCompletion.status !== 'intent_created') throw new Error('first send intent not created');

  const duplicateClaim = await repository.beginEvaluation({
    eventId: firstEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.deepEqual(duplicateClaim, { status: 'duplicate' });

  let sends = 0;
  const queue = {
    enqueue: async (input: { message: string }): Promise<TwitchChatSendResult> => {
      sends += 1;
      assert.equal(input.message, 'That was clean.');
      return { status: 'sent', messageId: 'twitch-message-' + sends, isSent: true, dropReason: null };
    },
  } as unknown as TwitchChatSendQueue;
  const runtimeIdentity: RuntimeSessionIdentity = {
    id: sessionId, channelId, twitchAccountId: accountId, broadcasterUserId: 'broadcaster-' + suffix,
    generation: sessionGeneration, leaseOwner: runtimeWorkerId,
    leaseUntil: new Date(Date.now() + 30_000), desiredState: 'running',
  };
  const dispatcher = new PostgresResponseIntentDispatcher(pool, runtimeWorkerId, 60_000);
  await dispatcher.dispatchOne(runtimeIdentity, queue);
  await dispatcher.dispatchOne(runtimeIdentity, queue);
  assert.equal(sends, 1, 'a persisted intent is dispatched at most once');

  const sentRow = await pool.query<{ status: string; attempt_count: number; twitch_message_id: string }>(
    `SELECT status, attempt_count, twitch_message_id
       FROM response_send_intents WHERE id = $1`,
    [firstCompletion.intentId],
  );
  assert.equal(sentRow.rows[0]?.status, 'sent');
  assert.equal(Number(sentRow.rows[0]?.attempt_count), 1);
  assert.equal(sentRow.rows[0]?.twitch_message_id, 'twitch-message-1');

  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 seconds'
      WHERE id = $1`,
    [firstCompletion.intentId],
  );
  const duplicateContent = await beginAndComplete(repository, 2, 'That was clean.');
  const duplicateDecision = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE id = $1',
    [duplicateContent.decisionId],
  );
  assert.equal(duplicateContent.intentId, null);
  assert.equal(duplicateDecision.rows[0]?.status, 'suppressed');
  assert.equal(duplicateDecision.rows[0]?.reason_code, 'duplicate_content');

  const stopEventId = await insertEvent(3);
  const stopContext = contextFor(stopEventId, 3);
  const stopClaim = await repository.beginEvaluation({
    eventId: stopEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(stopClaim.status, 'claimed');
  await pool.query(
    `UPDATE channel_settings SET participation_config = $2::jsonb WHERE channel_id = $1`,
    [channelId, JSON.stringify({ globalStop: true, manualMode: 'auto' })],
  );
  const stopped = await repository.completeEvaluation({
    context: stopContext, result: pipelineResult(stopContext, 'New candidate while STOP changed.'),
  });
  assert.equal(stopped.status, 'suppressed');
  if (stopped.status === 'suppressed') assert.equal(stopped.reasonCode, 'global_stop');
  await pool.query(
    `UPDATE channel_settings SET participation_config = $2::jsonb WHERE channel_id = $1`,
    [channelId, JSON.stringify({ globalStop: false, manualMode: 'auto' })],
  );

  const stalePending = await beginAndComplete(repository, 4, 'Must not leave after STOP.');
  assert.ok(stalePending.intentId);
  await pool.query(
    `UPDATE channel_settings SET participation_config = $2::jsonb WHERE channel_id = $1`,
    [channelId, JSON.stringify({ globalStop: true, manualMode: 'auto' })],
  );
  await dispatcher.dispatchOne(runtimeIdentity, queue);
  const cancelledRow = await pool.query<{ status: string }>(
    'SELECT status FROM response_send_intents WHERE id = $1',
    [stalePending.intentId],
  );
  assert.equal(cancelledRow.rows[0]?.status, 'cancelled');
  assert.equal(sends, 1, 'STOP cancels previously queued work before Twitch dispatch');
  await pool.query(
    `UPDATE channel_settings SET participation_config = $2::jsonb WHERE channel_id = $1`,
    [channelId, JSON.stringify({ globalStop: false, manualMode: 'auto' })],
  );

  const uncertain = await beginAndComplete(repository, 5, 'Possibly sent message.');
  assert.ok(uncertain.intentId);
  const failingQueue = {
    enqueue: async (): Promise<TwitchChatSendResult> => {
      sends += 1;
      throw Object.assign(new Error('network failure'), { code: 'network_error' });
    },
  } as unknown as TwitchChatSendQueue;
  await dispatcher.dispatchOne(runtimeIdentity, failingQueue);
  await dispatcher.dispatchOne(runtimeIdentity, failingQueue);
  const unknownRow = await pool.query<{ status: string; attempt_count: number; last_error_code: string }>(
    'SELECT status, attempt_count, last_error_code FROM response_send_intents WHERE id = $1',
    [uncertain.intentId],
  );
  assert.equal(unknownRow.rows[0]?.status, 'unknown');
  assert.equal(Number(unknownRow.rows[0]?.attempt_count), 1);
  assert.equal(unknownRow.rows[0]?.last_error_code, 'network_error');
  assert.equal(sends, 2, 'an ambiguous network result is never automatically resent');

  const interruptedEventId = await insertEvent(6);
  const interruptedClaim = await repository.beginEvaluation({
    eventId: interruptedEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(interruptedClaim.status, 'claimed');
  await pool.query(
    `UPDATE channel_decisions SET lease_until = NOW() - INTERVAL '1 second'
      WHERE outbox_event_id = $1`,
    [interruptedEventId],
  );
  const interruptedRetry = await repository.beginEvaluation({
    eventId: interruptedEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.deepEqual(interruptedRetry, { status: 'indeterminate' });
  const interruptedRow = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [interruptedEventId],
  );
  assert.equal(interruptedRow.rows[0]?.status, 'indeterminate');
  assert.equal(interruptedRow.rows[0]?.reason_code, 'evaluation_interrupted');
});
