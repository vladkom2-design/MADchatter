import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import type { RuntimeWorkloadLease } from './workloadLeaseRepository.js';
import type {
  TwitchChannelStreamMetadataSnapshot,
  TwitchStreamMetadataEvent,
  TwitchStreamMetadataEventReconcileResult,
} from '../streamMetadata.js';

export interface ChannelStreamMetadataEventClient {
  getSnapshot(
    input: { botUserId: string; broadcasterUserId: string },
    signal?: AbortSignal,
  ): Promise<TwitchChannelStreamMetadataSnapshot>;
}

export interface ChannelStreamMetadataEventRepository {
  hasProcessedEvent(eventSubMessageId: string): Promise<boolean>;
  saveSnapshotForEvent(
    session: RuntimeSessionIdentity,
    snapshot: TwitchChannelStreamMetadataSnapshot,
    eventSubMessageId: string,
    eventType: TwitchStreamMetadataEvent['eventType'],
    workloadLease: RuntimeWorkloadLease,
  ): Promise<TwitchStreamMetadataEventReconcileResult>;
}

export interface ChannelStreamMetadataEventReconcilerSnapshot {
  reconciled: number;
  duplicates: number;
  staleGeneration: number;
  failures: number;
  lastEventType: TwitchStreamMetadataEvent['eventType'] | null;
  lastProcessedAt: string | null;
  lastErrorCode: string | null;
}

function safeErrorCode(error: unknown): string {
  const value = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : 'metadata_event_failed';
  return /^[a-z0-9_]{1,80}$/i.test(value) ? value : 'metadata_event_failed';
}

export class ChannelStreamMetadataEventReconciler {
  private reconciled = 0;
  private duplicates = 0;
  private staleGeneration = 0;
  private failures = 0;
  private lastEventType: TwitchStreamMetadataEvent['eventType'] | null = null;
  private lastProcessedAt: string | null = null;
  private lastErrorCode: string | null = null;

  constructor(
    private readonly session: RuntimeSessionIdentity,
    private readonly botUserId: string,
    private readonly client: ChannelStreamMetadataEventClient,
    private readonly repository: ChannelStreamMetadataEventRepository,
    private readonly onError?: (errorCode: string, eventType: TwitchStreamMetadataEvent['eventType']) => void,
    private readonly onSnapshot?: (snapshot: TwitchChannelStreamMetadataSnapshot) => void,
  ) {
    if (!session?.id || !session.broadcasterUserId || !session.leaseOwner ||
        !botUserId.trim() || !Number.isSafeInteger(session.generation) || session.generation < 1) {
      throw new Error('Invalid stream metadata event reconciler configuration');
    }
  }

  async handle(
    event: TwitchStreamMetadataEvent,
    signal: AbortSignal,
    workloadLease: RuntimeWorkloadLease,
  ): Promise<TwitchStreamMetadataEventReconcileResult> {
    const eventType = event?.eventType;
    if (
      !event || typeof event.eventSubMessageId !== 'string' || !event.eventSubMessageId.trim() ||
      event.broadcasterUserId !== this.session.broadcasterUserId ||
      !['stream.online', 'stream.offline', 'channel.update'].includes(eventType) ||
      !Number.isFinite(Date.parse(event.receivedAt)) ||
      !workloadLease ||
      workloadLease.workloadType !== 'eventsub_ingress' ||
      workloadLease.sessionId !== this.session.id ||
      workloadLease.channelId !== this.session.channelId ||
      workloadLease.sessionGeneration !== this.session.generation ||
      workloadLease.parentLeaseOwner !== this.session.leaseOwner ||
      !workloadLease.id || !workloadLease.ownerId || !workloadLease.fencingToken
    ) {
      throw new Error('Invalid stream metadata EventSub notification');
    }
    if (signal.aborted) {
      const error = new Error('Stream metadata event reconciliation was aborted');
      Object.assign(error, { code: 'request_aborted' });
      throw error;
    }

    this.lastEventType = eventType;
    try {
      if (await this.repository.hasProcessedEvent(event.eventSubMessageId)) {
        this.duplicates += 1;
        this.lastProcessedAt = new Date().toISOString();
        this.lastErrorCode = null;
        return 'duplicate';
      }
      const snapshot = await this.client.getSnapshot({
        botUserId: this.botUserId,
        broadcasterUserId: this.session.broadcasterUserId,
      }, signal);
      if (signal.aborted) {
        const error = new Error('Stream metadata event reconciliation was aborted');
        Object.assign(error, { code: 'request_aborted' });
        throw error;
      }
      if (snapshot.broadcasterId !== event.broadcasterUserId) {
        const error = new Error('Stream metadata event snapshot identity mismatch');
        Object.assign(error, { code: 'invalid_response' });
        throw error;
      }
      const result = await this.repository.saveSnapshotForEvent(
        this.session, snapshot, event.eventSubMessageId, eventType, workloadLease,
      );
      if (result === 'accepted') {
        this.reconciled += 1;
        try { this.onSnapshot?.(snapshot); } catch { /* media coordination must not affect durable reconciliation */ }
      } else if (result === 'duplicate') this.duplicates += 1;
      else this.staleGeneration += 1;
      this.lastProcessedAt = new Date().toISOString();
      this.lastErrorCode = null;
      return result;
    } catch (error) {
      if (signal.aborted) {
        this.lastErrorCode = 'request_aborted';
      } else {
        this.failures += 1;
        this.lastErrorCode = safeErrorCode(error);
        try { this.onError?.(this.lastErrorCode, eventType); } catch { /* telemetry must not affect retry */ }
      }
      throw error;
    }
  }

  getSnapshot(): ChannelStreamMetadataEventReconcilerSnapshot {
    return {
      reconciled: this.reconciled,
      duplicates: this.duplicates,
      staleGeneration: this.staleGeneration,
      failures: this.failures,
      lastEventType: this.lastEventType,
      lastProcessedAt: this.lastProcessedAt,
      lastErrorCode: this.lastErrorCode,
    };
  }
}
