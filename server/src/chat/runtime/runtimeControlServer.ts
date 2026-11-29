import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  TwitchChatSendError,
  type TwitchChatSendInput,
  type TwitchChatSendResult,
} from '../helixChatSender.js';
import {
  TwitchChatSendQueueError,
  type TwitchChatSendQueue,
} from '../twitchChatSendQueue.js';

export interface RuntimeControlServerOptions {
  controlToken: string;
  getSendQueue(): TwitchChatSendQueue | null;
}

function respond(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function hasValidBearer(req: IncomingMessage, expected: string): boolean {
  const actual = req.headers.authorization ?? '';
  const wanted = 'Bearer ' + expected;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(wanted);
  return actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16 * 1024) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function parseInput(value: unknown): TwitchChatSendInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.message !== 'string' || body.message.trim().length === 0 ||
      [...body.message].length > 500) return null;
  if (body.replyParentMessageId !== undefined &&
      (typeof body.replyParentMessageId !== 'string' ||
       body.replyParentMessageId.trim().length === 0 ||
       body.replyParentMessageId.length > 256)) return null;
  const input: TwitchChatSendInput = { message: body.message };
  if (typeof body.replyParentMessageId === 'string') {
    input.replyParentMessageId = body.replyParentMessageId;
  }
  return input;
}

function serializeResult(result: TwitchChatSendResult): Record<string, unknown> {
  if (result.status === 'sent') {
    return { status: 'sent', messageId: result.messageId };
  }
  return {
    status: 'dropped',
    dropReason: {
      code: result.dropReason.code.slice(0, 100),
      message: result.dropReason.message?.slice(0, 300) ?? null,
    },
  };
}

function mapSendError(error: unknown): { status: number; code: string } {
  if (error instanceof TwitchChatSendQueueError) {
    switch (error.code) {
      case 'invalid_message': return { status: 400, code: 'invalid_message' };
      case 'queue_full': return { status: 429, code: 'send_queue_full' };
      case 'rate_limit_unavailable': return { status: 503, code: 'send_rate_limiter_unavailable' };
      case 'closed': return { status: 409, code: 'chat_session_stopping' };
      case 'cancelled': return { status: 499, code: 'request_cancelled' };
      case 'invalid_configuration': return { status: 503, code: 'send_queue_unavailable' };
    }
  }
  if (error instanceof TwitchChatSendError) {
    switch (error.code) {
      case 'reauth_required': return { status: 409, code: 'reauth_required' };
      case 'forbidden': return { status: 403, code: 'twitch_forbidden' };
      case 'rate_limited': return { status: 429, code: 'twitch_rate_limited' };
      case 'invalid_argument':
      case 'invalid_request':
      case 'message_too_large': return { status: 400, code: error.code };
      case 'request_timeout': return { status: 504, code: 'twitch_timeout' };
      case 'request_aborted': return { status: 499, code: 'request_cancelled' };
      case 'unauthorized':
      case 'token_unavailable':
      case 'token_refresh_failed': return { status: 503, code: 'twitch_auth_unavailable' };
      case 'network_error':
      case 'upstream_unavailable': return { status: 502, code: 'twitch_unavailable' };
      case 'invalid_configuration':
      case 'invalid_response': return { status: 503, code: 'send_service_unavailable' };
    }
  }
  return { status: 503, code: 'send_service_unavailable' };
}

export async function handleRuntimeControlRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: RuntimeControlServerOptions,
): Promise<boolean> {
  const requestUrl = new URL(req.url ?? '/', 'http://runtime.internal');
  if (requestUrl.pathname !== '/internal/chat/send') return false;
  if (req.method !== 'POST') {
    respond(res, 405, { error: { code: 'method_not_allowed' } });
    return true;
  }
  if (options.controlToken.length < 32 || !hasValidBearer(req, options.controlToken)) {
    respond(res, 401, { error: { code: 'unauthorized' } });
    return true;
  }
  if ((req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    respond(res, 415, { error: { code: 'content_type_required' } });
    return true;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === 'body_too_large';
    respond(res, tooLarge ? 413 : 400, { error: { code: tooLarge ? 'body_too_large' : 'invalid_json' } });
    return true;
  }
  const input = parseInput(body);
  if (!input) {
    respond(res, 400, { error: { code: 'invalid_message' } });
    return true;
  }

  const queue = options.getSendQueue();
  if (!queue) {
    respond(res, 503, { error: { code: 'chat_session_unavailable' } });
    return true;
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const result = await queue.enqueue(input, { signal: controller.signal });
    respond(res, 200, serializeResult(result));
  } catch (error) {
    const mapped = mapSendError(error);
    respond(res, mapped.status, { error: { code: mapped.code } });
  }
  return true;
}
