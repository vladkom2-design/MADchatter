import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import {
  ResponseDecisionRepository,
  ResponsePolicyApplicationService,
} from './responsePolicy.js';
import type { ChannelContext } from './channelContextAssembler.js';
import type {
  ChannelDecisionAction,
  ChannelDecisionGenerationPipeline,
  ChannelDecisionPipelineResult,
} from './channelDecisionPipeline.js';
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
let budgetChannelId: string | null = null;
let budgetSessionId: string | null = null;
let budgetPreviousSessionId: string | null = null;
const budgetBroadcasterId = 'budget-broadcaster-' + suffix;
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
    schemaVersion: 4,
    ownerId: 'owner-1',
    memory: { schemaVersion: 1, contextBlock: '', estimatedTokens: 0, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } },
    event: {
      id: eventId,
      type: 'twitch.chat.message.received',
      createdAt: new Date().toISOString(),
      currentMessage: message,
      transcriptSegment: null,
      transcriptStreamId: null,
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
    ai: { enabled: true },
    participation: {
      profile: patch.profile ?? 'standard', manualMode: patch.manualMode ?? 'auto',
      awarenessEnabled: true, globalStop: patch.globalStop ?? false,
      streamCompanionLimits: patch.profile === 'stream_companion' ? {
        messagesPerHour: 30, messagesPerTenMinutes: 8, openerCooldownMs: 90_000,
        followupCooldownMs: 15_000, maxFollowups: 2,
      } : null,
    },
    recentChat: [message],
    streamMetadata: {
      availability: 'not_collected', observedAt: null, ageMs: null, streamId: null,
      title: null, category: null, gameId: null, startedAt: null, viewerCount: null,
      language: null, tags: [], channelTitle: null, channelCategory: null,
      channelCategoryId: null, broadcasterLanguage: null, channelTags: [],
      contentClassificationLabels: [],
    },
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
      nextEvaluationMs: 60_000, evidenceMessageIds: [context.event.currentMessage!.messageId],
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

async function insertManualSendActivity(status: 'dispatching' | 'sent' | 'unknown'): Promise<string> {
  const botUserId = 'bot-' + suffix;
  const sourceId = randomUUID();
  const claimToken = randomUUID();
  const lane = await pool.query<{ last_sequence: string }>(
    `INSERT INTO twitch_chat_send_lanes (bot_user_id, last_sequence)
     VALUES ($1, 1)
     ON CONFLICT (bot_user_id)
     DO UPDATE SET last_sequence = twitch_chat_send_lanes.last_sequence + 1
     RETURNING last_sequence::text AS last_sequence`,
    [botUserId],
  );
  const sequenceNumber = lane.rows[0]?.last_sequence;
  if (!sequenceNumber) throw new Error('Manual pacing fixture could not reserve a send sequence');
  await pool.query(
    `INSERT INTO twitch_chat_send_queue (
       bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
       sequence_number, source_type, source_id, message, status, attempt_count,
       lease_owner, claim_token, lease_epoch, lease_until, dispatch_started_at,
       twitch_message_id, sent_at
     ) VALUES (
       $1, $2, $3, $4, $5, 'manual', $6, 'Manual Forge pacing fixture', $7, 1,
       CASE WHEN $7 = 'dispatching' THEN 'manual-fixture' ELSE NULL END,
       CASE WHEN $7 = 'dispatching' THEN $8::uuid ELSE NULL END,
       CASE WHEN $7 = 'dispatching' THEN 1 ELSE 0 END,
       CASE WHEN $7 = 'dispatching' THEN NOW() + INTERVAL '1 minute' ELSE NULL END,
       NOW() - INTERVAL '1 second',
       CASE WHEN $7 = 'sent' THEN 'manual-fixture-sent' ELSE NULL END,
       CASE WHEN $7 = 'sent' THEN NOW() - INTERVAL '1 second' ELSE NULL END
     )`,
    [botUserId, 'broadcaster-' + suffix, sessionId, sessionGeneration,
      sequenceNumber, sourceId, status, claimToken],
  );
  return sourceId;
}

async function deleteManualSendActivity(sourceId: string): Promise<void> {
  await pool.query(
    `DELETE FROM twitch_chat_send_queue
      WHERE bot_user_id = $1 AND source_type = 'manual' AND source_id = $2`,
    ['bot-' + suffix, sourceId],
  );
}

async function beginAndComplete(
  repository: ResponseDecisionRepository,
  index: number,
  message: string,
): Promise<{ context: ChannelContext; decisionId: string; intentId: string | null }> {
  // Most repository assertions below exercise idempotency, STOP and dispatch,
  // not response pacing. Keep those scenarios outside both the 10-minute and one-hour response windows.
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const eventId = await insertEvent(index);
  const context = contextFor(eventId, index);
  const claim = await repository.beginEvaluation({
    eventId, sessionId, generation: sessionGeneration, broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(claim.status, 'claimed', `test fixture event ${index} did not claim: ${JSON.stringify(claim)}`);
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
  if (budgetSessionId) await pool.query('DELETE FROM channel_sessions WHERE id = $1', [budgetSessionId]).catch(() => undefined);
  if (budgetPreviousSessionId) await pool.query('DELETE FROM channel_sessions WHERE id = $1', [budgetPreviousSessionId]).catch(() => undefined);
  if (budgetChannelId) await pool.query('DELETE FROM channel_settings WHERE channel_id = $1', [budgetChannelId]).catch(() => undefined);
  if (budgetChannelId) await pool.query('DELETE FROM channels WHERE id = $1', [budgetChannelId]).catch(() => undefined);
  if (eventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  }
  await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_chat_send_lanes WHERE bot_user_id = $1', ['bot-' + suffix]).catch(() => undefined);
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
    `INSERT INTO channel_settings (channel_id, language, persona_config, participation_config, ai_config)
     VALUES ($1, 'en', '{}'::jsonb, $2::jsonb, '{"enabled":true}'::jsonb)`,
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
  assert.equal(firstClaim.status, 'claimed', `first event claim: ${JSON.stringify(firstClaim)}`);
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
    enqueue: async (
      input: { message: string },
      options?: { onDispatchStart?: () => void | Promise<void> },
    ): Promise<TwitchChatSendResult> => {
      await options?.onDispatchStart?.();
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
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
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
  assert.equal(stopClaim.status, 'claimed', `STOP-change fixture claim: ${JSON.stringify(stopClaim)}`);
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
    enqueue: async (
      _input: unknown,
      options?: { onDispatchStart?: () => void | Promise<void> },
    ): Promise<TwitchChatSendResult> => {
      await options?.onDispatchStart?.();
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

  // Keep the following lease-recovery assertions independent from the response
  // cooldown: the unknown send still counts as activity, but is aged for this fixture.
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours' WHERE id = $1`,
    [uncertain.intentId],
  );

  const interruptedEventId = await insertEvent(6);
  const interruptedClaim = await repository.beginEvaluation({
    eventId: interruptedEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(interruptedClaim.status, 'claimed', `interrupted-retry fixture first claim: ${JSON.stringify(interruptedClaim)}`);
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

  const preDisabledEventId = await insertEvent(9);
  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":false}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  const preDisabledClaim = await repository.beginEvaluation({
    eventId: preDisabledEventId,
    sessionId,
    generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.deepEqual(preDisabledClaim, { status: 'suppressed', reasonCode: 'channel_ai_disabled' });
  const preDisabledRow = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [preDisabledEventId],
  );
  assert.equal(preDisabledRow.rows[0]?.status, 'suppressed');
  assert.equal(preDisabledRow.rows[0]?.reason_code, 'channel_ai_disabled');

  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":true}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  // This scenario tests mid-flight opt-out, not response pacing.
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const inFlightOptOutEventId = await insertEvent(10);
  const inFlightContext = contextFor(inFlightOptOutEventId, 10);
  const inFlightClaim = await repository.beginEvaluation({
    eventId: inFlightOptOutEventId,
    sessionId,
    generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(inFlightClaim.status, 'claimed', `mid-flight opt-out fixture must claim before settings change: ${JSON.stringify(inFlightClaim)}`);
  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":false}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  const inFlightSuppressed = await repository.completeEvaluation({
    context: inFlightContext,
    result: pipelineResult(inFlightContext, 'This must not become a send intent.'),
  });
  assert.equal(inFlightSuppressed.status, 'suppressed');
  if (inFlightSuppressed.status === 'suppressed') {
    assert.equal(inFlightSuppressed.reasonCode, 'channel_ai_disabled');
  }
  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":true}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );

  // A Quiet window enabled after model evaluation must be rechecked before a durable send intent is created.
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const quietWindowEventId = await insertEvent(12);
  const quietWindowContext = contextFor(quietWindowEventId, 12);
  const quietWindowClaim = await repository.beginEvaluation({
    eventId: quietWindowEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(quietWindowClaim.status, 'claimed', `quiet-window final recheck fixture must claim: ${JSON.stringify(quietWindowClaim)}`);
  const quietUntil = new Date(Date.now() + 60_000).toISOString();
  await pool.query(
    `UPDATE channel_settings
        SET participation_config = COALESCE(participation_config, '{}'::jsonb) || jsonb_build_object('quietUntil', $2::text)
      WHERE channel_id = $1`,
    [channelId, quietUntil],
  );
  const quietWindowSuppressed = await repository.completeEvaluation({
    context: quietWindowContext,
    result: pipelineResult(quietWindowContext, 'This must not become a send intent during Quiet.'),
  });
  assert.equal(quietWindowSuppressed.status, 'suppressed');
  if (quietWindowSuppressed.status === 'suppressed') {
    assert.equal(quietWindowSuppressed.reasonCode, 'quiet_window_active');
  }
  await pool.query(
    `UPDATE channel_settings
        SET participation_config = COALESCE(participation_config, '{}'::jsonb) || '{"quietUntil":null}'::jsonb
      WHERE channel_id = $1`,
    [channelId],
  );

  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const aiOptOut = await beginAndComplete(repository, 11, 'Channel opt-out cancels existing pending intent.');
  assert.ok(aiOptOut.intentId);
  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":false}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  await dispatcher.dispatchOne(runtimeIdentity, queue);
  const optedOutRow = await pool.query<{ status: string }>(
    'SELECT status FROM response_send_intents WHERE id = $1',
    [aiOptOut.intentId],
  );
  assert.equal(optedOutRow.rows[0]?.status, 'cancelled');
  assert.equal(sends, 2, 'per-channel AI opt-out cancels queued intents before Twitch dispatch');

  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":true}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const globalOptOut = await beginAndComplete(repository, 12, 'Global kill switch cancels existing pending intent.');
  assert.ok(globalOptOut.intentId);
  const globalDisabledDispatcher = new PostgresResponseIntentDispatcher(pool, runtimeWorkerId, 60_000, false);
  await globalDisabledDispatcher.dispatchOne(runtimeIdentity, queue);
  const globallyCancelled = await pool.query<{ status: string }>(
    'SELECT status FROM response_send_intents WHERE id = $1',
    [globalOptOut.intentId],
  );
  assert.equal(globallyCancelled.rows[0]?.status, 'cancelled');
  assert.equal(sends, 2, 'global AI kill switch cancels queued intents before Twitch dispatch');

  const budgetChannel = await pool.query<{ id: string }>(
    `INSERT INTO channels (broadcaster_id, login, display_name)
     VALUES ($1, $2, 'Budget Integration Channel') RETURNING id`,
    [budgetBroadcasterId, 'budget_' + suffix.slice(0, 10)],
  );
  budgetChannelId = budgetChannel.rows[0]!.id;
  await pool.query(
    `INSERT INTO channel_settings (channel_id, language, persona_config, participation_config, ai_config)
     VALUES ($1, 'en', '{}'::jsonb, '{"globalStop":false,"manualMode":"auto"}'::jsonb,
             '{"enabled":true}'::jsonb)`,
    [budgetChannelId],
  );
  // One earlier Runtime generation has already spent an AI evaluation on this channel.
  budgetPreviousSessionId = randomUUID();
  await pool.query(
    `INSERT INTO channel_sessions (
       id, channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at, stopped_at
     ) VALUES ($1, $2, $3, 'stopped', 'stopped', 'disconnected',
               1, NULL, NULL, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '19 minutes')`,
    [budgetPreviousSessionId, budgetChannelId, accountId],
  );
  const previousGenerationEventId = randomUUID();
  eventIds.push(previousGenerationEventId);
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb)`,
    [previousGenerationEventId, budgetPreviousSessionId, JSON.stringify({
      sessionId: budgetPreviousSessionId,
      generation: 1,
      message: { messageId: 'previous-generation-message-' + suffix, broadcasterUserId: budgetBroadcasterId },
    })],
  );
  await pool.query(
    `INSERT INTO channel_decisions (
       outbox_event_id, channel_session_id, session_generation,
       status, reason_code, decision_payload
     ) VALUES ($1, $2, 1, 'suppressed', 'low_confidence', '{"providerCalled":true}'::jsonb)`,
    [previousGenerationEventId, budgetPreviousSessionId],
  );

  budgetSessionId = randomUUID();
  await pool.query(
    `INSERT INTO channel_sessions (
       id, channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, $3, 'running', 'running', 'connected',
               2, $4, NOW() + INTERVAL '30 seconds', NOW())`,
    [budgetSessionId, budgetChannelId, accountId, 'budget-runtime-' + suffix],
  );

  const budgetRepository = new ResponseDecisionRepository(pool, {
    workerId: 'budget-application-' + suffix,
    minimumIntervalMs: 1_000,
    companionMinimumIntervalMs: 90_000,
    messagesPerTenMinutes: 8,
    messagesPerHour: 30,
    evaluationsPerTenMinutes: 3,
    evaluationsPerHour: 4,
  });
  for (let index = 1; index <= 2; index += 1) {
    // This fixture measures the provider-evaluation quota, not response pacing.
    // Age prior intents beyond both send windows while retaining the decision rows
    // and their providerCalled markers used by the independent evaluation budget.
    await pool.query(
      `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
        WHERE channel_session_id = $1 AND status <> 'cancelled'`,
      [budgetSessionId],
    );
    const eventId = randomUUID();
    eventIds.push(eventId);
    const messageId = 'budget-message-' + index + '-' + suffix;
    const baseContext = contextFor(eventId, 20 + index);
    const budgetContext: ChannelContext = {
      ...baseContext,
      event: {
        ...baseContext.event,
        currentMessage: { ...baseContext.event.currentMessage!, messageId },
      },
      channel: {
        ...baseContext.channel,
        id: budgetChannelId,
        broadcasterId: budgetBroadcasterId,
      },
      session: { ...baseContext.session, id: budgetSessionId, generation: 2 },
    };
    await pool.query(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
       VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb)`,
      [eventId, budgetSessionId, JSON.stringify({
        sessionId: budgetSessionId,
        generation: 2,
        message: { messageId, broadcasterUserId: budgetBroadcasterId },
      })],
    );
    const claim = await budgetRepository.beginEvaluation({
      eventId, sessionId: budgetSessionId, generation: 2,
      broadcasterUserId: budgetBroadcasterId,
    });
    assert.equal(claim.status, 'claimed', `budget evaluation ${index} did not claim: ${JSON.stringify(claim)}`);
    if (claim.status !== 'claimed') throw new Error('budget fixture could not claim evaluation');
    const completed = await budgetRepository.completeEvaluation({
      context: budgetContext,
      result: pipelineResult(budgetContext, 'A budgeted answer ' + index + '.'),
    });
    assert.ok(completed.status === 'intent_created' || completed.status === 'suppressed');
  }

  const budgetEventId = randomUUID();
  eventIds.push(budgetEventId);
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb)`,
    [budgetEventId, budgetSessionId, JSON.stringify({
      sessionId: budgetSessionId,
      generation: 2,
      message: { messageId: 'budget-limit-message-' + suffix, broadcasterUserId: budgetBroadcasterId },
    })],
  );
  const budgetClaim = await budgetRepository.beginEvaluation({
    eventId: budgetEventId, sessionId: budgetSessionId, generation: 2,
    broadcasterUserId: budgetBroadcasterId,
  });
  assert.deepEqual(budgetClaim, { status: 'rate_limited' });
  const budgetDecision = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [budgetEventId],
  );
  assert.equal(budgetDecision.rows[0]?.status, 'suppressed');
  assert.equal(budgetDecision.rows[0]?.reason_code, 'evaluation_rate_limit');

  // Manual Forge uses the same durable send lane. Sent, in-flight and ambiguous
  // handoffs all count as activity; queued/dropped/cancelled manual commands do not.
  const pacingWorkerId = 'pacing-application-' + suffix;
  const pacingRepository = new ResponseDecisionRepository(pool, {
    workerId: pacingWorkerId,
    minimumIntervalMs: 60_000,
    messagesPerTenMinutes: 8,
    messagesPerHour: 30,
  });
  let pipelineCalls = 0;
  const noCallPipeline = {
    async process() {
      pipelineCalls += 1;
      throw new Error('The model pipeline must not start when response pacing is exhausted.');
    },
  } as unknown as ChannelDecisionGenerationPipeline;
  const pacedApplication = new ResponsePolicyApplicationService(
    pacingRepository, noCallPipeline, pacingWorkerId,
  );

  const manualPreflightEventIds: string[] = [];
  for (const [index, status] of (['sent', 'dispatching', 'unknown'] as const).entries()) {
    const manualSourceId = await insertManualSendActivity(status);
    const pacingEventId = await insertEvent(100 + index);
    manualPreflightEventIds.push(pacingEventId);
    const pacingContext = contextFor(pacingEventId, 100 + index);
    const pacingResult = await pacedApplication.process(pacingContext);
    assert.equal(pacingResult.status, 'not_claimed', `manual ${status} activity must be pre-admission`);
    if (pacingResult.status === 'not_claimed') {
      assert.deepEqual(pacingResult.claim, { status: 'suppressed', reasonCode: 'rate_limit' });
    }
    await deleteManualSendActivity(manualSourceId);
  }
  assert.equal(pipelineCalls, 0);
  const manualPreflightRows = await pool.query<{
    status: string;
    reason_code: string;
    provider_called: string;
  }>(
    `SELECT status, reason_code, decision_payload->>'providerCalled' AS provider_called
       FROM channel_decisions WHERE outbox_event_id = ANY($1::uuid[]) ORDER BY created_at`,
    [manualPreflightEventIds],
  );
  assert.equal(manualPreflightRows.rows.length, 3);
  assert.ok(manualPreflightRows.rows.every(row =>
    row.status === 'suppressed' && row.reason_code === 'rate_limit' && row.provider_called === 'false',
  ));

  // Recheck the final gate: a manual ambiguous handoff can happen after AutoForge
  // has claimed the chat event but before it creates a durable AI send intent.
  const finalManualEventId = await insertEvent(110);
  const finalManualContext = contextFor(finalManualEventId, 110);
  const finalManualClaim = await pacingRepository.beginEvaluation({
    eventId: finalManualEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(finalManualClaim.status, 'claimed', `final manual-race fixture claim: ${JSON.stringify(finalManualClaim)}`);
  const lateManualSourceId = await insertManualSendActivity('unknown');
  const finalManualResult = await pacingRepository.completeEvaluation({
    context: finalManualContext,
    result: pipelineResult(finalManualContext, 'This must not follow a manual response.'),
  });
  assert.equal(finalManualResult.status, 'suppressed');
  if (finalManualResult.status === 'suppressed') {
    assert.equal(finalManualResult.reasonCode, 'rate_limit');
  }
  await deleteManualSendActivity(lateManualSourceId);

  // Concurrent chat events serialize on the channel row. Exactly one can reserve
  // the next response slot; the second sees that live evaluation before any model runs.
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  await pool.query(
    `UPDATE channel_decisions SET lease_until = NOW() - INTERVAL '1 second'
      WHERE channel_session_id = $1 AND status = 'evaluating'`,
    [sessionId],
  );
  const burstEvents = [await insertEvent(101), await insertEvent(102)];
  const burstClaims = await Promise.all(burstEvents.map((eventId) =>
    pacingRepository.beginEvaluation({
      eventId, sessionId, generation: sessionGeneration,
      broadcasterUserId: 'broadcaster-' + suffix,
    }),
  ));
  assert.equal(burstClaims.filter((claim) => claim.status === 'claimed').length, 1);
  assert.equal(
    burstClaims.filter((claim) => claim.status === 'suppressed' && claim.reasonCode === 'rate_limit').length,
    1,
  );
  assert.equal(burstClaims.length, 2);

  // Per-action pacing mirrors the legacy actionRateLimiter defaults but is reserved
  // immediately after local inference and before frame capture / paid generation.
  const actionPacingWorkerId = 'action-pacing-' + suffix;
  const actionPacingRepository = new ResponseDecisionRepository(pool, {
    workerId: actionPacingWorkerId,
    minimumIntervalMs: 1_000,
    messagesPerTenMinutes: 8,
    messagesPerHour: 30,
    perActionRateLimits: {
      short_reaction: { maxPerTenMinutes: 2, maxPerHour: 2, cooldownMs: 60_000 },
    },
  });
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '2 hours'
      WHERE channel_session_id = $1 AND status <> 'cancelled'`,
    [sessionId],
  );
  const actionSeedEventId = await insertEvent(120);
  const actionSeedContext = contextFor(actionSeedEventId, 120);
  const actionSeedClaim = await actionPacingRepository.beginEvaluation({
    eventId: actionSeedEventId, sessionId, generation: sessionGeneration,
    broadcasterUserId: 'broadcaster-' + suffix,
  });
  assert.equal(actionSeedClaim.status, 'claimed');
  const actionSeedComplete = await actionPacingRepository.completeEvaluation({
    context: actionSeedContext,
    result: pipelineResult(actionSeedContext, 'This seeds the short reaction action cooldown.'),
    workerId: actionPacingWorkerId,
  });
  assert.equal(actionSeedComplete.status, 'intent_created');
  if (actionSeedComplete.status !== 'intent_created') throw new Error('per-action seed did not create an intent');
  await pool.query(
    `UPDATE response_send_intents SET created_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
    [actionSeedComplete.intentId],
  );

  const actionLimitedEventId = await insertEvent(121);
  const actionLimitedContext = contextFor(actionLimitedEventId, 121);
  let actionReservationCalls = 0;
  let paidGenerationCalls = 0;
  const actionAwarePipeline = {
    async process(
      pipelineContext: ChannelContext,
      _signal?: AbortSignal,
      claim?: { reserveAction?: (action: ChannelDecisionAction) => Promise<boolean> },
    ): Promise<ChannelDecisionPipelineResult> {
      actionReservationCalls += 1;
      const allowed = await claim?.reserveAction?.('short_reaction');
      if (!allowed) {
        return {
          eventId: pipelineContext.event.id,
          status: 'skipped',
          source: 'policy',
          skipReason: 'action_rate_limit',
          decision: {
            action: 'short_reaction',
            confidence: 0.94,
            reason: 'The per-action cooldown is active.',
            responseIntent: 'React briefly.',
            nextEvaluationMs: 60_000,
            evidenceMessageIds: [pipelineContext.event.currentMessage!.messageId],
          },
          generation: { status: 'not_requested', candidates: [] },
          provider: null,
          usage: null,
        };
      }
      paidGenerationCalls += 1;
      return pipelineResult(pipelineContext, 'This action should not pass the cooldown.');
    },
  } as unknown as ChannelDecisionGenerationPipeline;
  const actionAwareApplication = new ResponsePolicyApplicationService(
    actionPacingRepository, actionAwarePipeline, actionPacingWorkerId,
  );
  const actionLimitedResult = await actionAwareApplication.process(actionLimitedContext);
  assert.equal(actionLimitedResult.status, 'evaluated');
  if (actionLimitedResult.status === 'evaluated') {
    assert.equal(actionLimitedResult.pipeline.skipReason, 'action_rate_limit');
    assert.equal(actionLimitedResult.persistence.status, 'suppressed');
    if (actionLimitedResult.persistence.status === 'suppressed') {
      assert.equal(actionLimitedResult.persistence.reasonCode, 'action_rate_limit');
    }
  }
  assert.equal(actionReservationCalls, 1);
  assert.equal(paidGenerationCalls, 0);
  const actionLimitedRow = await pool.query<{
    status: string;
    reason_code: string;
    action: string | null;
    provider_called: string;
  }>(
    `SELECT status, reason_code, action,
            decision_payload->>'providerCalled' AS provider_called
       FROM channel_decisions WHERE outbox_event_id = $1`,
    [actionLimitedEventId],
  );
  assert.equal(actionLimitedRow.rows[0]?.status, 'suppressed');
  assert.equal(actionLimitedRow.rows[0]?.reason_code, 'action_rate_limit');
  assert.equal(actionLimitedRow.rows[0]?.action, 'short_reaction');
  assert.equal(actionLimitedRow.rows[0]?.provider_called, 'false');

});
