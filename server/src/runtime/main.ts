import { createServer } from 'node:http';
import { env } from '../config/env.js';
import { checkDatabase, closeDatabase, db } from '../db/client.js';
import { connectRedis, closeRedis, redis } from '../redis/client.js';
import { logger } from '../observability/logger.js';
import { getReadiness } from '../health/probes.js';
import { decodeTokenEncryptionKey } from '../auth/tokenCrypto.js';
import { TwitchAccountRepository } from '../auth/twitchAccountRepository.js';
import { TwitchOAuthClient } from '../auth/twitchOAuthClient.js';
import {
  TwitchTokenLifecycleService,
  type TwitchTokenLockRedisClient,
} from '../auth/tokenLifecycleService.js';

let shuttingDown = false;
let tokenLifecycle: TwitchTokenLifecycleService | null = null;

function createTokenLifecycle(): TwitchTokenLifecycleService | null {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET || !env.TOKEN_ENCRYPTION_KEY) {
    logger.warn(
      {},
      'Twitch token lifecycle отключён: для Runtime не настроены Twitch OAuth credentials или TOKEN_ENCRYPTION_KEY',
    );
    return null;
  }

  const oauth = new TwitchOAuthClient({
    clientId: env.TWITCH_CLIENT_ID,
    clientSecret: env.TWITCH_CLIENT_SECRET,
    redirectUri: env.TWITCH_REDIRECT_URI,
  });
  const repository = new TwitchAccountRepository(db, {
    encryptionKey: decodeTokenEncryptionKey(env.TOKEN_ENCRYPTION_KEY),
    keyVersion: env.TOKEN_ENCRYPTION_KEY_VERSION,
  });
  const lockRedis: TwitchTokenLockRedisClient = {
    set: async (key, value, expiryMode, ttlMs, condition) => {
      const result = await redis.set(key, value, expiryMode, ttlMs, condition);
      return result === 'OK' ? 'OK' : null;
    },
    eval: async (script, numberOfKeys, key, expectedValue) => {
      const result = await redis.eval(script, numberOfKeys, key, expectedValue);
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };

  return new TwitchTokenLifecycleService(repository, oauth, lockRedis, {}, {
    info: (fields, message) => logger.info({ ...fields }, message),
    warn: (fields, message) => logger.warn({ ...fields }, message),
    error: (fields, message) => logger.error({ ...fields }, message),
  });
}

const healthServer = createServer(async (req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'alive', service: 'runtime' }));
    return;
  }
  if (req.url === '/health/ready') {
    const health = await getReadiness();
    res.writeHead(health.ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      status: health.ready ? 'ready' : 'not_ready',
      service: 'runtime',
      phase: 'foundation',
      workloads: [],
      checks: health.checks,
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Остановка Runtime Worker');
  await tokenLifecycle?.stop();
  const closeHttp = new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await closeHttp;
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(0);
}

async function main(): Promise<void> {
  await checkDatabase();
  await connectRedis();

  tokenLifecycle = createTokenLifecycle();
  if (tokenLifecycle) await tokenLifecycle.start();

  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(env.RUNTIME_HEALTH_PORT, env.HOST, () => {
      healthServer.off('error', reject);
      logger.info(
        { host: env.HOST, port: env.RUNTIME_HEALTH_PORT },
        'Runtime Worker Foundation запущен; Twitch OAuth lifecycle выполняется на сервере',
      );
      resolve();
    });
  });
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
main().catch(async (error: unknown) => {
  logger.fatal({ err: error }, 'Не удалось запустить Runtime Worker');
  await tokenLifecycle?.stop();
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(1);
});
