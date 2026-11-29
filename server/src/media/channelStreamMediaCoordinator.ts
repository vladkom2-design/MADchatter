import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../chat/streamMetadata.js';
import type { AIProviderImage } from '../application/providerGateway.js';
import {
  MediaWorkerClient,
  MediaWorkerClientError,
  type MediaTranscriptSegment,
} from './mediaWorkerClient.js';

export interface ChannelStreamMediaCoordinatorSnapshot {
  enabled: boolean;
  state: 'disabled' | 'offline' | 'starting' | 'active' | 'degraded' | 'stopping';
  streamId: string | null;
  starts: number;
  stops: number;
  transcriptReads: number;
  frameRequests: number;
  frameFailures: number;
  lastTransitionAt: string | null;
  lastErrorCode: string | null;
}

export interface ChannelStreamMediaCoordinatorOptions {
  enabled: boolean;
  session: RuntimeSessionIdentity;
  broadcasterLogin: string;
  worker: MediaWorkerClient;
  maximumSnapshotAgeMs?: number;
  onError?: (errorCode: string) => void;
}

function safeErrorCode(error: unknown): string {
  if (error instanceof MediaWorkerClientError) return error.code;
  const code = error instanceof Error && 'code' in error
    ? String((error as { code: unknown }).code) : 'media_worker_failed';
  return /^[a-z0-9_]{1,80}$/i.test(code) ? code : 'media_worker_failed';
}

export class ChannelStreamMediaCoordinator {
  private readonly maximumSnapshotAgeMs: number;
  private activeStreamId: string | null = null;
  private transition: Promise<void> = Promise.resolve();
  private state: ChannelStreamMediaCoordinatorSnapshot['state'];
  private starts = 0;
  private stops = 0;
  private transcriptReads = 0;
  private frameRequests = 0;
  private frameFailures = 0;
  private lastTransitionAt: string | null = null;
  private lastErrorCode: string | null = null;
  private latestSnapshotAtMs = 0;
  private stopped = false;

  constructor(private readonly options: ChannelStreamMediaCoordinatorOptions) {
    this.maximumSnapshotAgeMs = options.maximumSnapshotAgeMs ?? 180_000;
    if (!options.session?.id || !options.session.broadcasterUserId ||
        !Number.isSafeInteger(options.session.generation) || options.session.generation < 1 ||
        !options.broadcasterLogin.trim() || !Number.isSafeInteger(this.maximumSnapshotAgeMs) ||
        this.maximumSnapshotAgeMs < 30_000 || this.maximumSnapshotAgeMs > 900_000) {
      throw new Error('Invalid channel stream media coordinator configuration');
    }
    this.state = options.enabled ? 'offline' : 'disabled';
  }

  applySnapshot(snapshot: TwitchChannelStreamMetadataSnapshot): void {
    if (this.stopped || !this.options.enabled) return;
    this.transition = this.transition.then(() => this.reconcile(snapshot)).catch((error: unknown) => {
      this.lastErrorCode = safeErrorCode(error);
      this.state = 'degraded';
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
    });
  }

  private async reconcile(snapshot: TwitchChannelStreamMetadataSnapshot): Promise<void> {
    if (this.stopped) return;
    const observed = Date.parse(snapshot.observedAt);
    if (!Number.isFinite(observed) || observed < this.latestSnapshotAtMs) return;
    this.latestSnapshotAtMs = observed;
    const age = Date.now() - observed;
    const fresh = Number.isFinite(observed) && age >= -30_000 && age <= this.maximumSnapshotAgeMs;
    const desiredStreamId = fresh && snapshot.streamStatus === 'live' && snapshot.streamId
      ? snapshot.streamId : null;
    if (!desiredStreamId) {
      await this.stopWorker('stream_not_live_or_snapshot_stale');
      this.state = 'offline';
      return;
    }
    if (desiredStreamId === this.activeStreamId && this.state === 'active') return;

    await this.stopWorker(desiredStreamId === this.activeStreamId ? 'worker_recovery' : 'stream_changed');
    this.state = 'starting';
    try {
      await this.options.worker.startSession({
        sessionId: this.options.session.id,
        generation: this.options.session.generation,
        streamId: desiredStreamId,
        broadcasterLogin: this.options.broadcasterLogin,
      });
      if (this.stopped) {
        await this.options.worker.stopSession('coordinator_stopped').catch(() => undefined);
        return;
      }
      this.activeStreamId = desiredStreamId;
      this.starts += 1;
      this.state = 'active';
      this.lastErrorCode = null;
      this.lastTransitionAt = new Date().toISOString();
    } catch (error) {
      this.activeStreamId = null;
      this.lastErrorCode = safeErrorCode(error);
      this.state = 'degraded';
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
    }
  }

  private async stopWorker(reason: string): Promise<void> {
    if (!this.activeStreamId) return;
    this.state = 'stopping';
    try {
      await this.options.worker.stopSession(reason);
      this.activeStreamId = null;
      this.stops += 1;
      this.lastTransitionAt = new Date().toISOString();
    } catch (error) {
      this.lastErrorCode = safeErrorCode(error);
      this.state = 'degraded';
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
      throw error;
    }
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    const streamId = this.activeStreamId;
    if (!this.options.enabled || this.stopped || !streamId) return;
    try {
      await this.options.worker.heartbeat({
        sessionId: this.options.session.id,
        generation: this.options.session.generation,
        streamId,
        broadcasterLogin: this.options.broadcasterLogin,
      }, signal);
    } catch (error) {
      this.lastErrorCode = safeErrorCode(error);
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
      this.invalidate('worker_lease_unavailable');
    }
  }

  invalidate(errorCode = 'metadata_unavailable'): void {
    if (!this.options.enabled || this.stopped) return;
    this.transition = this.transition.then(async () => {
      if (this.stopped) return;
      await this.stopWorker(errorCode);
      this.state = 'degraded';
      this.lastErrorCode = /^[a-z0-9_]{1,80}$/i.test(errorCode) ? errorCode : 'metadata_unavailable';
      this.lastTransitionAt = new Date().toISOString();
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
    }).catch((error: unknown) => {
      this.lastErrorCode = safeErrorCode(error);
      this.state = 'degraded';
    });
  }

  async getTranscript(streamId: string, signal?: AbortSignal): Promise<MediaTranscriptSegment[]> {
    if (!this.options.enabled || this.stopped || this.state !== 'active' ||
        !streamId || this.activeStreamId !== streamId) return [];
    try {
      this.transcriptReads += 1;
      return await this.options.worker.getTranscript({
        sessionId: this.options.session.id,
        generation: this.options.session.generation,
        streamId,
        broadcasterLogin: this.options.broadcasterLogin,
      }, signal);
    } catch (error) {
      this.lastErrorCode = safeErrorCode(error);
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
      return [];
    }
  }

  async captureFrame(streamId: string, signal?: AbortSignal): Promise<AIProviderImage | null> {
    if (!this.options.enabled || this.stopped || this.state !== 'active' ||
        !streamId || this.activeStreamId !== streamId) return null;
    try {
      this.frameRequests += 1;
      return await this.options.worker.captureFrame({
        sessionId: this.options.session.id,
        generation: this.options.session.generation,
        streamId,
        broadcasterLogin: this.options.broadcasterLogin,
      }, signal);
    } catch (error) {
      this.frameFailures += 1;
      this.lastErrorCode = safeErrorCode(error);
      try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
      return null;
    }
  }

  async stop(reason: string): Promise<void> {
    this.stopped = true;
    await this.transition.catch(() => undefined);
    await this.stopWorker(reason);
    this.state = this.options.enabled ? 'offline' : 'disabled';
  }

  getSnapshot(): ChannelStreamMediaCoordinatorSnapshot {
    return {
      enabled: this.options.enabled,
      state: this.state,
      streamId: this.activeStreamId,
      starts: this.starts,
      stops: this.stops,
      transcriptReads: this.transcriptReads,
      frameRequests: this.frameRequests,
      frameFailures: this.frameFailures,
      lastTransitionAt: this.lastTransitionAt,
      lastErrorCode: this.lastErrorCode,
    };
  }
}
