import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from '../config/env.js';
import { getReadiness } from '../health/probes.js';
import { logger } from '../observability/logger.js';

export function createApiApp() {
  const app = express();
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
