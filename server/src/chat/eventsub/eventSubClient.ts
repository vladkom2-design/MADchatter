import {
  EventSubMessageDeduplicator,
  normalizeChannelChatMessage,
  type NormalizedTwitchChatMessage,
} from './chatMessage.js';
import {
  TWITCH_STREAM_METADATA_EVENT_VERSIONS,
  type TwitchStreamMetadataEvent,
  type TwitchStreamMetadataEventType,
} from '../streamMetadata.js';

export const TWITCH_EVENTSUB_WEBSOCKET_URL = 'wss://eventsub.wss.twitch.tv/ws';

export type TwitchEventSubConnectionState =
  | 'idle'
  | 'connecting'
  | 'subscribing'
  | 'connected'
  | 'reconnecting'
  | 'revoked'
  | 'error'
  | 'stopped';

export interface TwitchEventSubSocketMessage {
  data: unknown;
}

export interface TwitchEventSubSocketClose {
  code?: number;
  reason?: string;
}

export interface TwitchEventSubSocket {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: TwitchEventSubSocketMessage) => void) | null;
  onclose: ((event: TwitchEventSubSocketClose) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type TwitchEventSubSocketFactory = (url: string) => TwitchEventSubSocket;

export interface TwitchEventSubRevocation {
  subscriptionId: string;
  subscriptionType: string;
  status: string;
}

export interface TwitchEventSubClientLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface TwitchEventSubClientConfig {
  botUserId: string;
  broadcasterUserId: string;
  websocketUrl?: string;
  welcomeTimeoutMs?: number;
  subscriptionTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  dedupeTtlMs?: number;
  dedupeMaxEntries?: number;
  processingDrainTimeoutMs?: number;
}

export interface TwitchEventSubClientCallbacks {
  createChatMessageSubscription(sessionId: string): Promise<void>;
  createStreamMetadataSubscriptions?(sessionId: string): Promise<void>;
  onChatMessage(message: NormalizedTwitchChatMessage, signal: AbortSignal): Promise<void> | void;
  onStreamMetadataEvent?(event: TwitchStreamMetadataEvent, signal: AbortSignal): Promise<void> | void;
  onFreshSessionReady?(): void;
  onRevocation?(revocation: TwitchEventSubRevocation): Promise<void> | void;
  onStateChange?(state: TwitchEventSubConnectionState): void;
}

interface EventSubEnvelope {
  metadata?: {
    message_id?: string;
    message_type?: string;
    message_timestamp?: string;
    subscription_type?: string;
    subscription_version?: string;
  };
  payload?: Record<string, unknown>;
}

interface EventSubConnection {
  socket: TwitchEventSubSocket;
  url: string;
  mode: 'fresh' | 'handoff';
  handoffFrom: EventSubConnection | null;
  sessionId: string | null;
  keepaliveTimeoutSeconds: number | null;
  ready: boolean;
  closed: boolean;
  welcomeTimer: NodeJS.Timeout | null;
  keepaliveTimer: NodeJS.Timeout | null;
  resolveReady(): void;
  rejectReady(error: Error): void;
  readyPromise: Promise<void>;
  readySettled: boolean;
}

const noopLogger: TwitchEventSubClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function safeJson(data: unknown): Promise<EventSubEnvelope | null> {
  let text: string;
  if (typeof data === 'string') {
    text = data;
  } else if (data instanceof ArrayBuffer) {
    text = new TextDecoder().decode(data);
  } else if (ArrayBuffer.isView(data)) {
    text = new TextDecoder().decode(data as ArrayBufferView);
  } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
    text = await data.text();
  } else {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed as EventSubEnvelope : null;
  } catch {
    return null;
  }
}

function validReconnectUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' &&
      url.hostname === 'eventsub.wss.twitch.tv' &&
      !url.username &&
      !url.password &&
      url.port === '' &&
      !url.hash &&
      (url.pathname === '/' || url.pathname === '/ws');
  } catch {
    return false;
  }
}

function isFatalSubscriptionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = String((error as { code: unknown }).code);
  return ['unauthorized', 'reauth_required', 'forbidden', 'invalid_request', 'invalid_response', 'invalid_argument', 'invalid_configuration'].includes(code);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('EventSub subscription timed out')), timeoutMs);
    timer.unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export class TwitchEventSubClient {
  private readonly config: Required<TwitchEventSubClientConfig>;
  private readonly deduplicator: EventSubMessageDeduplicator;
  private readonly logger: TwitchEventSubClientLogger;
  private activeConnection: EventSubConnection | null = null;
  private pendingConnection: EventSubConnection | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private started = false;
  private stopping = false;
  private state: TwitchEventSubConnectionState = 'idle';
  private readonly inFlightMessageIds = new Set<string>();
  private readonly processingDrainTimeoutMs: number;
  private processingQueue: Promise<void> = Promise.resolve();
  private metadataProcessingQueue: Promise<void> = Promise.resolve();
  private processingAbortController = new AbortController();

  constructor(
    config: TwitchEventSubClientConfig,
    private readonly callbacks: TwitchEventSubClientCallbacks,
    private readonly socketFactory: TwitchEventSubSocketFactory = (url) =>
      new WebSocket(url) as unknown as TwitchEventSubSocket,
    logger: TwitchEventSubClientLogger = noopLogger,
  ) {
    const normalized = {
      botUserId: config.botUserId,
      broadcasterUserId: config.broadcasterUserId,
      websocketUrl: config.websocketUrl ?? TWITCH_EVENTSUB_WEBSOCKET_URL,
      welcomeTimeoutMs: config.welcomeTimeoutMs ?? 10_000,
      subscriptionTimeoutMs: config.subscriptionTimeoutMs ?? 8_000,
      reconnectBaseDelayMs: config.reconnectBaseDelayMs ?? 1_000,
      reconnectMaxDelayMs: config.reconnectMaxDelayMs ?? 30_000,
      dedupeTtlMs: config.dedupeTtlMs ?? 10 * 60 * 1_000,
      dedupeMaxEntries: config.dedupeMaxEntries ?? 10_000,
      processingDrainTimeoutMs: config.processingDrainTimeoutMs ?? 15_000,
    };

    if (
      !normalized.botUserId.trim() ||
      !normalized.broadcasterUserId.trim() ||
      !validReconnectUrl(normalized.websocketUrl) ||
      !Number.isSafeInteger(normalized.welcomeTimeoutMs) || normalized.welcomeTimeoutMs < 500 ||
      !Number.isSafeInteger(normalized.subscriptionTimeoutMs) || normalized.subscriptionTimeoutMs < 500 ||
      !Number.isSafeInteger(normalized.reconnectBaseDelayMs) || normalized.reconnectBaseDelayMs < 1 ||
      !Number.isSafeInteger(normalized.reconnectMaxDelayMs) || normalized.reconnectMaxDelayMs < normalized.reconnectBaseDelayMs ||
      !Number.isSafeInteger(normalized.processingDrainTimeoutMs) || normalized.processingDrainTimeoutMs < 100 || normalized.processingDrainTimeoutMs > 60_000
    ) {
      throw new Error('Invalid Twitch EventSub client configuration');
    }

    this.config = normalized;
    this.deduplicator = new EventSubMessageDeduplicator(
      normalized.dedupeTtlMs,
      normalized.dedupeMaxEntries,
    );
    this.logger = logger;
    this.processingDrainTimeoutMs = normalized.processingDrainTimeoutMs;
  }

  getState(): TwitchEventSubConnectionState {
    return this.state;
  }

  async start(): Promise<void> {
    if (this.started) {
      if (this.state === 'connected') return;
      throw new Error('Twitch EventSub client is already starting');
    }
    this.started = true;
    this.stopping = false;
    this.processingAbortController = new AbortController();
    this.setState('connecting');

    let connection: EventSubConnection;
    try {
      connection = this.openConnection(this.config.websocketUrl, 'fresh', null);
    } catch (error) {
      // A transient WebSocket constructor failure should not permanently
      // disable Runtime chat; retain the client and retry with backoff.
      this.setState('reconnecting');
      this.scheduleFreshReconnect();
      throw error instanceof Error ? error : new Error('Twitch EventSub socket creation failed');
    }
    this.activeConnection = connection;
    try {
      await connection.readyPromise;
    } catch (error) {
      this.disposeConnection(connection, 1000, 'Initial connection failed');
      if (this.activeConnection === connection) this.activeConnection = null;
      if (this.started) this.setState('reconnecting');
      else this.setState('error');
      throw error instanceof Error ? error : new Error('Twitch EventSub initial connection failed');
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const active = this.activeConnection;
    const pending = this.pendingConnection;
    this.pendingConnection = null;

    // Stop accepting new frames and send a close frame immediately, but keep
    // the existing connection object attached until queued frames drain.
    if (active) {
      active.socket.onmessage = null;
      try { active.socket.close(1000, 'Runtime draining queued chat events'); } catch { /* already closing */ }
    }
    if (pending && pending !== active) this.disposeConnection(pending, 1000, 'Runtime stopping');

    let drainTimer: NodeJS.Timeout | null = null;
    let drainTimedOut = false;
    const drainQueues = () => Promise.all([
      this.processingQueue.catch(() => undefined),
      this.metadataProcessingQueue.catch(() => undefined),
    ]).then(() => undefined);
    await Promise.race([
      drainQueues(),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          drainTimedOut = true;
          resolve();
        }, this.processingDrainTimeoutMs);
      }),
    ]);
    if (drainTimer) clearTimeout(drainTimer);

    if (drainTimedOut) {
      this.logger.warn(
        { drainTimeoutMs: this.processingDrainTimeoutMs },
        'Runtime EventSub processing drain timed out; cancelling remaining callbacks',
      );
      this.processingAbortController.abort();
      await drainQueues();
    }

    this.activeConnection = null;
    this.pendingConnection = null;
    if (active) {
      this.settleReady(active, new Error('Twitch EventSub client stopped'));
      this.disposeConnection(active, 1000, 'Runtime stopping');
    }
    if (pending && pending !== active) {
      this.settleReady(pending, new Error('Twitch EventSub client stopped'));
    }
    this.inFlightMessageIds.clear();
    this.setState('stopped');
  }

  private setState(state: TwitchEventSubConnectionState): void {
    this.state = state;
    try { this.callbacks.onStateChange?.(state); } catch { /* status observers cannot break transport */ }
  }

  private openConnection(
    url: string,
    mode: 'fresh' | 'handoff',
    handoffFrom: EventSubConnection | null,
  ): EventSubConnection {
    const socket = this.socketFactory(url);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // The client attaches rejection handling synchronously in start/reconnect.
    void readyPromise.catch(() => undefined);

    const connection: EventSubConnection = {
      socket,
      url,
      mode,
      handoffFrom,
      sessionId: null,
      keepaliveTimeoutSeconds: null,
      ready: false,
      closed: false,
      welcomeTimer: null,
      keepaliveTimer: null,
      resolveReady,
      rejectReady,
      readyPromise,
      readySettled: false,
    };

    connection.welcomeTimer = setTimeout(() => {
      this.failConnection(connection, new Error('EventSub welcome message timed out'));
    }, this.config.welcomeTimeoutMs);
    connection.welcomeTimer.unref();

    socket.onmessage = (event) => {
      const wasActiveAtReceipt = connection === this.activeConnection;
      const receivedAt = new Date();
      if (this.stopping) return;
      this.processingQueue = this.processingQueue
        .then(() => this.handleSocketMessage(connection, event.data, wasActiveAtReceipt, receivedAt))
        .catch(() => {
          this.logger.error({}, 'Unhandled Twitch EventSub frame processing error');
        });
    };
    socket.onclose = (event) => {
      this.handleSocketClose(connection, event);
    };
    socket.onerror = () => {
      this.logger.warn({}, 'Twitch EventSub WebSocket reported a transport error');
    };
    return connection;
  }

  private async handleSocketMessage(
    connection: EventSubConnection,
    data: unknown,
    wasActiveAtReceipt: boolean,
    receivedAt: Date,
  ): Promise<void> {
    let envelope: EventSubEnvelope | null;
    try {
      envelope = await safeJson(data);
    } catch {
      envelope = null;
    }
    if (!envelope || !isRecord(envelope.metadata)) {
      this.logger.warn({}, 'Ignored malformed Twitch EventSub frame');
      return;
    }

    const messageType = asString(envelope.metadata.message_type);
    switch (messageType) {
      case 'session_welcome':
        await this.handleWelcome(connection, envelope.payload);
        return;
      case 'session_keepalive':
        if (!connection.closed && (connection === this.activeConnection || wasActiveAtReceipt)) this.resetKeepalive(connection);
        return;
      case 'session_reconnect':
        if (wasActiveAtReceipt || connection === this.activeConnection) this.handleReconnect(connection, envelope.payload);
        return;
      case 'notification':
        if (wasActiveAtReceipt || connection === this.activeConnection) {
          if (!connection.closed) this.resetKeepalive(connection);
          await this.handleNotification(envelope, receivedAt);
        }
        return;
      case 'revocation':
        if (wasActiveAtReceipt || connection === this.activeConnection) {
          if (!connection.closed) this.resetKeepalive(connection);
          await this.handleRevocation(envelope);
        }
        return;
      default:
        this.logger.warn({ messageType: messageType ?? 'unknown' }, 'Ignored unsupported EventSub message type');
    }
  }

  private async handleWelcome(
    connection: EventSubConnection,
    payload: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (this.stopping || connection.ready || connection.closed || !isRecord(payload) || !isRecord(payload.session)) {
      return;
    }
    const session = payload.session;
    const sessionId = asString(session.id);
    const keepaliveSeconds = session.keepalive_timeout_seconds;
    if (
      !sessionId ||
      typeof keepaliveSeconds !== 'number' ||
      !Number.isSafeInteger(keepaliveSeconds) ||
      keepaliveSeconds < 1
    ) {
      this.failConnection(connection, new Error('Invalid EventSub welcome payload'));
      return;
    }

    if (connection.welcomeTimer) {
      clearTimeout(connection.welcomeTimer);
      connection.welcomeTimer = null;
    }
    connection.sessionId = sessionId;
    connection.keepaliveTimeoutSeconds = keepaliveSeconds;

    if (connection.mode === 'handoff') {
      if (this.pendingConnection !== connection || !connection.handoffFrom) {
        this.disposeConnection(connection, 1000, 'Stale reconnect socket');
        return;
      }
      const previous = connection.handoffFrom;
      this.activeConnection = connection;
      this.pendingConnection = null;
      connection.ready = true;
      connection.keepaliveTimeoutSeconds = keepaliveSeconds;
    this.resetKeepalive(connection, keepaliveSeconds);
      this.reconnectAttempt = 0;
      this.settleReady(connection);
      this.setState('connected');
      // Twitch keeps the old subscription active until the replacement socket
      // welcomes. Close it only after the handoff is complete.
      this.disposeConnection(previous, 1000, 'EventSub session handoff complete');
      this.logger.info({}, 'Twitch EventSub session handoff completed without resubscribing');
      return;
    }

    if (connection !== this.activeConnection) {
      this.disposeConnection(connection, 1000, 'Stale EventSub welcome');
      return;
    }

    this.setState('subscribing');
    // Metadata notifications are an enhancement over the durable periodic
    // Helix poller. Start them alongside chat, but never let a metadata API
    // failure take down the existing channel.chat.message connection.
    try {
      const metadataSubscriptionTask = this.callbacks.createStreamMetadataSubscriptions?.(sessionId);
      if (metadataSubscriptionTask) {
        void metadataSubscriptionTask.catch(error => {
          const rawCode = error instanceof Error && 'code' in error
            ? String((error as { code: unknown }).code).slice(0, 80)
            : 'metadata_subscription_failed';
          const errorCode = /^[a-z0-9_]{1,80}$/i.test(rawCode)
            ? rawCode : 'metadata_subscription_failed';
          this.logger.warn(
            { errorCode },
            'Twitch stream metadata subscriptions could not be established; periodic Helix reconciliation remains active',
          );
        });
      }
    } catch {
      this.logger.warn(
        {},
        'Twitch stream metadata subscriptions could not be started; periodic Helix reconciliation remains active',
      );
    }

    try {
      await withTimeout(
        this.callbacks.createChatMessageSubscription(sessionId),
        this.config.subscriptionTimeoutMs,
      );
    } catch (error) {
      const failure = error instanceof Error
        ? error
        : new Error('Unable to create channel.chat.message subscription');
      this.failConnection(connection, failure);
      return;
    }

    if (connection.closed || connection !== this.activeConnection || this.stopping) return;
    connection.ready = true;
    this.resetKeepalive(connection, keepaliveSeconds);
    this.reconnectAttempt = 0;
    this.settleReady(connection);
    this.setState('connected');
    try {
      this.callbacks.onFreshSessionReady?.();
    } catch {
      this.logger.warn({}, 'Fresh EventSub session recovery callback failed');
    }
    this.logger.info({}, 'Twitch EventSub chat and stream metadata subscriptions enabled');
  }

  private handleReconnect(
    connection: EventSubConnection,
    payload: Record<string, unknown> | undefined,
  ): void {
    if (
      this.stopping ||
      connection !== this.activeConnection ||
      this.pendingConnection ||
      !isRecord(payload) ||
      !isRecord(payload.session)
    ) {
      return;
    }

    const reconnectUrl = asString(payload.session.reconnect_url);
    if (!reconnectUrl || !validReconnectUrl(reconnectUrl)) {
      this.logger.error({}, 'Twitch EventSub supplied an invalid reconnect URL');
      this.disposeConnection(connection, 4000, 'Invalid reconnect URL');
      this.activeConnection = null;
      this.setState('reconnecting');
      this.scheduleFreshReconnect();
      return;
    }

    this.setState('reconnecting');
    try {
      const pending = this.openConnection(reconnectUrl, 'handoff', connection);
      this.pendingConnection = pending;
      // The original socket remains active until the replacement welcomes.
      this.logger.info({}, 'Twitch EventSub graceful reconnect requested');
    } catch {
      // Keep using the old socket. Twitch will close it at the end of the
      // grace period; the close handler then starts a fresh session.
      this.setState('connected');
      this.logger.warn({}, 'Unable to create EventSub handoff socket; preserving the active session');
    }
  }

  private async handleNotification(envelope: EventSubEnvelope, receivedAt: Date): Promise<void> {
    const metadata = envelope.metadata;
    const payload = envelope.payload;
    if (!metadata || !payload || !isRecord(payload)) return;

    const subscription = isRecord(payload.subscription) ? payload.subscription : null;
    const metadataType = asString(metadata.subscription_type);
    const payloadType = subscription ? asString(subscription.type) : null;
    if (metadataType && payloadType && metadataType !== payloadType) {
      this.logger.warn({}, 'Ignored EventSub notification with mismatched subscription type');
      return;
    }
    const subscriptionType = metadataType ?? payloadType;
    const eventSubMessageId = asString(metadata.message_id);
    if (!subscriptionType || !eventSubMessageId || this.deduplicator.has(eventSubMessageId) ||
        this.inFlightMessageIds.has(eventSubMessageId)) {
      return;
    }

    if (subscriptionType === 'channel.chat.message') {
      const version = asString(metadata.subscription_version) ??
        (subscription ? asString(subscription.version) : null);
      if (version !== '1') return;
      this.inFlightMessageIds.add(eventSubMessageId);
      try {
        const messageTimestamp = asString(metadata.message_timestamp);
        const message = normalizeChannelChatMessage(payload.event, {
          eventSubMessageId,
          expectedBroadcasterUserId: this.config.broadcasterUserId,
          expectedBotUserId: this.config.botUserId,
          ...(messageTimestamp ? { messageTimestamp } : {}),
          receivedAt,
        });
        await this.callbacks.onChatMessage(message, this.processingAbortController.signal);
        this.deduplicator.add(eventSubMessageId);
      } catch (error) {
        if (!this.processingAbortController.signal.aborted) {
          this.logger.error(
            {
              errorCode: error instanceof Error && 'code' in error
                ? String((error as { code: unknown }).code)
                : 'chat_event_handler_failed',
            },
            'Twitch EventSub chat notification could not be dispatched',
          );
        }
        // Do not poison the dedupe cache when the downstream callback fails.
      } finally {
        this.inFlightMessageIds.delete(eventSubMessageId);
      }
      return;
    }

    const eventType = subscriptionType as TwitchStreamMetadataEventType;
    const expectedVersion = TWITCH_STREAM_METADATA_EVENT_VERSIONS[eventType];
    if (!expectedVersion) return;
    const version = asString(metadata.subscription_version) ??
      (subscription ? asString(subscription.version) : null);
    if (!subscription || subscription.status !== 'enabled' ||
        subscription.type !== eventType || subscription.version !== expectedVersion ||
        version !== expectedVersion || !isRecord(payload.event) ||
        payload.event.broadcaster_user_id !== this.config.broadcasterUserId) {
      this.logger.warn(
        { eventType },
        'Ignored malformed or unexpected Twitch stream metadata notification',
      );
      return;
    }

    this.inFlightMessageIds.add(eventSubMessageId);
    const event: TwitchStreamMetadataEvent = {
      eventSubMessageId,
      eventType,
      broadcasterUserId: this.config.broadcasterUserId,
      receivedAt: receivedAt.toISOString(),
    };
    // Stream metadata reconciles through Helix and may take much longer than a
    // chat event. Keep it on a separate ordered queue so chat dispatch remains
    // responsive while still draining/cancelling metadata callbacks on stop.
    this.metadataProcessingQueue = this.metadataProcessingQueue
      .then(() => this.dispatchStreamMetadataEvent(event))
      .catch(() => {
        this.logger.error(
          { eventType },
          'Unhandled Twitch stream metadata callback queue error',
        );
        this.inFlightMessageIds.delete(eventSubMessageId);
      });
  }
  private async dispatchStreamMetadataEvent(event: TwitchStreamMetadataEvent): Promise<void> {
    try {
      if (this.processingAbortController.signal.aborted) return;
      await this.callbacks.onStreamMetadataEvent?.(event, this.processingAbortController.signal);
      if (!this.processingAbortController.signal.aborted) this.deduplicator.add(event.eventSubMessageId);
    } catch (error) {
      if (!this.processingAbortController.signal.aborted) {
        this.logger.warn(
          {
            eventType: event.eventType,
            errorCode: error instanceof Error && 'code' in error
              ? String((error as { code: unknown }).code).slice(0, 80)
              : 'metadata_event_handler_failed',
          },
          'Twitch stream metadata notification could not be reconciled; EventSub delivery remains retryable',
        );
      }
      // A failed reconciliation must remain eligible for a Twitch replay.
    } finally {
      this.inFlightMessageIds.delete(event.eventSubMessageId);
    }
  }

  private async handleRevocation(envelope: EventSubEnvelope): Promise<void> {
    const payload = envelope.payload;
    if (!payload || !isRecord(payload)) return;
    const subscription = isRecord(payload.subscription) ? payload.subscription : null;
    if (!subscription) return;

    const subscriptionType = asString(subscription.type) ?? asString(envelope.metadata?.subscription_type);
    const isChatRevocation = subscriptionType === 'channel.chat.message';
    const isMetadataRevocation = subscriptionType !== null &&
      Object.hasOwn(TWITCH_STREAM_METADATA_EVENT_VERSIONS, subscriptionType);
    if (!isChatRevocation && !isMetadataRevocation) return;

    const revocation: TwitchEventSubRevocation = {
      subscriptionId: asString(subscription.id) ?? '',
      subscriptionType: subscriptionType ?? 'unknown',
      status: asString(subscription.status) ?? 'unknown',
    };
    try {
      await this.callbacks.onRevocation?.(revocation);
    } catch {
      this.logger.error({ subscriptionType }, 'Twitch EventSub revocation handler failed');
    }

    if (isMetadataRevocation) {
      // Metadata polling remains the recovery fallback. Keep chat online; the
      // next fresh WebSocket session will recreate all three subscriptions.
      this.logger.warn(
        { subscriptionType, status: revocation.status },
        'Twitch stream metadata subscription was revoked; periodic Helix reconciliation remains active',
      );
      return;
    }

    this.setState('revoked');
    this.started = false;
    this.stopping = true;
    this.processingAbortController.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const active = this.activeConnection;
    const pending = this.pendingConnection;
    this.activeConnection = null;
    this.pendingConnection = null;
    if (active) this.disposeConnection(active, 1000, 'EventSub subscription revoked');
    if (pending && pending !== active) this.disposeConnection(pending, 1000, 'EventSub subscription revoked');
    this.setState('revoked');
    this.logger.warn(
      { subscriptionType: revocation.subscriptionType, status: revocation.status },
      'Twitch EventSub subscription was revoked',
    );
  }
  private resetKeepalive(
    connection: EventSubConnection,
    keepaliveSeconds?: number,
  ): void {
    if (connection.keepaliveTimer) clearTimeout(connection.keepaliveTimer);
    const timeoutSeconds = keepaliveSeconds ?? connection.keepaliveTimeoutSeconds;
    if (!timeoutSeconds || !Number.isFinite(timeoutSeconds)) return;
    connection.keepaliveTimeoutSeconds = timeoutSeconds;

    connection.keepaliveTimer = setTimeout(() => {
      if (connection !== this.activeConnection || connection.closed || this.stopping) return;
      this.logger.warn({}, 'Twitch EventSub keepalive timeout; reconnecting');
      this.disposeConnection(connection, 4000, 'EventSub keepalive timeout');
      if (this.activeConnection === connection) this.activeConnection = null;
      this.setState('reconnecting');
      this.scheduleFreshReconnect();
    }, timeoutSeconds * 1_000);
    connection.keepaliveTimer.unref();
  }

  private handleSocketClose(
    connection: EventSubConnection,
    event: TwitchEventSubSocketClose,
  ): void {
    if (connection.closed || this.stopping) return;
    connection.closed = true;
    this.clearConnectionTimers(connection);
    connection.socket.onopen = null;
    connection.socket.onmessage = null;
    connection.socket.onclose = null;
    connection.socket.onerror = null;
    this.settleReady(connection, new Error('Twitch EventSub WebSocket closed before ready'));

    if (this.pendingConnection === connection) {
      this.pendingConnection = null;
      if (!this.activeConnection) {
        this.setState('reconnecting');
        this.scheduleFreshReconnect();
      } else {
        // A failed handoff must not report the still-active old socket as
        // disconnected; it continues delivering until Twitch closes it.
        this.setState('connected');
      }
      return;
    }

    if (this.activeConnection !== connection) return;
    this.activeConnection = null;
    this.setState('reconnecting');
    this.logger.warn(
      { closeCode: event.code ?? null },
      'Twitch EventSub WebSocket closed; a new session will be established',
    );
    this.scheduleFreshReconnect();
  }

  private failConnection(connection: EventSubConnection, error: Error): void {
    if (connection.closed) return;
    this.settleReady(connection, error);
    const wasPending = this.pendingConnection === connection;
    if (wasPending) this.pendingConnection = null;
    if (this.activeConnection === connection) this.activeConnection = null;
    this.disposeConnection(connection, 4000, 'EventSub connection failed');

    if (!this.started || this.stopping) return;
    if (wasPending && this.activeConnection) {
      this.setState('connected');
      return;
    }
    if (isFatalSubscriptionError(error)) {
      this.started = false;
      this.setState('error');
      return;
    }
    this.setState('reconnecting');
    this.scheduleFreshReconnect();
  }

  private scheduleFreshReconnect(): void {
    if (!this.started || this.stopping || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const delayMs = Math.min(
      this.config.reconnectBaseDelayMs * 2 ** Math.min(this.reconnectAttempt - 1, 10),
      this.config.reconnectMaxDelayMs,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started || this.stopping || this.activeConnection || this.pendingConnection) return;
      let connection: EventSubConnection;
      try {
        connection = this.openConnection(this.config.websocketUrl, 'fresh', null);
      } catch {
        this.setState('reconnecting');
        this.scheduleFreshReconnect();
        return;
      }
      this.activeConnection = connection;
      void connection.readyPromise.catch(() => {
        if (this.activeConnection === connection) this.activeConnection = null;
        this.setState('reconnecting');
        this.scheduleFreshReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private settleReady(connection: EventSubConnection, error?: Error): void {
    if (connection.readySettled) return;
    connection.readySettled = true;
    if (error) connection.rejectReady(error);
    else connection.resolveReady();
  }

  private clearConnectionTimers(connection: EventSubConnection): void {
    if (connection.welcomeTimer) clearTimeout(connection.welcomeTimer);
    if (connection.keepaliveTimer) clearTimeout(connection.keepaliveTimer);
    connection.welcomeTimer = null;
    connection.keepaliveTimer = null;
  }

  private disposeConnection(
    connection: EventSubConnection,
    code: number,
    reason: string,
  ): void {
    if (connection.closed) return;
    connection.closed = true;
    this.clearConnectionTimers(connection);
    connection.socket.onopen = null;
    connection.socket.onmessage = null;
    connection.socket.onclose = null;
    connection.socket.onerror = null;
    try { connection.socket.close(code, reason); } catch { /* already closed */ }
  }
}
