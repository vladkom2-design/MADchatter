import type { Pool, PoolClient } from 'pg';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';

export const RUNTIME_SINGLETON_WORKLOAD_TYPES = [
  'eventsub_ingress',
  'stream_metadata',
  'media_capture',
] as const;

export type RuntimeSingletonWorkloadType = typeof RUNTIME_SINGLETON_WORKLOAD_TYPES[number];
export type RuntimeWorkloadLeaseStatus = 'active' | 'draining';

export interface RuntimeWorkloadLease {
  id: string;
  channelId: string;
  sessionId: string;
  sessionGeneration: number;
  workloadType: RuntimeSingletonWorkloadType;
  ownerId: string;
  parentLeaseOwner: string;
  fencingToken: string;
  status: RuntimeWorkloadLeaseStatus;
  leaseUntil: Date;
}

export type RuntimeWorkloadLeaseValidationOperation = 'start' | 'heartbeat' | 'transcript' | 'frame' | 'stop';

export type RuntimeWorkloadLeaseValidationIdentity = Pick<
  RuntimeWorkloadLease,
  'id' | 'channelId' | 'sessionId' | 'sessionGeneration' | 'workloadType' |
  'ownerId' | 'parentLeaseOwner' | 'fencingToken'
>;

export type ParentRuntimeSessionIdentity = Pick<
  RuntimeSessionIdentity,
  'id' | 'channelId' | 'generation' | 'leaseOwner'
>;

export interface ClaimRuntimeWorkloadLeaseInput {
  session: ParentRuntimeSessionIdentity;
  workloadType: RuntimeSingletonWorkloadType;
  ownerId: string;
  leaseTtlMs?: number;
}

export type RuntimeWorkloadLeaseErrorCode = 'invalid_argument' | 'database_unavailable';

export class RuntimeWorkloadLeaseRepositoryError extends Error {
  readonly code: RuntimeWorkloadLeaseErrorCode;

  constructor(code: RuntimeWorkloadLeaseErrorCode) {
    super('Runtime workload lease repository failed: ' + code);
    this.name = 'RuntimeWorkloadLeaseRepositoryError';
    this.code = code;
  }
}

interface ParentSessionRow {
  id: string;
  channel_id: string;
  twitch_account_id: string;
  generation: string | number;
  lease_owner: string | null;
  lease_until: Date | null;
  desired_state: 'running' | 'stopped';
  revoked_at: Date | null;
  auth_status: string;
}

type UsableParentSessionRow = ParentSessionRow & {
  lease_owner: string;
  lease_until: Date;
  desired_state: 'running';
  revoked_at: null;
  auth_status: 'active';
};

interface WorkloadLeaseRow {
  id: string;
  channel_id: string;
  session_id: string;
  session_generation: string | number;
  workload_type: RuntimeSingletonWorkloadType;
  owner_id: string;
  parent_lease_owner: string;
  fencing_token: string;
  status: RuntimeWorkloadLeaseStatus;
  lease_until: Date;
}

const DEFAULT_LEASE_TTL_MS = 30_000;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 120_000;
const MAX_BIGINT = 9_223_372_036_854_775_807n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FENCING_TOKEN_PATTERN = /^[1-9][0-9]{0,18}$/;

function isWorkloadType(value: unknown): value is RuntimeSingletonWorkloadType {
  return typeof value === 'string' &&
    (RUNTIME_SINGLETON_WORKLOAD_TYPES as readonly string[]).includes(value);
}

function isNonEmptyText(value: unknown, maxLength = 200): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function resolveLeaseTtl(leaseTtlMs: number | undefined): number {
  const ttl = leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl < MIN_LEASE_TTL_MS || ttl > MAX_LEASE_TTL_MS) {
    throw new RuntimeWorkloadLeaseRepositoryError('invalid_argument');
  }
  return ttl;
}

function validateParentIdentity(session: ParentRuntimeSessionIdentity): void {
  if (
    !session ||
    !UUID_PATTERN.test(session.id) ||
    !UUID_PATTERN.test(session.channelId) ||
    !Number.isSafeInteger(session.generation) ||
    session.generation < 1 ||
    !isNonEmptyText(session.leaseOwner)
  ) {
    throw new RuntimeWorkloadLeaseRepositoryError('invalid_argument');
  }
}

function validateClaimInput(input: ClaimRuntimeWorkloadLeaseInput): number {
  if (!input || !input.session || !isWorkloadType(input.workloadType) || !isNonEmptyText(input.ownerId)) {
    throw new RuntimeWorkloadLeaseRepositoryError('invalid_argument');
  }
  validateParentIdentity(input.session);
  return resolveLeaseTtl(input.leaseTtlMs);
}

function validateLeaseIdentity(lease: RuntimeWorkloadLease): void {
  if (
    !lease ||
    !UUID_PATTERN.test(lease.id) ||
    !UUID_PATTERN.test(lease.channelId) ||
    !UUID_PATTERN.test(lease.sessionId) ||
    !Number.isSafeInteger(lease.sessionGeneration) ||
    lease.sessionGeneration < 1 ||
    !isWorkloadType(lease.workloadType) ||
    !isNonEmptyText(lease.ownerId) ||
    !isNonEmptyText(lease.parentLeaseOwner) ||
    typeof lease.fencingToken !== 'string' ||
    !FENCING_TOKEN_PATTERN.test(lease.fencingToken) ||
    BigInt(lease.fencingToken) > MAX_BIGINT ||
    (lease.status !== 'active' && lease.status !== 'draining')
  ) {
    throw new RuntimeWorkloadLeaseRepositoryError('invalid_argument');
  }
}

function mapLease(row: WorkloadLeaseRow): RuntimeWorkloadLease {
  const sessionGeneration = Number(row.session_generation);
  if (!Number.isSafeInteger(sessionGeneration) || sessionGeneration < 1) {
    throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
  }
  return {
    id: row.id,
    channelId: row.channel_id,
    sessionId: row.session_id,
    sessionGeneration,
    workloadType: row.workload_type,
    ownerId: row.owner_id,
    parentLeaseOwner: row.parent_lease_owner,
    fencingToken: String(row.fencing_token),
    status: row.status,
    leaseUntil: row.lease_until,
  };
}

function isParentUsable(
  parent: ParentSessionRow | undefined,
  now: Date,
): parent is UsableParentSessionRow {
  return Boolean(
    parent &&
    parent.desired_state === 'running' &&
    parent.lease_owner &&
    parent.lease_until &&
    parent.lease_until.getTime() > now.getTime() &&
    parent.revoked_at === null &&
    parent.auth_status === 'active',
  );
}

async function databaseNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ db_now: Date }>('SELECT CLOCK_TIMESTAMP() AS db_now');
  const now = result.rows[0]?.db_now;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
  }
  return now;
}

async function loadParentSession(
  client: PoolClient,
  identity: {
    id: string;
    channelId: string;
    generation: number;
    leaseOwner: string;
  },
  lock: boolean,
): Promise<ParentSessionRow | undefined> {
  if (lock) {
    // Match RuntimeSessionRepository's account -> session lock order.
    const pointer = await client.query<{ twitch_account_id: string }>(
      'SELECT twitch_account_id FROM channel_sessions ' +
        'WHERE id = $1 AND channel_id = $2 AND generation = $3 AND lease_owner = $4',
      [identity.id, identity.channelId, identity.generation, identity.leaseOwner],
    );
    const accountId = pointer.rows[0]?.twitch_account_id;
    if (!accountId) return undefined;

    const account = await client.query<{ revoked_at: Date | null; auth_status: string }>(
      'SELECT revoked_at, auth_status FROM twitch_accounts WHERE id = $1 FOR UPDATE',
      [accountId],
    );
    const accountRow = account.rows[0];
    if (!accountRow) return undefined;

    const session = await client.query<ParentSessionRow>(
      'SELECT id, channel_id, twitch_account_id, generation, lease_owner, lease_until, desired_state ' +
        'FROM channel_sessions ' +
        'WHERE id = $1 AND channel_id = $2 AND generation = $3 AND lease_owner = $4 FOR UPDATE',
      [identity.id, identity.channelId, identity.generation, identity.leaseOwner],
    );
    const sessionRow = session.rows[0];
    if (!sessionRow || sessionRow.twitch_account_id !== accountId) return undefined;
    return {
      ...sessionRow,
      revoked_at: accountRow.revoked_at,
      auth_status: accountRow.auth_status,
    };
  }

  const result = await client.query<ParentSessionRow>(
    'SELECT s.id, s.channel_id, s.twitch_account_id, s.generation, s.lease_owner, s.lease_until, s.desired_state, ' +
      'a.revoked_at, a.auth_status ' +
      'FROM channel_sessions AS s ' +
      'JOIN twitch_accounts AS a ON a.id = s.twitch_account_id ' +
      'WHERE s.id = $1 AND s.channel_id = $2 AND s.generation = $3 AND s.lease_owner = $4',
    [identity.id, identity.channelId, identity.generation, identity.leaseOwner],
  );
  return result.rows[0];
}

async function loadGrant(
  client: PoolClient,
  lease: RuntimeWorkloadLease,
  lock: boolean,
): Promise<WorkloadLeaseRow | undefined> {
  const lockClause = lock ? ' FOR UPDATE' : '';
  const result = await client.query<WorkloadLeaseRow>(
    "SELECT id, channel_id, session_id, session_generation, workload_type, owner_id, " +
      "parent_lease_owner, fencing_token, status, lease_until " +
      "FROM runtime_workload_lease_grants " +
      "WHERE id = $1 AND channel_id = $2 AND session_id = $3 AND session_generation = $4 " +
      "AND workload_type = $5 AND owner_id = $6 AND parent_lease_owner = $7 AND fencing_token = $8 " +
      "AND status IN ('active', 'draining')" +
      lockClause,
    [
      lease.id,
      lease.channelId,
      lease.sessionId,
      lease.sessionGeneration,
      lease.workloadType,
      lease.ownerId,
      lease.parentLeaseOwner,
      lease.fencingToken,
    ],
  );
  return result.rows[0];
}

async function markGrantTerminal(
  client: PoolClient,
  grantId: string,
  status: 'expired' | 'revoked',
  now: Date,
): Promise<void> {
  const column = status === 'expired' ? 'expired_at' : 'revoked_at';
  await client.query(
    'UPDATE runtime_workload_lease_grants ' +
      'SET status = $2, ' + column + ' = $3, updated_at = $3 ' +
      "WHERE id = $1 AND status IN ('active', 'draining')",
    [grantId, status, now],
  );
}

export class RuntimeWorkloadLeaseRepository {
  constructor(private readonly pool: Pool) {}

  async claim(input: ClaimRuntimeWorkloadLeaseInput): Promise<RuntimeWorkloadLease | null> {
    const ttlMs = validateClaimInput(input);
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      const parent = await loadParentSession(client, input.session, true);
      if (!parent) {
        await client.query('ROLLBACK');
        return null;
      }

      await client.query(
        'INSERT INTO runtime_workload_lease_counters (channel_id, workload_type) ' +
          'VALUES ($1, $2) ON CONFLICT (channel_id, workload_type) DO NOTHING',
        [input.session.channelId, input.workloadType],
      );

      const counter = await client.query<{ last_fencing_token: string }>(
        'SELECT last_fencing_token FROM runtime_workload_lease_counters ' +
          'WHERE channel_id = $1 AND workload_type = $2 FOR UPDATE',
        [input.session.channelId, input.workloadType],
      );
      if (counter.rows.length !== 1) {
        throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
      }

      const activeGrant = await client.query<WorkloadLeaseRow>(
        "SELECT id, channel_id, session_id, session_generation, workload_type, owner_id, " +
          "parent_lease_owner, fencing_token, status, lease_until " +
          "FROM runtime_workload_lease_grants " +
          "WHERE channel_id = $1 AND workload_type = $2 " +
          "AND status IN ('active', 'draining') FOR UPDATE",
        [input.session.channelId, input.workloadType],
      );
      const now = await databaseNow(client);
      if (!isParentUsable(parent, now)) {
        await client.query('ROLLBACK');
        return null;
      }

      const current = activeGrant.rows[0];
      if (current) {
        const previousParent = await loadParentSession(client, {
          id: current.session_id,
          channelId: current.channel_id,
          generation: Number(current.session_generation),
          leaseOwner: current.parent_lease_owner,
        }, false);

        if (current.lease_until.getTime() > now.getTime() && isParentUsable(previousParent, now)) {
          if (
            current.status === 'active' &&
            current.session_id === input.session.id &&
            Number(current.session_generation) === input.session.generation &&
            current.parent_lease_owner === input.session.leaseOwner &&
            current.owner_id === input.ownerId
          ) {
            await client.query('COMMIT');
            return mapLease(current);
          }
          await client.query('COMMIT');
          return null;
        }

        await markGrantTerminal(
          client,
          current.id,
          current.lease_until.getTime() <= now.getTime() ? 'expired' : 'revoked',
          now,
        );
      }

      const incremented = await client.query<{ last_fencing_token: string }>(
        'UPDATE runtime_workload_lease_counters ' +
          'SET last_fencing_token = last_fencing_token + 1, updated_at = $3 ' +
          'WHERE channel_id = $1 AND workload_type = $2 ' +
          'AND last_fencing_token < 9223372036854775807 ' +
          'RETURNING last_fencing_token',
        [input.session.channelId, input.workloadType, now],
      );
      const fencingToken = incremented.rows[0]?.last_fencing_token;
      if (!fencingToken) {
        throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
      }

      const proposedUntil = new Date(now.getTime() + ttlMs);
      const leaseUntil = new Date(Math.min(proposedUntil.getTime(), parent.lease_until.getTime()));
      if (leaseUntil.getTime() <= now.getTime()) {
        throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
      }

      const inserted = await client.query<WorkloadLeaseRow>(
        "INSERT INTO runtime_workload_lease_grants (" +
          "channel_id, session_id, session_generation, workload_type, owner_id, " +
          "parent_lease_owner, fencing_token, status, lease_until, acquired_at, created_at, updated_at" +
          ") VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, $9, $9) " +
          "RETURNING id, channel_id, session_id, session_generation, workload_type, owner_id, " +
          "parent_lease_owner, fencing_token, status, lease_until",
        [
          input.session.channelId,
          input.session.id,
          input.session.generation,
          input.workloadType,
          input.ownerId,
          input.session.leaseOwner,
          fencingToken,
          leaseUntil,
          now,
        ],
      );
      const row = inserted.rows[0];
      if (!row) throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');

      await client.query('COMMIT');
      return mapLease(row);
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      if (error instanceof RuntimeWorkloadLeaseRepositoryError) throw error;
      throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
    } finally {
      client?.release();
    }
  }

  async renew(
    lease: RuntimeWorkloadLease,
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  ): Promise<RuntimeWorkloadLease | null> {
    validateLeaseIdentity(lease);
    const ttlMs = resolveLeaseTtl(leaseTtlMs);
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      // Parent-first lock ordering matches claim() and avoids a grant/session deadlock.
      const candidate = await loadGrant(client, lease, false);
      if (!candidate) {
        await client.query('COMMIT');
        return null;
      }
      const parent = await loadParentSession(client, {
        id: candidate.session_id,
        channelId: candidate.channel_id,
        generation: Number(candidate.session_generation),
        leaseOwner: candidate.parent_lease_owner,
      }, true);
      const grant = await loadGrant(client, lease, true);
      if (!grant) {
        await client.query('COMMIT');
        return null;
      }
      const now = await databaseNow(client);

      if (grant.lease_until.getTime() <= now.getTime()) {
        await markGrantTerminal(client, grant.id, 'expired', now);
        await client.query('COMMIT');
        return null;
      }
      if (!isParentUsable(parent, now)) {
        await markGrantTerminal(client, grant.id, 'revoked', now);
        await client.query('COMMIT');
        return null;
      }

      const proposedUntil = new Date(now.getTime() + ttlMs);
      const leaseUntil = new Date(Math.min(proposedUntil.getTime(), parent.lease_until.getTime()));
      const updated = await client.query<WorkloadLeaseRow>(
        'UPDATE runtime_workload_lease_grants ' +
          'SET lease_until = $2, updated_at = $3 ' +
          "WHERE id = $1 AND status IN ('active', 'draining') " +
          'RETURNING id, channel_id, session_id, session_generation, workload_type, owner_id, ' +
          'parent_lease_owner, fencing_token, status, lease_until',
        [grant.id, leaseUntil, now],
      );
      const row = updated.rows[0];
      await client.query('COMMIT');
      return row ? mapLease(row) : null;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      if (error instanceof RuntimeWorkloadLeaseRepositoryError) throw error;
      throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
    } finally {
      client?.release();
    }
  }

  async beginDrain(lease: RuntimeWorkloadLease): Promise<boolean> {
    validateLeaseIdentity(lease);
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');

      // Parent-first lock ordering matches claim() and renew().
      const candidate = await loadGrant(client, lease, false);
      if (!candidate) {
        await client.query('COMMIT');
        return false;
      }
      const parent = await loadParentSession(client, {
        id: candidate.session_id,
        channelId: candidate.channel_id,
        generation: Number(candidate.session_generation),
        leaseOwner: candidate.parent_lease_owner,
      }, true);
      const grant = await loadGrant(client, lease, true);
      if (!grant) {
        await client.query('COMMIT');
        return false;
      }
      const now = await databaseNow(client);

      if (grant.lease_until.getTime() <= now.getTime()) {
        await markGrantTerminal(client, grant.id, 'expired', now);
        await client.query('COMMIT');
        return false;
      }
      if (!isParentUsable(parent, now)) {
        await markGrantTerminal(client, grant.id, 'revoked', now);
        await client.query('COMMIT');
        return false;
      }
      if (grant.status === 'draining') {
        await client.query('COMMIT');
        return true;
      }

      await client.query(
        "UPDATE runtime_workload_lease_grants " +
          "SET status = 'draining', drain_started_at = $2, updated_at = $2 " +
          "WHERE id = $1 AND status = 'active'",
        [grant.id, now],
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      if (error instanceof RuntimeWorkloadLeaseRepositoryError) throw error;
      throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
    } finally {
      client?.release();
    }
  }

  async release(lease: RuntimeWorkloadLease): Promise<boolean> {
    validateLeaseIdentity(lease);
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      const grant = await loadGrant(client, lease, true);
      if (!grant) {
        await client.query('COMMIT');
        return false;
      }

      const now = await databaseNow(client);
      if (grant.lease_until.getTime() <= now.getTime()) {
        await markGrantTerminal(client, grant.id, 'expired', now);
      } else {
        await client.query(
          "UPDATE runtime_workload_lease_grants " +
            "SET status = 'released', released_at = $2, updated_at = $2 " +
            "WHERE id = $1 AND status IN ('active', 'draining')",
          [grant.id, now],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client?.query('ROLLBACK').catch(() => undefined);
      if (error instanceof RuntimeWorkloadLeaseRepositoryError) throw error;
      throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
    } finally {
      client?.release();
    }
  }

  async isCurrent(lease: RuntimeWorkloadLease): Promise<boolean> {
    validateLeaseIdentity(lease);
    return this.validateWorkerOperation(lease, 'start');
  }

  async validateWorkerOperation(
    identity: RuntimeWorkloadLeaseValidationIdentity,
    operation: RuntimeWorkloadLeaseValidationOperation,
  ): Promise<boolean> {
    validateLeaseIdentity({ ...identity, status: 'active', leaseUntil: new Date() });
    try {
      if (operation === 'stop') {
        // Stop is cleanup only. It may target a grant which has entered drain
        // or become terminal, but only when every immutable grant field matches.
        const result = await this.pool.query<{ current: boolean }>(
          "SELECT TRUE AS current FROM runtime_workload_lease_grants AS g " +
            "WHERE g.id = $1 AND g.channel_id = $2 AND g.session_id = $3 " +
            "AND g.session_generation = $4 AND g.workload_type = $5 AND g.owner_id = $6 " +
            "AND g.parent_lease_owner = $7 AND g.fencing_token = $8 " +
            "AND g.status IN ('active', 'draining', 'released', 'expired', 'revoked')",
          [
            identity.id,
            identity.channelId,
            identity.sessionId,
            identity.sessionGeneration,
            identity.workloadType,
            identity.ownerId,
            identity.parentLeaseOwner,
            identity.fencingToken,
          ],
        );
        return result.rows.length === 1;
      }

      const result = await this.pool.query<{ current: boolean }>(
        "SELECT TRUE AS current " +
          "FROM runtime_workload_lease_grants AS g " +
          "JOIN channel_sessions AS s ON s.id = g.session_id " +
          "AND s.channel_id = g.channel_id AND s.generation = g.session_generation " +
          "AND s.lease_owner = g.parent_lease_owner " +
          "JOIN twitch_accounts AS a ON a.id = s.twitch_account_id " +
          "WHERE g.id = $1 AND g.channel_id = $2 AND g.session_id = $3 " +
          "AND g.session_generation = $4 AND g.workload_type = $5 AND g.owner_id = $6 " +
          "AND g.parent_lease_owner = $7 AND g.fencing_token = $8 " +
          "AND g.status = 'active' AND g.lease_until > CLOCK_TIMESTAMP() " +
          "AND s.desired_state = 'running' AND s.lease_until > CLOCK_TIMESTAMP() " +
          "AND a.revoked_at IS NULL AND a.auth_status = 'active'",
        [
          identity.id,
          identity.channelId,
          identity.sessionId,
          identity.sessionGeneration,
          identity.workloadType,
          identity.ownerId,
          identity.parentLeaseOwner,
          identity.fencingToken,
        ],
      );
      return result.rows.length === 1;
    } catch {
      throw new RuntimeWorkloadLeaseRepositoryError('database_unavailable');
    }
  }
}
