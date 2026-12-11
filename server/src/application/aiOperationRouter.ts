import express, { type Request, type Response } from 'express';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';
import {
  AIOperationRepositoryError,
  AI_OPERATION_TYPES,
  type AIOperationType,
  type PostgresAIOperationRepository,
  normalizeManualAIOperationInput,
} from './aiOperationRepository.js';
import {
  AIOperationCostBudgetError,
  type PostgresAIOperationCostBudgetRepository,
} from './aiOperationCostBudgetRepository.js';

export interface AIOperationRouterOptions {
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  repository: PostgresAIOperationRepository;
  budgetRepository?: Pick<PostgresAIOperationCostBudgetRepository, 'getOwnerMonthlyBudget' | 'setOwnerMonthlyBudget'>;
}

interface AuthenticatedOwner {
  ownerId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  try {
    return new URL(referer).origin === origin;
  } catch {
    return false;
  }
}

async function resolveOwner(
  req: Request,
  options: AIOperationRouterOptions,
): Promise<AuthenticatedOwner | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId } : null;
}

function mapRepositoryError(error: AIOperationRepositoryError): {
  status: number;
  message: string;
} {
  switch (error.code) {
    case 'invalid_request':
      return { status: 400, message: 'Параметры AI-операции имеют недопустимый формат.' };
    case 'invalid_idempotency_key':
      return { status: 400, message: 'Требуется корректный Idempotency-Key.' };
    case 'channel_session_unavailable':
      return { status: 409, message: 'Серверная Twitch-сессия канала сейчас недоступна.' };
    case 'idempotency_conflict':
      return { status: 409, message: 'Этот Idempotency-Key уже использован для другого запроса.' };
    case 'operation_capacity_reached':
      return { status: 429, message: 'В очереди уже есть пять незавершённых AI-операций.' };
    case 'database_unavailable':
      return { status: 503, message: 'Хранилище AI-операций временно недоступно.' };
  }
}

function handleRepositoryError(res: Response, error: unknown): void {
  if (!(error instanceof AIOperationRepositoryError)) {
    sendError(res, 503, 'ai_operation_unavailable', 'Не удалось выполнить операцию с AI-задачей.');
    return;
  }
  const mapped = mapRepositoryError(error);
  if (error.code === 'operation_capacity_reached') res.setHeader('Retry-After', '30');
  sendError(res, mapped.status, error.code, mapped.message);
}

function parseCreateBody(value: unknown): {
  operationType: AIOperationType;
  input: unknown;
} | null {
  if (!isRecord(value) ||
      Object.keys(value).some((key) => key !== 'operationType' && key !== 'input') ||
      !AI_OPERATION_TYPES.includes(value.operationType as AIOperationType) ||
      !Object.prototype.hasOwnProperty.call(value, 'input') ||
      !isRecord(value.input)) {
    return null;
  }
  return {
    operationType: value.operationType as AIOperationType,
    input: value.input,
  };
}

function parseMonthlyBudgetMicrousd(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 12) return null;
  const match = /^(0|[1-9][0-9]{0,4})(?:\.([0-9]{1,2}))?$/.exec(value);
  if (!match) return null;
  const whole = BigInt(match[1] ?? '0');
  const fraction = BigInt((match[2] ?? '').padEnd(2, '0') || '0');
  const amount = whole * 1_000_000n + fraction * 10_000n;
  return amount >= 10_000n && amount <= 10_000_000_000n ? amount.toString() : null;
}

function formatMicrousd(value: string | null): string | null {
  if (value === null) return null;
  const amount = BigInt(value);
  const whole = amount / 1_000_000n;
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0');
  return whole.toString() + '.' + fraction;
}

function handleBudgetError(res: Response, error: unknown): void {
  if (!(error instanceof AIOperationCostBudgetError)) {
    sendError(res, 503, 'ai_budget_unavailable', 'Не удалось прочитать или изменить AI-бюджет.');
    return;
  }
  switch (error.code) {
    case 'invalid_monthly_budget':
      sendError(res, 400, 'invalid_monthly_budget', 'Месячный лимит должен быть от 0.01 до 10000.00 USD.');
      return;
    case 'budget_below_committed_usage':
      sendError(res, 409, 'budget_below_committed_usage', 'Новый лимит не может быть ниже уже потраченной и зарезервированной суммы.');
      return;
    default:
      sendError(res, 503, 'ai_budget_unavailable', 'Хранилище AI-бюджета временно недоступно.');
      return;
  }
}

function parseHistoryLimit(value: unknown): number | null {
  if (value === undefined) return 20;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,2}$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 50 ? limit : null;
}

export function createAIOperationRouter(options: AIOperationRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (!options.dashboardOrigin || dashboardUrl.origin !== options.dashboardOrigin) {
    throw new Error('AI operation router requires an exact Dashboard origin');
  }

  const router = express.Router();

  async function withOwner(
    req: Request,
    res: Response,
    action: (ownerId: string) => Promise<void>,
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
      handleRepositoryError(res, error);
    }
  }

  router.get('/api/v1/ai/budget', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      if (Object.keys(req.query).length > 0) {
        sendError(res, 400, 'invalid_budget_query', 'Параметры запроса бюджета не поддерживаются.');
        return;
      }
      if (!options.budgetRepository) {
        sendError(res, 503, 'ai_budget_unavailable', 'Хранилище AI-бюджета временно недоступно.');
        return;
      }
      try {
        const snapshot = await options.budgetRepository.getOwnerMonthlyBudget(ownerId);
        noStore(res);
        res.status(200).json({
          schemaVersion: 1,
          budget: {
            currency: 'USD',
            monthStart: snapshot.monthStart,
            monthlyLimitUsd: formatMicrousd(snapshot.budgetMicrousd),
            reservedUsd: formatMicrousd(snapshot.reservedMicrousd),
            spentUsd: formatMicrousd(snapshot.spentMicrousd),
            remainingUsd: formatMicrousd(snapshot.remainingMicrousd),
            configured: snapshot.budgetMicrousd !== null,
            providerConfigured: snapshot.providerConfigured,
            rateCardAvailable: snapshot.rateCardAvailable,
          },
        });
      } catch (error) {
        handleBudgetError(res, error);
      }
    });
  });

  router.put('/api/v1/ai/budget', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      if (!isRecord(req.body) ||
          Object.keys(req.body).length !== 1 ||
          !Object.prototype.hasOwnProperty.call(req.body, 'monthlyBudgetUsd')) {
        sendError(res, 400, 'invalid_monthly_budget', 'Тело запроса должно содержать только monthlyBudgetUsd в формате USD.');
        return;
      }
      const budgetMicrousd = parseMonthlyBudgetMicrousd(req.body.monthlyBudgetUsd);
      if (!budgetMicrousd) {
        sendError(res, 400, 'invalid_monthly_budget', 'Месячный лимит должен быть строкой от 0.01 до 10000.00 USD.');
        return;
      }
      if (!options.budgetRepository) {
        sendError(res, 503, 'ai_budget_unavailable', 'Хранилище AI-бюджета временно недоступно.');
        return;
      }
      try {
        const snapshot = await options.budgetRepository.setOwnerMonthlyBudget(ownerId, budgetMicrousd);
        noStore(res);
        res.status(200).json({
          schemaVersion: 1,
          budget: {
            currency: 'USD',
            monthStart: snapshot.monthStart,
            monthlyLimitUsd: formatMicrousd(snapshot.budgetMicrousd),
            reservedUsd: formatMicrousd(snapshot.reservedMicrousd),
            spentUsd: formatMicrousd(snapshot.spentMicrousd),
            remainingUsd: formatMicrousd(snapshot.remainingMicrousd),
            configured: snapshot.budgetMicrousd !== null,
            providerConfigured: snapshot.providerConfigured,
            rateCardAvailable: snapshot.rateCardAvailable,
          },
        });
      } catch (error) {
        handleBudgetError(res, error);
      }
    });
  });

  router.post('/api/v1/ai/operations', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const parsed = parseCreateBody(req.body);
      if (!parsed) {
        sendError(res, 400, 'invalid_ai_operation', 'Тело запроса содержит неизвестные поля или неверные параметры.');
        return;
      }
      const idempotencyKey = req.header('idempotency-key') ?? '';
      if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
        sendError(res, 400, 'invalid_idempotency_key', 'Требуется корректный Idempotency-Key.');
        return;
      }
      const normalizedInput = normalizeManualAIOperationInput(parsed.operationType, parsed.input);
      const result = await options.repository.createForOwner({
        ownerId,
        operationType: parsed.operationType,
        idempotencyKey,
        input: normalizedInput,
      });
      noStore(res);
      res.status(result.replayed ? 200 : 202).json({
        schemaVersion: 1,
        operation: result.operation,
        replayed: result.replayed,
      });
    });
  });

  router.get('/api/v1/ai/operations', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      if (Object.keys(req.query).some((key) => key !== 'limit')) {
        sendError(res, 400, 'invalid_history_query', 'Поддерживается только параметр limit.');
        return;
      }
      const limit = parseHistoryLimit(req.query.limit);
      if (limit === null) {
        sendError(res, 400, 'invalid_history_query', 'Лимит истории должен быть от 1 до 50.');
        return;
      }
      const operations = await options.repository.listForOwner(ownerId, limit);
      noStore(res);
      res.status(200).json({ schemaVersion: 1, operations, limit });
    });
  });

  router.get('/api/v1/ai/operations/:id', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const operationId = String(req.params.id);
      if (!UUID_PATTERN.test(operationId)) {
        sendError(res, 404, 'ai_operation_not_found', 'AI-операция не найдена.');
        return;
      }
      const operation = await options.repository.readForOwner(ownerId, operationId);
      if (!operation) {
        sendError(res, 404, 'ai_operation_not_found', 'AI-операция не найдена.');
        return;
      }
      noStore(res);
      res.status(200).json({ schemaVersion: 1, operation });
    });
  });

  router.post('/api/v1/ai/operations/:id/cancel', async (req, res) => {
    await withOwner(req, res, async (ownerId) => {
      const operationId = String(req.params.id);
      if (!UUID_PATTERN.test(operationId)) {
        sendError(res, 404, 'ai_operation_not_found', 'AI-операция не найдена.');
        return;
      }
      if (!isRecord(req.body) || Object.keys(req.body).length !== 0) {
        sendError(res, 400, 'invalid_cancel_request', 'Запрос отмены не должен содержать дополнительных параметров.');
        return;
      }
      const operation = await options.repository.requestCancellation(ownerId, operationId);
      if (!operation) {
        sendError(res, 404, 'ai_operation_not_found', 'AI-операция не найдена.');
        return;
      }
      noStore(res);
      res.status(200).json({ schemaVersion: 1, operation });
    });
  });

  return router;
}
