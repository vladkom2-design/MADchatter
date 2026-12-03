import express, { type Request, type Response } from 'express';
import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';
import {
  MemoryExtractionServiceError,
  type DurableMemoryExtractionService,
} from './durableMemoryExtractionService.js';

export interface MemoryExtractionRouterOptions {
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  service: DurableMemoryExtractionService;
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendError(res: Response, status: number, code: string, message: string): void {
  noStore(res);
  res.status(status).json({ error: { code, message } });
}

function originAllowed(req: Request, origin: string): boolean {
  if (req.method === 'POST') return req.header('origin') === origin;
  const requestOrigin = req.header('origin');
  if (requestOrigin) return requestOrigin === origin;
  const referer = req.header('referer');
  if (!referer) return false;
  try { return new URL(referer).origin === origin; } catch { return false; }
}

async function resolveOwner(
  req: Request,
  options: MemoryExtractionRouterOptions,
): Promise<{ ownerId: string } | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId } : null;
}

function handleServiceError(res: Response, error: unknown): void {
  if (!(error instanceof MemoryExtractionServiceError)) {
    sendError(res, 503, 'memory_extraction_unavailable', 'Не удалось выполнить обработку памяти.');
    return;
  }
  const statusByCode: Record<string, number> = {
    invalid_request: 400,
    ai_application_disabled: 409,
    channel_session_unavailable: 409,
    channel_ai_disabled: 409,
    source_events_not_found: 404,
    no_human_evidence: 422,
    provider_not_configured: 409,
    idempotency_conflict: 409,
    extraction_in_progress: 409,
    run_not_found: 404,
    database_unavailable: 503,
  };
  const messageByCode: Record<string, string> = {
    invalid_request: 'Запрос содержит недопустимые или слишком большие данные.',
    ai_application_disabled: 'Серверное AI-приложение выключено глобальным переключателем.',
    channel_session_unavailable: 'Не найдена активная авторизованная конфигурация собственного Twitch-канала.',
    channel_ai_disabled: 'AI для этого канала выключен.',
    source_events_not_found: 'Часть указанных сообщений не принадлежит настроенному каналу.',
    no_human_evidence: 'В указанных событиях нет подходящих сообщений зрителей или стримера.',
    provider_not_configured: 'Платный generation provider не настроен на сервере.',
    idempotency_conflict: 'Этот idempotency key уже использован для другого набора событий.',
    extraction_in_progress: 'Для этого канала уже выполняется извлечение памяти.',
    run_not_found: 'Запуск извлечения не найден.',
    database_unavailable: 'Серверное хранилище памяти временно недоступно.',
  };
  sendError(res, statusByCode[error.code] ?? 500, error.code, messageByCode[error.code] ?? 'Не удалось выполнить обработку памяти.');
}

export function createMemoryExtractionRouter(options: MemoryExtractionRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Memory extraction router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.post('/api/v1/ai/memory/extractions', async (req: Request, res: Response) => {
    noStore(res);
    if (!originAllowed(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const result = await options.service.execute(owner.ownerId, req.body);
      res.status(result.status === 'running' || result.status === 'queued' ? 202 : 200).json(result);
    } catch (error) {
      handleServiceError(res, error);
    }
  });

  router.get('/api/v1/ai/memory/extractions/:id', async (req: Request, res: Response) => {
    noStore(res);
    if (!originAllowed(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const result = await options.service.read(owner.ownerId, String(req.params.id));
      if (!result) {
        sendError(res, 404, 'run_not_found', 'Запуск извлечения не найден.');
        return;
      }
      res.status(result.status === 'running' || result.status === 'queued' ? 202 : 200).json(result);
    } catch (error) {
      handleServiceError(res, error);
    }
  });

  return router;
}
