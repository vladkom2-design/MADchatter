import { checkDatabase } from '../db/client.js';
import { checkRedis } from '../redis/client.js';

export interface DependencyHealth { status: 'ok' | 'error'; latencyMs: number; error?: string; }
async function measure(check: () => Promise<void>): Promise<DependencyHealth> {
  const startedAt = performance.now();
  try { await check(); return { status: 'ok', latencyMs: Math.round(performance.now() - startedAt) }; }
  catch { return { status: 'error', latencyMs: Math.round(performance.now() - startedAt), error: 'dependency_unavailable' }; }
}
export async function getReadiness(): Promise<{ ready: boolean; checks: { postgres: DependencyHealth; redis: DependencyHealth } }> {
  const [postgres, redis] = await Promise.all([measure(checkDatabase), measure(checkRedis)]);
  return { ready: postgres.status === 'ok' && redis.status === 'ok', checks: { postgres, redis } };
}
