import { createServer } from 'node:http';
import { env } from '../config/env.js';
import { checkDatabase, closeDatabase } from '../db/client.js';
import { connectRedis, closeRedis } from '../redis/client.js';
import { logger } from '../observability/logger.js';
import { createApiApp } from './app.js';

const app = createApiApp();
const server = createServer(app);
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Остановка API');
  const closeHttp = new Promise<void>((resolve) => server.close(() => resolve()));
  await closeHttp;
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(0);
}
async function main(): Promise<void> {
  await checkDatabase();
  await connectRedis();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.PORT, env.HOST, () => {
      server.off('error', reject);
      logger.info({ host: env.HOST, port: env.PORT }, 'MADchatter API запущен');
      resolve();
    });
  });
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
main().catch(async (error: unknown) => {
  logger.fatal({ err: error }, 'Не удалось запустить API');
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(1);
});
