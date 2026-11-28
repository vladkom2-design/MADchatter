import { TwitchAccountRepositoryError } from '../auth/twitchAccountRepository.js';
import type { TwitchFetch } from '../auth/twitchOAuthClient.js';
import { TwitchTokenLifecycleError } from '../auth/tokenLifecycleService.js';
import type { TwitchChannelStreamMetadataSnapshot } from './streamMetadata.js';

export const TWITCH_GET_STREAMS_ENDPOINT = 'https://api.twitch.tv/helix/streams';
export const TWITCH_GET_CHANNEL_INFORMATION_ENDPOINT = 'https://api.twitch.tv/helix/channels';

export type TwitchStreamMetadataErrorCode =
  | 'invalid_configuration' | 'invalid_argument' | 'token_unavailable' | 'reauth_required'
  | 'token_refresh_failed' | 'unauthorized' | 'forbidden' | 'rate_limited'
  | 'upstream_unavailable' | 'request_timeout' | 'request_aborted' | 'network_error' | 'invalid_response';

export class TwitchStreamMetadataError extends Error {
  override readonly name = 'TwitchStreamMetadataError';
  constructor(readonly code: TwitchStreamMetadataErrorCode, readonly status: number | null = null) {
    super('Twitch stream metadata request failed: ' + code);
  }
}

export interface TwitchStreamMetadataTokenLifecycle {
  getAccessToken(twitchUserId: string): Promise<string>;
  refreshAfterUnauthorized(twitchUserId: string, rejectedAccessToken: string): Promise<string>;
}

export interface TwitchHelixStreamMetadataClientConfig { clientId: string; requestTimeoutMs?: number; }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized ? normalized.slice(0, maxLength) : null;
}
function boundedTags(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, maxItems).map(item => item.trim().replace(/\s+/g, ' ').slice(0, maxLength));
}
function parseIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
function parseData(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value) || !Array.isArray(value.data) || value.data.length > 1 || !value.data.every(isRecord)) {
    throw new TwitchStreamMetadataError('invalid_response');
  }
  return value.data as Record<string, unknown>[];
}
function statusError(status: number): TwitchStreamMetadataError {
  if (status === 401) return new TwitchStreamMetadataError('unauthorized', status);
  if (status === 403) return new TwitchStreamMetadataError('forbidden', status);
  if (status === 429) return new TwitchStreamMetadataError('rate_limited', status);
  if (status >= 500) return new TwitchStreamMetadataError('upstream_unavailable', status);
  return new TwitchStreamMetadataError('invalid_response', status);
}
function isReauthRequired(error: unknown): boolean {
  return (error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required') ||
    (error instanceof TwitchAccountRepositoryError && error.code === 'reauth_required');
}

export class TwitchHelixStreamMetadataClient {
  private readonly clientId: string;
  private readonly timeoutMs: number;

  constructor(
    config: TwitchHelixStreamMetadataClientConfig,
    private readonly tokenLifecycle: TwitchStreamMetadataTokenLifecycle,
    private readonly fetchImplementation: TwitchFetch = fetch,
  ) {
    const timeout = config.requestTimeoutMs ?? 10_000;
    if (typeof config.clientId !== 'string' || !config.clientId.trim() ||
        !Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 60_000) {
      throw new TwitchStreamMetadataError('invalid_configuration');
    }
    this.clientId = config.clientId.trim();
    this.timeoutMs = timeout;
  }

  async getSnapshot(
    input: { botUserId: string; broadcasterUserId: string },
    signal?: AbortSignal,
  ): Promise<TwitchChannelStreamMetadataSnapshot> {
    if (!input || typeof input.botUserId !== 'string' || !input.botUserId.trim() ||
        typeof input.broadcasterUserId !== 'string' || !input.broadcasterUserId.trim()) {
      throw new TwitchStreamMetadataError('invalid_argument');
    }
    this.throwIfAborted(signal);

    let accessToken: string;
    try {
      accessToken = await this.tokenLifecycle.getAccessToken(input.botUserId.trim());
    } catch (error) {
      if (signal?.aborted) throw new TwitchStreamMetadataError('request_aborted');
      if (isReauthRequired(error)) throw new TwitchStreamMetadataError('reauth_required', 401);
      throw new TwitchStreamMetadataError('token_unavailable', 503);
    }

    let responses = await this.requestPair(accessToken, input.broadcasterUserId.trim(), signal);
    if (responses.some(response => response.status === 401)) {
      this.throwIfAborted(signal);
      try {
        accessToken = await this.tokenLifecycle.refreshAfterUnauthorized(input.botUserId.trim(), accessToken);
      } catch (error) {
        if (signal?.aborted) throw new TwitchStreamMetadataError('request_aborted');
        if (isReauthRequired(error)) throw new TwitchStreamMetadataError('reauth_required', 401);
        throw new TwitchStreamMetadataError('token_refresh_failed', 503);
      }
      this.throwIfAborted(signal);
      responses = await this.requestPair(accessToken, input.broadcasterUserId.trim(), signal);
    }

    for (const response of responses) if (!response.ok) throw statusError(response.status);
    const [streamsBody, channelsBody] = await Promise.all([
      this.readJson(responses[0]!, signal), this.readJson(responses[1]!, signal),
    ]);
    const broadcasterId = input.broadcasterUserId.trim();
    const streams = parseData(streamsBody);
    const channels = parseData(channelsBody);
    if (streams.some(row => row.user_id !== broadcasterId) ||
        channels.length !== 1 || channels[0]?.broadcaster_id !== broadcasterId) {
      throw new TwitchStreamMetadataError('invalid_response');
    }

    const channel = channels[0]!;
    const stream = streams[0] ?? null;
    const viewerCount = stream?.viewer_count;
    const streamStartedAt = stream ? parseIsoDate(stream.started_at) : null;
    if (stream && (boundedText(stream.id, 100) === null || stream.type !== 'live' ||
        typeof viewerCount !== 'number' || !Number.isSafeInteger(viewerCount) || viewerCount < 0 ||
        streamStartedAt === null)) throw new TwitchStreamMetadataError('invalid_response');

    return {
      broadcasterId,
      streamStatus: stream ? 'live' : 'offline',
      streamId: stream ? boundedText(stream.id, 100) : null,
      streamType: stream ? 'live' : null,
      streamTitle: stream ? boundedText(stream.title, 500) : null,
      streamCategoryId: stream ? boundedText(stream.game_id, 100) : null,
      streamCategoryName: stream ? boundedText(stream.game_name, 200) : null,
      streamLanguage: stream ? boundedText(stream.language, 20) : null,
      streamStartedAt,
      viewerCount: stream ? viewerCount as number : null,
      streamTags: stream ? boundedTags(stream.tags, 20, 50) : [],
      channelTitle: boundedText(channel.title, 500),
      channelCategoryId: boundedText(channel.game_id, 100),
      channelCategoryName: boundedText(channel.game_name, 200),
      broadcasterLanguage: boundedText(channel.broadcaster_language, 20),
      channelTags: boundedTags(channel.tags, 20, 50),
      contentClassificationLabels: boundedTags(channel.content_classification_labels, 20, 80),
      observedAt: new Date().toISOString(),
    };
  }

  private async requestPair(accessToken: string, broadcasterUserId: string, signal?: AbortSignal): Promise<[Response, Response]> {
    const streamsUrl = new URL(TWITCH_GET_STREAMS_ENDPOINT);
    streamsUrl.searchParams.set('user_id', broadcasterUserId);
    const channelsUrl = new URL(TWITCH_GET_CHANNEL_INFORMATION_ENDPOINT);
    channelsUrl.searchParams.set('broadcaster_id', broadcasterUserId);
    const results = await Promise.all([
      this.request(streamsUrl, accessToken, signal),
      this.request(channelsUrl, accessToken, signal),
    ]);
    return [results[0], results[1]];
  }

  private async request(url: URL, accessToken: string, callerSignal?: AbortSignal): Promise<Response> {
    this.throwIfAborted(callerSignal);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    try {
      return await this.fetchImplementation(url, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: 'Bearer ' + accessToken, 'client-id': this.clientId },
        signal,
      });
    } catch {
      if (callerSignal?.aborted) throw new TwitchStreamMetadataError('request_aborted');
      if (timeoutSignal.aborted) throw new TwitchStreamMetadataError('request_timeout');
      throw new TwitchStreamMetadataError('network_error');
    }
  }

  private async readJson(response: Response, callerSignal?: AbortSignal): Promise<unknown> {
    this.throwIfAborted(callerSignal);
    try { return await response.json() as unknown; }
    catch {
      if (callerSignal?.aborted) throw new TwitchStreamMetadataError('request_aborted');
      throw new TwitchStreamMetadataError('invalid_response', response.status);
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new TwitchStreamMetadataError('request_aborted');
  }
}
