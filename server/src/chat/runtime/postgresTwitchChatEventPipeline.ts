import type { Pool, PoolClient } from 'pg';
import type { NormalizedTwitchChatMessage } from '../eventsub/chatMessage.js';

export interface TwitchChatEventContext {
  sessionId: string;
  generation: number;
  leaseOwner: string;
  receivedAt: string;
  workloadLease: { grantId: string; ownerId: string; fencingToken: string };
}
export type TwitchChatPipelineAcceptResult = 'accepted' | 'duplicate' | 'stale_generation';
export interface TwitchChatEventPipeline {
  accept(message: NormalizedTwitchChatMessage, context: TwitchChatEventContext): Promise<TwitchChatPipelineAcceptResult>;
}

type WorkloadGrantStatus = 'active' | 'draining' | 'released' | 'expired' | 'revoked';
interface SessionPointerRow { channel_id: string; twitch_account_id: string; }
interface AccountRow { revoked_at: Date | null; auth_status: string; }
interface SessionRow {
  id: string; channel_id: string; twitch_account_id: string;
  generation: string | number; lease_owner: string | null;
  lease_until: Date | null; started_at: Date | null; stopped_at: Date | null;
  desired_state: 'running' | 'stopped';
}
interface WorkloadGrantRow {
  id: string; channel_id: string; session_id: string;
  session_generation: string | number; workload_type: string;
  owner_id: string; parent_lease_owner: string; fencing_token: string;
  status: WorkloadGrantStatus; lease_until: Date; acquired_at: Date;
  drain_started_at: Date | null; released_at: Date | null;
  expired_at: Date | null; revoked_at: Date | null;
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FENCING_TOKEN_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}
function timestamp(value: Date | null): number | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null;
}
function minTimestamp(left: number, right: number | null): number {
  return right === null ? left : Math.min(left, right);
}
function grantReceiveCutoff(grant: WorkloadGrantRow): number | null {
  const leaseUntil = timestamp(grant.lease_until);
  if (leaseUntil === null) return null;
  switch (grant.status) {
    case 'active':
      return leaseUntil;
    case 'expired': {
      const cutoff = timestamp(grant.drain_started_at);
      return cutoff === null ? leaseUntil : Math.min(leaseUntil, cutoff);
    }
    case 'draining': {
      const cutoff = timestamp(grant.drain_started_at);
      return cutoff === null ? null : Math.min(leaseUntil, cutoff);
    }
    case 'released':
    case 'revoked': {
      const cutoff = timestamp(grant.drain_started_at) ??
        timestamp(grant.status === 'released' ? grant.released_at : grant.revoked_at);
      return cutoff === null ? null : Math.min(leaseUntil, cutoff);
    }
    default:
      return null;
  }
}
function validateEventContext(message: NormalizedTwitchChatMessage, context: TwitchChatEventContext): number {
  if (
    !message || typeof message.eventSubMessageId !== 'string' || !message.eventSubMessageId.trim() ||
    typeof message.messageId !== 'string' || !message.messageId.trim() ||
    typeof message.broadcasterUserId !== 'string' || !message.broadcasterUserId.trim() ||
    !context || !UUID_PATTERN.test(context.sessionId) ||
    !Number.isSafeInteger(context.generation) || context.generation < 1 ||
    typeof context.leaseOwner !== 'string' || !context.leaseOwner.trim() ||
    !isValidIsoTimestamp(context.receivedAt) || message.receivedAt !== context.receivedAt ||
    !context.workloadLease || !UUID_PATTERN.test(context.workloadLease.grantId) ||
    typeof context.workloadLease.ownerId !== 'string' || !context.workloadLease.ownerId.trim() ||
    context.workloadLease.ownerId.length > 200 ||
    typeof context.workloadLease.fencingToken !== 'string' ||
    !FENCING_TOKEN_PATTERN.test(context.workloadLease.fencingToken) ||
    BigInt(context.workloadLease.fencingToken) > MAX_BIGINT
  ) throw new Error('Invalid Twitch chat event or EventSub workload lease context');
  return new Date(context.receivedAt).getTime();
}
async function markStaleAndCommit(client: PoolClient, eventId: string): Promise<TwitchChatPipelineAcceptResult> {
  await client.query(
    "UPDATE runtime_inbox SET result_code = 'stale_generation', processed_at = CLOCK_TIMESTAMP() WHERE event_id = $1",
    [eventId],
  );
  await client.query('COMMIT');
  return 'stale_generation';
}

/** Redis is transport only; PostgreSQL validates child fencing and original receive-time cutoffs. */
export class PostgresTwitchChatEventPipeline implements TwitchChatEventPipeline {
  constructor(private readonly pool: Pool, private readonly consumerName = 'twitch-chat-pipeline-v1') {
    if (!consumerName.trim()) throw new Error('Invalid Twitch chat pipeline consumer name');
  }

  async accept(message: NormalizedTwitchChatMessage, context: TwitchChatEventContext): Promise<TwitchChatPipelineAcceptResult> {
    const receivedAtMs = validateEventContext(message, context);
    const eventId = 'twitch:eventsub:' + message.eventSubMessageId;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query<{ event_id: string }>(
        "INSERT INTO runtime_inbox (event_id, consumer, result_code) " +
          "VALUES ($1, $2, 'processing') ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
        [eventId, this.consumerName],
      );
      if (inserted.rowCount !== 1) {
        await client.query('COMMIT');
        return 'duplicate';
      }

      // Same lock order as child lease claim/renew: account -> parent -> grant.
      const pointer = await client.query<SessionPointerRow>(
        'SELECT session.channel_id, session.twitch_account_id ' +
          'FROM channel_sessions AS session ' +
          'JOIN channels AS channel ON channel.id = session.channel_id ' +
          'JOIN runtime_workload_lease_grants AS workload ON workload.session_id = session.id ' +
          'WHERE session.id = $1 AND session.generation = $2 AND session.lease_owner = $3 ' +
          'AND channel.broadcaster_id = $4 AND workload.id = $5 ' +
          "AND workload.workload_type = 'eventsub_ingress' " +
          'AND workload.owner_id = $6 AND workload.fencing_token = $7 ' +
          'AND workload.parent_lease_owner = session.lease_owner ' +
          'AND workload.session_generation = session.generation ' +
          'AND workload.channel_id = session.channel_id',
        [context.sessionId, context.generation, context.leaseOwner, message.broadcasterUserId,
          context.workloadLease.grantId, context.workloadLease.ownerId, context.workloadLease.fencingToken],
      );
      const pointerRow = pointer.rows[0];
      if (!pointerRow) return await markStaleAndCommit(client, eventId);

      const accountResult = await client.query<AccountRow>(
        'SELECT revoked_at, auth_status FROM twitch_accounts WHERE id = $1 FOR UPDATE',
        [pointerRow.twitch_account_id],
      );
      const account = accountResult.rows[0];
      if (!account) return await markStaleAndCommit(client, eventId);

      const sessionResult = await client.query<SessionRow>(
        'SELECT id, channel_id, twitch_account_id, generation, lease_owner, lease_until, ' +
          'started_at, stopped_at, desired_state FROM channel_sessions ' +
          'WHERE id = $1 AND channel_id = $2 AND twitch_account_id = $3 ' +
          'AND generation = $4 AND lease_owner = $5 FOR UPDATE',
        [context.sessionId, pointerRow.channel_id, pointerRow.twitch_account_id, context.generation, context.leaseOwner],
      );
      const session = sessionResult.rows[0];
      if (!session) return await markStaleAndCommit(client, eventId);

      const grantResult = await client.query<WorkloadGrantRow>(
        'SELECT id, channel_id, session_id, session_generation, workload_type, owner_id, ' +
          'parent_lease_owner, fencing_token, status, lease_until, acquired_at, drain_started_at, ' +
          'released_at, expired_at, revoked_at FROM runtime_workload_lease_grants ' +
          'WHERE id = $1 AND channel_id = $2 AND session_id = $3 AND session_generation = $4 ' +
          "AND workload_type = 'eventsub_ingress' AND owner_id = $5 " +
          'AND parent_lease_owner = $6 AND fencing_token = $7 FOR UPDATE',
        [context.workloadLease.grantId, pointerRow.channel_id, context.sessionId, context.generation,
          context.workloadLease.ownerId, context.leaseOwner, context.workloadLease.fencingToken],
      );
      const grant = grantResult.rows[0];
      if (!grant) return await markStaleAndCommit(client, eventId);

      const parentLeaseUntil = timestamp(session.lease_until);
      const parentStartedAt = timestamp(session.started_at);
      const childAcquiredAt = timestamp(grant.acquired_at);
      const childCutoff = grantReceiveCutoff(grant);
      const parentCutoff = parentLeaseUntil === null
        ? null
        : minTimestamp(parentLeaseUntil, timestamp(session.stopped_at));
      const accountRevokedAt = timestamp(account.revoked_at);
      const accountValidAtReceipt =
        (account.auth_status === 'active' && account.revoked_at === null) ||
        (accountRevokedAt !== null && receivedAtMs <= accountRevokedAt);
      const validAtReceipt =
        parentStartedAt !== null && childAcquiredAt !== null &&
        parentCutoff !== null && childCutoff !== null &&
        receivedAtMs >= parentStartedAt && receivedAtMs >= childAcquiredAt &&
        receivedAtMs <= parentCutoff && receivedAtMs <= childCutoff &&
        accountValidAtReceipt;
      if (!validAtReceipt) return await markStaleAndCommit(client, eventId);

      const payload = {
        sessionId: context.sessionId,
        generation: context.generation,
        eventSubMessageId: message.eventSubMessageId,
        chatMessageId: message.messageId,
        workloadGrantId: context.workloadLease.grantId,
        fencingToken: context.workloadLease.fencingToken,
        receivedAt: context.receivedAt,
        message,
      };
      await client.query(
        "INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload) " +
          "VALUES ('channel_session', $1, 'twitch.chat.message.received', $2::jsonb)",
        [context.sessionId, JSON.stringify(payload)],
      );
      await client.query(
        "UPDATE runtime_inbox SET result_code = 'accepted', processed_at = CLOCK_TIMESTAMP() WHERE event_id = $1",
        [eventId],
      );
      await client.query('COMMIT');
      return 'accepted';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
