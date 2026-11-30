import type { Pool } from 'pg';

export interface RuntimeSessionIdentity {
  id: string;
  channelId: string;
  twitchAccountId: string;
  broadcasterUserId: string;
  generation: number;
  leaseOwner: string;
  leaseUntil: Date;
  desiredState: 'running';
}

export interface ClaimRuntimeSessionInput {
  botUserId: string;
  broadcasterUserId: string;
  twitchAccountId: string;
  workerId: string;
  channelLogin: string;
  channelDisplayName: string;
  leaseTtlMs?: number;
}

export type RuntimeSessionErrorCode =
  | 'invalid_argument'
  | 'account_unavailable'
  | 'database_unavailable'
  | 'lease_lost';

export class RuntimeSessionRepositoryError extends Error {
  readonly code: RuntimeSessionErrorCode;

  constructor(code: RuntimeSessionErrorCode) {
    super('Runtime session repository failed: ' + code);
    this.name = 'RuntimeSessionRepositoryError';
    this.code = code;
  }
}

interface SessionRow {
  id: string;
  channel_id: string;
  twitch_account_id: string;
  generation: string | number;
  lease_owner: string | null;
  lease_until: Date | null;
  desired_state: 'running' | 'stopped';
  lease_active?: boolean;
}

export class RuntimeSessionRepository {
  constructor(private readonly pool: Pool) {}

  async claim(input: ClaimRuntimeSessionInput): Promise<RuntimeSessionIdentity | null> {
    const ttlMs = input.leaseTtlMs ?? 30_000;
    if (
      !input.botUserId.trim() ||
      !input.broadcasterUserId.trim() ||
      !input.twitchAccountId.trim() ||
      !input.workerId.trim() ||
      !input.channelLogin.trim() ||
      !input.channelDisplayName.trim() ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 5_000 || ttlMs > 120_000
    ) {
      throw new RuntimeSessionRepositoryError('invalid_argument');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const account = await client.query<{ id: string; twitch_user_id: string }>(
        `SELECT id, twitch_user_id
           FROM twitch_accounts
          WHERE id = $1
            AND twitch_user_id = $2
            AND revoked_at IS NULL
            AND auth_status = 'active'
          FOR UPDATE`,
        [input.twitchAccountId, input.botUserId],
      );
      if (account.rowCount !== 1) {
        await client.query('ROLLBACK');
        return null;
      }

      const channelResult = await client.query<{ id: string }>(
        `INSERT INTO channels (broadcaster_id, login, display_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (broadcaster_id)
         DO UPDATE SET
           login = EXCLUDED.login,
           display_name = EXCLUDED.display_name,
           updated_at = CLOCK_TIMESTAMP()
         RETURNING id`,
        [input.broadcasterUserId, input.channelLogin, input.channelDisplayName],
      );
      const channelId = channelResult.rows[0]?.id;
      if (!channelId) throw new RuntimeSessionRepositoryError('database_unavailable');

      // Lock the channel row as well: two different Twitch accounts can race
      // for a previously unseen channel, where SELECT ... FOR UPDATE on the
      // empty channel_sessions result would not serialize their inserts.
      await client.query('SELECT id FROM channels WHERE id = $1 FOR UPDATE', [channelId]);

      const accountLease = await client.query<{ channel_id: string; lease_owner: string | null }>(
        `SELECT channel_id, lease_owner
           FROM channel_sessions
          WHERE twitch_account_id = $1
            AND desired_state = 'running'
            AND lease_until > CLOCK_TIMESTAMP()
          FOR UPDATE`,
        [input.twitchAccountId],
      );
      if (
        accountLease.rows.some((lease) =>
          lease.channel_id !== channelId || lease.lease_owner !== input.workerId
        )
      ) {
        await client.query('ROLLBACK');
        return null;
      }

      const existing = await client.query<SessionRow>(
        `SELECT id, channel_id, twitch_account_id, generation,
                lease_owner, lease_until, desired_state,
                (lease_until > CLOCK_TIMESTAMP()) AS lease_active
           FROM channel_sessions
          WHERE channel_id = $1
          ORDER BY generation DESC, created_at DESC
          LIMIT 1
          FOR UPDATE`,
        [channelId],
      );

      const current = existing.rows[0];
      if (
        current?.desired_state === 'running' &&
        current.lease_until &&
        current.lease_active === true
      ) {
        if (current.lease_owner !== input.workerId) {
          await client.query('ROLLBACK');
          return null;
        }
        await client.query('COMMIT');
        return {
          id: current.id,
          channelId: current.channel_id,
          twitchAccountId: current.twitch_account_id,
          broadcasterUserId: input.broadcasterUserId,
          generation: Number(current.generation),
          leaseOwner: input.workerId,
          leaseUntil: current.lease_until,
          desiredState: 'running',
        };
      }

      // Preserve the expired generation as an immutable session-history row.
      // Events received before its lease boundary can still be durably replayed
      // after a new Runtime generation takes ownership of the channel.
      if (current?.desired_state === 'running') {
        await client.query(
          `UPDATE channel_sessions
              SET desired_state = 'stopped',
                  runtime_status = 'stopped',
                  chat_status = 'disconnected',
                  stopped_at = COALESCE(lease_until, CLOCK_TIMESTAMP()),
                  updated_at = CLOCK_TIMESTAMP(),
                  last_error_code = 'lease_expired',
                  last_error_at = CLOCK_TIMESTAMP()
            WHERE id = $1 AND generation = $2`,
          [current.id, Number(current.generation)],
        );
      }

      const generation = current ? Number(current.generation) + 1 : 1;
      if (!Number.isSafeInteger(generation) || generation < 1) {
        throw new RuntimeSessionRepositoryError('database_unavailable');
      }

      const inserted = await client.query<SessionRow>(
        `INSERT INTO channel_sessions (
           channel_id, twitch_account_id, desired_state, runtime_status,
           chat_status, generation, lease_owner, lease_until,
           last_heartbeat_at, started_at
         )
         VALUES (
           $1, $2, 'running', 'starting', 'connecting', $3, $4,
           CLOCK_TIMESTAMP() + ($5::bigint * INTERVAL '1 millisecond'), CLOCK_TIMESTAMP(), CLOCK_TIMESTAMP()
         )
         RETURNING id, channel_id, twitch_account_id, generation,
                   lease_owner, lease_until, desired_state`,
        [channelId, input.twitchAccountId, generation, input.workerId, ttlMs],
      );
      const row = inserted.rows[0];
      if (!row?.lease_until) throw new RuntimeSessionRepositoryError('database_unavailable');
      const sessionId = row.id;

      await client.query(
        `INSERT INTO session_events (
           channel_session_id, event_type, severity, code, safe_message, metadata
         ) VALUES ($1, 'runtime.started', 'info', 'runtime_session_claimed',
                   'Runtime session lease claimed', $2::jsonb)`,
        [sessionId, JSON.stringify({ generation })],
      );
      await client.query('COMMIT');

      return {
        id: row.id,
        channelId: row.channel_id,
        twitchAccountId: row.twitch_account_id,
        broadcasterUserId: input.broadcasterUserId,
        generation: Number(row.generation),
        leaseOwner: input.workerId,
        leaseUntil: row.lease_until,
        desiredState: 'running',
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof RuntimeSessionRepositoryError) throw error;
      throw new RuntimeSessionRepositoryError('database_unavailable');
    } finally {
      client.release();
    }
  }

  async heartbeat(
    session: RuntimeSessionIdentity,
    leaseTtlMs = 30_000,
  ): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE channel_sessions AS session
            SET lease_until = CLOCK_TIMESTAMP() + ($4::bigint * INTERVAL '1 millisecond'),
                last_heartbeat_at = CLOCK_TIMESTAMP(),
                updated_at = CLOCK_TIMESTAMP()
           FROM twitch_accounts AS account
          WHERE session.id = $1
            AND session.generation = $2
            AND session.lease_owner = $3
            AND session.desired_state = 'running'
            AND session.lease_until > CLOCK_TIMESTAMP()
            AND account.id = session.twitch_account_id
            AND account.revoked_at IS NULL
            AND account.auth_status = 'active'`,
        [session.id, session.generation, session.leaseOwner, leaseTtlMs],
      );
      return result.rowCount === 1;
    } catch {
      throw new RuntimeSessionRepositoryError('database_unavailable');
    }
  }

  async setStatus(
    session: RuntimeSessionIdentity,
    runtimeStatus: string,
    chatStatus: string,
    errorCode?: string | null,
  ): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `UPDATE channel_sessions
            SET runtime_status = $4,
                chat_status = $5,
                last_error_code = $6,
                last_error_at = CASE WHEN $6::text IS NULL THEN last_error_at ELSE CLOCK_TIMESTAMP() END,
                updated_at = CLOCK_TIMESTAMP()
          WHERE id = $1
            AND generation = $2
            AND lease_owner = $3
            AND desired_state = 'running'
            AND lease_until > CLOCK_TIMESTAMP()`,
        [session.id, session.generation, session.leaseOwner, runtimeStatus, chatStatus, errorCode ?? null],
      );
      return result.rowCount === 1;
    } catch {
      throw new RuntimeSessionRepositoryError('database_unavailable');
    }
  }

  async release(session: RuntimeSessionIdentity, reason = 'runtime_stopped'): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE channel_sessions
            SET desired_state = 'stopped',
                runtime_status = 'stopped',
                chat_status = 'disconnected',
                stopped_at = LEAST(CLOCK_TIMESTAMP(), lease_until),
                updated_at = CLOCK_TIMESTAMP()
          WHERE id = $1
            AND generation = $2
            AND lease_owner = $3
            AND desired_state = 'running'
          RETURNING id`,
        [session.id, session.generation, session.leaseOwner],
      );
      if (result.rowCount === 1) {
        await client.query(
          `INSERT INTO session_events (
             channel_session_id, event_type, severity, code, safe_message, metadata
           ) VALUES ($1, 'runtime.stopped', 'info', $2, 'Runtime session lease released', $3::jsonb)`,
          [session.id, reason, JSON.stringify({ generation: session.generation })],
        );
      }
      await client.query('COMMIT');
      return result.rowCount === 1;
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new RuntimeSessionRepositoryError('database_unavailable');
    } finally {
      client.release();
    }
  }
}
