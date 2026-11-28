import type { TwitchFetch } from '../../auth/twitchOAuthClient.js';
import { TwitchAccountRepositoryError } from '../../auth/twitchAccountRepository.js';
import { TwitchTokenLifecycleError } from '../../auth/tokenLifecycleService.js';

export const TWITCH_EVENTSUB_SUBSCRIPTIONS_ENDPOINT =
  'https://api.twitch.tv/helix/eventsub/subscriptions';

export interface TwitchEventSubTokenLifecycle {
  getAccessToken(twitchUserId: string): Promise<string>;
  refreshAfterUnauthorized(
    twitchUserId: string,
    rejectedAccessToken: string,
  ): Promise<string>;
}

export interface CreateChatMessageSubscriptionInput {
  sessionId: string;
  broadcasterUserId: string;
  botUserId: string;
}

export interface TwitchEventSubSubscription {
  id: string;
  status: string;
  type: string;
  version: string;
}

export type TwitchEventSubApiErrorCode =
  | 'invalid_configuration'
  | 'invalid_argument'
  | 'network_error'
  | 'request_timeout'
  | 'unauthorized'
  | 'reauth_required'
  | 'token_unavailable'
  | 'token_refresh_failed'
  | 'forbidden'
  | 'invalid_request'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'invalid_response';

export class TwitchEventSubApiError extends Error {
  readonly code: TwitchEventSubApiErrorCode;
  readonly status: number | null;

  constructor(code: TwitchEventSubApiErrorCode, status: number | null = null) {
    super('Twitch EventSub API operation failed: ' + code);
    this.name = 'TwitchEventSubApiError';
    this.code = code;
    this.status = status;
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function classifyStatus(status: number): TwitchEventSubApiError {
  if (status === 401) return new TwitchEventSubApiError('unauthorized', status);
  if (status === 403) return new TwitchEventSubApiError('forbidden', status);
  if (status === 429) return new TwitchEventSubApiError('rate_limited', status);
  if (status >= 500) return new TwitchEventSubApiError('upstream_unavailable', status);
  return new TwitchEventSubApiError('invalid_request', status);
}

export class TwitchEventSubApiClient {
  private readonly clientId: string;
  private readonly fetchImplementation: TwitchFetch;
  private readonly requestTimeoutMs: number;

  constructor(
    config: { clientId: string; requestTimeoutMs?: number },
    private readonly tokenLifecycle: TwitchEventSubTokenLifecycle,
    fetchImplementation: TwitchFetch = fetch,
  ) {
    const timeout = config.requestTimeoutMs ?? 10_000;
    if (!nonEmptyString(config.clientId) ||
        !Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 60_000) {
      throw new TwitchEventSubApiError('invalid_configuration');
    }
    this.clientId = config.clientId.trim();
    this.requestTimeoutMs = timeout;
    this.fetchImplementation = fetchImplementation;
  }

  async createChatMessageSubscription(
    input: CreateChatMessageSubscriptionInput,
  ): Promise<TwitchEventSubSubscription> {
    if (
      !nonEmptyString(input.sessionId) ||
      !nonEmptyString(input.broadcasterUserId) ||
      !nonEmptyString(input.botUserId)
    ) {
      throw new TwitchEventSubApiError('invalid_argument');
    }

    let accessToken: string;
    try {
      accessToken = await this.tokenLifecycle.getAccessToken(input.botUserId);
    } catch (error) {
      if (
        (error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required') ||
        (error instanceof TwitchAccountRepositoryError && error.code === 'reauth_required')
      ) {
        throw new TwitchEventSubApiError('reauth_required', 401);
      }
      throw new TwitchEventSubApiError('token_unavailable', 503);
    }

    let response = await this.sendSubscriptionRequest(accessToken, input);
    if (response.status === 401) {
      try {
        accessToken = await this.tokenLifecycle.refreshAfterUnauthorized(
          input.botUserId,
          accessToken,
        );
      } catch (error) {
        if (
          error instanceof TwitchTokenLifecycleError &&
          error.code === 'reauth_required'
        ) {
          throw new TwitchEventSubApiError('reauth_required', 401);
        }
        throw new TwitchEventSubApiError('token_refresh_failed', 503);
      }
      response = await this.sendSubscriptionRequest(accessToken, input);
    }

    if (!response.ok) throw classifyStatus(response.status);

    let body: unknown;
    try {
      body = await response.json() as unknown;
    } catch {
      throw new TwitchEventSubApiError('invalid_response', response.status);
    }
    if (!isRecord(body) || !Array.isArray(body.data) || !isRecord(body.data[0])) {
      throw new TwitchEventSubApiError('invalid_response', response.status);
    }

    const subscription = body.data[0];
    if (
      !nonEmptyString(subscription.id) ||
      subscription.type !== 'channel.chat.message' ||
      subscription.version !== '1' ||
      subscription.status !== 'enabled'
    ) {
      throw new TwitchEventSubApiError('invalid_response', response.status);
    }

    return {
      id: subscription.id,
      status: subscription.status,
      type: subscription.type,
      version: subscription.version,
    };
  }

  private async sendSubscriptionRequest(
    accessToken: string,
    input: CreateChatMessageSubscriptionInput,
  ): Promise<Response> {
    try {
      return await this.fetchImplementation(TWITCH_EVENTSUB_SUBSCRIPTIONS_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'Client-Id': this.clientId,
        },
        body: JSON.stringify({
          type: 'channel.chat.message',
          version: '1',
          condition: {
            broadcaster_user_id: input.broadcasterUserId,
            user_id: input.botUserId,
          },
          transport: {
            method: 'websocket',
            session_id: input.sessionId,
          },
        }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const isTimeout =
        typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        ((error as { name?: unknown }).name === 'TimeoutError' ||
          (error as { name?: unknown }).name === 'AbortError');
      throw new TwitchEventSubApiError(
        isTimeout ? 'request_timeout' : 'network_error',
      );
    }
  }
}
