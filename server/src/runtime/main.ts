import { createServer } from 'node:http';
import { env } from '../config/env.js';
import { checkDatabase, closeDatabase, db } from '../db/client.js';
import { connectRedis, closeRedis, redis } from '../redis/client.js';
import { logger } from '../observability/logger.js';
import { getReadiness } from '../health/probes.js';
import { decodeTokenEncryptionKey } from '../auth/tokenCrypto.js';
import { TwitchAccountRepository, TwitchAccountRepositoryError } from '../auth/twitchAccountRepository.js';
import { TwitchOAuthClient } from '../auth/twitchOAuthClient.js';
import {
  TwitchTokenLifecycleService,
  type TwitchTokenLockRedisClient,
} from '../auth/tokenLifecycleService.js';
import { TwitchHelixChatSender } from '../chat/helixChatSender.js';
import { TwitchChatSendQueue } from '../chat/twitchChatSendQueue.js';
import {
  TwitchEventSubApiClient,
  TwitchEventSubClient,
  TwitchChatEventStreamPublisher,
  type TwitchChatEventStreamRedisClient,
} from '../chat/eventsub/index.js';

interface RuntimeTokenServices {
  lifecycle: TwitchTokenLifecycleService;
  accountRepository: TwitchAccountRepository;
}

let shuttingDown = false;
let tokenServices: RuntimeTokenServices | null = null;
let eventSubClient: TwitchEventSubClient | null = null;
let chatSendQueue: TwitchChatSendQueue | null = null;

function createTokenServices(): RuntimeTokenServices | null {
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
  const accountRepository = new TwitchAccountRepository(db, {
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

  const lifecycle = new TwitchTokenLifecycleService(accountRepository, oauth, lockRedis, {}, {
    info: (fields, message) => logger.info({ ...fields }, message),
    warn: (fields, message) => logger.warn({ ...fields }, message),
    error: (fields, message) => logger.error({ ...fields }, message),
  });

  return { lifecycle, accountRepository };
}

function createChatSendQueue(services: RuntimeTokenServices): TwitchChatSendQueue | null {
  if (!env.TWITCH_EVENTSUB_ENABLED) return null;

  const sender = new TwitchHelixChatSender({
    clientId: env.TWITCH_CLIENT_ID,
    broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
    senderUserId: env.TWITCH_BOT_USER_ID,
  }, services.lifecycle);

  return new TwitchChatSendQueue(
    (input, signal) => sender.sendMessage(input, signal),
    {
      maxPending: 500,
      minIntervalMs: 1_000,
      maxMessagesInWindow: 20,
      windowMs: 30_000,
    },
  );
}

function createEventSubClient(services: RuntimeTokenServices): TwitchEventSubClient | null {
  if (!env.TWITCH_EVENTSUB_ENABLED) return null;

  const api = new TwitchEventSubApiClient({
    clientId: env.TWITCH_CLIENT_ID,
  }, services.lifecycle);

  const streamRedis: TwitchChatEventStreamRedisClient = {
    eval: async (
      script,
      numberOfKeys,
      streamKey,
      dedupeKey,
      payloadJson,
      maxLength,
      eventSubMessageId,
      chatMessageId,
      dedupeTtlSeconds,
    ) => {
      const result = await redis.eval(
        script,
        numberOfKeys,
        streamKey,
        dedupeKey,
        payloadJson,
        maxLength,
        eventSubMessageId,
        chatMessageId,
        dedupeTtlSeconds,
      );
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };
  const publisher = new TwitchChatEventStreamPublisher(streamRedis);

  return new TwitchEventSubClient({
    botUserId: env.TWITCH_BOT_USER_ID,
    broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
  }, {
    createChatMessageSubscription: async (sessionId) => {
      await api.createChatMessageSubscription({
        sessionId,
        broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
        botUserId: env.TWITCH_BOT_USER_ID,
      });
    },
    onChatMessage: async (message) => {
      const result = await publisher.publish(message);
      if (!result.published) {
        logger.warn(
          { messageId: message.messageId },
          'Повторное Twitch EventSub сообщение отброшено по Redis dedupe',
        );
      }
    },
    onRevocation: async (revocation) => {
      if (revocation.status === 'authorization_revoked') {
        try {
          await services.accountRepository.markReauthRequired(env.TWITCH_BOT_USER_ID);
        } catch (error) {
          // A deliberate /api/auth/twitch/disconnect marks the account revoked
          // and clears its credentials before Twitch closes the subscription.
          if (
            error instanceof TwitchAccountRepositoryError &&
            error.code === 'account_not_found'
          ) {
            logger.info(
              { status: revocation.status },
              'EventSub revoked after the bot account was already disconnected locally',
            );
            return;
          }
          throw error;
        }
      }
    },
    onStateChange: (state) => {
      logger.info({ state }, 'Изменилось состояние Twitch EventSub');
    },
  }, undefined, {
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
      workloads: [
        {
          name: 'twitchEventSub',
          status: eventSubClient?.getState() ?? 'disabled',
        },
        {
          name: 'twitchChatSendQueue',
          status: chatSendQueue ? (chatSendQueue.getSnapshot().closed ? 'stopped' : 'ready') : 'disabled',
        },
      ],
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
  await chatSendQueue?.close();
  await eventSubClient?.stop();
  await tokenServices?.lifecycle.stop();
  const closeHttp = new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await closeHttp;
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(0);
}

async function main(): Promise<void> {
  await checkDatabase();
  await connectRedis();

  tokenServices = createTokenServices();
  if (tokenServices) {
    await tokenServices.lifecycle.start();
    chatSendQueue = createChatSendQueue(tokenServices);
    eventSubClient = createEventSubClient(tokenServices);
    if (eventSubClient) {
      try {
        await eventSubClient.start();
      } catch {
        logger.error(
          {},
          'Не удалось запустить Twitch EventSub; Runtime остаётся доступен, повторите запуск после устранения причины',
        );
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(env.RUNTIME_HEALTH_PORT, env.HOST, () => {
      healthServer.off('error', reject);
      logger.info(
        { host: env.HOST, port: env.RUNTIME_HEALTH_PORT },
        'Runtime Worker Foundation запущен; Twitch OAuth и EventSub выполняются на сервере',
      );
      resolve();
    });
  });
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
main().catch(async (error: unknown) => {
  logger.fatal({ err: error }, 'Не удалось запустить Runtime Worker');
  await chatSendQueue?.close();
  await eventSubClient?.stop();
  await tokenServices?.lifecycle.stop();
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(1);
});
