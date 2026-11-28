import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/madchatter';
process.env.REDIS_URL ??= 'redis://localhost:6379/0';
const { createDashboardChatRouter } = await import('./dashboardChatRouter.js');

function options(runtimeInternalUrl: string) {
  return {
    pool: {} as Pool,
    sessionRepository: {} as BrowserSessionRepository,
    sessionCookie: { name: 'madchatter_session', secure: true, ttlDays: 14 },
    dashboardOrigin: 'https://dashboard.example.test',
    runtimeInternalUrl,
    runtimeControlToken: 'test-runtime-control-secret-'.padEnd(40, 'x'),
  };
}

test('Dashboard chat router accepts only the local private Runtime service URL', () => {
  assert.doesNotThrow(() => createDashboardChatRouter(options('http://runtime:8081')));
  assert.doesNotThrow(() => createDashboardChatRouter(options('http://127.0.0.1:8081')));
  assert.throws(
    () => createDashboardChatRouter(options('https://runtime.example.test:8081')),
    /local Runtime service/,
  );
  assert.throws(
    () => createDashboardChatRouter(options('http://169.254.169.254/latest/meta-data')),
    /local Runtime service/,
  );
  assert.throws(
    () => createDashboardChatRouter(options('http://runtime:8081/internal/redirect')),
    /local Runtime service/,
  );
});

test('Dashboard chat router requires an exact Dashboard origin', () => {
  assert.throws(() => createDashboardChatRouter({
    ...options('http://runtime:8081'),
    dashboardOrigin: 'https://dashboard.example.test/path',
  }), /exact Dashboard origin/);
});
