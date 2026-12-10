import type { Pool, PoolClient } from 'pg';
import {
  normalizeManualAIOperationInput,
  type AIOperationType,
  type ManualAIOperationInput,
} from './aiOperationRepository.js';

export interface AIOperationRuntimeSession {
  id: string;
  channelId: string;
  generation: number;
  leaseOwner: string;
}
export interface AIOperationClaim {
  id: string;
  ownerId: string;
  channelId: string;
  channelSessionId: string;
  sessionGeneration: number;
  operationType: AIOperationType;
  input: ManualAIOperationInput;
  claimToken: string;
  workerId: string;
  leaseEpoch: number;
  leaseUntil: Date;
  attemptCount: number;
  providerCallStartedAt: Date | null;
  runtimeSession: AIOperationRuntimeSession;
}
export interface AIOperationCompletion {
  result: Record<string, unknown>;
  providerName: 'openai' | 'openai-compatible' | 'gemini' | 'anthropic';
  modelName: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null } | null;
}
export interface AIOperationRecoverySummary {
  staleFailed: number;
  staleIndeterminate: number;
  expiredRequeued: number;
  expiredCancelled: number;
  expiredIndeterminate: number;
}
export interface AIOperationRuntimeRepository {
  recoverExpiredClaims(session: AIOperationRuntimeSession, limit?: number): Promise<AIOperationRecoverySummary>;
  claimNext(session: AIOperationRuntimeSession, workerId: string, leaseMs?: number): Promise<AIOperationClaim | null>;
  renewClaim(claim: AIOperationClaim, leaseMs?: number): Promise<AIOperationClaim | null>;
  beginProviderCall(claim: AIOperationClaim): Promise<boolean>;
  completeClaim(claim: AIOperationClaim, completion: AIOperationCompletion): Promise<boolean>;
  failClaim(claim: AIOperationClaim, safeErrorCode: string): Promise<boolean>;
  releaseClaim(claim: AIOperationClaim): Promise<boolean>;
}

interface ParentRow {
  id: string;
  channel_id: string;
  generation: number | string;
  lease_owner: string;
  lease_until: Date;
  owner_id: string;
}
interface OperationRow {
  id: string;
  owner_id: string;
  channel_id: string;
  channel_session_id: string;
  session_generation: number | string;
  operation_type: AIOperationType;
  status: 'queued' | 'running' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled' | 'indeterminate';
  request_payload: unknown;
  claim_token: string | null;
  lease_owner: string | null;
  lease_until: Date | null;
  lease_epoch: number | string;
  attempt_count: number;
  provider_call_started_at: Date | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LEASE_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function payloadRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function leaseDuration(value: number | undefined): number {
  const ms = value ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(ms) || ms < 1_000 || ms > 120_000) {
    throw new TypeError('The AI operation lease duration is invalid.');
  }
  return ms;
}
function validateSession(session: AIOperationRuntimeSession): void {
  if (!session || !UUID_PATTERN.test(session.id) || !UUID_PATTERN.test(session.channelId) ||
      !Number.isSafeInteger(session.generation) || session.generation < 1 ||
      typeof session.leaseOwner !== 'string' || !session.leaseOwner.trim() || session.leaseOwner.length > 160) {
    throw new TypeError('The Runtime session identity is invalid.');
  }
}
function validateClaim(claim: AIOperationClaim): void {
  if (!claim) throw new TypeError('The AI operation claim is invalid.');
  validateSession(claim.runtimeSession);
  if (!UUID_PATTERN.test(claim.id) || !UUID_PATTERN.test(claim.ownerId) ||
      !UUID_PATTERN.test(claim.channelId) || !UUID_PATTERN.test(claim.channelSessionId) ||
      !UUID_PATTERN.test(claim.claimToken) || !claim.workerId.trim() || claim.workerId.length > 160 ||
      !Number.isSafeInteger(claim.sessionGeneration) || claim.sessionGeneration < 1 ||
      !Number.isSafeInteger(claim.leaseEpoch) || claim.leaseEpoch < 1) {
    throw new TypeError('The AI operation claim identity is invalid.');
  }
}
function mapClaim(row: OperationRow, session: AIOperationRuntimeSession): AIOperationClaim {
  const input = payloadRecord(row.request_payload);
  const generation = Number(row.session_generation);
  const epoch = Number(row.lease_epoch);
  const attempts = Number(row.attempt_count);
  if (!input || !row.claim_token || !row.lease_owner || !row.lease_until ||
      !Number.isSafeInteger(generation) || !Number.isSafeInteger(epoch) || epoch < 1 ||
      (attempts !== 0 && attempts !== 1)) {
    throw new Error('The claimed AI operation row is invalid.');
  }
  return {
    id: row.id,
    ownerId: row.owner_id,
    channelId: row.channel_id,
    channelSessionId: row.channel_session_id,
    sessionGeneration: generation,
    operationType: row.operation_type,
    input: normalizeManualAIOperationInput(row.operation_type, input),
    claimToken: row.claim_token,
    workerId: row.lease_owner,
    leaseEpoch: epoch,
    leaseUntil: row.lease_until,
    attemptCount: attempts,
    providerCallStartedAt: row.provider_call_started_at,
    runtimeSession: session,
  };
}
async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
async function lockParent(client: PoolClient, session: AIOperationRuntimeSession): Promise<ParentRow | null> {
  const result = await client.query<ParentRow>(
    'SELECT session.id, session.channel_id, session.generation, session.lease_owner, session.lease_until, account.owner_id ' +
      'FROM channel_sessions AS session ' +
      'JOIN twitch_accounts AS account ON account.id = session.twitch_account_id ' +
      'JOIN app_users AS owner ON owner.id = account.owner_id ' +
      'WHERE session.id = $1 AND session.channel_id = $2 AND session.generation = $3 AND session.lease_owner = $4 ' +
      'AND session.desired_state = \\'running\\' AND session.runtime_status = \\'running\\' AND session.chat_status = \\'connected\\' ' +
      'AND session.lease_until > clock_timestamp() AND account.auth_status = \\'active\\' ' +
      'AND account.revoked_at IS NULL AND owner.status = \\'active\\' ' +
      'FOR SHARE OF session, account, owner',
    [session.id, session.channelId, session.generation, session.leaseOwner],
  );
  return result.rows[0] ?? null;
}
async function lockOperation(client: PoolClient, claim: AIOperationClaim, statuses: string[]): Promise<OperationRow | null> {
  const result = await client.query<OperationRow>(
    'SELECT * FROM ai_operations WHERE id = $1 AND owner_id = $2 AND channel_id = $3 ' +
      'AND channel_session_id = $4 AND session_generation = $5 AND claim_token = $6 ' +
      'AND lease_owner = $7 AND lease_epoch = $8 AND status = ANY($9::text[]) ' +
      'AND lease_until > clock_timestamp() FOR UPDATE',
    [claim.id, claim.ownerId, claim.channelId, claim.channelSessionId, claim.sessionGeneration,
      claim.claimToken, claim.workerId, claim.leaseEpoch, statuses],
  );
  return result.rows[0] ?? null;
}
async function event(client: PoolClient, row: OperationRow, type: string, from: string, to: string, code: string | null = null, metadata: Record<string, unknown> = {}): Promise<void> {
  await client.query(
    'INSERT INTO ai_operation_events ' +
      '(operation_id, owner_id, channel_id, sequence_number, event_type, from_status, to_status, safe_error_code, metadata) ' +
      'SELECT $1, $2, $3, COALESCE(MAX(sequence_number), 0) + 1, $4, $5, $6, $7, $8::jsonb ' +
      'FROM ai_operation_events WHERE operation_id = $1',
    [row.id, row.owner_id, row.channel_id, type, from, to, code, JSON.stringify(metadata)],
  );
}
function safeErrorCode(value: string): string {
  return /^[a-z0-9_]{1,80}$/.test(value) ? value : 'worker_execution_failed';
}

export class PostgresAIOperationRuntimeRepository implements AIOperationRuntimeRepository {
  constructor(private readonly pool: Pool) {}

  async claimNext(session: AIOperationRuntimeSession, workerId: string, leaseMs?: number): Promise<AIOperationClaim | null> {
    validateSession(session);
    const ttl = leaseDuration(leaseMs);
    if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 160) {
      throw new TypeError('The AI operation worker identity is invalid.');
    }
    return transaction(this.pool, async (client) => {
      const parent = await lockParent(client, session);
      if (!parent) return null;
      const candidate = await client.query<{ id: string }>(
        'SELECT id FROM ai_operations WHERE owner_id = $1 AND channel_id = $2 AND channel_session_id = $3 ' +
          'AND session_generation = $4 AND status = \\'queued\\' ' +
          'ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE SKIP LOCKED',
        [parent.owner_id, session.channelId, session.id, session.generation],
      );
      const operationId = candidate.rows[0]?.id;
      if (!operationId) return null;
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET status = \\'running\\', claim_token = gen_random_uuid(), lease_owner = $2, ' +
          'lease_until = LEAST(clock_timestamp() + ($3::int * INTERVAL \\'1 millisecond\\'), $4::timestamptz), ' +
          'lease_epoch = lease_epoch + 1, started_at = COALESCE(started_at, clock_timestamp()), updated_at = clock_timestamp() ' +
          'WHERE id = $1 AND status = \\'queued\\' RETURNING *',
        [operationId, workerId, ttl, parent.lease_until],
      );
      const row = updated.rows[0];
      if (!row) return null;
      await event(client, row, 'claimed', 'queued', 'running', null, { workerId, leaseEpoch: Number(row.lease_epoch) });
      return mapClaim(row, session);
    });
  }

  async renewClaim(claim: AIOperationClaim, leaseMs?: number): Promise<AIOperationClaim | null> {
    validateClaim(claim);
    const ttl = leaseDuration(leaseMs);
    return transaction(this.pool, async (client) => {
      const parent = await lockParent(client, claim.runtimeSession);
      if (!parent) return null;
      const current = await lockOperation(client, claim, ['running']);
      if (!current) return null;
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET lease_until = LEAST(clock_timestamp() + ($2::int * INTERVAL \\'1 millisecond\\'), $3::timestamptz), ' +
          'updated_at = clock_timestamp() WHERE id = $1 AND claim_token = $4 AND lease_owner = $5 ' +
          'AND lease_epoch = $6 AND status = \\'running\\' AND lease_until > clock_timestamp() RETURNING *',
        [claim.id, ttl, parent.lease_until, claim.claimToken, claim.workerId, claim.leaseEpoch],
      );
      return updated.rows[0] ? mapClaim(updated.rows[0], claim.runtimeSession) : null;
    });
  }

  async beginProviderCall(claim: AIOperationClaim): Promise<boolean> {
    validateClaim(claim);
    return transaction(this.pool, async (client) => {
      if (!await lockParent(client, claim.runtimeSession)) return false;
      const current = await lockOperation(client, claim, ['running']);
      if (!current || Number(current.attempt_count) !== 0 || current.provider_call_started_at !== null) return false;
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET attempt_count = 1, provider_call_started_at = clock_timestamp(), updated_at = clock_timestamp() ' +
          'WHERE id = $1 AND status = \\'running\\' AND attempt_count = 0 AND provider_call_started_at IS NULL ' +
          'AND claim_token = $2 AND lease_owner = $3 AND lease_epoch = $4 AND lease_until > clock_timestamp() RETURNING *',
        [claim.id, claim.claimToken, claim.workerId, claim.leaseEpoch],
      );
      const row = updated.rows[0];
      if (!row) return false;
      await event(client, row, 'provider_call_started', 'running', 'running', null, { leaseEpoch: claim.leaseEpoch });
      return true;
    });
  }

  async completeClaim(claim: AIOperationClaim, completion: AIOperationCompletion): Promise<boolean> {
    validateClaim(claim);
    const usage = completion.usage;
    if (!isRecord(completion.result) ||
        !['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(completion.providerName) ||
        (completion.modelName !== null && (!completion.modelName || completion.modelName.length > 200)) ||
        (usage !== null && (
          (usage.inputTokens !== null && (!Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0)) ||
          (usage.outputTokens !== null && (!Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0))
        ))) {
      throw new TypeError('The AI operation completion payload is invalid.');
    }
    const resultJson = JSON.stringify(completion.result);
    if (Buffer.byteLength(resultJson, 'utf8') > 65_536) throw new TypeError('The AI operation result is too large.');
    return transaction(this.pool, async (client) => {
      if (!await lockParent(client, claim.runtimeSession)) return false;
      const current = await lockOperation(client, claim, ['running', 'cancel_requested']);
      if (!current || Number(current.attempt_count) !== 1 || current.provider_call_started_at === null) return false;
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET status = \\'succeeded\\', result_payload = $2::jsonb, provider_name = $3, model_name = $4, ' +
          'input_tokens = $5, output_tokens = $6, safe_error_code = NULL, claim_token = NULL, lease_owner = NULL, lease_until = NULL, ' +
          'finished_at = clock_timestamp(), indeterminate_at = NULL, updated_at = clock_timestamp() ' +
          'WHERE id = $1 AND claim_token = $7 AND lease_owner = $8 AND lease_epoch = $9 AND status = $10 ' +
          'AND attempt_count = 1 AND provider_call_started_at IS NOT NULL AND lease_until > clock_timestamp() RETURNING *',
        [claim.id, resultJson, completion.providerName, completion.modelName,
          usage?.inputTokens ?? null, usage?.outputTokens ?? null, claim.claimToken, claim.workerId, claim.leaseEpoch, current.status],
      );
      const row = updated.rows[0];
      if (!row) return false;
      await event(client, row, 'succeeded', current.status, 'succeeded');
      return true;
    });
  }

  async failClaim(claim: AIOperationClaim, code: string): Promise<boolean> {
    validateClaim(claim);
    return transaction(this.pool, async (client) => {
      if (!await lockParent(client, claim.runtimeSession)) return false;
      const current = await lockOperation(client, claim, ['running', 'cancel_requested']);
      if (!current) return false;
      const uncertain = Number(current.attempt_count) === 1 && current.provider_call_started_at !== null;
      const next = uncertain ? 'indeterminate' : 'failed';
      const errorCode = uncertain ? 'provider_call_outcome_unknown' : safeErrorCode(code);
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET status = $2, safe_error_code = $3, claim_token = NULL, lease_owner = NULL, lease_until = NULL, ' +
          'finished_at = clock_timestamp(), indeterminate_at = CASE WHEN $2 = \\'indeterminate\\' THEN clock_timestamp() ELSE NULL END, ' +
          'updated_at = clock_timestamp() WHERE id = $1 AND claim_token = $4 AND lease_owner = $5 AND lease_epoch = $6 ' +
          'AND status = $7 AND lease_until > clock_timestamp() RETURNING *',
        [claim.id, next, errorCode, claim.claimToken, claim.workerId, claim.leaseEpoch, current.status],
      );
      const row = updated.rows[0];
      if (!row) return false;
      await event(client, row, next, current.status, next, errorCode);
      return true;
    });
  }

  async releaseClaim(claim: AIOperationClaim): Promise<boolean> {
    validateClaim(claim);
    return transaction(this.pool, async (client) => {
      if (!await lockParent(client, claim.runtimeSession)) return false;
      const current = await lockOperation(client, claim, ['running', 'cancel_requested']);
      if (!current) return false;
      const attempts = Number(current.attempt_count);
      const next = attempts === 1 ? 'indeterminate' : current.status === 'cancel_requested' ? 'cancelled' : 'queued';
      const type = next === 'queued' ? 'requeued' : next;
      const errorCode = next === 'indeterminate' ? 'provider_call_outcome_unknown' : null;
      const updated = await client.query<OperationRow>(
        'UPDATE ai_operations SET status = $2, safe_error_code = $3, claim_token = NULL, lease_owner = NULL, lease_until = NULL, ' +
          'finished_at = CASE WHEN $2 = \\'queued\\' THEN NULL ELSE clock_timestamp() END, ' +
          'indeterminate_at = CASE WHEN $2 = \\'indeterminate\\' THEN clock_timestamp() ELSE NULL END, updated_at = clock_timestamp() ' +
          'WHERE id = $1 AND claim_token = $4 AND lease_owner = $5 AND lease_epoch = $6 AND status = $7 ' +
          'AND lease_until > clock_timestamp() RETURNING *',
        [claim.id, next, errorCode, claim.claimToken, claim.workerId, claim.leaseEpoch, current.status],
      );
      const row = updated.rows[0];
      if (!row) return false;
      await event(client, row, type, current.status, next, errorCode, { leaseEpoch: claim.leaseEpoch });
      return true;
    });
  }

  async recoverExpiredClaims(session: AIOperationRuntimeSession, limit = 25): Promise<AIOperationRecoverySummary> {
    validateSession(session);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('The AI operation recovery batch size is invalid.');
    const summary: AIOperationRecoverySummary = {
      staleFailed: 0, staleIndeterminate: 0, expiredRequeued: 0, expiredCancelled: 0, expiredIndeterminate: 0,
    };
    return transaction(this.pool, async (client) => {
      const parent = await lockParent(client, session);
      if (!parent) return summary;

      const stale = await client.query<OperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 AND channel_id = $2 ' +
          'AND status IN (\\'queued\\', \\'running\\', \\'cancel_requested\\') ' +
          'AND (channel_session_id <> $3 OR session_generation <> $4) ' +
          'ORDER BY created_at ASC, id ASC LIMIT $5 FOR UPDATE SKIP LOCKED',
        [parent.owner_id, session.channelId, session.id, session.generation, limit],
      );
      for (const current of stale.rows) {
        const uncertain = Number(current.attempt_count) === 1 && current.provider_call_started_at !== null;
        const next = uncertain ? 'indeterminate' : 'failed';
        const code = uncertain ? 'provider_call_outcome_unknown' : 'session_generation_stale';
        const updated = await client.query<OperationRow>(
          'UPDATE ai_operations SET status = $2, safe_error_code = $3, claim_token = NULL, lease_owner = NULL, lease_until = NULL, ' +
            'finished_at = clock_timestamp(), indeterminate_at = CASE WHEN $2 = \\'indeterminate\\' THEN clock_timestamp() ELSE NULL END, ' +
            'updated_at = clock_timestamp() WHERE id = $1 RETURNING *',
          [current.id, next, code],
        );
        const row = updated.rows[0];
        if (!row) continue;
        await event(client, row, next, current.status, next, code);
        if (uncertain) summary.staleIndeterminate += 1;
        else summary.staleFailed += 1;
      }

      const expired = await client.query<OperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 AND channel_id = $2 AND channel_session_id = $3 ' +
          'AND session_generation = $4 AND status IN (\\'running\\', \\'cancel_requested\\') ' +
          'AND lease_until <= clock_timestamp() ORDER BY lease_until ASC, id ASC LIMIT $5 FOR UPDATE SKIP LOCKED',
        [parent.owner_id, session.channelId, session.id, session.generation, limit],
      );
      for (const current of expired.rows) {
        const attempts = Number(current.attempt_count);
        const next = attempts === 1 ? 'indeterminate' : current.status === 'cancel_requested' ? 'cancelled' : 'queued';
        const type = next === 'queued' ? 'requeued' : next;
        const code = next === 'indeterminate' ? 'provider_call_outcome_unknown' : null;
        const updated = await client.query<OperationRow>(
          'UPDATE ai_operations SET status = $2, safe_error_code = $3, claim_token = NULL, lease_owner = NULL, lease_until = NULL, ' +
            'finished_at = CASE WHEN $2 = \\'queued\\' THEN NULL ELSE clock_timestamp() END, ' +
            'indeterminate_at = CASE WHEN $2 = \\'indeterminate\\' THEN clock_timestamp() ELSE NULL END, ' +
            'updated_at = clock_timestamp() WHERE id = $1 RETURNING *',
          [current.id, next, code],
        );
        const row = updated.rows[0];
        if (!row) continue;
        await event(client, row, type, current.status, next, code);
        if (next === 'queued') summary.expiredRequeued += 1;
        else if (next === 'cancelled') summary.expiredCancelled += 1;
        else summary.expiredIndeterminate += 1;
      }
      return summary;
    });
  }
}
