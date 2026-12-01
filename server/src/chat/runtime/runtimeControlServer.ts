import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  TwitchChatSendError,
  type TwitchChatSendInput,
  type TwitchChatSendResult,
} from '../helixChatSender.js';
import { TwitchChatSendQueueError } from '../twitchChatSendQueue.js';
import type {
  RuntimeWorkloadLeaseValidationIdentity,
  RuntimeWorkloadLeaseValidationOperation,
} from './workloadLeaseRepository.js';

export interface RuntimeControlServerOptions {
  controlToken: string;
  mediaWorkerControlToken: string;
  enqueueManualSend(
    input: TwitchChatSendInput,
    requestId: string,
    signal: AbortSignal,
  ): Promise<TwitchChatSendResult | { status: 'queued'; sendId: string }>;
  validateMediaWorkloadLease(
    identity: RuntimeWorkloadLeaseValidationIdentity,
    operation: RuntimeWorkloadLeaseValidationOperation,
  ): Promise<boolean>;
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

function parseInput(value: unknown): { input: TwitchChatSendInput; requestId: string } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.message !== 'string' || body.message.trim().length === 0 ||
      [...body.message].length > 500) return null;
  if (body.replyParentMessageId !== undefined &&
      (typeof body.replyParentMessageId !== 'string' ||
       body.replyParentMessageId.trim().length === 0 ||
       body.replyParentMessageId.length > 256)) return null;
  if (body.requestId !== undefined &&
      (typeof body.requestId !== 'string' ||
       !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId))) {
    return null;
  }
  const input: TwitchChatSendInput = { message: body.message };
  if (typeof body.replyParentMessageId === 'string') {
    input.replyParentMessageId = body.replyParentMessageId;
  }
  return { input, requestId: typeof body.requestId === 'string' ? body.requestId : randomUUID() };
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
      case 'send_claim_lost': return { status: 409, code: 'send_ownership_lost' };
      case 'send_result_unknown': return { status: 409, code: 'send_result_unknown' };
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
  const sendRequest = requestUrl.pathname === '/internal/chat/send';
  const mediaLeaseRequest = requestUrl.pathname === '/internal/v1/media-workload/validate';
  if (!sendRequest && !mediaLeaseRequest) return false;
  if (req.method !== 'POST') {
    respond(res, 405, { error: { code: 'method_not_allowed' } });
    return true;
  }
  const expectedToken = mediaLeaseRequest ? options.mediaWorkerControlToken : options.controlToken;
  if (expectedToken.length < 32 || !hasValidBearer(req, expectedToken)) {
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
  if (mediaLeaseRequest) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      respond(res, 400, { error: { code: 'invalid_lease_identity' } });
      return true;
    }
    const value = body as Record<string, unknown>;
    const operation = value.operation;
    const identity = value.identity;
    const allowedOperations = ['start', 'heartbeat', 'transcript', 'frame', 'stop'];
    if (!allowedOperations.includes(String(operation)) || typeof identity !== 'object' || identity === null || Array.isArray(identity)) {
      respond(res, 400, { error: { code: 'invalid_lease_identity' } });
      return true;
    }
    const row = identity as Record<string, unknown>;
    const requiredText = ['id', 'channelId', 'sessionId', 'workloadType', 'ownerId', 'parentLeaseOwner', 'fencingToken'];
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const fencingToken = typeof row.fencingToken === 'string' && /^[1-9][0-9]{0,18}$/.test(row.fencingToken)
      ? BigInt(row.fencingToken) : 0n;
    if (requiredText.some((key) => typeof row[key] !== 'string' || (row[key] as string).trim().length === 0) ||
        row.workloadType !== 'media_capture' ||
        !uuidPattern.test(String(row.id)) || !uuidPattern.test(String(row.channelId)) ||
        !uuidPattern.test(String(row.sessionId)) ||
        !Number.isSafeInteger(row.sessionGeneration) || (row.sessionGeneration as number) < 1 ||
        fencingToken < 1n || fencingToken > 9_223_372_036_854_775_807n ||
        typeof row.ownerId !== 'string' || row.ownerId.length > 200 ||
        typeof row.parentLeaseOwner !== 'string' || row.parentLeaseOwner.length > 200 ||
        typeof row.streamId !== 'string' || row.streamId.length < 1 || row.streamId.length > 100) {
      respond(res, 400, { error: { code: 'invalid_lease_identity' } });
      return true;
    }
    try {
      const current = await options.validateMediaWorkloadLease(
        row as unknown as RuntimeWorkloadLeaseValidationIdentity,
        operation as RuntimeWorkloadLeaseValidationOperation,
      );
      respond(res, current ? 200 : 409, { current });
    } catch {
      respond(res, 503, { error: { code: 'lease_validation_unavailable' } });
    }
    return true;
  }

  const parsedInput = parseInput(body);
  if (!parsedInput) {
    respond(res, 400, { error: { code: 'invalid_message' } });
    return true;
  }

  const controller = new AbortController();
  res.on('close', () => {
    // The durable queue item survives client disconnect. Abort only stops the
    // HTTP wait; it never withdraws a message already committed to PostgreSQL.
    if (!res.writableEnded) controller.abort();
  });
  try {
    const result = await options.enqueueManualSend(
      parsedInput.input,
      parsedInput.requestId,
      controller.signal,
    );
    if (result.status === 'queued') {
      respond(res, 202, { status: 'queued', sendId: result.sendId });
    } else {
      respond(res, 200, serializeResult(result));
    }
  } catch (error) {
    const mapped = mapSendError(error);
    respond(res, mapped.status, { error: { code: mapped.code } });
  }
  return true;
}
