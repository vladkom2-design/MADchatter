import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import test from 'node:test';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type {
  AIOperationCreateResult,
  AIOperationReadModel,
  PostgresAIOperationRepository,
} from './aiOperationRepository.js';
import { AIOperationRepositoryError } from './aiOperationRepository.js';
import { createAIOperationRouter } from './aiOperationRouter.js';

const origin = 'https://dashboard.example.test';
const cookieSecret = 'a'.repeat(43);
const operationId = '750e8400-e29b-41d4-a716-446655440000';

const queuedOperation: AIOperationReadModel = {
  schemaVersion: 1,
  id: operationId,
  operationType: 'forge.generate',
  status: 'queued',
  input: { instruction: 'React briefly', contextMode: 'recent_chat', candidateCount: 2 },
  result: null,
  provider: null,
  usage: null,
  errorCode: null,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  indeterminateAt: null,
};

async function withServer(
  action: (baseUrl: string, calls: Array<{ name: string; args: unknown[] }>) => Promise<void>,
  repositoryOverrides: Record<string, (...args: unknown[]) => unknown> = {},
): Promise<void> {
  const app = express();
  app.use(express.json());
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const repository = {
    createForOwner: async (...args: unknown[]): Promise<AIOperationCreateResult> => {
      calls.push({ name: 'createForOwner', args });
      return { operation: queuedOperation, replayed: false };
    },
    listForOwner: async (...args: unknown[]): Promise<AIOperationReadModel[]> => {
      calls.push({ name: 'listForOwner', args });
      return [queuedOperation];
    },
    readForOwner: async (...args: unknown[]): Promise<AIOperationReadModel | null> => {
      calls.push({ name: 'readForOwner', args });
      return queuedOperation;
    },
    requestCancellation: async (...args: unknown[]): Promise<AIOperationReadModel | null> => {
      calls.push({ name: 'requestCancellation', args });
      return { ...queuedOperation, status: 'cancelled', cancelRequestedAt: '2026-12-10T00:01:00.000Z', finishedAt: '2026-12-10T00:01:00.000Z' };
    },
    ...repositoryOverrides,
  };
  const sessions = {
    resolve: async (secret: string) => {
      if (secret === cookieSecret) {
        return {
          id: 'browser-session-1',
          ownerId: 'owner-from-cookie',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        };
      }
      if (secret === 'b'.repeat(43)) {
        return {
          id: 'browser-session-2',
          ownerId: 'other-owner',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        };
      }
      return null;
    },
  };
  app.use(createAIOperationRouter({
    sessionRepository: sessions as unknown as BrowserSessionRepository,
    sessionCookie: { name: 'madchatter_session', secure: false, ttlDays: 14 },
    dashboardOrigin: origin,
    repository: repository as unknown as PostgresAIOperationRepository,
  }));
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  try {
    await action('http://127.0.0.1:' + address.port, calls);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()));
  }
}

test('AI operation routes reject foreign Origin and missing owner session', async () => {
  await withServer(async (baseUrl) => {
    const body = JSON.stringify({
      operationType: 'forge.generate',
      input: { instruction: 'React briefly' },
    });
    const forbidden = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: {
        origin: 'https://attacker.example',
        cookie: 'madchatter_session=' + cookieSecret,
        'content-type': 'application/json',
        'idempotency-key': 'router-forge-request-0001',
      },
      body,
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get('cache-control'), 'no-store, no-cache, private');
    const unauthenticated = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'idempotency-key': 'router-forge-request-0002' },
      body,
    });
    assert.equal(unauthenticated.status, 401);
  });
});

test('AI operation creation derives owner from cookie and accepts only operation type/input plus idempotency header', async () => {
  await withServer(async (baseUrl, calls) => {
    const created = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: {
        origin,
        cookie: 'madchatter_session=' + cookieSecret,
        'content-type': 'application/json',
        'idempotency-key': 'router-forge-request-0003',
      },
      body: JSON.stringify({
        operationType: 'forge.generate',
        input: { instruction: 'React briefly', candidateCount: 2 },
      }),
    });
    assert.equal(created.status, 202);
    const body = await created.json() as { operation: AIOperationReadModel; replayed: boolean };
    assert.equal(body.operation.id, operationId);
    assert.equal(body.replayed, false);
    assert.equal(calls[0]?.name, 'createForOwner');
    assert.deepEqual(calls[0]?.args[0], {
      ownerId: 'owner-from-cookie',
      operationType: 'forge.generate',
      idempotencyKey: 'router-forge-request-0003',
      input: { instruction: 'React briefly', contextMode: 'recent_chat', candidateCount: 2 },
    });
  });
});

test('AI operation creation rejects browser-owned scope/provider fields and invalid Idempotency-Key', async () => {
  await withServer(async (baseUrl, calls) => {
    const headers = {
      origin,
      cookie: 'madchatter_session=' + cookieSecret,
      'content-type': 'application/json',
      'idempotency-key': 'router-forge-request-0004',
    };
    const forgedScope = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ownerId: 'attacker-owner',
        operationType: 'forge.generate',
        input: { instruction: 'React briefly' },
      }),
    });
    assert.equal(forgedScope.status, 400);
    const forgedProvider = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationType: 'forge.generate',
        input: { instruction: 'React briefly', provider: 'openai' },
      }),
    });
    assert.equal(forgedProvider.status, 400);
    const invalidKey = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'short' },
      body: JSON.stringify({ operationType: 'forge.generate', input: { instruction: 'React' } }),
    });
    assert.equal(invalidKey.status, 400);
    assert.equal(calls.filter((call) => call.name === 'createForOwner').length, 0);
  });
});

test('AI operation history and single-operation reads are owner-scoped', async () => {
  await withServer(async (baseUrl, calls) => {
    const headers = { origin, cookie: 'madchatter_session=' + cookieSecret };
    const history = await fetch(baseUrl + '/api/v1/ai/operations?limit=10', { headers });
    assert.equal(history.status, 200);
    const historyBody = await history.json() as { operations: AIOperationReadModel[] };
    assert.equal(historyBody.operations[0]?.id, operationId);
    assert.deepEqual(calls[0], { name: 'listForOwner', args: ['owner-from-cookie', 10] });

    const read = await fetch(baseUrl + '/api/v1/ai/operations/' + operationId, { headers });
    assert.equal(read.status, 200);
    assert.equal(calls[1]?.name, 'readForOwner');
    assert.deepEqual(calls[1]?.args, ['owner-from-cookie', operationId]);

    const unknown = await fetch(baseUrl + '/api/v1/ai/operations/not-a-uuid', { headers });
    assert.equal(unknown.status, 404);
  });
});

test('AI operation cancellation is owner-scoped and rejects unexpected request fields', async () => {
  await withServer(async (baseUrl, calls) => {
    const headers = {
      origin,
      cookie: 'madchatter_session=' + cookieSecret,
      'content-type': 'application/json',
    };
    const invalid = await fetch(baseUrl + '/api/v1/ai/operations/' + operationId + '/cancel', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'attacker-owner' }),
    });
    assert.equal(invalid.status, 400);
    const cancelled = await fetch(baseUrl + '/api/v1/ai/operations/' + operationId + '/cancel', {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(cancelled.status, 200);
    assert.equal(calls[0]?.name, 'requestCancellation');
    assert.deepEqual(calls[0]?.args, ['owner-from-cookie', operationId]);
  });
});

test('AI operation repository errors map to safe conflict and availability responses', async () => {
  await withServer(async (baseUrl) => {
    const conflict = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: {
        origin,
        cookie: 'madchatter_session=' + cookieSecret,
        'content-type': 'application/json',
        'idempotency-key': 'router-forge-request-0005',
      },
      body: JSON.stringify({ operationType: 'forge.generate', input: { instruction: 'React' } }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json() as { error: { code: string; message: string } };
    assert.equal(conflictBody.error.code, 'idempotency_conflict');
    assert.equal(conflictBody.error.message.includes('private internal detail'), false);
  }, {
    createForOwner: async () => {
      throw new AIOperationRepositoryError('idempotency_conflict', 'private internal detail');
    },
  });

  await withServer(async (baseUrl) => {
    const unavailable = await fetch(baseUrl + '/api/v1/ai/operations?limit=10', {
      headers: { origin, cookie: 'madchatter_session=' + cookieSecret },
    });
    assert.equal(unavailable.status, 503);
    const body = await unavailable.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'database_unavailable');
    assert.equal(body.error.message.includes('private internal detail'), false);
  }, {
    listForOwner: async () => {
      throw new AIOperationRepositoryError('database_unavailable', 'private internal detail');
    },
  });
});


test('AI operation capacity errors return 429 with a retry hint', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(baseUrl + '/api/v1/ai/operations', {
      method: 'POST',
      headers: {
        origin,
        cookie: 'madchatter_session=' + cookieSecret,
        'content-type': 'application/json',
        'idempotency-key': 'router-forge-request-0006',
      },
      body: JSON.stringify({ operationType: 'forge.generate', input: { instruction: 'React' } }),
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '30');
    const body = await response.json() as { error: { code: string } };
    assert.equal(body.error.code, 'operation_capacity_reached');
  }, {
    createForOwner: async () => {
      throw new AIOperationRepositoryError('operation_capacity_reached', 'private internal detail');
    },
  });
});
