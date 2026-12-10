import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const AI_OPERATION_TYPES = ['forge.generate', 'forge.refine'] as const;
export const MAX_PENDING_OPERATIONS_PER_OWNER = 5;
export type AIOperationType = typeof AI_OPERATION_TYPES[number];
export type AIOperationStatus =
  | 'queued' | 'running' | 'cancel_requested'
  | 'succeeded' | 'failed' | 'cancelled' | 'indeterminate';
export type AIOperationContextMode = 'recent_chat' | 'live_stream';

export interface ManualAIOperationInput {
  instruction: string;
  contextMode: AIOperationContextMode;
  candidateCount?: number;
  candidateText?: string;
}
export interface CreateAIOperationRequest {
  ownerId: string;
  channelSessionId: string;
  sessionGeneration: number;
  operationType: AIOperationType;
  idempotencyKey: string;
  input: unknown;
}
export interface AIOperationReadModel {
  schemaVersion: 1;
  id: string;
  operationType: AIOperationType;
  status: AIOperationStatus;
  input: ManualAIOperationInput;
  result: Record<string, unknown> | null;
  provider: { name: string; model: string | null } | null;
  usage: { inputTokens: number | null; outputTokens: number | null } | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequestedAt: string | null;
  indeterminateAt: string | null;
}
export interface AIOperationCreateResult {
  operation: AIOperationReadModel;
  replayed: boolean;
}
interface AIOperationRow {
  id: string;
  channel_id: string;
  channel_session_id: string;
  session_generation: number | string;
  operation_type: AIOperationType;
  status: AIOperationStatus;
  request_payload: unknown;
  result_payload: unknown;
  provider_name: string | null;
  model_name: string | null;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  safe_error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  cancel_requested_at: Date | string | null;
  indeterminate_at: Date | string | null;
  request_hash: string;
}
export class AIOperationRepositoryError extends Error {
  override readonly name = 'AIOperationRepositoryError';
  constructor(
    readonly code: 'invalid_request' | 'invalid_idempotency_key' |
      'channel_session_unavailable' | 'idempotency_conflict' | 'operation_capacity_reached' | 'database_unavailable',
    message: string,
  ) { super(message); }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function safeCode(value: string | null): string | null {
  return value && /^[a-z0-9_]{1,80}$/.test(value) ? value : null;
}
function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
function safeCount(value: number | string | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function normalizeManualAIOperationInput(
  operationType: AIOperationType,
  value: unknown,
): ManualAIOperationInput {
  if (!isRecord(value) || typeof value.instruction !== 'string' ||
      !value.instruction.trim() || value.instruction.length > 4_000) {
    throw new AIOperationRepositoryError('invalid_request', 'A bounded instruction is required.');
  }
  const contextMode = value.contextMode === undefined ? 'recent_chat' : value.contextMode;
  if (contextMode !== 'recent_chat' && contextMode !== 'live_stream') {
    throw new AIOperationRepositoryError('invalid_request', 'Unsupported operation context mode.');
  }
  if (operationType === 'forge.generate') {
    if (Object.keys(value).some((key) => !['instruction', 'contextMode', 'candidateCount'].includes(key))) {
      throw new AIOperationRepositoryError('invalid_request', 'Forge generate input contains unsupported fields.');
    }
    const candidateCount = value.candidateCount === undefined ? 3 : value.candidateCount;
    if (typeof candidateCount !== 'number' || !Number.isSafeInteger(candidateCount) ||
        candidateCount < 1 || candidateCount > 3) {
      throw new AIOperationRepositoryError('invalid_request', 'Candidate count must be between one and three.');
    }
    return { instruction: value.instruction, contextMode, candidateCount };
  }
  if (Object.keys(value).some((key) => !['instruction', 'contextMode', 'candidateText'].includes(key)) ||
      typeof value.candidateText !== 'string' || !value.candidateText.trim() || value.candidateText.length > 500) {
    throw new AIOperationRepositoryError('invalid_request', 'Forge refine requires one bounded candidate text.');
  }
  return { instruction: value.instruction, contextMode, candidateText: value.candidateText };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key]))
      .join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}
export function hashAIOperationRequest(input: {
  operationType: AIOperationType;
  request: ManualAIOperationInput;
}): string {
  return createHash('sha256').update(canonicalJson({ operationType: input.operationType, request: input.request })).digest('hex');
}
function toReadModel(row: AIOperationRow): AIOperationReadModel {
  const request = isRecord(row.request_payload) ? row.request_payload : {};
  const result = isRecord(row.result_payload) ? row.result_payload : null;
  return {
    schemaVersion: 1,
    id: row.id,
    operationType: row.operation_type,
    status: row.status,
    input: normalizeManualAIOperationInput(row.operation_type, request),
    result,
    provider: row.provider_name ? { name: row.provider_name, model: row.model_name } : null,
    usage: row.input_tokens !== null || row.output_tokens !== null
      ? { inputTokens: safeCount(row.input_tokens), outputTokens: safeCount(row.output_tokens) }
      : null,
    errorCode: safeCode(row.safe_error_code),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
    cancelRequestedAt: toIso(row.cancel_requested_at),
    indeterminateAt: toIso(row.indeterminate_at),
  };
}
async function appendEvent(
  client: PoolClient,
  input: {
    operationId: string; ownerId: string; channelId: string;
    eventType: string; fromStatus: AIOperationStatus | null;
    toStatus: AIOperationStatus; safeErrorCode?: string | null;
  },
): Promise<void> {
  await client.query(
    'INSERT INTO ai_operation_events ' +
      '(operation_id, owner_id, channel_id, sequence_number, event_type, from_status, to_status, safe_error_code) ' +
      'SELECT $1, $2, $3, COALESCE(MAX(sequence_number), 0) + 1, $4, $5, $6, $7 ' +
      'FROM ai_operation_events WHERE operation_id = $1',
    [input.operationId, input.ownerId, input.channelId, input.eventType,
      input.fromStatus, input.toStatus, input.safeErrorCode ?? null],
  );
}

export class PostgresAIOperationRepository {
  constructor(private readonly pool: Pool) {}

  async create(request: CreateAIOperationRequest): Promise<AIOperationCreateResult> {
    if (!request.ownerId || !request.channelSessionId ||
        !Number.isSafeInteger(request.sessionGeneration) || request.sessionGeneration < 1 ||
        !AI_OPERATION_TYPES.includes(request.operationType)) {
      throw new AIOperationRepositoryError('invalid_request', 'Operation scope or type is invalid.');
    }
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(request.idempotencyKey)) {
      throw new AIOperationRepositoryError('invalid_idempotency_key', 'A valid Idempotency-Key is required.');
    }
    const input = normalizeManualAIOperationInput(request.operationType, request.input);
    const requestHash = hashAIOperationRequest({
      operationType: request.operationType,
      request: input,
    });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const scope = await client.query<{ channel_id: string }>(
        'SELECT session.channel_id FROM channel_sessions AS session ' +
          'JOIN channels AS channel ON channel.id = session.channel_id ' +
          'JOIN twitch_accounts AS account ON account.id = session.twitch_account_id ' +
          'JOIN app_users AS owner ON owner.id = account.owner_id ' +
          'WHERE session.id = $2 AND session.generation = $3 ' +
          "AND session.desired_state = 'running' " +
          "AND session.runtime_status = 'running' " +
          "AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp() " +
          "AND account.owner_id = $1 AND account.auth_status = 'active' " +
          "AND account.revoked_at IS NULL AND owner.status = 'active' FOR UPDATE OF owner, session",
        [request.ownerId, request.channelSessionId, request.sessionGeneration],
      );

      const channelId = scope.rows[0]?.channel_id;
      if (!channelId) {
        throw new AIOperationRepositoryError('channel_session_unavailable', 'The configured Twitch channel session is unavailable.');
      }

      const existing = await client.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2 AND idempotency_key = $3 FOR UPDATE',
        [request.ownerId, request.operationType, request.idempotencyKey],
      );
      const existingRow = existing.rows[0];
      if (existingRow) {
        if (existingRow.request_hash !== requestHash) {
          throw new AIOperationRepositoryError('idempotency_conflict', 'This Idempotency-Key was already used for a different request.');
        }
        await client.query('COMMIT');
        return { operation: toReadModel(existingRow), replayed: true };
      }

      const pending = await client.query<{ pending_count: number | string }>(
        "SELECT COUNT(*)::int AS pending_count FROM ai_operations " +
          "WHERE owner_id = $1 AND status IN ('queued', 'running', 'cancel_requested')",
        [request.ownerId],
      );
      const pendingCount = Number(pending.rows[0]?.pending_count ?? 0);
      if (!Number.isSafeInteger(pendingCount) || pendingCount < 0) {
        throw new AIOperationRepositoryError('database_unavailable', 'The pending operation count is invalid.');
      }
      if (pendingCount >= MAX_PENDING_OPERATIONS_PER_OWNER) {
        throw new AIOperationRepositoryError('operation_capacity_reached', 'The owner has reached the pending AI operation limit.');
      }

      const inserted = await client.query<AIOperationRow>(
        'INSERT INTO ai_operations ' +
          '(owner_id, channel_id, channel_session_id, session_generation, operation_type, idempotency_key, request_hash, status, request_payload) ' +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8::jsonb) " +
          'ON CONFLICT (owner_id, operation_type, idempotency_key) DO NOTHING RETURNING *',
        [request.ownerId, channelId, request.channelSessionId, request.sessionGeneration,
          request.operationType, request.idempotencyKey, requestHash, JSON.stringify(input)],
      );
      if (inserted.rows[0]) {
        const row = inserted.rows[0];
        await appendEvent(client, {
          operationId: row.id, ownerId: request.ownerId, channelId,
          eventType: 'created', fromStatus: null, toStatus: 'queued',
        });
        await client.query('COMMIT');
        return { operation: toReadModel(row), replayed: false };
      }
      const reconciled = await client.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2 AND idempotency_key = $3 FOR UPDATE',
        [request.ownerId, request.operationType, request.idempotencyKey],
      );
      const row = reconciled.rows[0];
      if (!row) {
        throw new AIOperationRepositoryError('database_unavailable', 'The operation could not be reconciled.');
      }
      if (row.request_hash !== requestHash) {
        throw new AIOperationRepositoryError('idempotency_conflict', 'This Idempotency-Key was already used for a different request.');
      }
      await client.query('COMMIT');
      return { operation: toReadModel(row), replayed: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof AIOperationRepositoryError) throw error;
      throw new AIOperationRepositoryError('database_unavailable', 'The operation could not be created.');
    } finally {
      client.release();
    }
  }

  async createForOwner(request: {
    ownerId: string;
    operationType: AIOperationType;
    idempotencyKey: string;
    input: unknown;
  }): Promise<AIOperationCreateResult> {
    if (!request.ownerId || !AI_OPERATION_TYPES.includes(request.operationType)) {
      throw new AIOperationRepositoryError('invalid_request', 'Operation owner or type is invalid.');
    }
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(request.idempotencyKey)) {
      throw new AIOperationRepositoryError('invalid_idempotency_key', 'A valid Idempotency-Key is required.');
    }
    const input = normalizeManualAIOperationInput(request.operationType, request.input);
    const requestHash = hashAIOperationRequest({
      operationType: request.operationType,
      request: input,
    });

    // A retry must replay the original durable job even when the Runtime
    // session has since stopped or moved to a newer generation.
    try {
      const existing = await this.pool.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2 AND idempotency_key = $3',
        [request.ownerId, request.operationType, request.idempotencyKey],
      );
      const row = existing.rows[0];
      if (row) {
        if (row.request_hash !== requestHash) {
          throw new AIOperationRepositoryError('idempotency_conflict', 'This Idempotency-Key was already used for a different request.');
        }
        return { operation: toReadModel(row), replayed: true };
      }
    } catch (error) {
      if (error instanceof AIOperationRepositoryError) throw error;
      throw new AIOperationRepositoryError('database_unavailable', 'The existing operation could not be reconciled.');
    }

    let session: { id: string; generation: number | string } | undefined;
    try {
      const current = await this.pool.query<{ id: string; generation: number | string }>(
        'SELECT session.id, session.generation ' +
          'FROM channel_sessions AS session ' +
          'JOIN twitch_accounts AS account ON account.id = session.twitch_account_id ' +
          'JOIN app_users AS owner ON owner.id = account.owner_id ' +
          "WHERE account.owner_id = $1 AND owner.status = 'active' " +
          "AND account.auth_status = 'active' AND account.revoked_at IS NULL " +
          "AND session.desired_state = 'running' " +
          "AND session.runtime_status = 'running' " +
          "AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp() " +
          'ORDER BY session.started_at DESC NULLS LAST, session.created_at DESC LIMIT 1',
        [request.ownerId],
      );
      session = current.rows[0];
    } catch {
      throw new AIOperationRepositoryError('database_unavailable', 'The active channel session could not be resolved.');
    }
    if (!session) {
      throw new AIOperationRepositoryError(
        'channel_session_unavailable',
        'The configured Twitch channel session is not running and connected.',
      );
    }
    const generation = Number(session.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new AIOperationRepositoryError('database_unavailable', 'The active channel session generation is invalid.');
    }
    return this.create({
      ownerId: request.ownerId,
      channelSessionId: session.id,
      sessionGeneration: generation,
      operationType: request.operationType,
      idempotencyKey: request.idempotencyKey,
      input,
    });
  }

  async listForOwner(ownerId: string, limit = 20): Promise<AIOperationReadModel[]> {
    if (!ownerId || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new AIOperationRepositoryError('invalid_request', 'Operation history limit must be between one and fifty.');
    }
    try {
      const result = await this.pool.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE owner_id = $1 ' +
          'ORDER BY created_at DESC, id DESC LIMIT $2',
        [ownerId, limit],
      );
      return result.rows.map(toReadModel);
    } catch {
      throw new AIOperationRepositoryError('database_unavailable', 'The operation history could not be read.');
    }
  }

  async readForOwner(ownerId: string, operationId: string): Promise<AIOperationReadModel | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) return null;
    try {
      const result = await this.pool.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE id = $1 AND owner_id = $2',
        [operationId, ownerId],
      );
      return result.rows[0] ? toReadModel(result.rows[0]) : null;
    } catch {
      throw new AIOperationRepositoryError('database_unavailable', 'The operation could not be read.');
    }
  }

  async requestCancellation(ownerId: string, operationId: string): Promise<AIOperationReadModel | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) return null;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query<AIOperationRow>(
        'SELECT * FROM ai_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE',
        [operationId, ownerId],
      );
      const current = selected.rows[0];
      if (!current) {
        await client.query('COMMIT');
        return null;
      }
      let next: AIOperationRow | null = null;
      if (current.status === 'queued') {
        const updated = await client.query<AIOperationRow>(
          "UPDATE ai_operations SET status = 'cancelled', cancel_requested_at = NOW(), finished_at = NOW(), updated_at = NOW() " +
            "WHERE id = $1 AND owner_id = $2 AND status = 'queued' RETURNING *",
          [operationId, ownerId],
        );
        next = updated.rows[0] ?? null;
        if (next) await appendEvent(client, {
          operationId, ownerId, channelId: current.channel_id,
          eventType: 'cancelled', fromStatus: 'queued', toStatus: 'cancelled',
        });
      } else if (current.status === 'running') {
        const updated = await client.query<AIOperationRow>(
          "UPDATE ai_operations SET status = 'cancel_requested', cancel_requested_at = NOW(), updated_at = NOW() " +
            "WHERE id = $1 AND owner_id = $2 AND status = 'running' RETURNING *",
          [operationId, ownerId],
        );
        next = updated.rows[0] ?? null;
        if (next) await appendEvent(client, {
          operationId, ownerId, channelId: current.channel_id,
          eventType: 'cancellation_requested', fromStatus: 'running', toStatus: 'cancel_requested',
        });
      }
      await client.query('COMMIT');
      return toReadModel(next ?? current);
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new AIOperationRepositoryError('database_unavailable', 'The operation cancellation could not be recorded.');
    } finally {
      client.release();
    }
  }
}
