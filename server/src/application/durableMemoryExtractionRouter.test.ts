import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import test from 'node:test';
import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { MemoryExtractionReadModel, DurableMemoryExtractionService } from './durableMemoryExtractionService.js';
import { createMemoryExtractionRouter } from './durableMemoryExtractionRouter.js';

const dashboardOrigin = 'https://dashboard.example.test';
const cookieSecret = 'a'.repeat(43);
const runId = '650e8400-e29b-41d4-a716-446655440000';

const completedRun: MemoryExtractionReadModel = {
  schemaVersion: 1,
  id: runId,
  status: 'completed',
  resultCounts: { memories: 1, profiles: 0, jokes: 0, episodes: 0 },
  provider: 'openai',
  model: 'test-model',
  usage: { inputTokens: 10, outputTokens: 5 },
  safeErrorCode: null,
  createdAt: '2026-12-03T02:00:00.000Z',
  startedAt: '2026-12-03T02:00:01.000Z',
  completedAt: '2026-12-03T02:00:02.000Z',
  indeterminateAt: null,
};

async function withServer<T>(action: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  let executeCalls = 0;
  let readCalls = 0;
  const service = {
    execute: async (ownerId: string) => {
      executeCalls++;
      assert.equal(ownerId, 'owner-1');
      return completedRun;
    },
    read: async (ownerId: string, id: string) => {
      readCalls++;
      assert.equal(ownerId, 'owner-1');
      assert.equal(id, runId);
      return completedRun;
    },
  };
  const sessions = {
    resolve: async (secret: string) => secret === cookieSecret
      ? { id: 'web-session-1', ownerId: 'owner-1', expiresAt: new Date('2027-01-01T00:00:00.000Z') }
      : null,
  };
  app.use(createMemoryExtractionRouter({
    sessionRepository: sessions as unknown as BrowserSessionRepository,
    sessionCookie: { name: 'madchatter_session', secure: false, ttlDays: 14 },
    dashboardOrigin,
    service: service as unknown as DurableMemoryExtractionService,
  }));
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  try {
    const result = await action('http://127.0.0.1:' + address.port);
    return result;
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('memory extraction POST requires exact Dashboard origin and an owner session', async () => {
  await withServer(async (baseUrl) => {
    const path = '/api/v1/ai/memory/extractions';
    const body = JSON.stringify({
      schemaVersion: 1,
      idempotencyKey: 'explicit-memory-window-010',
      sourceEventIds: ['550e8400-e29b-41d4-a716-446655440000'],
    });
    const forbidden = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        origin: 'https://attacker.example',
        cookie: 'madchatter_session=' + cookieSecret,
        'content-type': 'application/json',
      },
      body,
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get('cache-control'), 'no-store, no-cache, private');

    const unauthenticated = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { origin: dashboardOrigin, 'content-type': 'application/json' },
      body,
    });
    assert.equal(unauthenticated.status, 401);
  });
});

test('memory extraction POST and GET return only scoped run data for the authenticated owner', async () => {
  await withServer(async (baseUrl) => {
    const path = '/api/v1/ai/memory/extractions';
    const body = JSON.stringify({
      schemaVersion: 1,
      idempotencyKey: 'explicit-memory-window-011',
      sourceEventIds: ['550e8400-e29b-41d4-a716-446655440000'],
    });
    const headers = {
      origin: dashboardOrigin,
      cookie: 'madchatter_session=' + cookieSecret,
      'content-type': 'application/json',
    };
    const created = await fetch(baseUrl + path, { method: 'POST', headers, body });
    assert.equal(created.status, 200);
    assert.equal(created.headers.get('cache-control'), 'no-store, no-cache, private');
    assert.deepEqual(await created.json(), completedRun);

    const read = await fetch(baseUrl + path + '/' + runId, { headers });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store, no-cache, private');
    assert.deepEqual(await read.json(), completedRun);
  });
});
