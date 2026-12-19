import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { env } from '../config/env.js';
import { checkDatabase, closeDatabase, db, pool } from '../db/client.js';
import { connectRedis, closeRedis, redis } from '../redis/client.js';
import { logger } from '../observability/logger.js';
import { getReadiness } from '../health/probes.js';
import { decodeTokenEncryptionKey } from '../auth/tokenCrypto.js';
import { TwitchAccountRepository, TwitchAccountRepositoryError } from '../auth/twitchAccountRepository.js';
import { TwitchOAuthClient } from '../auth/twitchOAuthClient.js';
import {
  TwitchTokenLifecycleService,
  TwitchTokenLifecycleError,
  type TwitchTokenLockRedisClient,
} from '../auth/tokenLifecycleService.js';
import { TwitchHelixChatSender } from '../chat/helixChatSender.js';
import { TwitchChatSendQueue, TwitchChatSendQueueError } from '../chat/twitchChatSendQueue.js';
import { RedisTwitchChatSendRateLimiter } from '../chat/redisTwitchChatSendRateLimiter.js';
import {
  TWITCH_CHAT_EVENT_STREAM_KEY,
  TwitchChatEventStreamPublisher,
  TwitchEventSubApiClient,
  TwitchEventSubClient,
  TwitchChatEventPublishError,
  TwitchChatStreamConsumer,
  PostgresTwitchChatEventPipeline,
  RuntimeSessionRepository,
  RuntimeWorkloadLeaseRepository,
  type RuntimeWorkloadLease,
  type TwitchEventSubConnectionState,
  type RuntimeSessionIdentity,
  TwitchHelixStreamMetadataClient,
  PostgresChannelStreamMetadataRepository,
  ChannelStreamMetadataPoller,
  ChannelStreamMetadataEventReconciler,
} from '../chat/index.js';
import type { TwitchChatEventStreamRedisClient } from '../chat/eventsub/index.js';
import { handleRuntimeControlRequest } from '../chat/runtime/runtimeControlServer.js';
import { PostgresTwitchChatSendDispatcher } from '../chat/runtime/postgresTwitchChatSendDispatcher.js';
import type { TwitchChatSendInput } from '../chat/helixChatSender.js';
import { AIProviderGateway } from '../application/providerGateway.js';
import { OllamaDecisionModelGateway } from '../application/decisionModelGateway.js';
import { PostgresGenerationProviderRepository, type GenerationProviderName } from '../application/generationProviderRepository.js';
import { PostgresChannelDecisionCostBudgetRepository } from '../application/channelDecisionCostBudgetRepository.js';
import { decodeProviderSecretKeyring } from '../auth/providerSecretCrypto.js';
import { ChannelDecisionOutboxConsumer } from '../application/channelDecisionOutboxConsumer.js';
import { TranscriptOpportunityPublisher } from '../application/transcriptOpportunityPublisher.js';
import { DurableMemoryMaintenanceService } from '../application/durableMemoryMaintenanceService.js';
import { AIOperationWorker } from '../application/aiOperationWorker.js';
import { PostgresAIOperationRuntimeRepository } from '../application/aiOperationRuntimeRepository.js';
import { PostgresAIOperationCostBudgetRepository } from '../application/aiOperationCostBudgetRepository.js';
import { ManualForgeContextAssembler } from '../application/manualForgeContextAssembler.js';
import { createManualForgeExecutor } from '../application/manualForgeExecutor.js';
import { MediaWorkerClient } from '../media/mediaWorkerClient.js';
import { ChannelStreamMediaCoordinator } from '../media/channelStreamMediaCoordinator.js';

interface RuntimeTokenServices {
  lifecycle: TwitchTokenLifecycleService;
  accountRepository: TwitchAccountRepository;
  oauth: TwitchOAuthClient;
}

interface EventSubWorkloadLeaseState {
  lease: RuntimeWorkloadLease;
  draining: boolean;
}

interface MediaCaptureWorkloadLeaseState {
  lease: RuntimeWorkloadLease;
  draining: boolean;
}

interface ActiveRuntimeSession {
  identity: RuntimeSessionIdentity;
  repository: RuntimeSessionRepository;
  workloadLeaseRepository: RuntimeWorkloadLeaseRepository;
  eventSubWorkload: EventSubWorkloadLeaseState;
  mediaCaptureWorkload: MediaCaptureWorkloadLeaseState | null;
  eventSub: TwitchEventSubClient;
  consumer: TwitchChatStreamConsumer;
  sendQueue: TwitchChatSendQueue;
  sendDispatcher: PostgresTwitchChatSendDispatcher;
  sendDispatcherAbortController: AbortController;
  sendDispatcherTimer: NodeJS.Timeout;
  applicationOutboxConsumer: ChannelDecisionOutboxConsumer;
  applicationAbortController: AbortController;
  applicationTimer: NodeJS.Timeout;
  transcriptOpportunityPublisher: TranscriptOpportunityPublisher | null;
  transcriptOpportunityTimer: NodeJS.Timeout | null;
  manualForgeWorker: AIOperationWorker | null;
  manualForgeWorkerTimer: NodeJS.Timeout | null;
  memoryMaintenanceTimer: NodeJS.Timeout;
  memoryMaintenanceTask: Promise<void> | null;
  streamMetadataPoller: ChannelStreamMetadataPoller;
  streamMetadataEventReconciler: ChannelStreamMetadataEventReconciler;
  streamMediaCoordinator: ChannelStreamMediaCoordinator | null;
  heartbeatTimer: NodeJS.Timeout;
}

let shuttingDown = false;
let tokenServices: RuntimeTokenServices | null = null;
let activeSession: ActiveRuntimeSession | null = null;
let sessionStartTask: Promise<void> | null = null;
let sessionStopTask: Promise<void> | null = null;
let sessionPollTimer: NodeJS.Timeout | null = null;
let runtimeSessionStatus = env.TWITCH_EVENTSUB_ENABLED ? 'waiting_for_oauth' : 'disabled';

const workerId = randomUUID();
const SESSION_LEASE_TTL_MS = 30_000;
const SESSION_HEARTBEAT_MS = 10_000;
const SESSION_RETRY_MS = 15_000;
const STREAM_METADATA_POLL_MS = 60_000;
const MEMORY_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const memoryMaintenanceService = new DurableMemoryMaintenanceService({ pool, maxRowsPerDomain: 250 });

function runMemoryMaintenance(session: ActiveRuntimeSession): void {
  if (session.memoryMaintenanceTask) return;
  const task = memoryMaintenanceService.runForSession(session.identity).then((summary) => {
    const changed = summary.expiredMemories + summary.decayedMemories +
      summary.archivedSessionEpisodes + summary.deduplicatedMemories + summary.deduplicatedJokes;
    if (changed > 0) {
      logger.info({
        sessionId: session.identity.id,
        expiredMemories: summary.expiredMemories,
        decayedMemories: summary.decayedMemories,
        archivedWeakMemories: summary.archivedWeakMemories,
        decayedJokes: summary.decayedJokes,
        fadedJokes: summary.fadedJokes,
        retiredJokes: summary.retiredJokes,
        archivedSessionEpisodes: summary.archivedSessionEpisodes,
        deduplicatedMemories: summary.deduplicatedMemories,
        deduplicatedJokes: summary.deduplicatedJokes,
      }, 'Durable memory maintenance completed');
    }
  }).catch((error: unknown) => {
    logger.warn({
      sessionId: session.identity.id,
      errorCode: error instanceof Error && 'code' in error
        ? String((error as { code: unknown }).code)
        : 'memory_maintenance_failed',
    }, 'Durable memory maintenance failed; archived history remains intact and the next scheduled run will retry');
  }).finally(() => {
    if (session.memoryMaintenanceTask === task) session.memoryMaintenanceTask = null;
  });
  session.memoryMaintenanceTask = task;
}

function createTokenServices(): RuntimeTokenServices | null {
  if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET || !env.TOKEN_ENCRYPTION_KEY) {
    logger.warn(
      {},
      'Twitch token lifecycle отключён: для Runtime не настроены Twitch OAuth credentials или TOKEN_ENCRYPTION_KEY',
    );
    return null;
  }

  const oauth = new TwitchOAuthClient({
    clientId: env.TWITCH_CLIENT_ID,
    clientSecret: env.TWITCH_CLIENT_SECRET,
    redirectUri: env.TWITCH_REDIRECT_URI,
  });
  const accountRepository = new TwitchAccountRepository(db, {
    encryptionKey: decodeTokenEncryptionKey(env.TOKEN_ENCRYPTION_KEY),
    keyVersion: env.TOKEN_ENCRYPTION_KEY_VERSION,
  });
  const lockRedis: TwitchTokenLockRedisClient = {
    set: async (key, value, expiryMode, ttlMs, condition) => {
      const result = await redis.set(key, value, expiryMode, ttlMs, condition);
      return result === 'OK' ? 'OK' : null;
    },
    eval: async (script, numberOfKeys, key, expectedValue) => {
      const result = await redis.eval(script, numberOfKeys, key, expectedValue);
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };

  const lifecycle = new TwitchTokenLifecycleService(accountRepository, oauth, lockRedis, {}, {
    info: (fields, message) => logger.info({ ...fields }, message),
    warn: (fields, message) => logger.warn({ ...fields }, message),
    error: (fields, message) => logger.error({ ...fields }, message),
  });

  return { lifecycle, accountRepository, oauth };
}

function createChatSendQueue(services: RuntimeTokenServices): TwitchChatSendQueue {
  const sender = new TwitchHelixChatSender({
    clientId: env.TWITCH_CLIENT_ID,
    broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
    senderUserId: env.TWITCH_BOT_USER_ID,
  }, services.lifecycle);

  const rateLimiter = new RedisTwitchChatSendRateLimiter({
    eval: async (
      script: string,
      numberOfKeys: number,
      key: string,
      minIntervalMs: number,
      maxMessagesInWindow: number,
      windowMs: number,
      reservationId: string,
      ttlMs: number,
    ) => {
      const result = await redis.eval(
        script, numberOfKeys, key, minIntervalMs, maxMessagesInWindow,
        windowMs, reservationId, ttlMs,
      );
      if (typeof result !== 'number' && typeof result !== 'string') {
        throw new Error('Redis returned an invalid send-rate reservation result');
      }
      return result;
    },
  }, {
    key: 'madchatter:twitch:chat:send-rate:v1:' + env.TWITCH_BOT_USER_ID,
    minIntervalMs: 1_000,
    maxMessagesInWindow: 20,
    windowMs: 30_000,
    requestTimeoutMs: 3_000,
  });

  return new TwitchChatSendQueue(
    (input, signal) => sender.sendMessage(input, signal),
    {
      maxPending: 500,
      minIntervalMs: 1_000,
      maxMessagesInWindow: 20,
      windowMs: 30_000,
    },
    undefined,
    rateLimiter,
  );
}

const providerSecretKeyring = decodeProviderSecretKeyring(
  env.AI_PROVIDER_ENCRYPTION_KEY,
  env.AI_PROVIDER_ENCRYPTION_KEY_VERSION,
  env.AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS,
);
const generationProviderRepository = providerSecretKeyring.keys.has(providerSecretKeyring.activeVersion)
  ? new PostgresGenerationProviderRepository(pool, providerSecretKeyring, env.AI_PROVIDER_ALLOWED_HOST_LIST)
  : null;

function createDecisionModelGateway(): OllamaDecisionModelGateway {
  return new OllamaDecisionModelGateway({
    enabled: env.DECISION_RUNTIME_ENABLED,
    baseUrl: env.DECISION_RUNTIME_URL,
    model: env.DECISION_MODEL,
    timeoutMs: env.DECISION_RUNTIME_TIMEOUT_MS,
  });
}

async function createApplicationGateway(twitchAccountId: string): Promise<{
  gateway: AIProviderGateway;
  visionEnabled: boolean;
  pricing: { provider: GenerationProviderName; model: string } | null;
}> {
  if (!env.AI_APPLICATION_ENABLED || !generationProviderRepository) {
    return { gateway: new AIProviderGateway({ provider: 'disabled', model: '' }), visionEnabled: false, pricing: null };
  }
  const configured = await generationProviderRepository.loadForTwitchAccount(twitchAccountId);
  if (!configured) {
    return { gateway: new AIProviderGateway({ provider: 'disabled', model: '' }), visionEnabled: false, pricing: null };
  }
  const providerName = configured.configuration.provider;
  const pricing = ['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(providerName)
    ? { provider: providerName as GenerationProviderName, model: configured.configuration.model }
    : null;
  return {
    gateway: new AIProviderGateway(configured.configuration),
    visionEnabled: env.AI_VISION_ENABLED && configured.visionEnabled,
    pricing,
  };
}

function createStreamPublisher(): TwitchChatEventStreamPublisher {
  const streamRedis: TwitchChatEventStreamRedisClient = {
    eval: async (
      script,
      numberOfKeys,
      streamKey,
      dedupeKey,
      payloadJson,
      eventSubMessageId,
      chatMessageId,
      sessionId,
      generation,
      leaseOwner,
      workloadGrantId,
      workloadOwnerId,
      fencingToken,
      receivedAt,
      dedupeTtlSeconds,
    ) => {
      const result = await redis.eval(
        script,
        numberOfKeys,
        streamKey,
        dedupeKey,
        payloadJson,
        eventSubMessageId,
        chatMessageId,
        sessionId,
        generation,
        leaseOwner,
        workloadGrantId,
        workloadOwnerId,
        fencingToken,
        receivedAt,
        dedupeTtlSeconds,
      );
      return typeof result === 'number' || typeof result === 'string' ? result : 0;
    },
  };
  return new TwitchChatEventStreamPublisher(streamRedis);
}

function createStreamConsumer(
  pipeline: PostgresTwitchChatEventPipeline,
  consumerName: string,
): TwitchChatStreamConsumer {
  return new TwitchChatStreamConsumer({
    call: async (command, ...args) => redis.call(command, ...args.map(String)),
  }, pipeline, {
    streamKey: TWITCH_CHAT_EVENT_STREAM_KEY,
    groupName: 'madchatter:twitch:chat:runtime-v1',
    consumerName,
    deadLetterStreamKey: TWITCH_CHAT_EVENT_STREAM_KEY + ':dead-letter',
    batchSize: 10,
    blockMs: 1_000,
    claimMinIdleMs: 30_000,
    retryDelayMs: 1_000,
  }, {
    info: (fields, message) => logger.info({ ...fields }, message),
    warn: (fields, message) => logger.warn({ ...fields }, message),
    error: (fields, message) => logger.error({ ...fields }, message),
  });
}

function mapChatState(state: TwitchEventSubConnectionState): string {
  switch (state) {
    case 'connected': return 'connected';
    case 'connecting':
    case 'subscribing': return 'connecting';
    case 'reconnecting': return 'reconnecting';
    case 'revoked': return 'reauth_required';
    case 'error': return 'error';
    case 'stopped':
    case 'idle': return 'disconnected';
  }
}

async function stopActiveSession(reason: string, releaseLease: boolean): Promise<void> {
  if (sessionStopTask) return sessionStopTask;
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  runtimeSessionStatus = 'stopping';
  const leaseWasLost = reason.includes('lease_lost') || reason.includes('heartbeat_unavailable');
  if (leaseWasLost) clearInterval(session.heartbeatTimer);

  const task = (async () => {
    logger.info(
      { sessionId: session.identity.id, generation: session.identity.generation, reason },
      'Остановка Twitch Runtime Chat Session',
    );
    clearInterval(session.sendDispatcherTimer);
    clearInterval(session.applicationTimer);
    if (session.transcriptOpportunityTimer) clearInterval(session.transcriptOpportunityTimer);
    if (session.manualForgeWorkerTimer) clearInterval(session.manualForgeWorkerTimer);
    clearInterval(session.memoryMaintenanceTimer);
    session.applicationAbortController.abort();
    await session.transcriptOpportunityPublisher?.waitForIdle();
    await session.manualForgeWorker?.shutdown().catch((error: unknown) => {
      logger.warn({ sessionId: session.identity.id, errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'manual_forge_worker_shutdown_failed' },
        'Не удалось штатно завершить Manual Forge worker до освобождения Runtime lease');
    });
    session.sendDispatcherAbortController.abort();

    // Stop outbound work first. This prevents a stale Runtime owner from
    // continuing to send while slower media/EventSub/application shutdown runs.
    await session.sendQueue.close().catch(() => undefined);
    await session.sendDispatcher.waitForIdle();

    // Detach the WebSocket synchronously, then establish the PostgreSQL
    // receive cutoff before draining callbacks already queued by EventSub.
    const eventSubStop = session.eventSub.stop().catch(() => undefined);
    session.eventSubWorkload.draining = true;
    const drainStarted = await session.workloadLeaseRepository
      .beginDrain(session.eventSubWorkload.lease)
      .catch(() => false);
    if (!drainStarted) {
      logger.warn(
        { sessionId: session.identity.id, fencingToken: session.eventSubWorkload.lease.fencingToken },
        'EventSub workload drain could not be confirmed; PostgreSQL parent/child cutoffs remain authoritative',
      );
    }
    await Promise.all([
      eventSubStop,
      session.consumer.stop().catch(() => undefined),
      session.streamMetadataPoller.stop().catch(() => undefined),
    ]);
    await session.workloadLeaseRepository.release(session.eventSubWorkload.lease).catch((error: unknown) => {
      logger.warn(
        { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'eventsub_workload_release_failed' },
        'Не удалось освободить EventSub workload lease после drain',
      );
    });
    if (session.mediaCaptureWorkload) {
      const mediaWorkload = session.mediaCaptureWorkload;
      mediaWorkload.draining = true;
      const mediaDrainStarted = await session.workloadLeaseRepository
        .beginDrain(mediaWorkload.lease)
        .catch(() => false);
      if (!mediaDrainStarted) {
        logger.warn(
          { sessionId: session.identity.id, fencingToken: mediaWorkload.lease.fencingToken },
          'Media capture workload drain could not be confirmed; exact grant identity still scopes Worker stop',
        );
      }
      await session.streamMediaCoordinator?.stop(reason).catch(() => undefined);
      await session.workloadLeaseRepository.release(mediaWorkload.lease).catch((error: unknown) => {
        logger.warn(
          { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'media_workload_release_failed' },
          'Не удалось освободить Media capture workload lease после drain',
        );
      });
    } else {
      await session.streamMediaCoordinator?.stop(reason).catch(() => undefined);
    }
    await session.applicationOutboxConsumer.waitForIdle();
    await session.memoryMaintenanceTask?.catch(() => undefined);
    clearInterval(session.heartbeatTimer);
    if (releaseLease) {
      await session.repository.release(session.identity, reason).catch((error: unknown) => {
        logger.error(
          { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'release_failed' },
          'Не удалось освободить Runtime session lease',
        );
      });
    }
  })();
  sessionStopTask = task;
  try {
    await task;
  } finally {
    if (sessionStopTask === task) sessionStopTask = null;
    if (!shuttingDown) {
      runtimeSessionStatus = env.TWITCH_EVENTSUB_ENABLED ? 'waiting_for_oauth' : 'disabled';
    }
  }
}

async function startRuntimeSession(): Promise<void> {
  if (activeSession || sessionStopTask || !env.TWITCH_EVENTSUB_ENABLED || !tokenServices || shuttingDown) return;
  if (sessionStartTask) return sessionStartTask;

  const task = (async () => {
    runtimeSessionStatus = 'starting';
    let claimedIdentity: RuntimeSessionIdentity | null = null;
    let claimedRepository: RuntimeSessionRepository | null = null;
    let claimedWorkloadLease: RuntimeWorkloadLease | null = null;
    let claimedMediaWorkloadLease: RuntimeWorkloadLease | null = null;
    let claimedWorkloadLeaseRepository: RuntimeWorkloadLeaseRepository | null = null;
    try {
      const accessToken = await tokenServices!.lifecycle.getAccessToken(env.TWITCH_BOT_USER_ID);
      const broadcaster = await tokenServices!.oauth.getUserById(
        accessToken,
        env.TWITCH_BROADCASTER_USER_ID,
      );
      const accountResult = await pool.query<{ id: string }>(
        `SELECT id FROM twitch_accounts
          WHERE twitch_user_id = $1 AND revoked_at IS NULL AND auth_status = 'active'
          LIMIT 1`,
        [env.TWITCH_BOT_USER_ID],
      );
      const twitchAccountId = accountResult.rows[0]?.id;
      if (!twitchAccountId) {
        runtimeSessionStatus = 'waiting_for_oauth';
        return;
      }

      const repository = new RuntimeSessionRepository(pool);
      claimedRepository = repository;
      const identity = await repository.claim({
        botUserId: env.TWITCH_BOT_USER_ID,
        broadcasterUserId: broadcaster.id,
        twitchAccountId,
        workerId,
        channelLogin: broadcaster.login,
        channelDisplayName: broadcaster.displayName,
        leaseTtlMs: SESSION_LEASE_TTL_MS,
      });
      if (!identity) {
        runtimeSessionStatus = 'lease_conflict';
        logger.warn(
          { broadcasterUserId: broadcaster.id },
          'У канала уже есть активный Runtime session lease; второй EventSub listener не запускается',
        );
        return;
      }

      claimedIdentity = identity;
      const workloadLeaseRepository = new RuntimeWorkloadLeaseRepository(pool);
      const eventSubWorkloadLease = await workloadLeaseRepository.claim({
        session: identity,
        workloadType: 'eventsub_ingress',
        ownerId: 'eventsub-' + workerId,
        leaseTtlMs: SESSION_LEASE_TTL_MS,
      });
      if (!eventSubWorkloadLease) {
        await repository.release(identity, 'eventsub_workload_lease_conflict').catch(() => undefined);
        claimedIdentity = null;
        runtimeSessionStatus = 'lease_conflict';
        logger.warn(
          { sessionId: identity.id, generation: identity.generation },
          'EventSub WebSocket не запущен: child workload lease уже принадлежит другому владельцу',
        );
        return;
      }
      claimedWorkloadLease = eventSubWorkloadLease;
      claimedWorkloadLeaseRepository = workloadLeaseRepository;
      const eventSubWorkload: EventSubWorkloadLeaseState = {
        lease: eventSubWorkloadLease,
        draining: false,
      };
      let mediaCaptureWorkload: MediaCaptureWorkloadLeaseState | null = null;
      if (env.TWITCH_MEDIA_ENABLED) {
        try {
          const mediaLease = await workloadLeaseRepository.claim({
            session: identity,
            workloadType: 'media_capture',
            ownerId: 'media-' + workerId,
            leaseTtlMs: SESSION_LEASE_TTL_MS,
          });
          if (mediaLease) {
            claimedMediaWorkloadLease = mediaLease;
            mediaCaptureWorkload = { lease: mediaLease, draining: false };
          } else {
            logger.warn(
              { sessionId: identity.id, generation: identity.generation },
              'Media capture не запущен: PostgreSQL child workload lease недоступен; EventSub и чат продолжат работу',
            );
          }
        } catch (error) {
          logger.warn(
            { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'media_workload_claim_failed' },
            'Media capture workload lease не получен; EventSub и чат продолжат работу без media context',
          );
        }
      }

      const pipeline = new PostgresTwitchChatEventPipeline(pool);
      const consumer = createStreamConsumer(pipeline, 'runtime-' + workerId);
      const sendQueue = createChatSendQueue(tokenServices!);
      const sendDispatcher = new PostgresTwitchChatSendDispatcher(
        pool, 'runtime-sender-' + workerId, 30_000,
        env.AI_APPLICATION_ENABLED && env.AI_APPLICATION_MODE === 'active',
      );
      const applicationAbortController = new AbortController();
      const sendDispatcherAbortController = new AbortController();
      const streamMetadataRepository = new PostgresChannelStreamMetadataRepository(pool);
      const streamMetadataClient = new TwitchHelixStreamMetadataClient({
        clientId: env.TWITCH_CLIENT_ID,
      }, tokenServices!.lifecycle);
      const streamMediaCoordinator = mediaCaptureWorkload
        ? new ChannelStreamMediaCoordinator({
            enabled: true,
            session: identity,
            workloadLease: mediaCaptureWorkload.lease,
            workloadLeaseRepository,
            broadcasterLogin: broadcaster.login,
            worker: new MediaWorkerClient({
              baseUrl: env.MEDIA_WORKER_URL,
              controlToken: env.MEDIA_WORKER_CONTROL_TOKEN,
              requestTimeoutMs: 5_000,
              frameTimeoutMs: 7_000,
            }),
            onError: (errorCode) => logger.warn(
              { generation: identity.generation, errorCode },
              'Server media worker находится в degraded состоянии; EventSub и чат продолжают работу',
            ),
          })
        : null;
      const applicationDecisionModel = createDecisionModelGateway();
      let applicationGeneration: {
        gateway: AIProviderGateway;
        visionEnabled: boolean;
        pricing: { provider: GenerationProviderName; model: string } | null;
      };
      try {
        applicationGeneration = await createApplicationGateway(identity.twitchAccountId);
      } catch (error) {
        const errorCode = error instanceof Error && 'code' in error
          ? String((error as { code: unknown }).code).replace(/[^a-z0-9_]/gi, '').slice(0, 80)
          : 'generation_provider_configuration_unavailable';
        logger.warn({ generation: identity.generation, errorCode }, 'Платный generation provider недоступен; автономные ответы заблокированы');
        applicationGeneration = {
          gateway: new AIProviderGateway({ provider: 'disabled', model: '' }),
          visionEnabled: false,
          pricing: null,
        };
      }
      const applicationOutboxConsumer = new ChannelDecisionOutboxConsumer({
        pool,
        session: identity,
        workerId: 'application-' + workerId,
        decisionModel: applicationDecisionModel,
        generationGateway: applicationGeneration.gateway,
        maxEventAgeMs: 120_000,
        batchSize: 1,
        leaseMs: 240_000,
        deliveryMode: env.AI_APPLICATION_MODE,
        ...(streamMediaCoordinator ? { streamMediaProvider: streamMediaCoordinator } : {}),
        visionEnabled: applicationGeneration.visionEnabled,
        allowTextOnlyDegradedMode: env.AI_ALLOW_TEXT_ONLY_DEGRADED_MODE,
        requireCostReservation: env.AI_APPLICATION_ENABLED && applicationGeneration.pricing !== null,
        costBudgetRepository: new PostgresChannelDecisionCostBudgetRepository(pool),
        ...(applicationGeneration.pricing ? { generationPricing: applicationGeneration.pricing } : {}),
      });
      const transcriptOpportunityPublisher = streamMediaCoordinator
        ? new TranscriptOpportunityPublisher(pool, identity)
        : null;
      const streamMetadataPoller = new ChannelStreamMetadataPoller({
        intervalMs: STREAM_METADATA_POLL_MS,
        fetchSnapshot: (signal) => streamMetadataClient.getSnapshot({
          botUserId: env.TWITCH_BOT_USER_ID,
          broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
        }, signal),
        saveSnapshot: (snapshot) => streamMetadataRepository.saveSnapshot(identity, snapshot),
        onSnapshot: (snapshot) => streamMediaCoordinator?.applySnapshot(snapshot),
        onError: (errorCode) => {
          streamMediaCoordinator?.invalidate('metadata_poll_failed');
          logger.warn({ generation: identity.generation, errorCode },
            'Не удалось обновить stream metadata; media ingress будет остановлен до следующего актуального snapshot, следующая попытка останется запланированной');
        },
      });
      const streamMetadataEventReconciler = new ChannelStreamMetadataEventReconciler(
        identity,
        env.TWITCH_BOT_USER_ID,
        streamMetadataClient,
        streamMetadataRepository,
        (errorCode, eventType) => logger.warn(
          { generation: identity.generation, eventType, errorCode },
          'Не удалось согласовать EventSub stream metadata через Helix; периодическая сверка остаётся резервным механизмом',
        ),
        (snapshot) => streamMediaCoordinator?.applySnapshot(snapshot),
      );
      const publisher = createStreamPublisher();

      const api = new TwitchEventSubApiClient({
        clientId: env.TWITCH_CLIENT_ID,
      }, tokenServices!.lifecycle);

      const eventSub = new TwitchEventSubClient({
        botUserId: env.TWITCH_BOT_USER_ID,
        broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
      }, {
        createChatMessageSubscription: async (sessionId) => {
          await api.createChatMessageSubscription({
            sessionId,
            broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
            botUserId: env.TWITCH_BOT_USER_ID,
          });
        },
        createStreamMetadataSubscriptions: async (sessionId) => {
          await api.createStreamMetadataSubscriptions({
            sessionId,
            broadcasterUserId: env.TWITCH_BROADCASTER_USER_ID,
            botUserId: env.TWITCH_BOT_USER_ID,
          });
        },
        onFreshSessionReady: () => {
          // A fresh WebSocket session does not replay notifications that were
          // missed while disconnected. Queue an immediate Helix poll after any
          // pre-existing request; graceful handoffs intentionally skip this hook.
          void streamMetadataPoller.refreshNow().catch((error: unknown) => {
            const errorCode = error instanceof Error && 'code' in error
              ? String((error as { code: unknown }).code).slice(0, 80)
              : 'metadata_reconnect_reconcile_failed';
            logger.warn({ generation: identity.generation, errorCode },
              'Не удалось выполнить Helix reconciliation после восстановления EventSub; периодический poller продолжит работу');
          });
        },
        onStreamMetadataEvent: async (event, signal) => {
          await streamMetadataEventReconciler.handle(event, signal, eventSubWorkload.lease);
        },
        onChatMessage: async (message, signal) => {
          const context = {
            sessionId: identity.id,
            generation: identity.generation,
            leaseOwner: identity.leaseOwner,
            receivedAt: message.receivedAt,
            workloadLease: {
              grantId: eventSubWorkload.lease.id,
              ownerId: eventSubWorkload.lease.ownerId,
              fencingToken: eventSubWorkload.lease.fencingToken,
            },
          };
          let attempt = 0;
          let lastStorageError: unknown = null;

          while (!signal.aborted) {
            let durableInPostgres = false;
            try {
              const accepted = await pipeline.accept(message, context);
              if (accepted === 'stale_generation') {
                logger.warn(
                  { messageId: message.messageId, generation: identity.generation },
                  'Stale EventSub generation was fenced before dispatch',
                );
                return;
              }
              durableInPostgres = true;
            } catch (error) {
              lastStorageError = error;
            }

            try {
              const result = await publisher.publish(message, context);
              if (!result.published) {
                logger.debug(
                  { messageId: message.messageId },
                  'Повторное Twitch EventSub сообщение отброшено по Redis dedupe',
                );
              }
              return;
            } catch (error) {
              lastStorageError = error;
              if (durableInPostgres) {
                logger.warn(
                  { messageId: message.messageId },
                  'Сообщение уже надёжно сохранено в PostgreSQL outbox; Redis Stream wake-up будет пропущен',
                );
                return;
              }
            }

            // Do not return from the EventSub callback until at least one
            // durable store accepts this message. Backoff is capped, but the
            // retries continue until storage recovers or Runtime is stopping.
            const delayMs = Math.min(250 * (2 ** Math.min(attempt, 7)), 30_000);
            attempt += 1;
            await new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve();
              };
              const onAbort = () => finish();
              const timer = setTimeout(finish, delayMs);
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            });
          }

          const abortError = new Error('Runtime session stopped before the Twitch chat event was persisted');
          abortError.name = 'AbortError';
          if (lastStorageError instanceof Error) {
            logger.error(
              { messageId: message.messageId, errorCode: lastStorageError instanceof Error && 'code' in lastStorageError
                ? String((lastStorageError as { code: unknown }).code)
                : 'storage_unavailable' },
              'Runtime stopped while both durable chat stores were unavailable',
            );
          }
          throw abortError;
        },
        onRevocation: async (revocation) => {
          if (revocation.status === 'authorization_revoked') {
            try {
              await tokenServices!.accountRepository.markReauthRequired(env.TWITCH_BOT_USER_ID);
            } catch (error) {
              if (
                error instanceof TwitchAccountRepositoryError &&
                error.code === 'account_not_found'
              ) {
                logger.info(
                  { status: revocation.status },
                  'EventSub revoked after the bot account was already disconnected locally',
                );
                return;
              }
              throw error;
            }
          }
        },
        onStateChange: (state) => {
          const current = activeSession;
          if (!current || current.identity.id !== identity.id) return;
          const chatStatus = mapChatState(state);
          const runtimeStatus = state === 'error' || state === 'revoked' ? 'error' : 'running';
          runtimeSessionStatus =
            state === 'connected' ? 'running'
              : state === 'reconnecting' ? 'reconnecting'
                : state === 'revoked' ? 'reauth_required'
                  : state === 'error' ? 'error'
                    : 'starting';
          void repository.setStatus(
            identity,
            runtimeStatus,
            chatStatus,
            state === 'error' ? 'eventsub_error' : state === 'revoked' ? 'authorization_revoked' : null,
          ).catch(() => {
            logger.warn({ generation: identity.generation }, 'Не удалось обновить Runtime session status');
          });
        },
      }, undefined, {
        info: (fields, message) => logger.info({ ...fields }, message),
        warn: (fields, message) => logger.warn({ ...fields }, message),
        error: (fields, message) => logger.error({ ...fields }, message),
      });

      const heartbeatTimer = setInterval(() => {
        void repository.heartbeat(identity, SESSION_LEASE_TTL_MS).then(async (alive) => {
          if (alive) {
            identity.leaseUntil = new Date(Date.now() + SESSION_LEASE_TTL_MS);
            // Keep the child alive while outbound shutdown drains, even though
            // stopActiveSession has detached activeSession from readiness.
            if (!eventSubWorkload.draining &&
                (activeSession?.identity.id === identity.id || sessionStopTask !== null)) {
              const renewed = await workloadLeaseRepository.renew(
                eventSubWorkload.lease,
                SESSION_LEASE_TTL_MS,
              );
              if (!renewed) {
                logger.error(
                  { sessionId: identity.id, fencingToken: eventSubWorkload.lease.fencingToken },
                  'EventSub workload lease lost; stopping the local WebSocket owner',
                );
                void stopActiveSession('eventsub_workload_lease_lost', true);
                return;
              }
              eventSubWorkload.lease = renewed;
              const current = activeSession;
              if (current?.identity.id === identity.id) current.eventSubWorkload.lease = renewed;
            }
            if (mediaCaptureWorkload && !mediaCaptureWorkload.draining &&
                (activeSession?.identity.id === identity.id || sessionStopTask !== null)) {
              try {
                const mediaRenewed = await workloadLeaseRepository.renew(
                  mediaCaptureWorkload.lease,
                  SESSION_LEASE_TTL_MS,
                );
                if (!mediaRenewed) {
                  mediaCaptureWorkload.draining = true;
                  activeSession?.streamMediaCoordinator?.invalidate('media_workload_lease_lost');
                } else {
                  mediaCaptureWorkload.lease = mediaRenewed;
                }
              } catch (error) {
                // Media authority loss is isolated from a healthy chat Runtime.
                activeSession?.streamMediaCoordinator?.invalidate('media_workload_lease_unavailable');
                logger.warn(
                  { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'media_workload_renew_failed' },
                  'Не удалось продлить media_capture lease; media ingress будет остановлен до восстановления authority',
                );
              }
            }
            const current = activeSession;
            if (current?.identity.id === identity.id) {
              void current.streamMediaCoordinator?.heartbeat().catch(() => undefined);
            }
          }
          if (!alive) {
            logger.error(
              { sessionId: identity.id, generation: identity.generation },
              'Runtime session lease lost or Twitch account is no longer active; fencing local chat workloads',
            );
            void stopActiveSession('lease_lost_or_account_inactive', true);
          }
        }).catch((error: unknown) => {
          logger.error(
            { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'heartbeat_failed' },
            'Не удалось подтвердить Runtime session lease; локальные chat workloads будут остановлены',
          );
          void stopActiveSession('lease_heartbeat_unavailable', true);
        });
      }, SESSION_HEARTBEAT_MS);
      heartbeatTimer.unref();

      const applicationTimer = setInterval(() => {
        const current = activeSession;
        if (!current || current.identity.id !== identity.id) return;
        void current.applicationOutboxConsumer.dispatchOnce(current.applicationAbortController.signal).then((result) => {
          if (result.claimed > 0) {
            logger.debug({
              sessionId: identity.id,
              generation: identity.generation,
              claimed: result.claimed,
              delivered: result.delivered,
              retried: result.retried,
              deadLettered: result.deadLettered,
              leaseLost: result.leaseLost,
            }, 'Application outbox batch processed');
          }
        }).catch((error: unknown) => {
          logger.warn({
            sessionId: identity.id,
            errorCode: error instanceof Error && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'application_dispatch_failed',
          }, 'Не удалось обработать application outbox batch');
        });
      }, 1_000);
      applicationTimer.unref();

      const transcriptOpportunityTimer = transcriptOpportunityPublisher && streamMediaCoordinator
        ? setInterval(() => {
            const current = activeSession;
            if (!current || current.identity.id !== identity.id) return;
            const mediaState = current.streamMediaCoordinator?.getSnapshot();
            if (mediaState?.state !== 'active' || !mediaState.streamId) return;
            void current.transcriptOpportunityPublisher?.pollOnce(
              mediaState.streamId,
              (streamId) => current.streamMediaCoordinator!.getTranscript(streamId),
            ).then((result) => {
              if (result && (result.published > 0 || result.scopeMatched === false)) {
                logger.debug({
                  sessionId: identity.id,
                  generation: identity.generation,
                  observed: result.observed,
                  published: result.published,
                  duplicates: result.duplicates,
                  stale: result.stale,
                  invalid: result.invalid,
                  scopeMatched: result.scopeMatched,
                }, 'Finalized stream transcript opportunities reconciled to the server decision outbox');
              }
            }).catch((error: unknown) => {
              logger.warn({
                sessionId: identity.id,
                generation: identity.generation,
                errorCode: error instanceof Error && 'code' in error
                  ? String((error as { code: unknown }).code)
                  : 'transcript_opportunity_publish_failed',
              }, 'Не удалось опубликовать finalized transcript opportunity; следующий media poll повторит попытку');
            });
          }, 5_000)
        : null;
      transcriptOpportunityTimer?.unref();

      let manualForgeWorker: AIOperationWorker | null = null;
      let manualForgeWorkerTimer: NodeJS.Timeout | null = null;
      if (env.AI_MANUAL_FORGE_WORKER_ENABLED && generationProviderRepository) {
        manualForgeWorker = new AIOperationWorker({
          repository: new PostgresAIOperationRuntimeRepository(pool),
          executor: createManualForgeExecutor({
            contextAssembler: new ManualForgeContextAssembler(pool),
            generationProviderRepository,
            costBudgetRepository: new PostgresAIOperationCostBudgetRepository(pool),
            mediaProvider: streamMediaCoordinator,
            visionEnabled: env.AI_VISION_ENABLED,
          }),
          workerId: 'manual-forge-' + workerId,
          leaseMs: 30_000,
        });
        manualForgeWorkerTimer = setInterval(() => {
          const current = activeSession;
          if (!current || current.identity.id !== identity.id) return;
          void current.manualForgeWorker?.runOnce({
            id: current.identity.id,
            channelId: current.identity.channelId,
            generation: current.identity.generation,
            leaseOwner: current.identity.leaseOwner,
          }).catch((error: unknown) => {
            logger.warn({
              sessionId: identity.id,
              errorCode: error instanceof Error && 'code' in error
                ? String((error as { code: unknown }).code)
                : 'manual_forge_worker_failed',
            }, 'Не удалось обработать ручную Forge-операцию; платная попытка без provider marker не выполнялась');
          });
        }, 1_000);
        manualForgeWorkerTimer.unref();
      } else if (env.AI_MANUAL_FORGE_WORKER_ENABLED) {
        logger.warn({}, 'Manual Forge worker выключен: owner-scoped encrypted generation provider repository недоступен');
      }

      const memoryMaintenanceTimer = setInterval(() => {
        const current = activeSession;
        if (current?.identity.id === identity.id) runMemoryMaintenance(current);
      }, MEMORY_MAINTENANCE_INTERVAL_MS);
      memoryMaintenanceTimer.unref();

      const sendDispatcherTimer = setInterval(() => {
        const current = activeSession;
        if (!current || current.identity.id !== identity.id) return;
        void current.sendDispatcher.dispatchOne(
          identity, sendQueue, sendDispatcherAbortController.signal,
        ).catch((error: unknown) => {
          logger.warn(
            { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'response_dispatch_failed' },
            'Не удалось обработать durable Twitch send lane; запись останется доступной для безопасного восстановления',
          );
        });
      }, 1_000);
      sendDispatcherTimer.unref();

      activeSession = {
        identity,
        repository,
        workloadLeaseRepository,
        eventSubWorkload,
        mediaCaptureWorkload,
        eventSub,
        consumer,
        sendQueue,
        sendDispatcher,
        sendDispatcherAbortController,
        sendDispatcherTimer,
        applicationOutboxConsumer,
        applicationAbortController,
        applicationTimer,
        transcriptOpportunityPublisher,
        transcriptOpportunityTimer,
        manualForgeWorker,
        manualForgeWorkerTimer,
        memoryMaintenanceTimer,
        memoryMaintenanceTask: null,
        streamMetadataPoller,
        streamMetadataEventReconciler,
        streamMediaCoordinator,
        heartbeatTimer,
      };
      runtimeSessionStatus = 'starting';
      runMemoryMaintenance(activeSession);
      streamMetadataPoller.start();

      try {
        await consumer.start();
        await eventSub.start();
      } catch (error) {
        logger.warn(
          { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'eventsub_start_failed' },
          'Twitch EventSub не установил начальное соединение; Runtime продолжит reconnect по backoff',
        );
      }

      await repository.setStatus(
        identity,
        'running',
        mapChatState(eventSub.getState()),
        eventSub.getState() === 'error' ? 'eventsub_error' : null,
      );
      runtimeSessionStatus =
        eventSub.getState() === 'connected' ? 'running'
          : eventSub.getState() === 'revoked' ? 'reauth_required'
            : eventSub.getState() === 'error' ? 'error'
              : 'reconnecting';

      logger.info(
        {
          sessionId: identity.id,
          generation: identity.generation,
          broadcasterUserId: broadcaster.id,
          consumerGroup: 'madchatter:twitch:chat:runtime-v1',
        },
        'Twitch Runtime Chat Session запущена',
      );
    } catch (error) {
      if (claimedIdentity && activeSession?.identity.id === claimedIdentity.id) {
        await stopActiveSession('runtime_session_start_failed', true);
      } else {
        if (claimedMediaWorkloadLease && claimedWorkloadLeaseRepository) {
          await claimedWorkloadLeaseRepository.beginDrain(claimedMediaWorkloadLease).catch(() => false);
          await claimedWorkloadLeaseRepository.release(claimedMediaWorkloadLease).catch(() => undefined);
          claimedMediaWorkloadLease = null;
        }
        if (claimedWorkloadLease && claimedWorkloadLeaseRepository) {
          await claimedWorkloadLeaseRepository.beginDrain(claimedWorkloadLease).catch(() => false);
          await claimedWorkloadLeaseRepository.release(claimedWorkloadLease).catch(() => undefined);
          claimedWorkloadLease = null;
        }
        if (claimedIdentity && claimedRepository) {
          await claimedRepository.release(claimedIdentity, 'runtime_session_start_failed').catch(() => undefined);
        }
      }
      runtimeSessionStatus =
        error instanceof TwitchTokenLifecycleError && error.code === 'reauth_required'
          ? 'waiting_for_oauth'
          : 'error';
      logger.error(
        { errorCode: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'runtime_session_start_failed' },
        'Не удалось запустить Twitch Runtime Chat Session',
      );
    }
  })();

  sessionStartTask = task;
  try {
    await task;
  } finally {
    if (sessionStartTask === task) sessionStartTask = null;
  }
}

const healthServer = createServer(async (req, res) => {
  const controlHandled = await handleRuntimeControlRequest(req, res, {
    controlToken: env.RUNTIME_CONTROL_TOKEN,
    mediaWorkerControlToken: env.MEDIA_WORKER_CONTROL_TOKEN,
    enqueueManualSend: (
      input: TwitchChatSendInput,
      requestId: string,
      signal: AbortSignal,
    ) => {
      const current = activeSession;
      if (!current) throw new TwitchChatSendQueueError('closed');
      return current.sendDispatcher.enqueueManual(
        current.identity,
        { ...input, requestId },
        current.sendQueue,
        signal,
      );
    },
    validateMediaWorkloadLease: (identity, operation) =>
      new RuntimeWorkloadLeaseRepository(pool).validateWorkerOperation(identity, operation),
  });
  if (controlHandled) return;

  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'alive', service: 'runtime' }));
    return;
  }
  if (req.url === '/health/ready') {
    const health = await getReadiness();
    const session = activeSession;
    res.writeHead(health.ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      status: health.ready ? 'ready' : 'not_ready',
      service: 'runtime',
      phase: 'chat-session',
      session: session ? {
        status: runtimeSessionStatus,
        sessionId: session.identity.id,
        generation: session.identity.generation,
        broadcasterUserId: session.identity.broadcasterUserId,
        leaseUntil: session.identity.leaseUntil,
      } : {
        status: runtimeSessionStatus,
      },
      workloads: [
        {
          name: 'twitchEventSub',
          status: session?.eventSub.getState() ?? 'disabled',
        },
        {
          name: 'twitchChatStreamConsumer',
          ...(session?.consumer.getSnapshot() ?? { state: 'disabled' }),
        },
        {
          name: 'twitchChatSendQueue',
          ...(session ? session.sendQueue.getSnapshot() : { pending: 0, active: false, closed: true }),
        },
        {
          name: 'channelStreamMetadataPoller',
          ...(session?.streamMetadataPoller.getSnapshot() ?? {
            started: false, inFlight: false, pollsSucceeded: 0,
            lastAttemptAt: null, lastSuccessAt: null, lastObservedAt: null, lastErrorCode: null,
          }),
        },
        {
          name: 'channelStreamMetadataEventReconciler',
          ...(session?.streamMetadataEventReconciler.getSnapshot() ?? {
            reconciled: 0, duplicates: 0, staleGeneration: 0, failures: 0,
            lastEventType: null, lastProcessedAt: null, lastErrorCode: null,
          }),
        },
        {
          name: 'channelStreamMediaCoordinator',
          ...(session?.streamMediaCoordinator?.getSnapshot() ?? {
            enabled: false, state: 'disabled', streamId: null, starts: 0, stops: 0,
            transcriptReads: 0, frameRequests: 0, frameFailures: 0,
            lastTransitionAt: null, lastErrorCode: null,
          }),
        },
        {
          name: 'transcriptOpportunityPublisher',
          ...(session?.transcriptOpportunityPublisher?.getSnapshot() ?? {
            inFlight: false, polls: 0, observed: 0, published: 0, duplicates: 0,
            stale: 0, invalid: 0, scopeRejected: 0,
            lastPollAt: null, lastSuccessfulPollAt: null, lastErrorCode: null,
          }),
        },
        {
          name: 'manualForgeWorker',
          enabled: env.AI_MANUAL_FORGE_WORKER_ENABLED,
          ...(session?.manualForgeWorker?.getSnapshot() ?? {
            state: env.AI_MANUAL_FORGE_WORKER_ENABLED ? 'unavailable' : 'disabled',
            inFlight: false,
          }),
        },
        {
          name: 'channelDecisionOutboxConsumer',
          mode: !env.AI_APPLICATION_ENABLED ? 'disabled' : env.AI_APPLICATION_MODE,
          ...(session ? session.applicationOutboxConsumer.getSnapshot() : {
            inFlight: false, lastBatch: null, lastBatchCompletedAt: null,
            lastSuccessfulBatchAt: null,
            counters: { claimed: 0, delivered: 0, retried: 0, deadLettered: 0, leaseLost: 0 },
            lastErrorCode: null,
          }),
        },
        {
          name: 'sendDispatcher',
          ...(session ? session.sendDispatcher.getSnapshot() : {
            inFlight: false, sent: 0, dropped: 0, unknown: 0, lastErrorCode: null,
          }),
        },
      ],
      checks: health.checks,
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Остановка Runtime Worker');
  if (sessionPollTimer) clearInterval(sessionPollTimer);
  await sessionStartTask?.catch(() => undefined);
  await stopActiveSession('runtime_shutdown', true);
  await tokenServices?.lifecycle.stop();
  const closeHttp = new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await closeHttp;
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(0);
}

async function main(): Promise<void> {
  await checkDatabase();
  await connectRedis();

  tokenServices = createTokenServices();
  if (tokenServices) {
    await tokenServices.lifecycle.start();
  }

  if (env.TWITCH_EVENTSUB_ENABLED) {
    await startRuntimeSession();
    sessionPollTimer = setInterval(() => {
      if (!activeSession && !shuttingDown) void startRuntimeSession();
    }, SESSION_RETRY_MS);
    sessionPollTimer.unref();
  }

  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(env.RUNTIME_HEALTH_PORT, env.HOST, () => {
      healthServer.off('error', reject);
      logger.info(
        { host: env.HOST, port: env.RUNTIME_HEALTH_PORT },
        'Runtime Worker запущен; Twitch transport, Stream consumer, PostgreSQL outbox и Send Queue выполняются на сервере',
      );
      resolve();
    });
  });
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
main().catch(async (error: unknown) => {
  logger.fatal({ err: error }, 'Не удалось запустить Runtime Worker');
  if (sessionPollTimer) clearInterval(sessionPollTimer);
  await stopActiveSession('runtime_startup_failed', true);
  await tokenServices?.lifecycle.stop();
  await Promise.allSettled([closeRedis(), closeDatabase()]);
  process.exit(1);
});
