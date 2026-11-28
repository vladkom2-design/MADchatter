import express, { type Request, type Response as ExpressResponse } from 'express';
import type { Pool } from 'pg';

import type { BrowserSessionRepository } from '../auth/browserSessionRepository.js';
import type { SessionCookieConfig } from '../auth/sessionCookie.js';
import { readSessionCookie } from '../auth/sessionCookie.js';
import { logger } from '../observability/logger.js';
import {
  formatDashboardSseCursor,
  parseDashboardSseCursor,
  toDashboardChatEvent,
  type DashboardSseCursor,
} from './dashboardEvents.js';

interface DashboardSessionRow {
  id: string;
  generation: number;
  runtime_status: string;
  chat_status: string;
  media_status: string;
  decision_status: string;
  response_status: string;
  last_error_code: string | null;
  auth_status: 'active' | 'reauth_required';
  lease_until: Date;
}

interface OutboxRow {
  id: string;
  aggregate_id: string;
  generation: number | string;
  event_type: string;
  payload: unknown;
  cursor_time: string;
}

export interface DashboardChatRouterOptions {
  pool: Pool;
  sessionRepository: BrowserSessionRepository;
  sessionCookie: SessionCookieConfig;
  dashboardOrigin: string;
  runtimeInternalUrl: string;
  runtimeControlToken: string;
  fetchImplementation?: typeof fetch;
}

const SSE_POLL_INTERVAL_MS = 1_000;
const SSE_AUTH_RECHECK_MS = 30_000;
const SSE_HEARTBEAT_MS = 15_000;
const MAX_REPLAY_EVENTS = 100;

function noStore(res: ExpressResponse): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, no-transform, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function isDashboardRequest(req: Request, origin: string): boolean {
  const requestOrigin = req.header('origin');
  if (requestOrigin) return requestOrigin === origin;
  const referer = req.header('referer');
  if (!referer) return false;
  try { return new URL(referer).origin === origin; }
  catch { return false; }
}

function sendError(res: ExpressResponse, status: number, code: string, message: string): void {
  noStore(res);
  res.status(status).json({ error: { code, message } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeCode(value: string | null): string | null {
  return value && /^[a-z0-9_]{1,80}$/i.test(value) ? value : null;
}

async function resolveOwner(
  req: Request,
  options: DashboardChatRouterOptions,
): Promise<{ ownerId: string; sessionSecret: string } | null> {
  const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
  if (!secret) return null;
  const session = await options.sessionRepository.resolve(secret);
  return session ? { ownerId: session.ownerId, sessionSecret: secret } : null;
}

async function loadActiveSession(pool: Pool, ownerId: string): Promise<DashboardSessionRow | null> {
  const result = await pool.query<DashboardSessionRow>(
    `SELECT cs.id, cs.generation, cs.runtime_status,
            cs.chat_status, cs.media_status, cs.decision_status,
            cs.response_status, cs.last_error_code, cs.lease_until,
            ta.auth_status
       FROM channel_sessions AS cs
       JOIN twitch_accounts AS ta ON ta.id = cs.twitch_account_id
      WHERE ta.owner_id = $1
        AND ta.revoked_at IS NULL
        AND cs.desired_state = 'running'
        AND cs.lease_until > NOW()
      ORDER BY cs.started_at DESC NULLS LAST, cs.created_at DESC
      LIMIT 1`,
    [ownerId],
  );
  return result.rows[0] ?? null;
}

function statusPayload(session: DashboardSessionRow | null): Record<string, unknown> {
  if (!session) return { available: false, runtimeStatus: 'stopped', chatStatus: 'disconnected' };
  return {
    available: true,
    sessionId: session.id,
    generation: session.generation,
    runtimeStatus: session.runtime_status,
    chatStatus: session.chat_status,
    mediaStatus: session.media_status,
    decisionStatus: session.decision_status,
    responseStatus: session.response_status,
    lastErrorCode: safeCode(session.last_error_code),
    authStatus: session.auth_status,
    leaseUntil: session.lease_until.toISOString(),
  };
}

async function loadOutboxRows(
  pool: Pool,
  ownerId: string,
  cursor: DashboardSseCursor | null,
): Promise<OutboxRow[]> {
  if (cursor) {
    const result = await pool.query<OutboxRow>(
      `SELECT o.id, o.aggregate_id, cs.generation, o.event_type, o.payload,
              to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM outbox_events AS o
         JOIN channel_sessions AS cs ON cs.id = o.aggregate_id
         JOIN twitch_accounts AS ta ON ta.id = cs.twitch_account_id
        WHERE ta.owner_id = $1
          AND o.aggregate_type = 'channel_session'
          AND o.event_type = 'twitch.chat.message.received'
          AND (o.created_at > $2::timestamptz OR (o.created_at = $2::timestamptz AND o.id > $3::uuid))
        ORDER BY o.created_at ASC, o.id ASC
        LIMIT $4`,
      [ownerId, cursor.createdAt, cursor.eventId, MAX_REPLAY_EVENTS],
    );
    return result.rows;
  }

  const result = await pool.query<OutboxRow>(
    `SELECT o.id, o.aggregate_id, cs.generation, o.event_type, o.payload,
            to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM outbox_events AS o
       JOIN channel_sessions AS cs ON cs.id = o.aggregate_id
       JOIN twitch_accounts AS ta ON ta.id = cs.twitch_account_id
      WHERE ta.owner_id = $1
        AND o.aggregate_type = 'channel_session'
        AND o.event_type = 'twitch.chat.message.received'
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT $2`,
    [ownerId, MAX_REPLAY_EVENTS],
  );
  return result.rows.reverse();
}

function writeEvent(
  res: ExpressResponse,
  event: string,
  data: unknown,
  id?: string,
): boolean {
  if (res.destroyed || res.writableEnded) return false;
  const lines = (id ? 'id: ' + id + '\n' : '') +
    'event: ' + event + '\n' +
    'data: ' + JSON.stringify(data) + '\n\n';
  const canContinue = res.write(lines);
  if (!canContinue) {
    // Let Node flush the current event, then close. EventSource reconnects
    // with the last delivered id instead of allowing an unbounded slow-client buffer.
    res.end();
    return false;
  }
  return true;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function statusPayload(session: DashboardSessionRow | null): Record<string, unknown> {
  if (!session) return { available: false, runtimeStatus: 'stopped', chatStatus: 'disconnected' };
  return {
    available: true,
    sessionId: session.id,
    generation: session.generation,
    runtimeStatus: session.runtime_status,
    chatStatus: session.chat_status,
    mediaStatus: session.media_status,
    decisionStatus: session.decision_status,
    responseStatus: session.response_status,
    lastErrorCode: safeCode(session.last_error_code),
    authStatus: session.auth_status,
    leaseUntil: session.lease_until.toISOString(),
  };
}

async function loadOutboxRows(
  pool: Pool,
  ownerId: string,
  cursor: DashboardSseCursor | null,
): Promise<OutboxRow[]> {
  if (cursor) {
    const result = await pool.query<OutboxRow>(
      `SELECT o.id, o.aggregate_id, cs.generation, o.event_type, o.payload,
              to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM outbox_events AS o
         JOIN channel_sessions AS cs ON cs.id = o.aggregate_id
         JOIN twitch_accounts AS ta ON ta.id = cs.twitch_account_id
        WHERE ta.owner_id = $1
          AND o.aggregate_type = 'channel_session'
          AND o.event_type = 'twitch.chat.message.received'
          AND (o.created_at > $2::timestamptz OR (o.created_at = $2::timestamptz AND o.id > $3::uuid))
        ORDER BY o.created_at ASC, o.id ASC
        LIMIT $4`,
      [ownerId, cursor.createdAt, cursor.eventId, MAX_REPLAY_EVENTS],
    );
    return result.rows;
  }

  const result = await pool.query<OutboxRow>(
    `SELECT o.id, o.aggregate_id, cs.generation, o.event_type, o.payload,
            to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM outbox_events AS o
       JOIN channel_sessions AS cs ON cs.id = o.aggregate_id
       JOIN twitch_accounts AS ta ON ta.id = cs.twitch_account_id
      WHERE ta.owner_id = $1
        AND o.aggregate_type = 'channel_session'
        AND o.event_type = 'twitch.chat.message.received'
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT $2`,
    [ownerId, MAX_REPLAY_EVENTS],
  );
  return result.rows.reverse();
}

async function streamChatEvents(
  req: Request,
  res: ExpressResponse,
  options: DashboardChatRouterOptions,
  ownerId: string,
  sessionSecret: string,
): Promise<void> {
  noStore(res);
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  let closed = false;
  let cursor = parseDashboardSseCursor(req.header('last-event-id'));
  if (cursor && cursor.ownerId !== ownerId) cursor = null;
  let lastStatus = '';
  let lastAuthCheck = 0;
  let lastHeartbeat = Date.now();
  res.on('close', () => { closed = true; });

  while (!closed && !res.destroyed && !res.writableEnded) {
    try {
      const now = Date.now();
      if (now - lastAuthCheck >= SSE_AUTH_RECHECK_MS) {
        lastAuthCheck = now;
        const stillValid = await options.sessionRepository.resolve(sessionSecret);
        if (!stillValid || stillValid.ownerId !== ownerId) {
          writeEvent(res, 'auth.expired', { code: 'session_expired' });
          res.end();
          return;
        }
      }

      const session = await loadActiveSession(options.pool, ownerId);
      const status = statusPayload(session);
      const statusSignature = JSON.stringify(status);
      if (statusSignature !== lastStatus) {
        if (!writeEvent(res, 'session.status', status)) return;
        lastStatus = statusSignature;
      }

      {
        // Outbox replay must not stop when the Runtime lease expires: Stage 5.3
        // can accept late events from a previous generation after restart.
        const rows = await loadOutboxRows(options.pool, ownerId, cursor);
        for (const row of rows) {
          const projected = toDashboardChatEvent(row.payload);
          const event = projected && projected.sessionId === row.aggregate_id &&
            projected.generation === Number(row.generation) ? projected : null;
          const nextCursor: DashboardSseCursor = {
            ownerId,
            createdAt: row.cursor_time,
            eventId: row.id,
          };
          const eventId = formatDashboardSseCursor(nextCursor);
          if (event) {
            if (!writeEvent(res, 'chat.message', event, eventId)) return;
          }
          cursor = nextCursor;
        }
      }

      if (now - lastHeartbeat >= SSE_HEARTBEAT_MS) {
        if (!res.write(': keep-alive\n\n')) {
          res.end();
          return;
        }
        lastHeartbeat = now;
      }
    } catch (error) {
      logger.warn({ errorCode: 'dashboard_sse_poll_failed' }, 'Не удалось прочитать очередь событий Dashboard');
      if (!writeEvent(res, 'server.warning', { code: 'temporarily_unavailable' })) return;
    }
    await wait(SSE_POLL_INTERVAL_MS);
  }
  if (!res.writableEnded) res.end();
}

function validSendInput(body: unknown): { message: string; replyParentMessageId?: string } | null {
  if (!isRecord(body) || typeof body.message !== 'string' || body.message.trim().length === 0 ||
      [...body.message].length > 500) return null;
  if (body.replyParentMessageId !== undefined &&
      (typeof body.replyParentMessageId !== 'string' ||
       body.replyParentMessageId.trim().length === 0 ||
       body.replyParentMessageId.length > 256)) return null;
  const input: { message: string; replyParentMessageId?: string } = { message: body.message };
  if (typeof body.replyParentMessageId === 'string') {
    input.replyParentMessageId = body.replyParentMessageId;
  }
  return input;
}

function parseRuntimeSendResult(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (value.status === 'sent' && typeof value.messageId === 'string') {
    return { status: 'sent', messageId: value.messageId };
  }
  if (value.status === 'dropped' && isRecord(value.dropReason) &&
      typeof value.dropReason.code === 'string') {
    return {
      status: 'dropped',
      dropReason: {
        code: value.dropReason.code.slice(0, 100),
        message: typeof value.dropReason.message === 'string'
          ? value.dropReason.message.slice(0, 300)
          : null,
      },
    };
  }
  return null;
}

export function createDashboardChatRouter(options: DashboardChatRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  const runtimeUrl = new URL(options.runtimeInternalUrl);
  if (dashboardUrl.origin !== options.dashboardOrigin || !options.dashboardOrigin) {
    throw new Error('Dashboard chat router requires an exact Dashboard origin');
  }
  if (runtimeUrl.protocol !== 'http:' ||
      !['runtime', 'localhost', '127.0.0.1'].includes(runtimeUrl.hostname) ||
      runtimeUrl.username || runtimeUrl.password || runtimeUrl.search || runtimeUrl.hash ||
      (runtimeUrl.pathname !== '/' && runtimeUrl.pathname !== '')) {
    throw new Error('Runtime internal URL must point to a local Runtime service');
  }
  const runtimeEndpoint = new URL('/internal/chat/send', runtimeUrl).toString();
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const router = express.Router();

  router.get('/api/chat/events', async (req: Request, res: ExpressResponse) => {
    noStore(res);
    if (!isDashboardRequest(req, options.dashboardOrigin)) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }
    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      await streamChatEvents(req, res, options, owner.ownerId, owner.sessionSecret);
    } catch {
      if (!res.headersSent) sendError(res, 503, 'session_lookup_unavailable', 'Не удалось проверить сессию.');
      else if (!res.writableEnded) res.end();
    }
  });

  router.post('/api/chat/messages', async (req: Request, res: ExpressResponse) => {
    noStore(res);
    const origin = req.header('origin');
    if (!origin || origin !== options.dashboardOrigin) {
      sendError(res, 403, 'origin_not_allowed', 'Origin не разрешён.');
      return;
    }

    try {
      const owner = await resolveOwner(req, options);
      if (!owner) {
        sendError(res, 401, 'unauthenticated', 'Требуется авторизация.');
        return;
      }
      const input = validSendInput(req.body);
      if (!input) {
        sendError(res, 400, 'invalid_message', 'Сообщение должно содержать от 1 до 500 символов.');
        return;
      }

      const session = await loadActiveSession(options.pool, owner.ownerId);
      if (!session) {
        sendError(res, 409, 'chat_session_unavailable', 'Нет активной серверной сессии чата.');
        return;
      }
      if (session.auth_status !== 'active') {
        sendError(res, 409, 'reauth_required', 'Требуется повторная авторизация Twitch-аккаунта.');
        return;
      }

      if (options.runtimeControlToken.length < 32) {
        sendError(res, 503, 'runtime_control_not_configured', 'Сервис отправки сообщений не настроен.');
        return;
      }

      const requestController = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        requestController.abort();
      }, 20_000);
      const onRequestAborted = () => requestController.abort();
      const onResponseClose = () => {
        if (!res.writableEnded) requestController.abort();
      };
      req.once('aborted', onRequestAborted);
      res.once('close', onResponseClose);

      let response: Response;
      try {
        response = await fetchImplementation(runtimeEndpoint, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + options.runtimeControlToken,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(input),
          signal: requestController.signal,
          redirect: 'error',
        });
      } catch {
        if (!res.destroyed) {
          sendError(
            res,
            timedOut ? 504 : 503,
            timedOut ? 'runtime_timeout' : 'runtime_unavailable',
            timedOut ? 'Runtime не ответил вовремя.' : 'Сервис отправки сообщений временно недоступен.',
          );
        }
        return;
      } finally {
        clearTimeout(timeout);
        req.removeListener('aborted', onRequestAborted);
        res.removeListener('close', onResponseClose);
      }

      let resultBody: unknown;
      try { resultBody = await response.json() as unknown; }
      catch {
        sendError(res, 502, 'runtime_invalid_response', 'Runtime вернул некорректный ответ.');
        return;
      }

      if (!response.ok) {
        const code = isRecord(resultBody) && isRecord(resultBody.error) &&
          typeof resultBody.error.code === 'string' ? resultBody.error.code : 'runtime_send_failed';
        const status = response.status === 401 ? 503
          : response.status === 429 ? 429
            : response.status === 409 ? 409
              : response.status >= 500 ? 503
                : 400;
        sendError(res, status, code, 'Не удалось отправить сообщение в Twitch.');
        return;
      }

      const safeResult = parseRuntimeSendResult(resultBody);
      if (!safeResult) {
        sendError(res, 502, 'runtime_invalid_response', 'Runtime вернул некорректный ответ.');
        return;
      }
      res.status(200).json(safeResult);
    } catch (error) {
      logger.warn({ errorCode: 'dashboard_chat_send_failed' }, 'Не удалось обработать команду отправки Dashboard');
      sendError(res, 503, 'chat_send_unavailable', 'Отправка сообщения временно недоступна.');
    }
  });

  return router;
}
