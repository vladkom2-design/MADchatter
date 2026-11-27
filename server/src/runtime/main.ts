import { createServer } from 'node:http';
import { env } from '../config/env.js';
import { checkDatabase, closeDatabase } from '../db/client.js';
import { connectRedis, closeRedis } from '../redis/client.js';
import { logger } from '../observability/logger.js';
import { getReadiness } from '../health/probes.js';

let shuttingDown = false;
const healthServer = createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'alive', service: 'runtime' }));
    return;
  }
  if (req.url === '/health/ready') {
    const health = await getReadiness();
    res.writeHead(health.ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: health.ready ? 'ready' : 'not_ready', service: 'runtime', phase: 'foundation', workloads: [], checks: health.checks }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Остановка Runtime Worker');
  const closeHttp = new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await closeHttp;
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(0);
}
async function main(): Promise<void> {
  await checkDatabase();
  await connectRedis();
  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(env.RUNTIME_HEALTH_PORT, env.HOST, () => {
      healthServer.off('error', reject);
      logger.info({ host: env.HOST, port: env.RUNTIME_HEALTH_PORT }, 'Runtime Worker Foundation запущен; обработчики Twitch-сессии будут добавлены на следующих этапах');
      resolve();
    });
  });
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
main().catch(async (error: unknown) => {
  logger.fatal({ err: error }, 'Не удалось запустить Runtime Worker');
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(1);
});
