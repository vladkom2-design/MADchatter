import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../../db/client.js';
import { RuntimeSessionRepository } from './runtimeSessionRepository.js';
import { PostgresResponseIntentDispatcher } from './responseIntentDispatcher.js';
import { enqueueAIChatSend } from './postgresTwitchChatSendDispatcher.js';
import { TwitchChatSendQueueError, type TwitchChatSendQueue } from '../twitchChatSendQueue.js';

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
const senderChildren: ChildProcess[] = [];

function senderWorkerSource(): string {
  const dbUrl = new URL('../../db/client.js', import.meta.url).href;
  const dispatcherUrl = new URL('./responseIntentDispatcher.js', import.meta.url).href;
  return `
    const [{ pool, closeDatabase }, { PostgresResponseIntentDispatcher }] = await Promise.all([
      import(${JSON.stringify(dbUrl)}),
      import(${JSON.stringify(dispatcherUrl)})
    ]);
    const input = JSON.parse(process.env.MC_INTERRUPTED_SENDER_INPUT);
    input.identity.leaseUntil = new Date(input.identity.leaseUntil);
    const queue = {
      enqueue: async (_message, options) => {
        await options?.onDispatchStart?.();
        process.stdout.write('transport-handoff');
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      }
    };
    await new PostgresResponseIntentDispatcher(pool, input.workerId).dispatchOne(input.identity, queue);
    await closeDatabase();
  `;
}

function startSenderChild(identity: unknown, workerId: string): ChildProcess {
  const child = spawn(process.execPath, ['--input-type=module', '-e', senderWorkerSource()], {
    env: {
      ...process.env,
      MC_INTERRUPTED_SENDER_INPUT: JSON.stringify({ identity, workerId }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  senderChildren.push(child);
  return child;
}

function waitForHandoff(child: ChildProcess): Promise<void> {
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) throw new Error('Sender process stdio pipes were not created');
  return new Promise<void>((resolve, reject) => {
    let output = '';
    let errorOutput = '';
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Sender did not reach transport handoff: ' + errorOutput));
    }, 15_000);
    const onData = (chunk: Buffer | string) => {
      output += String(chunk);
      if (!output.includes('transport-handoff')) return;
      cleanup();
      resolve();
    };
    const onErrorData = (chunk: Buffer | string) => { errorOutput += String(chunk); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error('Sender exited before transport handoff (' + code + '/' + signal + '): ' + errorOutput));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      stdout.removeListener('data', onData);
      stderr.removeListener('data', onErrorData);
      child.removeListener('exit', onExit);
    };
    stdout.on('data', onData);
    stderr.on('data', onErrorData);
    child.once('exit', onExit);
  });
}

function waitForSenderExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

after(async () => {
  for (const child of senderChildren) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.all(senderChildren.map(waitForSenderExit));
  if (outboxEventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [outboxEventIds]).catch(() => undefined);
  }
  if (sessionId) {
    await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  }
  if (channelId) await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  if (twitchAccountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [twitchAccountId]).catch(() => undefined);
  await pool.query('DELETE FROM twitch_chat_send_lanes WHERE bot_user_id = $1', [botUserId]).catch(() => undefined);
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
    const intentId = intent.rows[0]!.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await enqueueAIChatSend(client, {
        responseSendIntentId: intentId,
        sessionId: responseSessionId,
        sessionGeneration: responseSessionGeneration,
        message,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return intentId;
  }

  const ambiguousIntentId = await insertIntent('One message with an ambiguous network result');
  let networkHandoffs = 0;
  const ambiguousQueue = {
    enqueue: async (
      _input: unknown,
      options?: { onDispatchStart?: () => void | Promise<void> },
    ) => {
      await options?.onDispatchStart?.();
      networkHandoffs += 1;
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
  const killedSender = startSenderChild(session, 'killed-sender-process');
  await waitForHandoff(killedSender);
  killedSender.kill('SIGKILL');
  await waitForSenderExit(killedSender);

  await pool.query(
    "UPDATE twitch_chat_send_queue " +
      "SET lease_until = CLOCK_TIMESTAMP() - INTERVAL '1 second', updated_at = CLOCK_TIMESTAMP() " +
      "WHERE response_send_intent_id = $1 AND status = 'dispatching'",
    [interruptedIntentId],
  );
  await pool.query(
    "UPDATE twitch_chat_send_lanes " +
      "SET lease_until = CLOCK_TIMESTAMP() - INTERVAL '1 second', updated_at = CLOCK_TIMESTAMP() " +
      "WHERE active_message_id = (SELECT id FROM twitch_chat_send_queue WHERE response_send_intent_id = $1)",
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

  // Both sources reserve the same bot lane. The AI row is inserted first; the
  // manual command must wait for it even when a second dispatcher polls.
  const fifoAIIntentId = await insertIntent('AI message must precede manual message');
  const manualRequestId = randomUUID();

  const order: string[] = [];
  let releaseAI!: () => void;
  let enteredAI!: () => void;
  const aiEntered = new Promise<void>(resolve => { enteredAI = resolve; });
  const aiGate = new Promise<void>(resolve => { releaseAI = resolve; });
  const aiQueue = {
    enqueue: async (
      input: { message: string },
      options?: { onDispatchStart?: () => void | Promise<void> },
    ) => {
      await options?.onDispatchStart?.();
      order.push(input.message);
      enteredAI();
      await aiGate;
      return { status: 'sent', messageId: 'fifo-ai-sent', isSent: true, dropReason: null };
    },
  } as unknown as TwitchChatSendQueue;
  const manualQueue = {
    enqueue: async (
      input: { message: string },
      options?: { onDispatchStart?: () => void | Promise<void> },
    ) => {
      await options?.onDispatchStart?.();
      order.push(input.message);
      return { status: 'sent', messageId: 'fifo-manual-sent', isSent: true, dropReason: null };
    },
  } as unknown as TwitchChatSendQueue;

  const workerA = new PostgresResponseIntentDispatcher(pool, 'fifo-runtime-a');
  const workerB = new PostgresResponseIntentDispatcher(pool, 'fifo-runtime-b');
  const firstSend = workerA.dispatchOne(session, aiQueue);
  await aiEntered;

  const manualAbort = new AbortController();
  const manualSubmission = workerB.enqueueManual(
    session,
    { requestId: manualRequestId, message: 'Manual message must follow AI message' },
    manualQueue,
    manualAbort.signal,
  );
  const cancelManualWait = setTimeout(() => manualAbort.abort(), 150);
  await assert.rejects(
    manualSubmission,
    (error: unknown) => error instanceof TwitchChatSendQueueError && error.code === 'cancelled',
  );
  clearTimeout(cancelManualWait);
  assert.deepEqual(order, ['AI message must precede manual message'],
    'a second worker cannot overtake the currently leased AI send');
  releaseAI();
  await firstSend;
  await workerB.dispatchOne(session, manualQueue);
  assert.deepEqual(order, [
    'AI message must precede manual message',
    'Manual message must follow AI message',
  ]);

  const fifoStates = await pool.query<{ source_type: string; sequence_number: string; status: string }>(
    "SELECT source_type, sequence_number::text, status FROM twitch_chat_send_queue " +
      "WHERE bot_user_id = $1 AND (source_id = $2 OR response_send_intent_id = $3) ORDER BY sequence_number",
    [botUserId, manualRequestId, fifoAIIntentId],
  );
  assert.deepEqual(fifoStates.rows.map(row => [row.source_type, row.sequence_number, row.status]), [
    ['ai', '3', 'sent'],
    ['manual', '4', 'sent'],
  ]);
});
