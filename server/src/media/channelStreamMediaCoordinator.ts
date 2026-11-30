import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { RuntimeWorkloadLease, RuntimeWorkloadLeaseRepository } from '../chat/runtime/workloadLeaseRepository.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../chat/streamMetadata.js';
import type { AIProviderImage } from '../application/providerGateway.js';
import {
  MediaWorkerClient,
  MediaWorkerClientError,
  type MediaSessionIdentity,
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
  workloadLease: RuntimeWorkloadLease;
  workloadLeaseRepository: Pick<RuntimeWorkloadLeaseRepository, 'isCurrent'>;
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
    const lease = options.workloadLease;
    if (!options.session?.id || !options.session.broadcasterUserId ||
        !Number.isSafeInteger(options.session.generation) || options.session.generation < 1 ||
        !options.broadcasterLogin.trim() || !Number.isSafeInteger(this.maximumSnapshotAgeMs) ||
        this.maximumSnapshotAgeMs < 30_000 || this.maximumSnapshotAgeMs > 900_000 ||
        lease.workloadType !== 'media_capture' || lease.sessionId !== options.session.id ||
        lease.channelId !== options.session.channelId || lease.sessionGeneration !== options.session.generation ||
        lease.parentLeaseOwner !== options.session.leaseOwner || !lease.id || !lease.fencingToken) {
      throw new Error('Invalid channel stream media coordinator configuration');
    }
    this.state = options.enabled ? 'offline' : 'disabled';
  }

  private identity(streamId: string): MediaSessionIdentity {
    const lease = this.options.workloadLease;
    return {
      sessionId: this.options.session.id,
      generation: this.options.session.generation,
      streamId,
      broadcasterLogin: this.options.broadcasterLogin,
      workload: {
        grantId: lease.id,
        channelId: lease.channelId,
        workloadType: 'media_capture',
        ownerId: lease.ownerId,
        parentLeaseOwner: lease.parentLeaseOwner,
        fencingToken: lease.fencingToken,
      },
    };
  }

  private async hasCurrentAuthority(): Promise<boolean> {
    return this.options.workloadLeaseRepository.isCurrent(this.options.workloadLease);
  }

  private report(errorCode: string): void {
    this.lastErrorCode = /^[a-z0-9_]{1,80}$/i.test(errorCode) ? errorCode : 'media_worker_failed';
    try { this.options.onError?.(this.lastErrorCode); } catch { /* telemetry only */ }
  }

  applySnapshot(snapshot: TwitchChannelStreamMetadataSnapshot): void {
    if (this.stopped || !this.options.enabled) return;
    this.transition = this.transition.then(() => this.reconcile(snapshot)).catch((error: unknown) => {
      this.report(safeErrorCode(error));
      this.state = 'degraded';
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
    const identity = this.identity(desiredStreamId);
    let startAttempted = false;
    let cleanupReason = 'start_aborted';
    try {
      if (!(await this.hasCurrentAuthority())) {
        throw new MediaWorkerClientError('worker_rejected', 409);
      }
      startAttempted = true;
      await this.options.worker.startSession(identity);
      if (this.stopped) {
        cleanupReason = 'coordinator_stopped';
        throw new MediaWorkerClientError('worker_rejected', 409);
      }
      if (!(await this.hasCurrentAuthority())) {
        cleanupReason = 'media_workload_lease_lost';
        throw new MediaWorkerClientError('worker_rejected', 409);
      }
      this.activeStreamId = desiredStreamId;
      this.starts += 1;
      this.state = 'active';
      this.lastErrorCode = null;
      this.lastTransitionAt = new Date().toISOString();
    } catch (error) {
      // start may have succeeded remotely even when its response was lost or
      // the post-start authority check failed. Stop is grant-scoped and safe
      // to retry; a stale owner cannot affect a newer grant.
      if (startAttempted) {
        await this.options.worker.stopSession(identity, cleanupReason).catch(() => undefined);
      }
      this.activeStreamId = null;
      this.report(safeErrorCode(error));
      this.state = 'degraded';
    }
  }

  private async stopWorker(reason: string): Promise<void> {
    const streamId = this.activeStreamId;
    if (!streamId) return;
    this.state = 'stopping';
    try {
      await this.options.worker.stopSession(this.identity(streamId), reason);
      this.activeStreamId = null;
      this.stops += 1;
      this.lastTransitionAt = new Date().toISOString();
    } catch (error) {
      this.report(safeErrorCode(error));
      this.state = 'degraded';
      throw error;
    }
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    const streamId = this.activeStreamId;
    if (!this.options.enabled || this.stopped || !streamId) return;
    try {
      if (!(await this.hasCurrentAuthority())) {
        this.report('media_workload_lease_lost');
        this.invalidate('media_workload_lease_lost');
        return;
      }
      const identity = this.identity(streamId);
      await this.options.worker.heartbeat(identity, signal);
      if (!(await this.hasCurrentAuthority())) {
        this.report('media_workload_lease_lost');
        this.invalidate('media_workload_lease_lost');
      }
    } catch (error) {
      this.report(safeErrorCode(error));
      this.invalidate('media_workload_lease_unavailable');
    }
  }

  invalidate(errorCode = 'metadata_unavailable'): void {
    if (!this.options.enabled || this.stopped) return;
    this.transition = this.transition.then(async () => {
      if (this.stopped) return;
      await this.stopWorker(errorCode);
      this.state = 'degraded';
      this.report(errorCode);
      this.lastTransitionAt = new Date().toISOString();
    }).catch((error: unknown) => {
      this.report(safeErrorCode(error));
      this.state = 'degraded';
    });
  }

  async getTranscript(streamId: string, signal?: AbortSignal): Promise<MediaTranscriptSegment[]> {
    if (!this.options.enabled || this.stopped || this.state !== 'active' ||
        !streamId || this.activeStreamId !== streamId) return [];
    try {
      if (!(await this.hasCurrentAuthority())) {
        this.invalidate('media_workload_lease_lost');
        return [];
      }
      this.transcriptReads += 1;
      const transcript = await this.options.worker.getTranscript(this.identity(streamId), signal);
      if (!(await this.hasCurrentAuthority())) {
        this.invalidate('media_workload_lease_lost');
        return [];
      }
      return transcript;
    } catch (error) {
      this.report(safeErrorCode(error));
      this.invalidate('media_workload_lease_unavailable');
      return [];
    }
  }

  async captureFrame(streamId: string, signal?: AbortSignal): Promise<AIProviderImage | null> {
    if (!this.options.enabled || this.stopped || this.state !== 'active' ||
        !streamId || this.activeStreamId !== streamId) return null;
    try {
      if (!(await this.hasCurrentAuthority())) {
        this.invalidate('media_workload_lease_lost');
        return null;
      }
      this.frameRequests += 1;
      const frame = await this.options.worker.captureFrame(this.identity(streamId), signal);
      if (!(await this.hasCurrentAuthority())) {
        this.invalidate('media_workload_lease_lost');
        return null;
      }
      return frame;
    } catch (error) {
      this.frameFailures += 1;
      this.report(safeErrorCode(error));
      this.invalidate('media_workload_lease_unavailable');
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
