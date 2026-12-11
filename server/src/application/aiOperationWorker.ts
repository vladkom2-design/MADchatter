import {
  type AIOperationClaim,
  type AIOperationCompletion,
  type AIOperationRuntimeRepository,
  type AIOperationRuntimeSession,
} from './aiOperationRuntimeRepository.js';

export interface AIOperationExecutor {
  canExecute?(session: AIOperationRuntimeSession): Promise<boolean>;
  execute(input: {
    claim: AIOperationClaim;
    signal: AbortSignal;
    beginProviderCall(): Promise<boolean>;
  }): Promise<AIOperationCompletion>;
}
export interface AIOperationWorkerOptions {
  repository: AIOperationRuntimeRepository;
  executor: AIOperationExecutor;
  workerId: string;
  leaseMs?: number;
}

const DEFAULT_LEASE_MS = 30_000;
const MIN_LEASE_MS = 3_000;
const MAX_LEASE_MS = 120_000;

export class AIOperationWorker {
  private readonly leaseMs: number;
  private stopping = false;
  private inFlight: Promise<boolean> | null = null;
  private activeController: AbortController | null = null;

  constructor(private readonly options: AIOperationWorkerOptions) {
    if (!options.workerId.trim() || options.workerId.length > 160) {
      throw new TypeError('The AI operation worker identity is invalid.');
    }
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs < MIN_LEASE_MS || this.leaseMs > MAX_LEASE_MS) {
      throw new TypeError('The AI operation worker lease duration is invalid.');
    }
  }

  runOnce(session: AIOperationRuntimeSession): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    const task = this.dispatchOne(session);
    this.inFlight = task;
    void task.then(
      () => { if (this.inFlight === task) this.inFlight = null; },
      () => { if (this.inFlight === task) this.inFlight = null; },
    );
    return task;
  }

  getSnapshot(): { state: 'idle' | 'running' | 'stopping'; inFlight: boolean } {
    return { state: this.stopping ? 'stopping' : this.inFlight ? 'running' : 'idle', inFlight: this.inFlight !== null };
  }

  stop(): void {
    this.stopping = true;
    this.activeController?.abort();
  }

  async waitForIdle(): Promise<void> {
    const task = this.inFlight;
    if (task) await task.catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    this.stop();
    await this.waitForIdle();
  }

  private async dispatchOne(session: AIOperationRuntimeSession): Promise<boolean> {
    await this.options.repository.recoverExpiredClaims(session);
    if (this.stopping) return false;
    if (this.options.executor.canExecute && !await this.options.executor.canExecute(session)) return false;
    const claim = await this.options.repository.claimNext(session, this.options.workerId, this.leaseMs);
    if (!claim) return false;
    if (this.stopping) {
      await this.options.repository.releaseClaim(claim);
      return true;
    }

    const controller = new AbortController();
    this.activeController = controller;
    let activeClaim = claim;
    let providerCallStarted = false;
    let renewalInProgress = false;
    const renewalInterval = setInterval(() => {
      if (renewalInProgress || controller.signal.aborted) return;
      renewalInProgress = true;
      void this.options.repository.renewClaim(activeClaim, this.leaseMs).then(
        (renewed) => {
          if (!renewed) {
            controller.abort();
            return;
          }
          activeClaim = renewed;
        },
        () => controller.abort(),
      ).finally(() => { renewalInProgress = false; });
    }, Math.max(1_000, Math.floor(this.leaseMs / 3)));

    try {
      const result = await this.options.executor.execute({
        claim,
        signal: controller.signal,
        beginProviderCall: async () => {
          if (controller.signal.aborted || providerCallStarted) return false;
          const started = await this.options.repository.beginProviderCall(activeClaim);
          if (!started) {
            controller.abort();
            return false;
          }
          providerCallStarted = true;
          return true;
        },
      });
      if (controller.signal.aborted) {
        await this.options.repository.releaseClaim(activeClaim);
        return true;
      }
      if (!providerCallStarted) {
        await this.options.repository.failClaim(activeClaim, 'provider_handoff_not_started');
        return true;
      }
      const completed = await this.options.repository.completeClaim(activeClaim, result);
      if (!completed) await this.options.repository.releaseClaim(activeClaim);
      return true;
    } catch (error) {
      if (controller.signal.aborted) {
        await this.options.repository.releaseClaim(activeClaim);
      } else {
        const suppliedCode = error instanceof Error && 'code' in error
          ? String((error as { code: unknown }).code)
          : '';
        const safeCode = /^[a-z0-9_]{1,80}$/.test(suppliedCode)
          ? suppliedCode
          : 'worker_execution_failed';
        await this.options.repository.failClaim(activeClaim, safeCode);
      }
      return true;
    } finally {
      clearInterval(renewalInterval);
      if (this.activeController === controller) this.activeController = null;
    }
  }
}
