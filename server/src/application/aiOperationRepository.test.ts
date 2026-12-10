import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import {
  AIOperationRepositoryError,
  PostgresAIOperationRepository,
  hashAIOperationRequest,
  normalizeManualAIOperationInput,
} from './aiOperationRepository.js';

const ownerId = 'owner-1';
const sessionId = '650e8400-e29b-41d4-a716-446655440000';
const operationId = '750e8400-e29b-41d4-a716-446655440000';
const queuedRow = {
  id: operationId, channel_id: 'channel-1', channel_session_id: sessionId,
  session_generation: 4, operation_type: 'forge.generate', status: 'queued',
  request_payload: { instruction: 'React briefly', contextMode: 'recent_chat', candidateCount: 2 },
  result_payload: null, provider_name: null, model_name: null,
  input_tokens: null, output_tokens: null, safe_error_code: null,
  request_hash: 'a'.repeat(64), created_at: '2026-12-10T00:00:00.000Z',
  updated_at: '2026-12-10T00:00:00.000Z', started_at: null,
  finished_at: null, cancel_requested_at: null, indeterminate_at: null,
};
function fakePool(
  handler: (sql: string, values?: unknown[]) => { rows?: Record<string, unknown>[]; rowCount?: number },
): Pool {
  const client = {
    query: async (sql: string, values?: unknown[]) => handler(sql, values),
    release: () => undefined,
  };
  return {
    connect: async () => client as unknown as PoolClient,
    query: async (sql: string, values?: unknown[]) => handler(sql, values),
  } as unknown as Pool;
}
function createRequest(overrides: Record<string, unknown> = {}) {
  return {
    ownerId, channelSessionId: sessionId, sessionGeneration: 4,
    operationType: 'forge.generate' as const,
    idempotencyKey: 'forge-request-000001',
    input: { instruction: 'React briefly', candidateCount: 2, contextMode: 'recent_chat' as const },
    ...overrides,
  } as unknown as Parameters<PostgresAIOperationRepository['create']>[0];
}

test('manual operation input is strict, bounded and operation-specific', () => {
  assert.deepEqual(normalizeManualAIOperationInput('forge.generate', {
    instruction: '  React briefly  ', candidateCount: 2,
  }), {
    instruction: '  React briefly  ', candidateCount: 2, contextMode: 'recent_chat',
  });
  assert.throws(
    () => normalizeManualAIOperationInput('forge.generate', { instruction: 'valid', provider: 'openai' }),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_request',
  );
  assert.throws(
    () => normalizeManualAIOperationInput('forge.refine', { instruction: 'valid' }),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_request',
  );
  assert.throws(
    () => normalizeManualAIOperationInput('forge.generate', { instruction: 'x'.repeat(4_001) }),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_request',
  );
});

test('manual operation request hash is stable for equivalent JSON property order', () => {
  const first = hashAIOperationRequest({
    operationType: 'forge.generate',
    request: { instruction: 'React', contextMode: 'recent_chat', candidateCount: 2 },
  });
  const second = hashAIOperationRequest({
    operationType: 'forge.generate',
    request: { candidateCount: 2, contextMode: 'recent_chat', instruction: 'React' },
  });
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
});

test('create requires the correct active owner/session/account and records creation atomically', async () => {
  const calls: string[] = [];
  const pool = fakePool((sql, values) => {
    calls.push(sql);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('FROM channel_sessions AS session')) {
      assert.deepEqual(values, [ownerId, sessionId, 4]);
      assert.match(sql, /account\.owner_id = \$1/);
      assert.match(sql, /account\.revoked_at IS NULL/);
      assert.match(sql, /session\.runtime_status = 'running'/);
      assert.match(sql, /session\.lease_until > clock_timestamp\(\)/);
      return { rows: [{ channel_id: 'channel-1' }] };
    }
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2')) return { rows: [] };
    if (sql.includes('SELECT COUNT(*)::int AS pending_count')) return { rows: [{ pending_count: 0 }] };
    if (sql.includes('INSERT INTO ai_operations')) {
      assert.equal(values?.[0], ownerId);
      assert.equal(values?.[1], 'channel-1');
      assert.equal(values?.[2], sessionId);
      assert.equal(values?.[4], 'forge.generate');
      return { rows: [queuedRow] };
    }
    if (sql.includes('INSERT INTO ai_operation_events')) {
      assert.deepEqual(values, [operationId, ownerId, 'channel-1', 'created', null, 'queued', null]);
      return { rows: [] };
    }
    throw new Error('unexpected query: ' + sql);
  });
  const result = await new PostgresAIOperationRepository(pool).create(createRequest());
  assert.equal(result.replayed, false);
  assert.equal(result.operation.id, operationId);
  assert.equal(result.operation.status, 'queued');
  assert.equal(result.operation.input.candidateCount, 2);
  assert.equal(calls[0], 'BEGIN');
  assert.equal(calls[calls.length - 1], 'COMMIT');
});

test('identical idempotent replay returns the original job without another event', async () => {
  const expectedHash = hashAIOperationRequest({
    operationType: 'forge.generate',
    request: { instruction: 'React briefly', contextMode: 'recent_chat', candidateCount: 2 },
  });
  const replayRow = { ...queuedRow, request_hash: expectedHash };
  let eventWrites = 0;
  const repository = new PostgresAIOperationRepository(fakePool((sql) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('FROM channel_sessions AS session')) return { rows: [{ channel_id: 'channel-1' }] };
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2')) return { rows: [replayRow] };
    throw new Error('unexpected query: ' + sql);
  }));
  const result = await repository.create(createRequest());
  assert.equal(result.replayed, true);
  assert.equal(result.operation.id, operationId);
  assert.equal(eventWrites, 0);
});

test('idempotency key reuse with another payload is rejected', async () => {
  const repository = new PostgresAIOperationRepository(fakePool((sql) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('FROM channel_sessions AS session')) return { rows: [{ channel_id: 'channel-1' }] };
    if (sql.includes('INSERT INTO ai_operations')) return { rows: [] };
    if (sql.includes('SELECT * FROM ai_operations')) return { rows: [{ ...queuedRow, request_hash: 'b'.repeat(64) }] };
    return { rows: [] };
  }));
  await assert.rejects(repository.create(createRequest()), (error: unknown) =>
    error instanceof AIOperationRepositoryError && error.code === 'idempotency_conflict');
});

test('invalid input and idempotency key fail before acquiring a database connection', async () => {
  let connections = 0;
  const pool = { connect: async () => { connections++; throw new Error('unexpected'); } } as unknown as Pool;
  const repository = new PostgresAIOperationRepository(pool);
  await assert.rejects(repository.create(createRequest({ idempotencyKey: 'short' })),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_idempotency_key');
  await assert.rejects(repository.create(createRequest({ input: { instruction: '' } })),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_request');
  assert.equal(connections, 0);
});

test('operation reads are owner-scoped and malformed IDs never query PostgreSQL', async () => {
  const values: unknown[][] = [];
  const repository = new PostgresAIOperationRepository(fakePool((_sql, args) => {
    values.push(args ?? []);
    return { rows: [queuedRow] };
  }));
  assert.equal(await repository.readForOwner(ownerId, 'not-a-uuid'), null);
  assert.equal(values.length, 0);
  assert.equal((await repository.readForOwner(ownerId, operationId))?.id, operationId);
  assert.deepEqual(values[0], [operationId, ownerId]);
});

test('queued operations cancel terminally while running operations request cooperative cancellation', async () => {
  for (const [status, target] of [
    ['queued', 'cancelled'], ['running', 'cancel_requested'],
  ] as const) {
    const current = {
      ...queuedRow, status, claim_token: status === 'running' ? 'claim' : null,
      lease_owner: status === 'running' ? 'worker' : null,
      lease_until: status === 'running' ? '2026-12-10T00:01:00.000Z' : null,
    };
    const calls: string[] = [];
    const repository = new PostgresAIOperationRepository(fakePool((sql) => {
      calls.push(sql);
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
      if (sql.includes('SELECT * FROM ai_operations')) return { rows: [current] };
      if (sql.includes('UPDATE ai_operations')) return { rows: [{ ...current, status: target }] };
      if (sql.includes('INSERT INTO ai_operation_events')) return { rows: [] };
      throw new Error('unexpected query: ' + sql);
    }));
    const result = await repository.requestCancellation(ownerId, operationId);
    assert.equal(result?.status, target);
    assert.ok(calls.some((sql) => sql.includes('INSERT INTO ai_operation_events')));
  }
});

test('cancellation is idempotent for terminal operations and does not reveal unknown owner records', async () => {
  for (const row of [null, { ...queuedRow, status: 'succeeded' }]) {
    const repository = new PostgresAIOperationRepository(fakePool((sql) => {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
      if (sql.includes('SELECT * FROM ai_operations')) return { rows: row ? [row] : [] };
      throw new Error('unexpected query: ' + sql);
    }));
    const result = await repository.requestCancellation(ownerId, operationId);
    assert.equal(result?.status ?? null, row?.status ?? null);
  }
});



test('createForOwner replays an existing idempotency key without depending on the current Runtime session', async () => {
  const request = {
    instruction: 'React briefly',
    contextMode: 'recent_chat' as const,
    candidateCount: 2,
  };
  const expectedHash = hashAIOperationRequest({
    operationType: 'forge.generate',
    request,
  });
  const calls: string[] = [];
  const repository = new PostgresAIOperationRepository(fakePool((sql) => {
    calls.push(sql);
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1')) {
      return { rows: [{ ...queuedRow, request_hash: expectedHash }] };
    }
    throw new Error('an idempotent replay must not resolve a new Runtime session: ' + sql);
  }));
  const result = await repository.createForOwner({
    ownerId,
    operationType: 'forge.generate',
    idempotencyKey: 'owner-forge-replay-0001',
    input: request,
  });
  assert.equal(result.replayed, true);
  assert.equal(result.operation.id, operationId);
  assert.equal(calls.length, 1);
});

test('createForOwner resolves server-owned active channel session and history is bounded/owner-scoped', async () => {
  const calls: string[] = [];
  const expected = {
    ...queuedRow,
    request_hash: hashAIOperationRequest({
      operationType: 'forge.generate',
      request: { instruction: 'React briefly', contextMode: 'recent_chat', candidateCount: 2 },
    }),
  };
  const repository = new PostgresAIOperationRepository(fakePool((sql, values) => {
    calls.push(sql);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2')) return { rows: [] };
    if (sql.includes('SELECT session.id, session.generation')) {
      assert.deepEqual(values, [ownerId]);
      assert.match(sql, /session\.lease_until > clock_timestamp\(\)/);
      assert.match(sql, /session\.chat_status = 'connected'/);
      return { rows: [{ id: sessionId, generation: '4' }] };
    }
    if (sql.includes('FROM channel_sessions AS session')) return { rows: [{ channel_id: 'channel-1' }] };
    if (sql.includes('SELECT COUNT(*)::int AS pending_count')) return { rows: [{ pending_count: 0 }] };
    if (sql.includes('INSERT INTO ai_operations')) return { rows: [expected] };
    if (sql.includes('INSERT INTO ai_operation_events')) return { rows: [] };
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1')) {
      assert.deepEqual(values, [ownerId, 10]);
      return { rows: [expected] };
    }
    throw new Error('unexpected query: ' + sql);
  }));
  const created = await repository.createForOwner({
    ownerId,
    operationType: 'forge.generate',
    idempotencyKey: 'owner-forge-request-0001',
    input: { instruction: 'React briefly', candidateCount: 2 },
  });
  assert.equal(created.operation.status, 'queued');
  assert.equal(created.replayed, false);
  assert.ok(calls.some((sql) => sql.includes('session.lease_until > clock_timestamp()')));
  const history = await repository.listForOwner(ownerId, 10);
  assert.equal(history.length, 1);
  assert.equal(history[0]?.id, operationId);
});

test('createForOwner refuses missing active session and list rejects unbounded history before database access', async () => {
  let queries = 0;
  const repository = new PostgresAIOperationRepository(fakePool((sql) => {
    queries++;
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2')) return { rows: [] };
    if (sql.includes('SELECT session.id, session.generation')) return { rows: [] };
    throw new Error('unexpected query: ' + sql);
  }));
  await assert.rejects(
    repository.createForOwner({
      ownerId,
      operationType: 'forge.generate',
      idempotencyKey: 'owner-forge-request-0002',
      input: { instruction: 'React briefly' },
    }),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'channel_session_unavailable',
  );
  await assert.rejects(
    repository.listForOwner(ownerId, 51),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'invalid_request',
  );
  assert.equal(queries, 2);
});
test('operation creation refuses to exceed the per-owner pending limit', async () => {
  const repository = new PostgresAIOperationRepository(fakePool((sql) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('FROM channel_sessions AS session')) return { rows: [{ channel_id: 'channel-1' }] };
    if (sql.includes('SELECT * FROM ai_operations WHERE owner_id = $1 AND operation_type = $2')) return { rows: [] };
    if (sql.includes('SELECT COUNT(*)::int AS pending_count')) return { rows: [{ pending_count: 5 }] };
    throw new Error('unexpected query: ' + sql);
  }));
  await assert.rejects(
    repository.create(createRequest()),
    (error: unknown) => error instanceof AIOperationRepositoryError && error.code === 'operation_capacity_reached',
  );
});


