import express, { type Request, type Response } from 'express';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';
import {
  parseGenerationProviderInput,
  type GenerationProviderInput,
  type GenerationProviderReadModel,
  type GenerationProviderHealthResult,
  type PostgresGenerationProviderRepository,
} from './generationProviderRepository.js';
import type { DecisionRuntimeHealth } from './decisionModelGateway.js';

interface RouterSession { ownerId: string; }

export interface GenerationProviderRouterOptions {
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  generationProviderRepository: PostgresGenerationProviderRepository | null;
  checkGenerationProvider: (ownerId: string) => Promise<GenerationProviderHealthResult>;
  allowedHosts: readonly string[];
  checkDecisionRuntime: (signal?: AbortSignal) => Promise<DecisionRuntimeHealth>;
  decisionRuntimeEnabled: boolean;
  decisionModel: string;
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

function dashboardOriginAllowed(req: Request, origin: string): boolean {
  const requestOrigin = req.header('origin');
  if (requestOrigin) return requestOrigin === origin;
  const referer = req.header('referer');
  if (!referer) return false;
  try { return new URL(referer).origin === origin; } catch { return false; }
}

async function resolveOwner(
  req: Request,
  options: GenerationProviderRouterOptions,
): Promise<RouterSession | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId } : null;
}

export function createGenerationProviderRouter(options: GenerationProviderRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Generation provider router requires an exact Dashboard origin');
  }
  const router = express.Router();

  router.get('/api/v1/ai/generation-provider', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardOriginAllowed(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      if (!options.generationProviderRepository) {
        sendError(res, 503, 'provider_encryption_unavailable', 'Серверное хранилище ключей платного провайдера не настроено.');
        return;
      }
      const state: GenerationProviderReadModel = await options.generationProviderRepository.readForOwner(owner.ownerId);
      res.status(200).json(state);
    } catch {
      sendError(res, 503, 'generation_provider_unavailable', 'Не удалось прочитать конфигурацию генерации.');
    }
  });

  router.put('/api/v1/ai/generation-provider', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      if (!options.generationProviderRepository) {
        sendError(res, 503, 'provider_encryption_unavailable', 'Серверное хранилище ключей платного провайдера не настроено.');
        return;
      }
      const input: GenerationProviderInput | null = parseGenerationProviderInput(req.body, options.allowedHosts);
      if (!input) {
        sendError(res, 400, 'invalid_generation_provider', 'Конфигурация провайдера содержит недопустимые или неизвестные поля.');
        return;
      }
      await options.generationProviderRepository.saveForOwner(owner.ownerId, input);
      res.status(200).json(await options.generationProviderRepository.readForOwner(owner.ownerId));
    } catch {
      sendError(res, 503, 'generation_provider_save_unavailable', 'Не удалось сохранить конфигурацию генерации.');
    }
  });

  router.delete('/api/v1/ai/generation-provider', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      if (!options.generationProviderRepository) {
        sendError(res, 503, 'provider_encryption_unavailable', 'Серверное хранилище ключей платного провайдера не настроено.');
        return;
      }
      await options.generationProviderRepository.deleteForOwner(owner.ownerId);
      res.status(200).json({
        schemaVersion: 1,
        configured: false,
        provider: null,
        model: null,
        baseUrl: null,
        capabilities: { json: true, vision: false },
        credentialVersion: null,
        health: { state: 'unknown', checkedAt: null, lastSafeErrorCode: null },
        timeoutMs: null,
        updatedAt: null,
      } satisfies GenerationProviderReadModel);
    } catch {
      sendError(res, 503, 'generation_provider_delete_unavailable', 'Не удалось удалить конфигурацию генерации.');
    }
  });

  router.post('/api/v1/ai/generation-provider/check', async (req: Request, res: Response) => {
    noStore(res);
    if (req.header('origin') !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      if (!options.generationProviderRepository) {
        sendError(res, 503, 'provider_encryption_unavailable', 'Серверное хранилище ключей платного провайдера не настроено.');
        return;
      }
      const result = await options.checkGenerationProvider(owner.ownerId);
      res.status(result.state === 'not_configured' ? 409 : 200).json({
        schemaVersion: 1,
        ...result,
      });
    } catch {
      sendError(res, 503, 'generation_provider_check_unavailable', 'Не удалось выполнить проверку платного провайдера.');
    }
  });

  router.get('/api/v1/ai/decision-runtime', async (req: Request, res: Response) => {
    noStore(res);
    if (!dashboardOriginAllowed(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const health = await options.checkDecisionRuntime();
      res.status(200).json({
        schemaVersion: 1,
        enabled: options.decisionRuntimeEnabled,
        model: options.decisionModel,
        state: health.state,
        checkedAt: health.checkedAt,
        lastSafeErrorCode: health.errorCode,
      });
    } catch {
      sendError(res, 503, 'decision_runtime_status_unavailable', 'Не удалось проверить локальную модель принятия решений.');
    }
  });

  return router;
}
