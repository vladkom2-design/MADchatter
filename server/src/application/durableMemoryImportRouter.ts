import express, { type Request, type Response } from 'express';
import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';
import {
  MemoryImportServiceError,
  type DurableMemoryImportService,
} from './durableMemoryImportService.js';

export interface DurableMemoryImportRouterOptions {
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  service: DurableMemoryImportService;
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
  if (req.method !== 'GET') return req.header('origin') === origin;
  const requestOrigin = req.header('origin');
  if (requestOrigin) return requestOrigin === origin;
  const referer = req.header('referer');
  if (!referer) return false;
  try { return new URL(referer).origin === origin; } catch { return false; }
}

async function resolveOwner(
  req: Request,
  options: DurableMemoryImportRouterOptions,
): Promise<{ ownerId: string } | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId } : null;
}

function handleError(res: Response, error: unknown): void {
  if (!(error instanceof MemoryImportServiceError)) {
    sendError(res, 503, 'memory_import_unavailable', 'Не удалось выполнить операцию импорта памяти.');
    return;
  }
  const status: Record<string, number> = {
    invalid_manifest: 400,
    channel_session_unavailable: 409,
    source_channel_mismatch: 409,
    import_idempotency_conflict: 409,
    import_not_found: 404,
    domain_not_found: 404,
    invalid_chunk: 400,
    chunk_conflict: 409,
    chunk_upload_closed: 409,
    chunk_incomplete: 409,
    manifest_checksum_mismatch: 422,
    invalid_source_record: 422,
    duplicate_source_record: 422,
    database_unavailable: 503,
  };
  const message: Record<string, string> = {
    invalid_manifest: 'Manifest или параметры импорта имеют неверный формат.',
    channel_session_unavailable: 'Не найдена активная авторизованная конфигурация Twitch-канала.',
    source_channel_mismatch: 'Экспорт относится к другому Twitch-каналу.',
    import_idempotency_conflict: 'Этот idempotency key уже использован для другого manifest.',
    import_not_found: 'Импорт не найден.',
    domain_not_found: 'Домен не найден в manifest импорта.',
    invalid_chunk: 'Chunk превышает допустимый размер или содержит недопустимые записи.',
    chunk_conflict: 'Chunk с таким индексом уже загружен с другим содержимым.',
    chunk_upload_closed: 'Загрузка или изменение chunks для этого импорта уже закрыты.',
    chunk_incomplete: 'Не все chunks загружены или применены.',
    manifest_checksum_mismatch: 'Checksum manifest или chunk не совпадает.',
    invalid_source_record: 'Одна из записей содержит недопустимые поля.',
    duplicate_source_record: 'В одном домене обнаружены повторяющиеся исходные ID.',
    database_unavailable: 'Хранилище импорта временно недоступно.',
  };
  sendError(res, status[error.code] ?? 500, error.code, message[error.code] ?? 'Операция импорта не выполнена.');
}

export function createDurableMemoryImportRouter(options: DurableMemoryImportRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('Memory import router requires an exact Dashboard origin');
  }
  const router = express.Router();

  async function withOwner(
    req: Request, res: Response, action: (ownerId: string) => Promise<void>,
  ): Promise<void> {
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
      await action(owner.ownerId);
    } catch (error) {
      handleError(res, error);
    }
  }

  router.post('/api/v1/memory/imports', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.createImport(ownerId, req.body);
      res.status(201).json(result);
    });
  });

  router.get('/api/v1/memory/imports/:id', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.readImport(ownerId, String(req.params.id));
      res.status(200).json(result);
    });
  });

  router.put('/api/v1/memory/imports/:id/:domain/chunks/:chunkIndex', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.uploadChunk(
        ownerId,
        String(req.params.id),
        String(req.params.domain),
        Number(req.params.chunkIndex),
        req.body?.records,
      );
      res.status(200).json(result);
    });
  });

  router.post('/api/v1/memory/imports/:id/:domain/preview', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.preview(ownerId, String(req.params.id), String(req.params.domain));
      res.status(200).json(result);
    });
  });

  router.post('/api/v1/memory/imports/:id/apply', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.applyImport(ownerId, String(req.params.id));
      res.status(200).json(result);
    });
  });

  router.post('/api/v1/memory/imports/:id/verify', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.verifyImport(ownerId, String(req.params.id));
      res.status(200).json(result);
    });
  });

  router.post('/api/v1/memory/imports/:id/rollback', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const result = await options.service.rollbackImport(ownerId, String(req.params.id));
      res.status(200).json(result);
    });
  });

  router.get('/api/v1/memory/export/:domain', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const cursorValue = req.query.cursor;
      const cursor = typeof cursorValue === 'string' ? cursorValue : undefined;
      const limitValue = req.query.limit;
      const limit = limitValue === undefined ? 100 : Number(limitValue);
      const result = await options.service.exportDomain(ownerId, String(req.params.domain), cursor, limit);
      res.status(200).json(result);
    });
  });

  return router;
}
