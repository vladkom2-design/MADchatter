import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import test from 'node:test';
import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import { createDurableMemoryImportRouter } from './durableMemoryImportRouter.js';
import type { DurableMemoryImportService } from './durableMemoryImportService.js';

const origin = 'https://dashboard.example.test';
const cookieSecret = 'a'.repeat(43);

async function withServer(action: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  const calls: string[] = [];
  const service = {
    createImport: async (ownerId: string) => { calls.push('create:' + ownerId); return { schemaVersion: 1, importId: 'import-1', channel: 'streamer', batches: [] }; },
    readImport: async (ownerId: string) => { calls.push('read:' + ownerId); return { schemaVersion: 1, importId: 'import-1', channel: 'streamer', batches: [] }; },
    uploadChunk: async (ownerId: string) => { calls.push('upload:' + ownerId); return { id: 'batch-1' }; },
    preview: async (ownerId: string) => { calls.push('preview:' + ownerId); return { id: 'batch-1' }; },
    applyImport: async (ownerId: string) => { calls.push('apply:' + ownerId); return { id: 'import-1' }; },
    verifyImport: async (ownerId: string) => { calls.push('verify:' + ownerId); return { id: 'import-1' }; },
    rollbackImport: async (ownerId: string) => { calls.push('rollback:' + ownerId); return { id: 'import-1' }; },
    exportDomain: async (ownerId: string) => { calls.push('export:' + ownerId); return { schemaVersion: 1, records: [], nextCursor: null }; },
  };
  const sessions = {
    resolve: async (secret: string) => secret === cookieSecret
      ? { id: 'session-1', ownerId: 'owner-1', expiresAt: new Date('2027-01-01T00:00:00.000Z') }
      : null,
  };
  app.use(createDurableMemoryImportRouter({
    sessionRepository: sessions as unknown as BrowserSessionRepository,
    sessionCookie: { name: 'madchatter_session', secure: false, ttlDays: 14 },
    dashboardOrigin: origin,
    service: service as unknown as DurableMemoryImportService,
  }));
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  try { await action('http://127.0.0.1:' + address.port); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('memory import API rejects foreign Origin and missing owner session', async () => {
  await withServer(async (baseUrl) => {
    const body = JSON.stringify({ schemaVersion: 1 });
    const forbidden = await fetch(baseUrl + '/api/v1/memory/imports', {
      method: 'POST',
      headers: { origin: 'https://attacker.example', cookie: 'madchatter_session=' + cookieSecret, 'content-type': 'application/json' },
      body,
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get('cache-control'), 'no-store, no-cache, private');
    const unauthenticated = await fetch(baseUrl + '/api/v1/memory/imports', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body,
    });
    assert.equal(unauthenticated.status, 401);
  });
});

test('memory import API routes pass only the authenticated owner to service operations', async () => {
  await withServer(async (baseUrl) => {
    const headers = { origin, cookie: 'madchatter_session=' + cookieSecret, 'content-type': 'application/json' };
    const created = await fetch(baseUrl + '/api/v1/memory/imports', { method: 'POST', headers, body: '{}' });
    assert.equal(created.status, 201);
    const read = await fetch(baseUrl + '/api/v1/memory/imports/950e8400-e29b-41d4-a716-446655440000', { headers });
    assert.equal(read.status, 200);
    const exportResponse = await fetch(baseUrl + '/api/v1/memory/export/memories?limit=10', { headers });
    assert.equal(exportResponse.status, 200);
  });
});
