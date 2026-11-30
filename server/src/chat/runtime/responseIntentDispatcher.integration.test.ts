import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../../db/client.js';
import { RuntimeSessionRepository } from './runtimeSessionRepository.js';
import { PostgresResponseIntentDispatcher } from './responseIntentDispatcher.js';
import type { TwitchChatSendQueue } from '../twitchChatSendQueue.js';

const suffix = randomUUID().replaceAll('-', '');
const botUserId = 'intent-failover-bot-' + suffix;
const broadcasterUserId = 'intent-failover-channel-' + suffix;
const channelLogin = 'intent_failover_' + suffix.slice(0, 16);
const sessions = new RuntimeSessionRepository(pool);

let ownerId: string | null = null;
let twitchAccountId: string | null = null;
let channelId: string | null = null;
let sessionId: string | null = null;
const outboxEventIds: string[] = [];

after(async () => {
  if (outboxEventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [outboxEventIds]).catch(() => undefined);
  }
  if (sessionId) {
    await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  }
  if (channelId) await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  if (twitchAccountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [twitchAccountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('ambiguous Twitch handoff and a killed sender are terminal and never replayed by a replacement Runtime', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) " +
      "VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [botUserId, 'intent_owner_' + suffix.slice(0, 10), 'Intent Failover Owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (" +
      "owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, " +
      "refresh_token_ciphertext, encryption_key_version, auth_status" +
      ") VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'intent-failover-v1', 'active') " +
      "RETURNING id",
    [
      ownerId,
      botUserId,
      'intent_bot_' + suffix.slice(0, 10),
      'Intent Failover Bot',
      Buffer.from('encrypted-access'),
      Buffer.from('encrypted-refresh'),
    ],
  );
  twitchAccountId = account.rows[0]!.id;

  const session = await sessions.claim({
    botUserId,
    broadcasterUserId,
    twitchAccountId,
    workerId: 'intent-runtime-a-' + suffix,
    channelLogin,
    channelDisplayName: 'Intent Failover Channel',
    leaseTtlMs: 120_000,
  });
  if (session === null) throw new Error('Failed to claim Runtime session for response intent test');
  sessionId = session.id;
  channelId = session.channelId;
  const responseSessionId = session.id;
  const responseSessionGeneration = session.generation;

  await pool.query(
    "UPDATE channel_sessions SET runtime_status = 'running', chat_status = 'connected' WHERE id = $1",
    [session.id],
  );
  await pool.query(
    "INSERT INTO channel_settings (channel_id, ai_config, participation_config) " +
      "VALUES ($1, '{\"enabled\":true}'::jsonb, '{}'::jsonb) " +
      "ON CONFLICT (channel_id) DO UPDATE SET " +
      "ai_config = EXCLUDED.ai_config, participation_config = EXCLUDED.participation_config",
    [session.channelId],
  );

  async function insertIntent(message: string): Promise<string> {
    const event = await pool.query<{ id: string }>(
      "INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload) " +
        "VALUES ('channel_session', $1, 'integration.chat.message', $2::jsonb) RETURNING id",
      [responseSessionId, JSON.stringify({ message: 'source event for ' + message })],
    );
    const eventId = event.rows[0]!.id;
    outboxEventIds.push(eventId);

    const decision = await pool.query<{ id: string }>(
      "INSERT INTO channel_decisions (outbox_event_id, channel_session_id, session_generation, status, reason_code) " +
        "VALUES ($1, $2, $3, 'intent_created', 'integration_fixture') RETURNING id",
      [eventId, responseSessionId, responseSessionGeneration],
    );
    const intent = await pool.query<{ id: string }>(
      "INSERT INTO response_send_intents (" +
        "decision_id, outbox_event_id, channel_session_id, session_generation, " +
        "message, content_hash, directly_addressed, status" +
        ") VALUES ($1, $2, $3, $4, $5, $6, TRUE, 'pending') RETURNING id",
      [
        decision.rows[0]!.id,
        eventId,
        responseSessionId,
        responseSessionGeneration,
        message,
        createHash('sha256').update(message).digest('hex'),
      ],
    );
    return intent.rows[0]!.id;
  }

  const ambiguousIntentId = await insertIntent('One message with an ambiguous network result');
  let networkHandoffs = 0;
  const ambiguousQueue = {
    enqueue: async (
      _input: unknown,
      options?: { onDispatchStart?: () => void },
    ) => {
      networkHandoffs += 1;
      options?.onDispatchStart?.();
      throw Object.assign(new Error('Connection reset after Twitch request handoff'), {
        code: 'network_error',
      });
    },
  } as unknown as TwitchChatSendQueue;

  const firstProcess = new PostgresResponseIntentDispatcher(pool, 'intent-runtime-process-a');
  await firstProcess.dispatchOne(session, ambiguousQueue);
  assert.equal(networkHandoffs, 1);

  const ambiguousState = await pool.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
    'SELECT status, attempt_count, last_error_code FROM response_send_intents WHERE id = $1',
    [ambiguousIntentId],
  );
  assert.equal(ambiguousState.rows[0]?.status, 'unknown');
  assert.equal(Number(ambiguousState.rows[0]?.attempt_count), 1);
  assert.equal(ambiguousState.rows[0]?.last_error_code, 'network_error');

  const replacementProcess = new PostgresResponseIntentDispatcher(pool, 'intent-runtime-process-b');
  const replacementQueue = {
    enqueue: async () => {
      networkHandoffs += 1;
      throw new Error('A terminal intent must never reach the Twitch transport again');
    },
  } as unknown as TwitchChatSendQueue;
  await replacementProcess.dispatchOne(session, replacementQueue);
  assert.equal(networkHandoffs, 1, 'a replacement Runtime must not retry an ambiguous post-handoff send');

  const interruptedIntentId = await insertIntent('A message interrupted after the durable dispatch claim');
  await pool.query(
    "UPDATE response_send_intents " +
      "SET status = 'dispatching', attempt_count = 1, lease_owner = 'killed-sender-process', " +
      "lease_until = CLOCK_TIMESTAMP() - INTERVAL '1 second', " +
      "dispatch_started_at = CLOCK_TIMESTAMP(), updated_at = CLOCK_TIMESTAMP() " +
      "WHERE id = $1 AND status = 'pending'",
    [interruptedIntentId],
  );

  const recoveryProcess = new PostgresResponseIntentDispatcher(pool, 'intent-runtime-process-c');
  await recoveryProcess.dispatchOne(session, replacementQueue);
  assert.equal(networkHandoffs, 1, 'an expired dispatch is unknown, not a retry candidate');

  const interruptedState = await pool.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
    'SELECT status, attempt_count, last_error_code FROM response_send_intents WHERE id = $1',
    [interruptedIntentId],
  );
  assert.equal(interruptedState.rows[0]?.status, 'unknown');
  assert.equal(Number(interruptedState.rows[0]?.attempt_count), 1);
  assert.equal(interruptedState.rows[0]?.last_error_code, 'dispatch_interrupted');
});
