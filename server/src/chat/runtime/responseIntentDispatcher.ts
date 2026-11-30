import type { Pool } from 'pg';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import { TwitchChatSendQueueError, type TwitchChatSendQueue } from '../twitchChatSendQueue.js';

export interface ResponseIntentDispatcherSnapshot {
  inFlight: boolean;
  sent: number;
  dropped: number;
  unknown: number;
  lastErrorCode: string | null;
}

interface ClaimedIntent {
  id: string;
  message: string;
  outbox_event_id: string;
}

function safeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code)) return code;
  }
  return 'send_result_unknown';
}

/**
 * Runtime-side durable handoff. An intent is claimed once, then handed to the
 * existing Helix queue. An expired dispatch is marked unknown, never re-sent:
 * Twitch does not expose a caller-provided idempotency key.
 */
export class PostgresResponseIntentDispatcher {
  private inFlight: Promise<void> | null = null;
  private sent = 0;
  private dropped = 0;
  private unknown = 0;
  private lastErrorCode: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly workerId: string,
    private readonly leaseMs = 600_000,
    private readonly applicationEnabled = true,
  ) {
    if (!workerId.trim() || workerId.length > 160 ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 900_000) {
      throw new Error('Invalid response intent dispatcher configuration');
    }
  }

  getSnapshot(): ResponseIntentDispatcherSnapshot {
    return {
      inFlight: this.inFlight !== null, sent: this.sent, dropped: this.dropped,
      unknown: this.unknown, lastErrorCode: this.lastErrorCode,
    };
  }

  dispatchOne(
    session: RuntimeSessionIdentity,
    queue: TwitchChatSendQueue,
    signal?: AbortSignal,
  ): Promise<void> {
    // Overlapping timer polls are coalesced without awaiting the active
    // dispatch. Shutdown uses waitForIdle() when it must join that work.
    if (this.inFlight) return Promise.resolve();
    const task = this.dispatch(session, queue, signal).finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  async waitForIdle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  private async dispatch(
    session: RuntimeSessionIdentity,
    queue: TwitchChatSendQueue,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    const claim = await this.claim(session);
    if (!claim) return;

    // A shutdown may race with the database claim. Nothing has reached the
    // transport yet, so release the durable intent for the next eligible owner.
    if (signal?.aborted) {
      await this.returnToPending(claim, 'runtime_stopping');
      return;
    }

    let dispatchStarted = false;
    try {
      const result = await queue.enqueue({ message: claim.message }, {
        ...(signal ? { signal } : {}),
        onDispatchStart: () => { dispatchStarted = true; },
      });
      if (result.status === 'sent') {
        const updated = await this.pool.query(
          `UPDATE response_send_intents
              SET status = 'sent', twitch_message_id = $4, sent_at = NOW(),
                  last_error_code = NULL,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
              AND lease_until > NOW() AND outbox_event_id = $3`,
          [claim.id, this.workerId, claim.outbox_event_id, result.messageId],
        );
        if (updated.rowCount !== 1) this.lastErrorCode = 'dispatch_lease_lost';
        else { this.sent += 1; this.lastErrorCode = null; }
      } else {
        const code = result.dropReason.code.slice(0, 80);
        const updated = await this.pool.query(
          `UPDATE response_send_intents
              SET status = 'dropped', last_error_code = $4,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
              AND lease_until > NOW() AND outbox_event_id = $3`,
          [claim.id, this.workerId, claim.outbox_event_id, code],
        );
        if (updated.rowCount !== 1) this.lastErrorCode = 'dispatch_lease_lost';
        else { this.dropped += 1; this.lastErrorCode = code; }
      }
    } catch (error) {
      const queueError = error instanceof TwitchChatSendQueueError ? error.code : null;
      const definitelyBeforeTransport =
        queueError === 'rate_limit_unavailable' ||
        (!dispatchStarted && (
          queueError === 'closed' ||
          queueError === 'cancelled' ||
          queueError === 'queue_full'
        ));

      if (definitelyBeforeTransport) {
        const code = queueError === 'rate_limit_unavailable'
          ? 'rate_limit_unavailable'
          : queueError === 'queue_full' ? 'send_queue_full' : 'runtime_stopping';
        await this.returnToPending(claim, code);
        return;
      }

      // Once the transport handoff callback ran, an abort/error is ambiguous:
      // Twitch may have accepted the message. Never automatically retry it.
      const code = safeErrorCode(error);
      const updated = await this.pool.query(
        `UPDATE response_send_intents
            SET status = 'unknown', last_error_code = $4,
                lease_owner = NULL, lease_until = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
            AND outbox_event_id = $3`,
        [claim.id, this.workerId, claim.outbox_event_id, code],
      );
      if (updated.rowCount === 1) this.unknown += 1;
      this.lastErrorCode = code;
    }
  }

  private async returnToPending(
    claim: ClaimedIntent,
    errorCode: string,
  ): Promise<void> {
    const updated = await this.pool.query(
      `UPDATE response_send_intents
          SET status = 'pending', attempt_count = 0,
              last_error_code = $4, lease_owner = NULL, lease_until = NULL,
              dispatch_started_at = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
          AND outbox_event_id = $3`,
      [claim.id, this.workerId, claim.outbox_event_id, errorCode],
    );
    this.lastErrorCode = updated.rowCount === 1 ? errorCode : 'dispatch_lease_lost';
  }

  private async claim(session: RuntimeSessionIdentity): Promise<ClaimedIntent | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // A crashed sender may have reached Twitch before losing its response.
      // Expiry is terminal, not a retry opportunity.
      await client.query(
        `UPDATE response_send_intents
            SET status = 'unknown', last_error_code = 'dispatch_interrupted',
                lease_owner = NULL, lease_until = NULL, updated_at = NOW()
          WHERE status = 'dispatching' AND lease_until <= NOW()`,
      );
      await client.query(
        `UPDATE response_send_intents AS intent
            SET status = 'cancelled', last_error_code = 'policy_or_session_changed',
                updated_at = NOW()
          WHERE intent.status = 'pending'
            AND intent.channel_session_id IN (
              SELECT channel_session.id FROM channel_sessions AS channel_session WHERE channel_session.channel_id = $2
            )
            AND NOT EXISTS (
              SELECT 1
                FROM channel_sessions AS session
                JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
                JOIN app_users AS owner ON owner.id = account.owner_id
                JOIN channels AS channel ON channel.id = session.channel_id
                LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
               WHERE session.id = intent.channel_session_id
                 AND session.generation = intent.session_generation
                 AND session.runtime_status = 'running'
                 AND session.desired_state = 'running'
                 AND session.chat_status = 'connected'
                 AND session.lease_until > NOW()
                 AND account.auth_status = 'active' AND account.revoked_at IS NULL
                 AND owner.status = 'active'
                 AND $1::boolean = TRUE
                 AND COALESCE(settings.ai_config->'enabled', 'false'::jsonb) = 'true'::jsonb
                 AND COALESCE(settings.participation_config->'globalStop', 'false'::jsonb) <> 'true'::jsonb
                 AND COALESCE(settings.participation_config->'botsGlobalStop', 'false'::jsonb) <> 'true'::jsonb
                 AND (
                   COALESCE(settings.participation_config->>'manualMode',
                            settings.participation_config->>'participationManualMode', 'auto') = 'auto'
                   OR intent.directly_addressed = TRUE
                 )
            )`,
        [this.applicationEnabled, session.channelId],
      );

      const selected = await client.query<ClaimedIntent>(
        `SELECT intent.id, intent.message, intent.outbox_event_id
           FROM response_send_intents AS intent
           JOIN channel_sessions AS session ON session.id = intent.channel_session_id
           JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
           JOIN app_users AS owner ON owner.id = account.owner_id
           LEFT JOIN channels AS channel ON channel.id = session.channel_id
           LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
          WHERE intent.status = 'pending'
            AND intent.channel_session_id = $1
            AND intent.session_generation = $2
            AND session.lease_owner = $3
            AND session.generation = intent.session_generation
            AND session.runtime_status = 'running'
            AND session.desired_state = 'running'
            AND session.chat_status = 'connected'
            AND session.lease_until > NOW()
            AND account.auth_status = 'active' AND account.revoked_at IS NULL
            AND owner.status = 'active'
            AND $4::boolean = TRUE
            AND COALESCE(settings.ai_config->'enabled', 'false'::jsonb) = 'true'::jsonb
            AND COALESCE(settings.participation_config->'globalStop', 'false'::jsonb) <> 'true'::jsonb
            AND COALESCE(settings.participation_config->'botsGlobalStop', 'false'::jsonb) <> 'true'::jsonb
            AND (
              COALESCE(settings.participation_config->>'manualMode',
                       settings.participation_config->>'participationManualMode', 'auto') = 'auto'
              OR intent.directly_addressed = TRUE
            )
          ORDER BY intent.created_at ASC, intent.id ASC
          LIMIT 1
          FOR UPDATE OF intent, session SKIP LOCKED`,
        [session.id, session.generation, session.leaseOwner, this.applicationEnabled],
      );
      const row = selected.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }

      const updated = await client.query<{ id: string }>(
        `UPDATE response_send_intents
            SET status = 'dispatching', attempt_count = attempt_count + 1,
                lease_owner = $2,
                lease_until = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
                dispatch_started_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status = 'pending' AND attempt_count = 0
          RETURNING id`,
        [row.id, this.workerId, this.leaseMs],
      );
      if (!updated.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      await client.query('COMMIT');
      return row;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
