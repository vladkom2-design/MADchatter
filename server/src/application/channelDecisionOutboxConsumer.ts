import type { Pool } from 'pg';
import type { AIProviderImage } from './providerGateway.js';
import type { MediaTranscriptSegment } from '../media/mediaWorkerClient.js';

import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import type { LocalDecisionModelGateway } from './decisionModelGateway.js';
import type { ChannelGenerationGateway } from './channelDecisionPipeline.js';
import type { ChannelDecisionPricingRequest } from './channelDecisionCostBudgetRepository.js';
import type { PostgresChannelDecisionCostBudgetRepository } from './channelDecisionCostBudgetRepository.js';
import {
  ChannelDecisionGenerationPipeline,
  DEFAULT_RESPONSE_MINIMUM_CONFIDENCE,
} from './channelDecisionPipeline.js';
import { ChannelContextAssembler } from './channelContextAssembler.js';
import { PostgresOutboxDispatcher, type OutboxDispatchBatchResult, type OutboxDispatchContext, type OutboxDispatchEvent } from './outboxDispatcher.js';
import { ResponseDecisionRepository, ResponsePolicyApplicationService } from './responsePolicy.js';
import { PostgresDurableMemoryRepository } from './durableMemoryRepository.js';
import { PostgresDurableMemoryDomainRepository } from './durableMemoryDomainRepository.js';
import { DurableMemoryRetrievalService } from './durableMemoryRetrieval.js';

const CHAT_EVENT_TYPE = 'twitch.chat.message.received';
const TRANSCRIPT_EVENT_TYPE = 'twitch.stream.transcript.finalized';
const CONSUMER_NAME = 'madchatter:channel-decision:v1';
const DEFAULT_MAX_EVENT_AGE_MS = 120_000;

export interface ChannelDecisionOutboxConsumerMediaProvider {
  getTranscript(streamId: string, signal?: AbortSignal): Promise<MediaTranscriptSegment[]>;
  captureFrame(streamId: string, signal?: AbortSignal): Promise<AIProviderImage | null>;
}

export interface ChannelDecisionOutboxConsumerOptions {
  pool: Pool;
  session: RuntimeSessionIdentity;
  workerId: string;
  decisionModel: LocalDecisionModelGateway;
  generationGateway: ChannelGenerationGateway;
  maxEventAgeMs?: number;
  batchSize?: number;
  leaseMs?: number;
  deliveryMode?: 'shadow' | 'active';
  streamMediaProvider?: ChannelDecisionOutboxConsumerMediaProvider;
  visionEnabled?: boolean;
  allowTextOnlyDegradedMode?: boolean;
  requireCostReservation?: boolean;
  costBudgetRepository?: Pick<PostgresChannelDecisionCostBudgetRepository,
    'reserveForDecision' | 'markProviderCallStarted' | 'releaseBeforeProviderCall' | 'settleAfterProviderCall' | 'markIndeterminate' | 'reconcileExpiredReservations'>;
  generationPricing?: Pick<ChannelDecisionPricingRequest, 'provider' | 'model'>;
}

export interface ChannelDecisionOutboxConsumerSnapshot {
  inFlight: boolean;
  lastBatch: OutboxDispatchBatchResult | null;
  lastBatchCompletedAt: string | null;
  lastSuccessfulBatchAt: string | null;
  counters: {
    claimed: number;
    delivered: number;
    retried: number;
    deadLettered: number;
    leaseLost: number;
  };
  lastErrorCode: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeWorkerId(value: string): string {
  const workerId = value.trim();
  if (!workerId || workerId.length > 120) throw new Error('Invalid channel decision worker ID');
  return workerId;
}

function generationMatches(event: OutboxDispatchEvent, session: RuntimeSessionIdentity): boolean {
  if (event.aggregateType !== 'channel_session' || event.aggregateId !== session.id ||
      (event.eventType !== CHAT_EVENT_TYPE && event.eventType !== TRANSCRIPT_EVENT_TYPE) ||
      !isRecord(event.payload)) return false;
  if (event.payload.sessionId !== session.id ||
      Number(event.payload.generation) !== session.generation) return false;
  if (event.eventType === CHAT_EVENT_TYPE) return isRecord(event.payload.message);
  const segment = event.payload.segment;
  return typeof event.payload.streamId === 'string' && isRecord(segment) &&
    typeof segment.id === 'string' && typeof segment.text === 'string';
}

/**
 * Consumer-specific bridge: PostgreSQL outbox -> bounded context -> durable
 * response evaluation -> one-shot send intent. Source-event idempotency is
 * enforced by ResponseDecisionRepository before any provider request.
 */
export class ChannelDecisionOutboxConsumer {
  private readonly dispatcher: PostgresOutboxDispatcher;
  private readonly assembler: ChannelContextAssembler;
  private readonly application: ResponsePolicyApplicationService;
  private readonly memoryRetrieval: DurableMemoryRetrievalService;
  private readonly maxEventAgeMs: number;
  private inFlight: Promise<OutboxDispatchBatchResult> | null = null;
  private lastBatch: OutboxDispatchBatchResult | null = null;
  private lastBatchCompletedAt: string | null = null;
  private lastSuccessfulBatchAt: string | null = null;
  private readonly counters = { claimed: 0, delivered: 0, retried: 0, deadLettered: 0, leaseLost: 0 };
  private lastErrorCode: string | null = null;
  private lastCostReconciliationAt = 0;

  constructor(private readonly options: ChannelDecisionOutboxConsumerOptions) {
    const workerId = safeWorkerId(options.workerId);
    this.maxEventAgeMs = options.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
    if (!Number.isSafeInteger(this.maxEventAgeMs) || this.maxEventAgeMs < 1_000 ||
        this.maxEventAgeMs > 60 * 60 * 1_000) {
      throw new Error('Invalid channel decision outbox consumer event age');
    }

    if (options.requireCostReservation && (!options.costBudgetRepository || !options.generationPricing)) {
      throw new Error('Autonomous decision cost reservation is required but not configured.');
    }

    this.dispatcher = new PostgresOutboxDispatcher(options.pool, {
      consumerName: CONSUMER_NAME,
      workerId,
      aggregateId: options.session.id,
      maxEventAgeMs: this.maxEventAgeMs,
      eventTypes: [CHAT_EVENT_TYPE, TRANSCRIPT_EVENT_TYPE],
      batchSize: options.batchSize ?? 1,
      leaseMs: options.leaseMs ?? 240_000,
      maxAttempts: 5,
      retryBaseMs: 1_000,
      retryMaxMs: 30_000,
    });
    this.assembler = new ChannelContextAssembler(options.pool);
    this.memoryRetrieval = new DurableMemoryRetrievalService(
      new PostgresDurableMemoryRepository(options.pool),
      new PostgresDurableMemoryDomainRepository(options.pool),
    );
    const decisions = new ResponseDecisionRepository(options.pool, {
      workerId,
      // Local decision and paid generation run sequentially under separate bounded timeouts.
      // Keep the durable decision lease above their combined ceiling; expired evaluations remain indeterminate.
      evaluationLeaseMs: 600_000,
      evaluationsPerTenMinutes: 20,
      evaluationsPerHour: 60,
      deliveryMode: options.deliveryMode ?? 'active',
    });
    const pipeline = new ChannelDecisionGenerationPipeline(options.decisionModel, options.generationGateway, {
      decisionMaxOutputTokens: 512,
      generationMaxOutputTokens: 768,
      minimumConfidence: DEFAULT_RESPONSE_MINIMUM_CONFIDENCE,
      visionEnabled: options.visionEnabled === true,
      allowTextOnlyDegradedMode: options.allowTextOnlyDegradedMode === true,
      requireCostReservation: options.requireCostReservation === true,
      ...(options.costBudgetRepository ? { costBudgetRepository: options.costBudgetRepository } : {}),
      ...(options.generationPricing ? { generationPricing: options.generationPricing } : {}),
      ...(options.streamMediaProvider ? {
        captureFrame: (context, signal) => {
          const streamId = context.streamMetadata.availability === 'live'
            ? context.streamMetadata.streamId : null;
          return streamId ? options.streamMediaProvider!.captureFrame(streamId, signal) : Promise.resolve(null);
        },
      } : {}),
    });
    this.application = new ResponsePolicyApplicationService(decisions, pipeline, workerId);
  }

  dispatchOnce(signal: AbortSignal): Promise<OutboxDispatchBatchResult> {
    if (this.inFlight) return this.inFlight;
    const shouldReconcileCosts = this.options.costBudgetRepository !== undefined &&
      Date.now() - this.lastCostReconciliationAt >= 30_000;
    if (shouldReconcileCosts) this.lastCostReconciliationAt = Date.now();
    const reconcile = shouldReconcileCosts
      ? this.options.costBudgetRepository!.reconcileExpiredReservations(100)
      : Promise.resolve();
    const task = reconcile.catch(() => {
      // A stale reservation remains counted as reserved/spent conservatively.
      // Retry reconciliation on the next bounded interval; never disable the sender loop.
      this.lastErrorCode = 'decision_cost_reconciliation_failed';
    }).then(() => this.dispatcher.dispatchBatch(
      (event, context) => this.handleEvent(event, context),
      signal,
    )).then((result) => {
      this.lastBatch = result;
      this.lastErrorCode = null;
      this.lastSuccessfulBatchAt = new Date().toISOString();
      this.counters.claimed += result.claimed;
      this.counters.delivered += result.delivered;
      this.counters.retried += result.retried;
      this.counters.deadLettered += result.deadLettered;
      this.counters.leaseLost += result.leaseLost;
      return result;
    }).catch((error: unknown) => {
      this.lastErrorCode = error instanceof Error && 'code' in error &&
        typeof (error as { code: unknown }).code === 'string'
        ? String((error as { code: string }).code).replace(/[^a-z0-9_]/gi, '').slice(0, 80) || 'dispatch_failed'
        : 'dispatch_failed';
      throw error;
    }).finally(() => {
      this.lastBatchCompletedAt = new Date().toISOString();
      if (this.inFlight === task) this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  async waitForIdle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  getSnapshot(): ChannelDecisionOutboxConsumerSnapshot {
    return {
      inFlight: this.inFlight !== null,
      lastBatch: this.lastBatch,
      lastBatchCompletedAt: this.lastBatchCompletedAt,
      lastSuccessfulBatchAt: this.lastSuccessfulBatchAt,
      counters: { ...this.counters },
      lastErrorCode: this.lastErrorCode,
    };
  }

  private async handleEvent(event: OutboxDispatchEvent, dispatchContext: OutboxDispatchContext): Promise<void> {
    const signal = dispatchContext.signal;
    // Events outside this Runtime generation are acknowledged without a model
    // call; the aggregate filter already excludes other channels/sessions.
    if (!generationMatches(event, this.options.session)) return;
    if (signal.aborted) {
      const error = new Error('Application consumer was stopped before evaluation.');
      error.name = 'AbortError';
      throw error;
    }

    const createdAt = new Date(event.createdAt).getTime();
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > this.maxEventAgeMs) return;

    const context = await this.assembler.assemble(event);
    if (context.session.id !== this.options.session.id ||
        context.session.generation !== this.options.session.generation ||
        context.channel.broadcasterId !== this.options.session.broadcasterUserId) {
      return;
    }
    const streamId = context.streamMetadata.availability === 'live' ? context.streamMetadata.streamId : null;
    if (streamId && this.options.streamMediaProvider) {
      try {
        const transcript = await this.options.streamMediaProvider.getTranscript(streamId, signal);
        context.streamMedia = {
          transcript: transcript.slice(-100).map((segment) => ({
            id: segment.id,
            text: segment.text.slice(0, 1_200),
            startedAt: segment.startedAt,
            endedAt: segment.endedAt,
          })),
        };
      } catch {
        context.streamMedia = { transcript: [] };
      }
    }
    // Durable memory is retrieved only for an enabled, authorized channel. It is
    // a bounded text-only context block; owner IDs and database records are never
    // serialized into either model request. Transcript is a transient query signal.
    if (context.ai.enabled && this.options.decisionModel.isConfigured && this.options.generationGateway.isConfigured &&
        context.bot.authorizationStatus === 'active' &&
        context.session.chatStatus === 'connected' && !context.participation.globalStop &&
        context.event.currentMessage?.role !== 'bot') {
      const retrieval = await this.memoryRetrieval.retrieve(context.ownerId, context.channel.id, {
        recentMessages: context.recentChat
          .filter((message) => message.role !== 'bot')
          .map((message) => ({ userId: message.userId, login: message.login, text: message.text })),
        ...(context.streamMedia?.transcript.length ? { transcriptText: context.streamMedia.transcript.map((segment) => segment.text).join(' ').slice(-1_000) } : {}),
        streamTitle: context.streamMetadata.title ?? context.streamMetadata.channelTitle ?? '',
        streamCategory: context.streamMetadata.category ?? context.streamMetadata.channelCategory ?? '',
        activeTopics: [
          ...context.streamMetadata.tags.slice(0, 8),
          ...context.streamMetadata.channelTags.slice(0, 4),
        ],
        sessionKey: context.session.id,
        tokenBudget: 1_200,
      });
      context.memory = {
        schemaVersion: 1,
        contextBlock: retrieval.contextBlock,
        estimatedTokens: retrieval.estimatedTokens,
        counts: {
          memories: retrieval.memories.length,
          profiles: retrieval.profiles.length,
          jokes: retrieval.jokes.length,
          episodes: retrieval.episodes.length,
        },
      };
    }

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dispatchContext.claimToken) || !/^[1-9][0-9]*$/.test(dispatchContext.leaseEpoch)) {
      throw new Error('Invalid application delivery claim identity');
    }
    const attemptOwnerId = 'application-attempt:' + dispatchContext.claimToken + ':' + dispatchContext.leaseEpoch;
    await this.application.process(context, signal, attemptOwnerId);
  }
}
