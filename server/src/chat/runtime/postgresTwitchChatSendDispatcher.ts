import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import {
  TwitchChatSendQueueError,
  type TwitchChatSendQueue,
} from '../twitchChatSendQueue.js';
import type { TwitchChatSendInput, TwitchChatSendResult } from '../helixChatSender.js';

export interface DurableTwitchChatSendEnqueueInput extends TwitchChatSendInput {
  requestId: string;
}

export type DurableTwitchChatSendCommandResult =
  | TwitchChatSendResult
  | { status: 'queued'; sendId: string };

export interface TwitchChatSendDispatcherSnapshot {
  inFlight: boolean;
  sent: number;
  dropped: number;
  unknown: number;
  lastErrorCode: string | null;
}

interface LaneRow {
  bot_user_id: string;
  active_message_id: string | null;
  lease_owner: string | null;
  claim_token: string | null;
  lease_epoch: string;
  lease_until: Date | null;
  lease_active: boolean;
}

interface ClaimedSend {
  id: string;
  bot_user_id: string;
  source_type: 'manual' | 'ai';
  response_send_intent_id: string | null;
  message: string;
  reply_parent_message_id: string | null;
  claim_token: string;
  lease_epoch: string;
  parent_lease_until: Date;
}

interface StatusRow {
  status: 'queued' | 'dispatching' | 'sent' | 'dropped' | 'unknown' | 'cancelled';
  twitch_message_id: string | null;
  last_error_code: string | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function allocateSequence(client: PoolClient, botUserId: string): Promise<string> {
  const result = await client.query<{ last_sequence: string }>(
    `INSERT INTO twitch_chat_send_lanes (bot_user_id, last_sequence)
     VALUES ($1, 1)
     ON CONFLICT (bot_user_id)
     DO UPDATE SET last_sequence = twitch_chat_send_lanes.last_sequence + 1,
                   updated_at = clock_timestamp()
     RETURNING last_sequence::text`,
    [botUserId],
  );
  const sequence = result.rows[0]?.last_sequence;
  if (!sequence) throw new Error('Sender lane sequence allocation returned no row');
  return sequence;
}

/** Atomically appends the AI intent to the same bot-ID lane as manual sends. */
export async function enqueueAIChatSend(
  client: PoolClient,
  input: { responseSendIntentId: string; sessionId: string; sessionGeneration: number; message: string },
): Promise<void> {
  const existing = await client.query(
    `SELECT 1 FROM twitch_chat_send_queue WHERE source_type = 'ai' AND source_id = $1 LIMIT 1`,
    [input.responseSendIntentId],
  );
  if (existing.rowCount) return;

  const identity = await client.query<{ bot_user_id: string; broadcaster_user_id: string }>(
    `SELECT account.twitch_user_id AS bot_user_id, channel.broadcaster_id AS broadcaster_user_id
       FROM channel_sessions AS session
       JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
       JOIN channels AS channel ON channel.id = session.channel_id
       JOIN app_users AS owner ON owner.id = account.owner_id
      WHERE session.id = $1 AND session.generation = $2
        AND session.desired_state = 'running' AND session.runtime_status = 'running'
        AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp()
        AND account.revoked_at IS NULL AND account.auth_status = 'active'
        AND owner.status = 'active'`,
    [input.sessionId, input.sessionGeneration],
  );
  const account = identity.rows[0];
  if (!account) throw new Error('Cannot enqueue an AI send without the owning Twitch identity');

  const sequence = await allocateSequence(client, account.bot_user_id);
  await client.query(
    `INSERT INTO twitch_chat_send_queue (
       bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
       sequence_number, source_type, source_id, response_send_intent_id, message, status
     ) VALUES ($1, $2, $3, $4, $5, 'ai', $6, $6, $7, 'queued')`,
    [account.bot_user_id, account.broadcaster_user_id, input.sessionId,
      input.sessionGeneration, sequence, input.responseSendIntentId, input.message],
  );
}

export class PostgresTwitchChatSendDispatcher {
  private inFlight: Promise<void> | null = null;
  private sent = 0;
  private dropped = 0;
  private unknown = 0;
  private lastErrorCode: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly workerId: string,
    private readonly leaseMs = 120_000,
    private readonly applicationEnabled = true,
  ) {
    if (!workerId.trim() || workerId.length > 160 ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 900_000) {
      throw new Error('Invalid Twitch chat sender dispatcher configuration');
    }
  }

  getSnapshot(): TwitchChatSendDispatcherSnapshot {
    return { inFlight: this.inFlight !== null, sent: this.sent, dropped: this.dropped,
      unknown: this.unknown, lastErrorCode: this.lastErrorCode };
  }

  dispatchOne(session: RuntimeSessionIdentity, queue: TwitchChatSendQueue, signal?: AbortSignal): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const task = this.dispatch(session, queue, signal).finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  async waitForIdle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  async enqueueManual(
    session: RuntimeSessionIdentity,
    input: DurableTwitchChatSendEnqueueInput,
    queue: TwitchChatSendQueue,
    signal?: AbortSignal,
  ): Promise<DurableTwitchChatSendCommandResult> {
    if (!UUID_PATTERN.test(input.requestId) || typeof input.message !== 'string' ||
        input.message.trim().length === 0 || [...input.message].length > 500 ||
        (input.replyParentMessageId !== undefined &&
          (typeof input.replyParentMessageId !== 'string' || input.replyParentMessageId.trim().length === 0 ||
            input.replyParentMessageId.length > 256))) {
      throw new TwitchChatSendQueueError('invalid_message');
    }
    const sendId = await this.insertManual(session, input);
    // The durable command survives an HTTP/browser disconnect; only the
    // response wait is cancellable by the caller.
    await this.dispatchOne(session, queue).catch((error: unknown) => {
      this.lastErrorCode = error instanceof Error && 'code' in error
        ? String((error as { code: unknown }).code).slice(0, 80) : 'sender_dispatch_failed';
    });
    return this.waitForResult(sendId, signal);
  }

  private async insertManual(
    session: RuntimeSessionIdentity,
    input: DurableTwitchChatSendEnqueueInput,
  ): Promise<string> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ bot_user_id: string }>(
        `SELECT account.twitch_user_id AS bot_user_id
           FROM channel_sessions AS session
           JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
           JOIN app_users AS owner ON owner.id = account.owner_id
           JOIN channels AS channel ON channel.id = session.channel_id
          WHERE session.id = $1 AND session.generation = $2
            AND session.lease_owner = $3 AND session.lease_until > clock_timestamp()
            AND session.desired_state = 'running' AND session.runtime_status = 'running'
            AND session.chat_status = 'connected'
            AND account.auth_status = 'active' AND account.revoked_at IS NULL
            AND owner.status = 'active' AND channel.broadcaster_id = $4
          FOR UPDATE OF session, account`,
        [session.id, session.generation, session.leaseOwner, session.broadcasterUserId],
      );
      const botUserId = current.rows[0]?.bot_user_id;
      if (!botUserId) throw new TwitchChatSendQueueError('closed');

      const existing = await client.query<{
        id: string;
        channel_session_id: string;
        session_generation: number | string;
        message: string;
        reply_parent_message_id: string | null;
      }>(
        `SELECT id, channel_session_id, session_generation, message, reply_parent_message_id
           FROM twitch_chat_send_queue
          WHERE bot_user_id = $1 AND source_type = 'manual' AND source_id = $2
          LIMIT 1 FOR UPDATE`,
        [botUserId, input.requestId],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        if (row.channel_session_id !== session.id ||
            Number(row.session_generation) !== session.generation ||
            row.message !== input.message ||
            row.reply_parent_message_id !== (input.replyParentMessageId ?? null)) {
          throw new TwitchChatSendQueueError('invalid_message');
        }
        await client.query('COMMIT');
        return row.id;
      }

      const sequence = await allocateSequence(client, botUserId);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO twitch_chat_send_queue (
           bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
           sequence_number, source_type, source_id, message, reply_parent_message_id, status
         ) VALUES ($1, $2, $3, $4, $5, 'manual', $6, $7, $8, 'queued')
         RETURNING id`,
        [botUserId, session.broadcasterUserId, session.id, session.generation,
          sequence, input.requestId, input.message, input.replyParentMessageId ?? null],
      );
      const row = inserted.rows[0];
      if (!row) throw new Error('Manual Twitch chat queue insert returned no row');
      await client.query('COMMIT');
      return row.id;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (typeof error === 'object' && error !== null && 'code' in error &&
          (error as { code: unknown }).code === '23505') {
        const existing = await this.pool.query<{
          id: string;
          bot_user_id: string;
          channel_session_id: string;
          session_generation: number | string;
          message: string;
          reply_parent_message_id: string | null;
        }>(
          `SELECT id, bot_user_id, channel_session_id, session_generation, message, reply_parent_message_id
             FROM twitch_chat_send_queue
            WHERE bot_user_id = (
                    SELECT twitch_user_id FROM twitch_accounts WHERE id = $1
                  )
              AND source_type = 'manual' AND source_id = $2
            LIMIT 1`,
          [session.twitchAccountId, input.requestId],
        );
        const duplicate = existing.rows[0];
        if (duplicate) {
          if (duplicate.channel_session_id !== session.id ||
              Number(duplicate.session_generation) !== session.generation ||
              duplicate.message !== input.message ||
              duplicate.reply_parent_message_id !== (input.replyParentMessageId ?? null)) {
            throw new TwitchChatSendQueueError('invalid_message');
          }
          return duplicate.id;
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async waitForResult(sendId: string, signal?: AbortSignal): Promise<DurableTwitchChatSendCommandResult> {
    const deadline = Date.now() + 17_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new TwitchChatSendQueueError('cancelled');
      const result = await this.pool.query<StatusRow>(
        `SELECT status, twitch_message_id, last_error_code
           FROM twitch_chat_send_queue WHERE id = $1`,
        [sendId],
      );
      const row = result.rows[0];
      if (!row) throw new TwitchChatSendQueueError('closed');
      if (row.status === 'sent' && row.twitch_message_id) {
        return { status: 'sent', messageId: row.twitch_message_id, isSent: true, dropReason: null };
      }
      if (row.status === 'dropped') {
        return { status: 'dropped', messageId: null, isSent: false,
          dropReason: { code: row.last_error_code ?? 'send_dropped', message: null } };
      }
      if (row.status === 'unknown') throw new TwitchChatSendQueueError('send_result_unknown');
      if (row.status === 'cancelled') throw new TwitchChatSendQueueError('closed');
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 100);
        const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
          reject(new TwitchChatSendQueueError('cancelled')); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
    return { status: 'queued', sendId };
  }

  private async dispatch(session: RuntimeSessionIdentity, queue: TwitchChatSendQueue, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const claim = await this.claim(session);
    if (!claim) return;

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    if (signal?.aborted) controller.abort();

    let dispatchStarted = false;
    let renewalActive = true;
    let renewalInFlight = false;
    const renewalTimer = setInterval(() => {
      if (!renewalActive || renewalInFlight || controller.signal.aborted) return;
      renewalInFlight = true;
      void this.renew(claim, session).then((renewed) => { if (!renewed) controller.abort(); })
        .catch(() => controller.abort()).finally(() => { renewalInFlight = false; });
    }, Math.max(5_000, Math.floor(this.leaseMs / 3)));
    renewalTimer.unref();

    try {
      const result = await queue.enqueue(
        { message: claim.message, ...(claim.reply_parent_message_id
          ? { replyParentMessageId: claim.reply_parent_message_id } : {}) },
        {
          signal: controller.signal,
          onDispatchStart: async () => {
            let marked = false;
            try { marked = await this.markDispatchStarted(claim); }
            catch { throw new TwitchChatSendQueueError('send_claim_lost'); }
            if (!marked) throw new TwitchChatSendQueueError('send_claim_lost');
            dispatchStarted = true;
          },
        },
      );
      await this.finish(claim, result.status === 'sent'
        ? { status: 'sent', messageId: result.messageId, errorCode: null }
        : { status: 'dropped', messageId: null, errorCode: result.dropReason.code.slice(0, 80) });
    } catch (error) {
      const errorCode = error instanceof TwitchChatSendQueueError ? error.code
        : error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string'
          ? String((error as { code: unknown }).code).slice(0, 80) : 'send_result_unknown';
      const beforeHandoff = !dispatchStarted && (
        ['rate_limit_unavailable', 'closed', 'cancelled', 'queue_full', 'send_claim_lost'].includes(errorCode)
      );
      if (beforeHandoff) await this.releaseBeforeHandoff(claim, errorCode);
      else {
        await this.finish(claim, { status: 'unknown', messageId: null, errorCode }).catch(() => false);
        this.lastErrorCode = errorCode;
      }
    } finally {
      renewalActive = false;
      clearInterval(renewalTimer);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  private async claim(session: RuntimeSessionIdentity): Promise<ClaimedSend | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const account = await client.query<{ bot_user_id: string }>(
        `SELECT twitch_user_id AS bot_user_id FROM twitch_accounts
          WHERE id = $1 AND revoked_at IS NULL AND auth_status = 'active'`,
        [session.twitchAccountId],
      );
      const botUserId = account.rows[0]?.bot_user_id;
      if (!botUserId) { await client.query('COMMIT'); return null; }

      await client.query(
        `INSERT INTO twitch_chat_send_lanes (bot_user_id, last_sequence)
         VALUES ($1, 0) ON CONFLICT (bot_user_id) DO NOTHING`,
        [botUserId],
      );
      const laneResult = await client.query<LaneRow>(
        `SELECT bot_user_id, active_message_id::text, lease_owner, claim_token::text,
                lease_epoch::text, lease_until, (lease_until > clock_timestamp()) AS lease_active
           FROM twitch_chat_send_lanes WHERE bot_user_id = $1 FOR UPDATE`,
        [botUserId],
      );
      const lane = laneResult.rows[0];
      if (!lane) { await client.query('COMMIT'); return null; }
      if (lane.active_message_id && lane.lease_active) {
        await client.query('COMMIT');
        return null;
      }

      if (lane.active_message_id) await this.recoverExpiredLane(client, lane);

      const cancelled = await client.query<{ response_send_intent_id: string | null }>(
        `WITH cancelled AS (
           UPDATE twitch_chat_send_queue AS queued
              SET status = 'cancelled', last_error_code = 'policy_or_session_changed',
                  updated_at = clock_timestamp()
            WHERE queued.bot_user_id = $1 AND queued.status = 'queued'
              AND NOT EXISTS (
                SELECT 1
                  FROM channel_sessions AS current_session
                  JOIN twitch_accounts AS current_account ON current_account.id = current_session.twitch_account_id
                  JOIN app_users AS owner ON owner.id = current_account.owner_id
                  JOIN channels AS channel ON channel.id = current_session.channel_id
                  LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
                 WHERE current_session.id = queued.channel_session_id
                   AND current_session.generation = queued.session_generation
                   AND current_session.id = $2
                   AND current_session.lease_owner = $3
                   AND current_session.desired_state = 'running'
                   AND current_session.runtime_status = 'running'
                   AND current_session.chat_status = 'connected'
                   AND current_session.lease_until > clock_timestamp()
                   AND current_account.twitch_user_id = queued.bot_user_id
                   AND current_account.revoked_at IS NULL AND current_account.auth_status = 'active'
                   AND owner.status = 'active'
                   AND channel.broadcaster_id = queued.broadcaster_user_id
                   AND (
                     queued.source_type = 'manual'
                     OR (
                       $4::boolean = TRUE
                       AND COALESCE(settings.ai_config->'enabled', 'false'::jsonb) = 'true'::jsonb
                       AND COALESCE(settings.participation_config->'globalStop', 'false'::jsonb) <> 'true'::jsonb
                       AND COALESCE(settings.participation_config->'botsGlobalStop', 'false'::jsonb) <> 'true'::jsonb
                       AND (
                         COALESCE(settings.participation_config->>'manualMode',
                                  settings.participation_config->>'participationManualMode', 'auto') = 'auto'
                         OR EXISTS (SELECT 1 FROM response_send_intents i
                                     WHERE i.id = queued.response_send_intent_id AND i.directly_addressed = TRUE)
                       )
                     )
                   )
              )
            RETURNING response_send_intent_id
         )
         SELECT response_send_intent_id FROM cancelled WHERE response_send_intent_id IS NOT NULL`,
        [botUserId, session.id, session.leaseOwner, this.applicationEnabled],
      );
      for (const row of cancelled.rows) {
        await client.query(
          `UPDATE response_send_intents SET status = 'cancelled', lease_owner = NULL, lease_until = NULL,
             last_error_code = 'policy_or_session_changed', updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'pending'`,
          [row.response_send_intent_id],
        );
      }

      const selected = await client.query<ClaimedSend>(
        `SELECT queued.id, queued.bot_user_id, queued.source_type, queued.response_send_intent_id,
                queued.message, queued.reply_parent_message_id,
                current_session.lease_until AS parent_lease_until
           FROM twitch_chat_send_queue AS queued
           JOIN channel_sessions AS current_session ON current_session.id = queued.channel_session_id
           JOIN twitch_accounts AS current_account ON current_account.id = current_session.twitch_account_id
           JOIN app_users AS owner ON owner.id = current_account.owner_id
           LEFT JOIN channel_settings AS settings ON settings.channel_id = current_session.channel_id
          WHERE queued.bot_user_id = $1 AND queued.status = 'queued'
            AND queued.channel_session_id = $2 AND queued.session_generation = $3
            AND current_session.lease_owner = $4 AND current_session.generation = queued.session_generation
            AND current_session.desired_state = 'running' AND current_session.runtime_status = 'running'
            AND current_session.chat_status = 'connected' AND current_session.lease_until > clock_timestamp()
            AND current_account.twitch_user_id = queued.bot_user_id
            AND current_account.auth_status = 'active' AND current_account.revoked_at IS NULL
            AND owner.status = 'active'
            AND (
              queued.source_type = 'manual'
              OR (
                $5::boolean = TRUE
                AND COALESCE(settings.ai_config->'enabled', 'false'::jsonb) = 'true'::jsonb
                AND COALESCE(settings.participation_config->'globalStop', 'false'::jsonb) <> 'true'::jsonb
                AND COALESCE(settings.participation_config->'botsGlobalStop', 'false'::jsonb) <> 'true'::jsonb
                AND (
                  COALESCE(settings.participation_config->>'manualMode',
                           settings.participation_config->>'participationManualMode', 'auto') = 'auto'
                  OR EXISTS (SELECT 1 FROM response_send_intents i
                              WHERE i.id = queued.response_send_intent_id AND i.directly_addressed = TRUE)
                )
              )
            )
          ORDER BY queued.sequence_number ASC
          LIMIT 1
          FOR UPDATE OF queued SKIP LOCKED`,
        [botUserId, session.id, session.generation, session.leaseOwner, this.applicationEnabled],
      );
      const row = selected.rows[0];
      if (!row) { await client.query('COMMIT'); return null; }

      const token = randomUUID();
      const epoch = (BigInt(lane.lease_epoch) + 1n).toString();
      const updated = await client.query(
        `UPDATE twitch_chat_send_queue
            SET status = 'dispatching', attempt_count = attempt_count + 1,
                lease_owner = $2, claim_token = $3, lease_epoch = $4,
                lease_until = LEAST(clock_timestamp() + ($5::bigint * INTERVAL '1 millisecond'), $6::timestamptz),
                updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'queued' AND attempt_count = 0`,
        [row.id, this.workerId, token, epoch, this.leaseMs, row.parent_lease_until],
      );
      if (updated.rowCount !== 1) { await client.query('COMMIT'); return null; }
      await client.query(
        `UPDATE twitch_chat_send_lanes
            SET active_message_id = $2, lease_owner = $3, claim_token = $4, lease_epoch = $5,
                lease_until = LEAST(clock_timestamp() + ($6::bigint * INTERVAL '1 millisecond'), $7::timestamptz),
                updated_at = clock_timestamp()
          WHERE bot_user_id = $1`,
        [botUserId, row.id, this.workerId, token, epoch, this.leaseMs, row.parent_lease_until],
      );
      if (row.response_send_intent_id) {
        const intent = await client.query(
          `UPDATE response_send_intents
              SET status = 'dispatching', attempt_count = 1, lease_owner = $2,
                  lease_until = clock_timestamp() + ($3::bigint * INTERVAL '1 millisecond'),
                  updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'pending' AND attempt_count = 0`,
          [row.response_send_intent_id, this.workerId, this.leaseMs],
        );
        if (intent.rowCount !== 1) throw new Error('Response intent was not pending when sender claimed it');
      }
      await client.query('COMMIT');
      return { ...row, claim_token: token, lease_epoch: epoch };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  private async recoverExpiredLane(client: PoolClient, lane: LaneRow): Promise<void> {
    const old = await client.query<{ response_send_intent_id: string | null; dispatch_started_at: Date | null }>(
      `SELECT response_send_intent_id, dispatch_started_at
         FROM twitch_chat_send_queue
        WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
          AND claim_token = $3 AND lease_epoch = $4`,
      [lane.active_message_id, lane.lease_owner, lane.claim_token, lane.lease_epoch],
    );
    if (old.rows[0]) {
      const wasHandedOff = old.rows[0].dispatch_started_at !== null;
      const nextStatus = wasHandedOff ? 'unknown' : 'queued';
      const code = wasHandedOff ? 'dispatch_interrupted' : 'dispatch_interrupted_before_handoff';
      await client.query(
        `UPDATE twitch_chat_send_queue
            SET status = $2, attempt_count = CASE WHEN $2 = 'queued' THEN 0 ELSE attempt_count END,
                lease_owner = NULL, claim_token = NULL, lease_until = NULL,
                dispatch_started_at = CASE WHEN $2 = 'queued' THEN NULL ELSE dispatch_started_at END,
                last_error_code = $3, updated_at = clock_timestamp()
          WHERE id = $1`,
        [lane.active_message_id, nextStatus, code],
      );
      if (old.rows[0].response_send_intent_id) {
        await client.query(
          `UPDATE response_send_intents
              SET status = $2, attempt_count = CASE WHEN $2 = 'pending' THEN 0 ELSE attempt_count END,
                  lease_owner = NULL, lease_until = NULL,
                  dispatch_started_at = CASE WHEN $2 = 'pending' THEN NULL ELSE dispatch_started_at END,
                  last_error_code = $3, updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'dispatching'`,
          [old.rows[0].response_send_intent_id, wasHandedOff ? 'unknown' : 'pending', code],
        );
      }
      if (wasHandedOff) this.unknown += 1;
    }
    await client.query(
      `UPDATE twitch_chat_send_lanes
          SET active_message_id = NULL, lease_owner = NULL, claim_token = NULL,
              lease_until = NULL, updated_at = clock_timestamp()
        WHERE bot_user_id = $1`,
      [lane.bot_user_id],
    );
  }

  private async renew(claim: ClaimedSend, session: RuntimeSessionIdentity): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lane = await client.query(
        `UPDATE twitch_chat_send_lanes
            SET lease_until = LEAST(
                  clock_timestamp() + ($6::bigint * INTERVAL '1 millisecond'),
                  (SELECT parent.lease_until FROM channel_sessions AS parent
                    WHERE parent.id = $7 AND parent.generation = $8 AND parent.lease_owner = $9
                      AND parent.desired_state = 'running' AND parent.runtime_status = 'running'
                      AND parent.chat_status = 'connected' AND parent.lease_until > clock_timestamp())
                ),
                updated_at = clock_timestamp()
          WHERE bot_user_id = $1 AND active_message_id = $2 AND lease_owner = $3
            AND claim_token = $4 AND lease_epoch = $5 AND lease_until > clock_timestamp()
            AND EXISTS (
              SELECT 1 FROM channel_sessions AS parent
               WHERE parent.id = $7 AND parent.generation = $8 AND parent.lease_owner = $9
                 AND parent.desired_state = 'running' AND parent.runtime_status = 'running'
                 AND parent.chat_status = 'connected' AND parent.lease_until > clock_timestamp()
            )`,
        [claim.bot_user_id, claim.id, this.workerId, claim.claim_token, claim.lease_epoch,
          this.leaseMs, session.id, session.generation, session.leaseOwner],
      );
      if (lane.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      const row = await client.query(
        `UPDATE twitch_chat_send_queue
            SET lease_until = LEAST(
                  clock_timestamp() + ($6::bigint * INTERVAL '1 millisecond'),
                  (SELECT parent.lease_until FROM channel_sessions AS parent
                    WHERE parent.id = $7 AND parent.generation = $8 AND parent.lease_owner = $9
                      AND parent.desired_state = 'running' AND parent.runtime_status = 'running'
                      AND parent.chat_status = 'connected' AND parent.lease_until > clock_timestamp())
                ),
                updated_at = clock_timestamp()
          WHERE id = $1 AND bot_user_id = $2 AND status = 'dispatching' AND lease_owner = $3
            AND claim_token = $4 AND lease_epoch = $5 AND lease_until > clock_timestamp()
            AND EXISTS (
              SELECT 1 FROM channel_sessions AS parent
               WHERE parent.id = $7 AND parent.generation = $8 AND parent.lease_owner = $9
                 AND parent.desired_state = 'running' AND parent.runtime_status = 'running'
                 AND parent.chat_status = 'connected' AND parent.lease_until > clock_timestamp()
            )`,
        [claim.id, claim.bot_user_id, this.workerId, claim.claim_token, claim.lease_epoch,
          this.leaseMs, session.id, session.generation, session.leaseOwner],
      );
      if (row.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      if (claim.response_send_intent_id) {
        const intent = await client.query(
          `UPDATE response_send_intents SET lease_until = clock_timestamp() + ($3::bigint * INTERVAL '1 millisecond'),
             updated_at = clock_timestamp() WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2`,
          [claim.response_send_intent_id, this.workerId, this.leaseMs],
        );
        if (intent.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  private async markDispatchStarted(claim: ClaimedSend): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lane = await client.query(
        `SELECT 1 FROM twitch_chat_send_lanes
          WHERE bot_user_id = $1 AND active_message_id = $2 AND lease_owner = $3
            AND claim_token = $4 AND lease_epoch = $5 AND lease_until > clock_timestamp()
          FOR UPDATE`,
        [claim.bot_user_id, claim.id, this.workerId, claim.claim_token, claim.lease_epoch],
      );
      if (!lane.rowCount) { await client.query('ROLLBACK'); return false; }
      const row = await client.query(
        `UPDATE twitch_chat_send_queue SET dispatch_started_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
            AND claim_token = $3 AND lease_epoch = $4 AND lease_until > clock_timestamp()
            AND dispatch_started_at IS NULL`,
        [claim.id, this.workerId, claim.claim_token, claim.lease_epoch],
      );
      if (row.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      if (claim.response_send_intent_id) {
        const intent = await client.query(
          `UPDATE response_send_intents SET dispatch_started_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2`,
          [claim.response_send_intent_id, this.workerId],
        );
        if (intent.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  private async releaseBeforeHandoff(claim: ClaimedSend, errorCode: string): Promise<void> {
    const changed = await this.finishState(claim, 'queued', errorCode, null);
    this.lastErrorCode = changed ? errorCode : 'sender_lease_lost';
  }

  private async finish(
    claim: ClaimedSend,
    outcome: { status: 'sent' | 'dropped' | 'unknown'; messageId: string | null; errorCode: string | null },
  ): Promise<boolean> {
    const changed = await this.finishState(claim, outcome.status, outcome.errorCode, outcome.messageId);
    if (changed) {
      if (outcome.status === 'sent') { this.sent += 1; this.lastErrorCode = null; }
      else if (outcome.status === 'dropped') { this.dropped += 1; this.lastErrorCode = outcome.errorCode; }
      else { this.unknown += 1; this.lastErrorCode = outcome.errorCode; }
    } else this.lastErrorCode = 'sender_lease_lost';
    return changed;
  }

  private async finishState(
    claim: ClaimedSend,
    status: 'queued' | 'sent' | 'dropped' | 'unknown',
    errorCode: string | null,
    messageId: string | null,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lane = await client.query(
        `SELECT 1 FROM twitch_chat_send_lanes
          WHERE bot_user_id = $1 AND active_message_id = $2 AND lease_owner = $3
            AND claim_token = $4 AND lease_epoch = $5 AND lease_until > clock_timestamp()
          FOR UPDATE`,
        [claim.bot_user_id, claim.id, this.workerId, claim.claim_token, claim.lease_epoch],
      );
      if (!lane.rowCount) { await client.query('ROLLBACK'); return false; }
      const row = await client.query(
        `UPDATE twitch_chat_send_queue
            SET status = $6,
                attempt_count = CASE WHEN $6 = 'queued' THEN 0 ELSE attempt_count END,
                lease_owner = NULL, claim_token = NULL, lease_until = NULL,
                dispatch_started_at = CASE WHEN $6 = 'queued' THEN NULL ELSE dispatch_started_at END,
                twitch_message_id = CASE WHEN $6 = 'sent' THEN $7 ELSE NULL END,
                sent_at = CASE WHEN $6 = 'sent' THEN clock_timestamp() ELSE NULL END,
                last_error_code = $8, updated_at = clock_timestamp()
          WHERE id = $1 AND bot_user_id = $5 AND status = 'dispatching' AND lease_owner = $2
            AND claim_token = $3 AND lease_epoch = $4 AND lease_until > clock_timestamp()
            AND ($6 <> 'queued' OR dispatch_started_at IS NULL)`,
        [claim.id, this.workerId, claim.claim_token, claim.lease_epoch, claim.bot_user_id,
          status, messageId, errorCode],
      );
      if (row.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      await client.query(
        `UPDATE twitch_chat_send_lanes
            SET active_message_id = NULL, lease_owner = NULL, claim_token = NULL,
                lease_until = NULL, updated_at = clock_timestamp()
          WHERE bot_user_id = $1 AND active_message_id = $2 AND lease_owner = $3
            AND claim_token = $4 AND lease_epoch = $5`,
        [claim.bot_user_id, claim.id, this.workerId, claim.claim_token, claim.lease_epoch],
      );
      if (claim.response_send_intent_id) {
        const intentStatus = status === 'queued' ? 'pending' : status;
        const intent = await client.query(
          `UPDATE response_send_intents
              SET status = $2, attempt_count = CASE WHEN $2 = 'pending' THEN 0 ELSE attempt_count END,
                  lease_owner = NULL, lease_until = NULL,
                  dispatch_started_at = CASE WHEN $2 = 'pending' THEN NULL ELSE dispatch_started_at END,
                  twitch_message_id = CASE WHEN $2 = 'sent' THEN $3 ELSE NULL END,
                  sent_at = CASE WHEN $2 = 'sent' THEN clock_timestamp() ELSE NULL END,
                  last_error_code = $4, updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'dispatching' AND lease_owner = $5`,
          [claim.response_send_intent_id, intentStatus, messageId, errorCode, this.workerId],
        );
        if (intent.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}

