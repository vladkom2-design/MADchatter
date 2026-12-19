import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from '../config/env.js';
import { getReadiness } from '../health/probes.js';
import { logger } from '../observability/logger.js';
import { db, pool } from '../db/client.js';
import { redis } from '../redis/client.js';
import { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import { decodeTokenEncryptionKey } from '../auth/tokenCrypto.js';
import { OAuthStateStore } from '../auth/oauthStateStore.js';
import { TwitchOAuthClient } from '../auth/twitchOAuthClient.js';
import { TwitchAccountRepository } from '../auth/twitchAccountRepository.js';
import { createTwitchAuthRouter } from '../auth/router.js';
import { createDashboardChatRouter } from '../chat/dashboardChatRouter.js';
import { createDashboardApplicationRouter } from '../application/dashboardApplicationRouter.js';
import { createGenerationProviderRouter } from '../application/generationProviderRouter.js';
import { PostgresGenerationProviderRepository } from '../application/generationProviderRepository.js';
import { OllamaDecisionModelGateway } from '../application/decisionModelGateway.js';
import { decodeProviderSecretKeyring } from '../auth/providerSecretCrypto.js';
import { AIProviderGateway, AIProviderGatewayError } from '../application/providerGateway.js';
import { DurableMemoryImportService } from '../application/durableMemoryImportService.js';
import { createDurableMemoryImportRouter } from '../application/durableMemoryImportRouter.js';
import { PostgresAIOperationRepository } from '../application/aiOperationRepository.js';
import { PostgresAIOperationCostBudgetRepository } from '../application/aiOperationCostBudgetRepository.js';
import { createAIOperationRouter } from '../application/aiOperationRouter.js';
import { DurableMemoryExtractionService } from '../application/durableMemoryExtractionService.js';
import { createMemoryExtractionRouter } from '../application/durableMemoryExtractionRouter.js';

export function createApiApp() {
  const app = express();
  const dashboardOrigin = env.CORS_ORIGIN_LIST[0];
  if (!dashboardOrigin) throw new Error('DASHBOARD_ORIGIN is missing from CORS_ORIGINS');

  const oauthClient = env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET
    ? new TwitchOAuthClient({
        clientId: env.TWITCH_CLIENT_ID,
        clientSecret: env.TWITCH_CLIENT_SECRET,
        redirectUri: env.TWITCH_REDIRECT_URI,
      })
    : null;

  const encryptionKey = env.TOKEN_ENCRYPTION_KEY
    ? decodeTokenEncryptionKey(env.TOKEN_ENCRYPTION_KEY)
    : null;
  const accountRepository = encryptionKey
    ? new TwitchAccountRepository(db, {
        encryptionKey,
        keyVersion: env.TOKEN_ENCRYPTION_KEY_VERSION,
      })
    : null;

  const oauthStateRedisClient: ConstructorParameters<typeof OAuthStateStore>[0] = {
    set: async (key, value, expiryMode, ttlSeconds, condition) => {
      const result = await redis.set(key, value, expiryMode, ttlSeconds, condition);
      return result === 'OK' ? 'OK' : null;
    },
    get: (key) => redis.get(key),
    eval: async (script, numberOfKeys, key, expectedValue) => {
      const result = await redis.eval(script, numberOfKeys, key, expectedValue);
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };

  const providerSecretKeyring = decodeProviderSecretKeyring(
    env.AI_PROVIDER_ENCRYPTION_KEY,
    env.AI_PROVIDER_ENCRYPTION_KEY_VERSION,
    env.AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS,
  );
  const generationProviderRepository = providerSecretKeyring.keys.has(providerSecretKeyring.activeVersion)
    ? new PostgresGenerationProviderRepository(pool, providerSecretKeyring, env.AI_PROVIDER_ALLOWED_HOST_LIST)
    : null;
  const decisionModelGateway = new OllamaDecisionModelGateway({
    enabled: env.DECISION_RUNTIME_ENABLED,
    baseUrl: env.DECISION_RUNTIME_URL,
    model: env.DECISION_MODEL,
    timeoutMs: env.DECISION_RUNTIME_TIMEOUT_MS,
  });

  const sessionRepository = new BrowserSessionRepository(db, { ttlDays: env.SESSION_TTL_DAYS });
  const authRouter = createTwitchAuthRouter({
    oauthClient,
    accountRepository,
    sessionRepository,
    stateStore: new OAuthStateStore(oauthStateRedisClient),
    database: db,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    oauthStateCookie: { secure: env.SESSION_COOKIE_SECURE },
    allowedOrigins: env.CORS_ORIGIN_LIST,
    dashboardOrigin,
  });
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN_LIST, credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'] }));
  app.use(express.json({ limit: '1mb', strict: true }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestedId = req.header('x-request-id');
    const requestId = requestedId && /^[a-zA-Z0-9._:-]{1,100}$/.test(requestedId) ? requestedId : randomUUID();
    res.setHeader('x-request-id', requestId);
    res.locals.requestId = requestId;
    next();
  });
  app.get('/health/live', (_req, res) => res.status(200).json({ status: 'alive', service: 'api' }));
  app.get('/health/ready', async (_req, res) => {
    const health = await getReadiness();
    res.status(health.ready ? 200 : 503).json({ status: health.ready ? 'ready' : 'not_ready', service: 'api', checks: health.checks });
  });
  app.use(authRouter);
  app.use(createDashboardChatRouter({
    pool,
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    runtimeInternalUrl: env.RUNTIME_INTERNAL_URL,
    runtimeControlToken: env.RUNTIME_CONTROL_TOKEN,
  }));
  app.use(createGenerationProviderRouter({
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    generationProviderRepository,
    allowedHosts: env.AI_PROVIDER_ALLOWED_HOST_LIST,
    checkGenerationProvider: async (ownerId) => {
      const checkedAt = new Date().toISOString();
      if (!generationProviderRepository) {
        return {
          state: 'not_configured',
          provider: null,
          model: null,
          checkedAt,
          lastSafeErrorCode: 'provider_encryption_unavailable',
          usage: null,
        };
      }
      const configured = await generationProviderRepository.loadForOwner(ownerId);
      if (!configured) {
        return {
          state: 'not_configured',
          provider: null,
          model: null,
          checkedAt,
          lastSafeErrorCode: 'generation_provider_not_configured',
          usage: null,
        };
      }
      const gateway = new AIProviderGateway(configured.configuration);
      try {
        const result = await gateway.generate({
          system: 'Return only a JSON object with the boolean property ok set to true.',
          messages: [{ role: 'user', content: 'Provider connection check. Return {"ok":true}.' }],
          responseFormat: 'json',
          temperature: 0,
          maxOutputTokens: 32,
        });
        if (!result.json || typeof result.json !== 'object' ||
            (result.json as Record<string, unknown>).ok !== true) {
          throw new Error('provider_check_invalid_response');
        }
        await generationProviderRepository.recordHealth(ownerId, 'ready', null);
        return {
          state: 'ready',
          provider: configured.configuration.provider as Exclude<typeof configured.configuration.provider, 'disabled' | 'ollama'>,
          model: configured.configuration.model,
          checkedAt,
          lastSafeErrorCode: null,
          usage: result.usage,
        };
      } catch (error) {
        const safeErrorCode = error instanceof AIProviderGatewayError
          ? error.code
          : 'provider_check_failed';
        await generationProviderRepository.recordHealth(ownerId, 'unavailable', safeErrorCode);
        return {
          state: 'unavailable',
          provider: configured.configuration.provider as Exclude<typeof configured.configuration.provider, 'disabled' | 'ollama'>,
          model: configured.configuration.model,
          checkedAt,
          lastSafeErrorCode: safeErrorCode,
          usage: null,
        };
      }
    },
    checkDecisionRuntime: (signal) => decisionModelGateway.checkHealth(signal),
    decisionRuntimeEnabled: env.DECISION_RUNTIME_ENABLED,
    decisionModel: env.DECISION_MODEL,
  }));
  app.use(createMemoryExtractionRouter({
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    service: new DurableMemoryExtractionService({
      pool,
      generationProviderRepository,
      applicationEnabled: env.AI_APPLICATION_ENABLED,
      broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
      botUserId: env.TWITCH_BOT_USER_ID,
    }),
  }));
  app.use(createAIOperationRouter({
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    repository: new PostgresAIOperationRepository(pool),
    budgetRepository: new PostgresAIOperationCostBudgetRepository(pool),
  }));

  app.use(createDurableMemoryImportRouter({
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    service: new DurableMemoryImportService({
      pool,
      botUserId: env.TWITCH_BOT_USER_ID,
      broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
    }),
  }));
  app.use(createDashboardApplicationRouter({
    pool,
    sessionRepository,
    sessionCookie: {
      name: env.SESSION_COOKIE_NAME,
      secure: env.SESSION_COOKIE_SECURE,
      ttlDays: env.SESSION_TTL_DAYS,
    },
    dashboardOrigin,
    applicationEnabled: env.AI_APPLICATION_ENABLED,
    applicationMode: env.AI_APPLICATION_MODE,
    decisionRuntimeEnabled: env.DECISION_RUNTIME_ENABLED,
    mediaEnabled: env.TWITCH_MEDIA_ENABLED,
    visionEnabled: env.AI_VISION_ENABLED,
    allowTextOnlyDegradedMode: env.AI_ALLOW_TEXT_ONLY_DEGRADED_MODE,
  }));
  app.get('/api/foundation', (_req, res) => res.status(200).json({
    name: 'MADchatter Server', phase: 'foundation', status: 'scaffold',
    message: 'Серверная основа работает. Twitch OAuth и обработчики канала будут подключены на следующих этапах.',
  }));
  app.use((_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Маршрут не найден.' } }));
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    logger.error({ err: error, requestId, method: req.method, path: req.path }, 'Необработанная ошибка HTTP');
    if (res.headersSent) return;
    res.status(500).json({ error: { code: 'internal_error', message: 'Внутренняя ошибка сервера.', requestId } });
  });
  return app;
}
