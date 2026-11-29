import type { TwitchChannelStreamMetadataSnapshot, TwitchStreamMetadataPollerSnapshot } from '../streamMetadata.js';

export interface ChannelStreamMetadataPollerOptions {
  intervalMs?: number;
  fetchSnapshot: (signal: AbortSignal) => Promise<TwitchChannelStreamMetadataSnapshot>;
  saveSnapshot: (snapshot: TwitchChannelStreamMetadataSnapshot) => Promise<void>;
  onSnapshot?: (snapshot: TwitchChannelStreamMetadataSnapshot) => void;
  onError?: (errorCode: string) => void;
}

export class ChannelStreamMetadataPoller {
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private abortController = new AbortController();
  private pollsSucceeded = 0;
  private lastAttemptAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastObservedAt: string | null = null;
  private lastErrorCode: string | null = null;
  private started = false;

  constructor(private readonly options: ChannelStreamMetadataPollerOptions) {
    this.intervalMs = options.intervalMs ?? 60_000;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 15_000 || this.intervalMs > 300_000) {
      throw new Error('Invalid channel stream metadata poller configuration');
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.abortController = new AbortController();
    this.timer = setInterval(() => { void this.pollOnce(); }, this.intervalMs);
    this.timer.unref();
    void this.pollOnce();
  }

  /**
   * Requests a fresh poll after any currently running request completes.
   * Used after an EventSub fresh-session reconnect, where notifications may
   * have been missed while the WebSocket was disconnected.
   */
  async refreshNow(): Promise<void> {
    if (!this.started || this.abortController.signal.aborted) return;
    const current = this.inFlight;
    if (current) await current.catch(() => undefined);
    if (!this.started || this.abortController.signal.aborted) return;
    await this.pollOnce();
  }

  async pollOnce(): Promise<void> {
    if (!this.started || this.abortController.signal.aborted) return;
    if (this.inFlight) return this.inFlight;
    const task = (async () => {
      this.lastAttemptAt = new Date().toISOString();
      try {
        const snapshot = await this.options.fetchSnapshot(this.abortController.signal);
        if (this.abortController.signal.aborted) return;
        await this.options.saveSnapshot(snapshot);
        if (this.abortController.signal.aborted) return;
        this.pollsSucceeded += 1;
        this.lastSuccessAt = new Date().toISOString();
        this.lastObservedAt = snapshot.observedAt;
        this.lastErrorCode = null;
        try { this.options.onSnapshot?.(snapshot); } catch { /* media coordination must not break metadata polling */ }
      } catch (error) {
        if (this.abortController.signal.aborted) return;
        const rawCode = error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string'
          ? String((error as { code: string }).code).slice(0, 80) : 'metadata_poll_failed';
        const code = /^[a-z0-9_]{1,80}$/i.test(rawCode) ? rawCode : 'metadata_poll_failed';
        this.lastErrorCode = code;
        try { this.options.onError?.(code); } catch { /* telemetry must not break the poll loop */ }
      }
    })();
    this.inFlight = task;
    try { await task; }
    finally { if (this.inFlight === task) this.inFlight = null; }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abortController.abort();
    await this.inFlight?.catch(() => undefined);
    this.inFlight = null;
  }

  getSnapshot(): TwitchStreamMetadataPollerSnapshot {
    return {
      started: this.started,
      inFlight: this.inFlight !== null,
      pollsSucceeded: this.pollsSucceeded,
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      lastObservedAt: this.lastObservedAt,
      lastErrorCode: this.lastErrorCode,
    };
  }
}
