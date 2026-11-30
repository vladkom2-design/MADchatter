import type { AIProviderImage } from '../application/providerGateway.js';

export interface MediaTranscriptSegment {
  id: string;
  text: string;
  startedAt: string;
  endedAt: string;
  latencyMs: number;
}

export interface MediaWorkloadLeaseIdentity {
  grantId: string;
  channelId: string;
  workloadType: 'media_capture';
  ownerId: string;
  parentLeaseOwner: string;
  fencingToken: string;
}

export interface MediaSessionIdentity {
  sessionId: string;
  generation: number;
  streamId: string;
  broadcasterLogin: string;
  workload: MediaWorkloadLeaseIdentity;
}

export type MediaWorkerErrorCode =
  | 'worker_unavailable' | 'worker_rejected' | 'worker_timeout'
  | 'invalid_worker_response' | 'frame_unavailable' | 'frame_too_large';

export class MediaWorkerClientError extends Error {
  override readonly name = 'MediaWorkerClientError';
  constructor(readonly code: MediaWorkerErrorCode, readonly status: number | null = null) {
    super('Media worker request failed: ' + code);
  }
}

export interface MediaWorkerClientOptions {
  baseUrl: string;
  controlToken: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  frameTimeoutMs?: number;
}

function safeBaseUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new MediaWorkerClientError('invalid_worker_response'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.search || parsed.hash) {
    throw new MediaWorkerClientError('invalid_worker_response');
  }
  return value.replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identityBody(identity: MediaSessionIdentity): Record<string, unknown> {
  return {
    sessionId: identity.sessionId,
    generation: identity.generation,
    streamId: identity.streamId,
    workload: {
      grantId: identity.workload.grantId,
      channelId: identity.workload.channelId,
      workloadType: identity.workload.workloadType,
      ownerId: identity.workload.ownerId,
      parentLeaseOwner: identity.workload.parentLeaseOwner,
      fencingToken: identity.workload.fencingToken,
    },
  };
}

export class MediaWorkerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly frameTimeoutMs: number;

  constructor(options: MediaWorkerClientOptions) {
    this.baseUrl = safeBaseUrl(options.baseUrl);
    this.token = options.controlToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.frameTimeoutMs = options.frameTimeoutMs ?? 7_000;
    if (this.token.length < 32 || !Number.isSafeInteger(this.requestTimeoutMs) ||
        this.requestTimeoutMs < 500 || this.requestTimeoutMs > 30_000 ||
        !Number.isSafeInteger(this.frameTimeoutMs) || this.frameTimeoutMs < 1_000 || this.frameTimeoutMs > 15_000) {
      throw new MediaWorkerClientError('invalid_worker_response');
    }
  }

  async startSession(identity: MediaSessionIdentity, signal?: AbortSignal): Promise<void> {
    const body = {
      ...identityBody(identity),
      broadcasterLogin: identity.broadcasterLogin,
    };
    const response = await this.request('/internal/v1/session/start', {
      method: 'POST',
      body: JSON.stringify(body),
    }, signal);
    const payload: unknown = await this.readJson(response);
    if (!isRecord(payload) || payload.started !== true) {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
  }

  async heartbeat(identity: MediaSessionIdentity, signal?: AbortSignal): Promise<void> {
    const response = await this.request('/internal/v1/session/heartbeat', {
      method: 'POST',
      body: JSON.stringify(identityBody(identity)),
    }, signal);
    const payload: unknown = await this.readJson(response);
    if (!isRecord(payload) || payload.heartbeat !== true) {
      throw new MediaWorkerClientError('worker_rejected', response.status);
    }
  }

  async stopSession(identity: MediaSessionIdentity, reason: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request('/internal/v1/session/stop', {
      method: 'POST',
      body: JSON.stringify({ ...identityBody(identity), reason: reason.slice(0, 80) }),
    }, signal, 35_000);
    const payload: unknown = await this.readJson(response);
    if (!isRecord(payload) || payload.stopped !== true) {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
  }

  async getTranscript(identity: MediaSessionIdentity, signal?: AbortSignal): Promise<MediaTranscriptSegment[]> {
    const response = await this.request('/internal/v1/transcript', {
      method: 'POST',
      body: JSON.stringify(identityBody(identity)),
    }, signal);
    const payload: unknown = await this.readJson(response);
    if (!isRecord(payload) || !Array.isArray(payload.segments) || payload.segments.length > 200) {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
    const result: MediaTranscriptSegment[] = [];
    let totalCharacters = 0;
    for (const item of payload.segments) {
      if (!isRecord(item) || typeof item.id !== 'string' || item.id.length > 80 ||
          typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1_200 ||
          typeof item.startedAt !== 'string' || !Number.isFinite(Date.parse(item.startedAt)) ||
          typeof item.endedAt !== 'string' || !Number.isFinite(Date.parse(item.endedAt)) ||
          typeof item.latencyMs !== 'number' || !Number.isFinite(item.latencyMs) || item.latencyMs < 0) {
        throw new MediaWorkerClientError('invalid_worker_response', response.status);
      }
      totalCharacters += item.text.length;
      if (totalCharacters > 8_000 || Date.parse(item.startedAt) > Date.parse(item.endedAt)) {
        throw new MediaWorkerClientError('invalid_worker_response', response.status);
      }
      result.push({
        id: item.id,
        text: item.text,
        startedAt: new Date(item.startedAt).toISOString(),
        endedAt: new Date(item.endedAt).toISOString(),
        latencyMs: Math.min(120_000, Math.floor(item.latencyMs)),
      });
    }
    return result;
  }

  async captureFrame(identity: MediaSessionIdentity, signal?: AbortSignal): Promise<AIProviderImage> {
    const response = await this.request('/internal/v1/frame', {
      method: 'POST',
      body: JSON.stringify(identityBody(identity)),
    }, signal, this.frameTimeoutMs);
    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (contentType !== 'image/jpeg') {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
    const advertisedLength = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(advertisedLength) && advertisedLength > 1_048_576) {
      void response.body?.cancel().catch(() => undefined);
      throw new MediaWorkerClientError('frame_too_large', response.status);
    }
    const bytes = await this.readBoundedFrame(response);
    if (bytes.length < 4) {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    }
    return { mimeType: 'image/jpeg', dataBase64: bytes.toString('base64') };
  }

  private async request(
    path: string,
    init: { method: string; body?: string },
    callerSignal?: AbortSignal,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Response> {
    if (callerSignal?.aborted) throw new MediaWorkerClientError('worker_timeout');
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        method: init.method,
        headers: {
          authorization: 'Bearer ' + this.token,
          accept: path.endsWith('/frame') ? 'image/jpeg' : 'application/json',
          'content-type': 'application/json',
        },
        ...(init.body ? { body: init.body } : {}),
        signal,
      });
    } catch {
      if (callerSignal?.aborted || timeoutSignal.aborted) throw new MediaWorkerClientError('worker_timeout');
      throw new MediaWorkerClientError('worker_unavailable');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403 || response.status === 409 ||
          response.status === 413 || response.status === 429) {
        throw new MediaWorkerClientError('worker_rejected', response.status);
      }
      throw new MediaWorkerClientError('worker_unavailable', response.status);
    }
    return response;
  }

  private async readBoundedFrame(response: Response): Promise<Buffer> {
    if (!response.body) throw new MediaWorkerClientError('invalid_worker_response', response.status);
    const reader = response.body.getReader();
    const bounded = Buffer.allocUnsafe(1_048_576);
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 1_048_576) {
          await reader.cancel().catch(() => undefined);
          throw new MediaWorkerClientError('frame_too_large', response.status);
        }
        Buffer.from(value).copy(bounded, total - value.byteLength);
      }
    } catch (error) {
      if (error instanceof MediaWorkerClientError) throw error;
      throw new MediaWorkerClientError('invalid_worker_response', response.status);
    } finally {
      reader.releaseLock();
    }
    return bounded.subarray(0, total);
  }

  private async readJson(response: Response): Promise<unknown> {
    let value: unknown;
    try { value = await response.json() as unknown; }
    catch { throw new MediaWorkerClientError('invalid_worker_response', response.status); }
    return value;
  }
}
