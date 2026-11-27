import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../observability/logger.js';

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  retryStrategy: (attempt: number) => Math.min(attempt * 500, 5_000),
});
redis.on('error', (error: Error) => logger.error({ err: error }, 'Ошибка соединения Redis'));
redis.on('ready', () => logger.info('Соединение Redis готово'));
export async function connectRedis(): Promise<void> {
  if (redis.status === 'wait') await redis.connect();
  await redis.ping();
}
export async function checkRedis(): Promise<void> { await redis.ping(); }
export async function closeRedis(): Promise<void> {
  if (redis.status === 'ready') { await redis.quit(); return; }
  if (redis.status !== 'end') redis.disconnect();
}
