import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import {
  ChannelDecisionOutboxConsumer,
} from './channelDecisionOutboxConsumer.js';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import { PostgresResponseIntentDispatcher } from '../chat/runtime/responseIntentDispatcher.js';
import type { LocalDecisionModelGateway } from './decisionModelGateway.js';
import type { ChannelGenerationGateway } from './channelDecisionPipeline.js';
import type { AIProviderResult } from './providerGateway.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerId = randomUUID();
const accountId = randomUUID();
const channelId = randomUUID();
const sessionId = randomUUID();
const workerId = 'application-consumer-' + suffix;
const eventIds: string[] = [];
const CONSUMER_NAME = 'madchatter:channel-decision:v1';

function makeGateway(configured = true, candidate = 'That recovery was clean.'): {
  decisionModel: LocalDecisionModelGateway;
  generationGateway: ChannelGenerationGateway;
  get requests(): number;
  get contexts(): string[];
} {
  let requests = 0;
  const contexts: string[] = [];
  const decisionModel: LocalDecisionModelGateway = {
    isConfigured: true,
    async evaluate(request, signal) {
      if (signal?.aborted) throw new Error('cancelled');
      requests += 1;
      contexts.push(String(request.messages[0]?.content ?? ''));
      return {
        model: 'qwen3:1.7b',
        json: {
          action: 'short_reaction',
          confidence: 0.94,
          reason: 'A natural opening is present.',
          response_intent: 'React briefly to the moment.',
          next_evaluation_ms: 60_000,
          evidence_message_ids: ['message-current-' + suffix],
        },
      };
    },
  };
  const generationGateway: ChannelGenerationGateway = {
    isConfigured: configured,
    async generate(request, signal) {
      if (signal?.aborted) throw new Error('cancelled');
      requests += 1;
      contexts.push(String(request.messages[0]?.content ?? ''));
      const json = { candidates: [candidate] };
      const result: AIProviderResult = {
        provider: 'openai',
        model: 'outbox-integration-fixture',
        text: JSON.stringify(json),
        json,
        usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
        finishReason: 'stop',
      };
      return result;
    },
  };
  return {
    decisionModel,
    generationGateway,
    get requests() { return requests; },
    get contexts() { return [...contexts]; },
  };
}

function message(index: number) {
  return {
    eventSubMessageId: 'eventsub-' + index + '-' + suffix,
    messageId: index === 1 ? 'message-current-' + suffix : 'message-' + index + '-' + suffix,
    broadcasterUserId: 'broadcaster-' + suffix,
    broadcasterUserLogin: 'streamer',
    broadcasterUserName: 'Streamer',
    chatterUserId: 'viewer-' + index + '-' + suffix,
    chatterUserLogin: 'viewer' + index,
    chatterUserName: 'Viewer ' + index,
    text: index === 1 ? 'That was close!' : 'Another fresh moment ' + index,
    fragments: [],
    color: null,
    badges: [],
    messageType: 'text',
    timestamp: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    reply: null,
    isMe: false,
  };
}

async function insertEvent(index: number, options: {
  aggregateId?: string;
  ageMs?: number;
} = {}): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(Date.now() - (options.ageMs ?? 0));
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload, created_at)
     VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb, $4)`,
    [
      id,
      options.aggregateId ?? sessionId,
      JSON.stringify({
        sessionId: options.aggregateId ?? sessionId,
        generation: 1,
        message: message(index),
      }),
      createdAt,
    ],
  );
  eventIds.push(id);
  return id;
}

async function insertTranscriptEvent(streamId: string, segmentId: string, text: string): Promise<string> {
  const id = randomUUID();
  const startedAt = new Date(Date.now() - 3_000).toISOString();
  const endedAt = new Date(Date.now() + 2_000).toISOString();
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload, created_at)
     VALUES ($1, 'channel_session', $2, 'twitch.stream.transcript.finalized', $3::jsonb, $4)`,
    [
      id,
      sessionId,
      JSON.stringify({
        sessionId,
        generation: 1,
        streamId,
        segment: { id: segmentId, text, startedAt, endedAt },
      }),
      endedAt,
    ],
  );
  eventIds.push(id);
  return id;
}

function identity(): RuntimeSessionIdentity {
  return {
    id: sessionId,
    channelId,
    twitchAccountId: accountId,
    broadcasterUserId: 'broadcaster-' + suffix,
    generation: 1,
    leaseOwner: 'runtime-consumer-' + suffix,
    leaseUntil: new Date(Date.now() + 60_000),
    desiredState: 'running',
  };
}

after(async () => {
  if (eventIds.length) {
    await pool.query(
      'DELETE FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = ANY($2::uuid[])',
      [CONSUMER_NAME, eventIds],
    ).catch(() => undefined);
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  }
  await pool.query('DELETE FROM response_send_intents WHERE channel_session_id = $1', [sessionId]).catch(() => undefined);
  await pool.query('DELETE FROM channel_decisions WHERE channel_session_id = $1', [sessionId]).catch(() => undefined);
  await pool.query('DELETE FROM channel_settings WHERE channel_id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('PostgreSQL application consumer evaluates only fresh events for its Runtime session and never repeats provider work on redelivery', async () => {
  await pool.query(
    `INSERT INTO app_users (id, twitch_user_id, login, display_name, role, status)
     VALUES ($1, $2, $3, 'Application Consumer Owner', 'owner', 'active')`,
    [ownerId, 'owner-' + suffix, 'consumer_owner_' + suffix.slice(0, 8)],
  );
  await pool.query(
    `INSERT INTO twitch_accounts (
       id, owner_id, twitch_user_id, login, display_name, scopes,
       access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status
     ) VALUES ($1, $2, $3, 'madchatter', 'MADchatter', ARRAY['user:write:chat'],
               $4, $5, 'integration-v1', 'active')`,
    [accountId, ownerId, 'bot-' + suffix, Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  await pool.query(
    `INSERT INTO channels (id, broadcaster_id, login, display_name)
     VALUES ($1, $2, 'streamer', 'Application Consumer Channel')`,
    [channelId, 'broadcaster-' + suffix],
  );
  await pool.query(
    `INSERT INTO channel_sessions (
       id, channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, $3, 'running', 'running', 'connected',
               1, $4, NOW() + INTERVAL '60 seconds', NOW())`,
    [sessionId, channelId, accountId, identity().leaseOwner],
  );
  await pool.query(
    `INSERT INTO channel_settings (
       channel_id, language, persona_config, participation_config, ai_config
     ) VALUES ($1, 'en', '{}'::jsonb,
               '{"manualMode":"auto","globalStop":false}'::jsonb,
               '{"enabled":true}'::jsonb)`,
    [channelId],
  );

  await pool.query(
    `INSERT INTO durable_memories (
       owner_id, channel_id, kind, memory_type, subject, subject_user_id, subject_login,
       content, context, tags, strength, confidence, source_type, provenance
     ) VALUES ($1, $2, 'long_term', 'fact', 'chatter', $3, 'viewer1',
               'Viewer 1 enjoys callbacks about horror games',
               'Learned in earlier streams', ARRAY['horror', 'callbacks'], 0.85, 0.9,
               'chat', '{}'::jsonb)`,
    [ownerId, channelId, 'viewer-1-' + suffix],
  );

  // The integration fixture represents a confirmed offline channel. Unknown or
  // uncollected metadata must fail closed before paid generation without a frame.
  await pool.query(
    `INSERT INTO channel_stream_snapshots (
       channel_id, session_id, session_generation, broadcaster_id, stream_status, observed_at
     ) VALUES ($1, $2, 1, $3, 'offline', NOW())`,
    [channelId, sessionId, 'broadcaster-' + suffix],
  );

  const staleEventId = await insertEvent(0, { ageMs: 180_000 });
  const fake = makeGateway();
  const consumer = new ChannelDecisionOutboxConsumer({
    pool,
    session: identity(),
    workerId,
    decisionModel: fake.decisionModel,
    generationGateway: fake.generationGateway,
    maxEventAgeMs: 120_000,
    batchSize: 1,
    leaseMs: 240_000,
  });

  const staleBatch = await consumer.dispatchOnce(new AbortController().signal);
  assert.equal(staleBatch.claimed, 0, 'stale events are filtered in the PostgreSQL claim query');
  assert.equal(fake.requests, 0, 'expired chat context is never sent to a provider');

  const otherAggregateEventId = await insertEvent(99, { aggregateId: randomUUID() });
  const currentEventId = await insertEvent(1);
  const evaluatedBatch = await consumer.dispatchOnce(new AbortController().signal);
  assert.equal(evaluatedBatch.claimed, 1);
  assert.equal(evaluatedBatch.delivered, 1);
  assert.equal(fake.requests, 2, 'local decision and paid generation are separate calls');
  assert.equal(fake.contexts.length, 2);
  assert.ok(fake.contexts.every((content) => content.includes('Viewer 1 enjoys callbacks about horror games')),
    'both the local decision model and paid generation receive the bounded server memory context');
  assert.ok(fake.contexts.every((content) => !content.includes(ownerId)),
    'the internal owner scope is never forwarded to either model');

  const decision = await pool.query<{ status: string; reason_code: string }>(
    `SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1`,
    [currentEventId],
  );
  assert.equal(decision.rows[0]?.status, 'intent_created');
  assert.equal(decision.rows[0]?.reason_code, 'approved');

  const delivery = await pool.query<{ status: string; attempt_count: number }>(
    `SELECT status, attempt_count FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [CONSUMER_NAME, currentEventId],
  );
  assert.equal(delivery.rows[0]?.status, 'delivered');
  assert.equal(Number(delivery.rows[0]?.attempt_count), 1);

  await pool.query(
    'DELETE FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = $2',
    [CONSUMER_NAME, currentEventId],
  );
  const redelivery = await consumer.dispatchOnce(new AbortController().signal);
  assert.equal(redelivery.delivered, 1);
  assert.equal(fake.requests, 2, 'durable response decision prevents a second provider call after outbox redelivery');


  const pendingIntentBeforeModeChange = await pool.query<{ status: string }>(
    'SELECT status FROM response_send_intents WHERE outbox_event_id = $1',
    [currentEventId],
  );
  assert.equal(pendingIntentBeforeModeChange.rows[0]?.status, 'pending');
  let shadowQueueCalls = 0;
  const noSendQueue = {
    async enqueue() {
      shadowQueueCalls += 1;
      return { status: 'sent', messageId: 'must-not-send' };
    },
  } as unknown as import('../chat/twitchChatSendQueue.js').TwitchChatSendQueue;
  const shadowDispatcher = new PostgresResponseIntentDispatcher(
    pool, workerId + '-shadow-dispatch', 600_000, false,
  );
  await shadowDispatcher.dispatchOne(identity(), noSendQueue);
  const pendingIntentAfterModeChange = await pool.query<{ status: string; last_error_code: string | null }>(
    'SELECT status, last_error_code FROM response_send_intents WHERE outbox_event_id = $1',
    [currentEventId],
  );
  assert.equal(pendingIntentAfterModeChange.rows[0]?.status, 'cancelled');
  assert.equal(pendingIntentAfterModeChange.rows[0]?.last_error_code, 'policy_or_session_changed');
  assert.equal(shadowQueueCalls, 0, 'shadow/off dispatcher cancels pending intents without calling Helix queue');

  const reenabledDispatcher = new PostgresResponseIntentDispatcher(
    pool, workerId + '-active-after-shadow', 600_000, true,
  );
  await reenabledDispatcher.dispatchOne(identity(), noSendQueue);
  const afterReenable = await pool.query<{ status: string }>(
    'SELECT status FROM response_send_intents WHERE outbox_event_id = $1',
    [currentEventId],
  );
  assert.equal(afterReenable.rows[0]?.status, 'cancelled',
    'switching back to active never revives a cancelled intent');
  assert.equal(shadowQueueCalls, 0, 'a previous pending response is never sent after re-enabling active mode');

  const otherAggregate = await pool.query<{ status: string }>(
    `SELECT status FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [CONSUMER_NAME, otherAggregateEventId],
  );
  assert.equal(otherAggregate.rows.length, 0, 'events for another channel aggregate are not claimed');

  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":false}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  const disabledEventId = await insertEvent(2);
  const disabledBatch = await consumer.dispatchOnce(new AbortController().signal);
  assert.equal(disabledBatch.delivered, 1);
  assert.equal(fake.requests, 2, 'per-channel AI opt-in prevents provider calls');

  const disabledDecision = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [disabledEventId],
  );
  assert.equal(disabledDecision.rows[0]?.status, 'suppressed');
  assert.equal(disabledDecision.rows[0]?.reason_code, 'channel_ai_disabled');

  await pool.query(
    `UPDATE channel_settings SET ai_config = '{"enabled":true}'::jsonb WHERE channel_id = $1`,
    [channelId],
  );
  const globallyDisabledEventId = await insertEvent(3);
  const globallyDisabledGateway = makeGateway(false);
  const globallyDisabledConsumer = new ChannelDecisionOutboxConsumer({
    pool,
    session: identity(),
    workerId: workerId + '-global-disabled',
    decisionModel: globallyDisabledGateway.decisionModel,
    generationGateway: globallyDisabledGateway.generationGateway,
    maxEventAgeMs: 120_000,
    batchSize: 1,
    leaseMs: 240_000,
  });
  const globallyDisabledBatch = await globallyDisabledConsumer.dispatchOnce(new AbortController().signal);
  assert.equal(globallyDisabledBatch.claimed, 1);
  assert.equal(globallyDisabledBatch.delivered, 1, 'global kill switch consumes and records the event');
  assert.equal(globallyDisabledGateway.requests, 0, 'global kill switch prevents provider calls');

  const globallyDisabledDecision = await pool.query<{ status: string; reason_code: string }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [globallyDisabledEventId],
  );
  assert.equal(globallyDisabledDecision.rows[0]?.status, 'suppressed');
  assert.equal(globallyDisabledDecision.rows[0]?.reason_code, 'provider_disabled');


  const shadowEventId = await insertEvent(4);
  const shadowGateway = makeGateway(true, 'Shadow response candidate.');
  const shadowConsumer = new ChannelDecisionOutboxConsumer({
    pool,
    session: identity(),
    workerId: workerId + '-shadow',
    decisionModel: shadowGateway.decisionModel,
    generationGateway: shadowGateway.generationGateway,
    maxEventAgeMs: 120_000,
    batchSize: 1,
    leaseMs: 240_000,
    deliveryMode: 'shadow',
  });
  const shadowBatch = await shadowConsumer.dispatchOnce(new AbortController().signal);
  assert.equal(shadowBatch.claimed, 1);
  assert.equal(shadowBatch.delivered, 1);
  assert.equal(shadowGateway.requests, 2, 'shadow mode runs the local gate and then paid generation');
  const shadowDecision = await pool.query<{
    status: string;
    reason_code: string;
    decision_payload: Record<string, unknown>;
  }>(
    'SELECT status, reason_code, decision_payload FROM channel_decisions WHERE outbox_event_id = $1',
    [shadowEventId],
  );
  assert.equal(shadowDecision.rows[0]?.status, 'suppressed');
  assert.equal(shadowDecision.rows[0]?.reason_code, 'shadow_mode');
  const shadowPayload = shadowDecision.rows[0]?.decision_payload;
  assert.equal(shadowPayload?.wouldSend, true);
  assert.deepEqual(shadowPayload?.provider, { name: 'openai', model: 'outbox-integration-fixture' });
  assert.deepEqual(shadowPayload?.usage, { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
    'only paid generation provider usage is billed and reported');
  assert.equal(typeof shadowPayload?.contentHash, 'string');
  assert.equal(String(shadowPayload?.contentHash).length, 64);
  assert.equal(JSON.stringify(shadowPayload).includes('Shadow response candidate.'), false,
    'candidate text is never persisted in the decision payload');
  assert.equal('rationale' in (shadowPayload ?? {}), false,
    'free-form model rationale is not persisted as operational telemetry');
  assert.equal('responseIntent' in (shadowPayload ?? {}), false,
    'free-form semantic intent is not persisted as operational telemetry');
  assert.equal('evidenceMessageIds' in (shadowPayload ?? {}), false,
    'chat message identifiers are not copied into operational telemetry');
  const shadowIntents = await pool.query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM response_send_intents WHERE outbox_event_id = $1',
    [shadowEventId],
  );
  assert.equal(Number(shadowIntents.rows[0]?.count), 0, 'shadow mode never creates a send intent');
  const shadowSnapshot = shadowConsumer.getSnapshot();
  assert.ok(shadowSnapshot.lastBatchCompletedAt);
  assert.ok(shadowSnapshot.lastSuccessfulBatchAt);
  assert.equal(shadowSnapshot.counters.claimed, 1);
  assert.equal(shadowSnapshot.counters.delivered, 1);

  await pool.query(
    'DELETE FROM outbox_consumer_deliveries WHERE consumer_name = $1 AND outbox_event_id = $2',
    [CONSUMER_NAME, shadowEventId],
  );
  const shadowRedelivery = await shadowConsumer.dispatchOnce(new AbortController().signal);
  assert.equal(shadowRedelivery.delivered, 1);
  assert.equal(shadowGateway.requests, 2, 'shadow redelivery is idempotent and never calls provider twice');

  const staleDelivery = await pool.query<{ outbox_event_id: string }>(
    `SELECT outbox_event_id FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [CONSUMER_NAME, staleEventId],
  );
  assert.equal(staleDelivery.rows.length, 0, 'stale chat remains in the durable outbox history without entering the AI delivery queue');

  const liveStreamId = 'stream-' + suffix;
  await pool.query(
    `UPDATE channel_stream_snapshots
        SET stream_status = 'live', stream_id = $3, observed_at = NOW()
      WHERE channel_id = $1 AND session_id = $2 AND session_generation = 1`,
    [channelId, sessionId, liveStreamId],
  );
  const transcriptText = 'Стример комментирует напряжённый игровой момент.';
  const transcriptEventId = await insertTranscriptEvent(
    liveStreamId,
    'tr_segment_' + suffix,
    transcriptText,
  );
  const transcriptGateway = makeGateway(true, 'A natural reply to the live commentary.');
  const transcriptConsumer = new ChannelDecisionOutboxConsumer({
    pool,
    session: identity(),
    workerId: workerId + '-transcript',
    decisionModel: transcriptGateway.decisionModel,
    generationGateway: transcriptGateway.generationGateway,
    maxEventAgeMs: 120_000,
    batchSize: 1,
    leaseMs: 240_000,
    deliveryMode: 'shadow',
    visionEnabled: true,
    streamMediaProvider: {
      async getTranscript() {
        return [{
          id: 'tr_recent_' + suffix,
          text: transcriptText,
          startedAt: new Date(Date.now() - 3_000).toISOString(),
          endedAt: new Date(Date.now() - 1_000).toISOString(),
          latencyMs: 100,
        }];
      },
      async captureFrame() {
        return { mimeType: 'image/jpeg', dataBase64: '/9j/2Q==' };
      },
    },
  });
  const transcriptBatch = await transcriptConsumer.dispatchOnce(new AbortController().signal);
  assert.equal(transcriptBatch.claimed, 1, 'the existing Runtime decision consumer claims finalized transcript opportunities');
  assert.equal(transcriptBatch.delivered, 1);
  assert.equal(transcriptGateway.requests, 2, 'a transcript opportunity uses one local decision and one paid generation');
  assert.ok(transcriptGateway.contexts.every((content) => content.includes('twitch.stream.transcript.finalized')));
  assert.ok(transcriptGateway.contexts.every((content) => content.includes(transcriptText)));
  assert.ok(transcriptGateway.contexts.every((content) => content.includes('"currentMessage":null')));

  const transcriptDecision = await pool.query<{ status: string; reason_code: string | null }>(
    'SELECT status, reason_code FROM channel_decisions WHERE outbox_event_id = $1',
    [transcriptEventId],
  );
  assert.equal(transcriptDecision.rows[0]?.status, 'suppressed');
  assert.ok(
    transcriptDecision.rows[0]?.reason_code === 'shadow_mode' ||
      transcriptDecision.rows[0]?.reason_code === 'rate_limit',
    'transcript opportunity completes under the same response policy; shadow mode never creates a send intent',
  );
  const transcriptIntentCount = await pool.query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM response_send_intents WHERE outbox_event_id = $1',
    [transcriptEventId],
  );
  assert.equal(Number(transcriptIntentCount.rows[0]?.count), 0);
  const transcriptDelivery = await pool.query<{ status: string }>(
    `SELECT status FROM outbox_consumer_deliveries
      WHERE consumer_name = $1 AND outbox_event_id = $2`,
    [CONSUMER_NAME, transcriptEventId],
  );
  assert.equal(transcriptDelivery.rows[0]?.status, 'delivered');
});
