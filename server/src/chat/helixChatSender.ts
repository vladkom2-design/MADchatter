import type { TwitchFetch } from '../auth/twitchOAuthClient.js';
import { TwitchAccountRepositoryError } from '../auth/twitchAccountRepository.js';
import { TwitchTokenLifecycleError } from '../auth/tokenLifecycleService.js';

export const TWITCH_SEND_CHAT_MESSAGE_ENDPOINT =
  'https://api.twitch.tv/helix/chat/messages';

export interface TwitchChatSendTokenLifecycle {
  getAccessToken(twitchUserId: string): Promise<string>;
  refreshAfterUnauthorized(
    twitchUserId: string,
    rejectedAccessToken: string,
  ): Promise<string>;
}

export interface TwitchChatSendInput {
  message: string;
  replyParentMessageId?: string;
}

export interface TwitchChatDropReason {
  code: string;
  message: string | null;
}

export type TwitchChatSendResult =
  | {
      status: 'sent';
      messageId: string;
      isSent: true;
      dropReason: null;
    }
  | {
      status: 'dropped';
      messageId: null;
      isSent: false;
      dropReason: TwitchChatDropReason;
    };

export type TwitchChatSendErrorCode =
  | 'invalid_configuration'
  | 'invalid_argument'
  | 'unauthorized'
  | 'reauth_required'
  | 'token_unavailable'
  | 'token_refresh_failed'
  | 'forbidden'
  | 'invalid_request'
  | 'message_too_large'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'request_timeout'
  | 'request_aborted'
  | 'network_error'
  | 'invalid_response';

export class TwitchChatSendError extends Error {
  readonly code: TwitchChatSendErrorCode;
  readonly status: number | null;

  constructor(code: TwitchChatSendErrorCode, status: number | null = null) {
    super('Twitch chat send failed: ' + code);
    this.name = 'TwitchChatSendError';
    this.code = code;
    this.status = status;
  }
}

export interface TwitchHelixChatSenderConfig {
  clientId: string;
  broadcasterUserId: string;
  senderUserId: string;
  requestTimeoutMs?: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TwitchChatSendError('request_aborted');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function classifyStatus(status: number): TwitchChatSendError {
  if (status === 401) return new TwitchChatSendError('unauthorized', status);
  if (status === 403) return new TwitchChatSendError('forbidden', status);
  if (status === 400) return new TwitchChatSendError('invalid_request', status);
  if (status === 422) return new TwitchChatSendError('message_too_large', status);
  if (status === 429) return new TwitchChatSendError('rate_limited', status);
  if (status >= 500) return new TwitchChatSendError('upstream_unavailable', status);
  return new TwitchChatSendError('invalid_response', status);
}

function parseSendResult(value: unknown): TwitchChatSendResult {
  if (!isRecord(value) || !Array.isArray(value.data) || value.data.length !== 1 ||
      !isRecord(value.data[0])) {
    throw new TwitchChatSendError('invalid_response');
  }

  const item = value.data[0];
  if (typeof item.is_sent !== 'boolean') {
    throw new TwitchChatSendError('invalid_response');
  }

  if (item.is_sent) {
    if (!nonEmptyString(item.message_id) || item.drop_reason !== null) {
      throw new TwitchChatSendError('invalid_response');
    }
    return {
      status: 'sent',
      messageId: item.message_id,
      isSent: true,
      dropReason: null,
    };
  }

  if (!isRecord(item.drop_reason) || !nonEmptyString(item.drop_reason.code)) {
    throw new TwitchChatSendError('invalid_response');
  }

  return {
    status: 'dropped',
    messageId: null,
    isSent: false,
    dropReason: {
      code: item.drop_reason.code,
      message: typeof item.drop_reason.message === 'string'
        ? item.drop_reason.message
        : null,
    },
  };
}

export class TwitchHelixChatSender {
  private readonly clientId: string;
  private readonly broadcasterUserId: string;
  private readonly senderUserId: string;
  private readonly requestTimeoutMs: number;

  constructor(
    config: TwitchHelixChatSenderConfig,
    private readonly tokenLifecycle: TwitchChatSendTokenLifecycle,
    private readonly fetchImplementation: TwitchFetch = fetch,
  ) {
    const timeout = config.requestTimeoutMs ?? 10_000;
    if (
      !nonEmptyString(config.clientId) ||
      !nonEmptyString(config.broadcasterUserId) ||
      !nonEmptyString(config.senderUserId) ||
      !Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 60_000
    ) {
      throw new TwitchChatSendError('invalid_configuration');
    }

    this.clientId = config.clientId.trim();
    this.broadcasterUserId = config.broadcasterUserId.trim();
    this.senderUserId = config.senderUserId.trim();
    this.requestTimeoutMs = timeout;
  }

  /**
   * Sends as the configured bot user. A 401 triggers one reactive token
   * refresh and exactly one retry. A non-sent 200 response is returned as a
   * typed drop result; it is never blindly retried.
   */
  async sendMessage(
    input: TwitchChatSendInput,
    signal?: AbortSignal,
  ): Promise<TwitchChatSendResult> {
    this.validateInput(input);
    throwIfAborted(signal);

    let accessToken: string;
    try {
      accessToken = await this.tokenLifecycle.getAccessToken(this.senderUserId);
    } catch (error) {
      if (signal?.aborted) throw new TwitchChatSendError('request_aborted');
      if (
        (error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required') ||
        (error instanceof TwitchAccountRepositoryError && error.code === 'reauth_required')
      ) {
        throw new TwitchChatSendError('reauth_required', 401);
      }
      throw new TwitchChatSendError('token_unavailable', 503);
    }
    throwIfAborted(signal);

    let response = await this.sendRequest(accessToken, input, signal);
    if (response.status === 401) {
      throwIfAborted(signal);
      try {
        accessToken = await this.tokenLifecycle.refreshAfterUnauthorized(
          this.senderUserId,
          accessToken,
        );
      } catch (error) {
        if (signal?.aborted) throw new TwitchChatSendError('request_aborted');
        if (
          error instanceof TwitchTokenLifecycleError &&
          error.code === 'reauth_required'
        ) {
          throw new TwitchChatSendError('reauth_required', 401);
        }
        throw new TwitchChatSendError('token_refresh_failed', 503);
      }
      throwIfAborted(signal);
      response = await this.sendRequest(accessToken, input, signal);
    }

    if (response.status !== 200) throw classifyStatus(response.status);

    let body: unknown;
    try {
      body = await response.json() as unknown;
    } catch {
      throw new TwitchChatSendError('invalid_response', response.status);
    }
    return parseSendResult(body);
  }

  private validateInput(input: TwitchChatSendInput): void {
    if (!isRecord(input) || !nonEmptyString(input.message)) {
      throw new TwitchChatSendError('invalid_argument');
    }

    // Twitch defines the limit in characters; count Unicode code points
    // rather than UTF-16 code units so astral emoji are not double-counted.
    if ([...input.message].length > 500) {
      throw new TwitchChatSendError('message_too_large', 422);
    }

    if (
      input.replyParentMessageId !== undefined &&
      !nonEmptyString(input.replyParentMessageId)
    ) {
      throw new TwitchChatSendError('invalid_argument');
    }
  }

  private async sendRequest(
    accessToken: string,
    input: TwitchChatSendInput,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    const body: Record<string, string> = {
      broadcaster_id: this.broadcasterUserId,
      sender_id: this.senderUserId,
      message: input.message,
    };
    if (input.replyParentMessageId !== undefined) {
      body.reply_parent_message_id = input.replyParentMessageId;
    }

    try {
      return await this.fetchImplementation(TWITCH_SEND_CHAT_MESSAGE_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'Client-Id': this.clientId,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new TwitchChatSendError('request_aborted');
      }
      const errorName = typeof error === 'object' && error !== null && 'name' in error
        ? String((error as { name?: unknown }).name)
        : '';
      throw new TwitchChatSendError(
        errorName === 'TimeoutError'
          ? 'request_timeout'
          : errorName === 'AbortError'
            ? 'request_aborted'
            : 'network_error',
      );
    }
  }
}
