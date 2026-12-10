import type { Pool } from 'pg';
import {
  ChannelContextAssembler,
  type ChannelContext,
} from './channelContextAssembler.js';
import type { OutboxDispatchEvent } from './outboxDispatcher.js';
import {
  DurableMemoryRetrievalService,
  type DurableMemoryRetrievalResult,
} from './durableMemoryRetrieval.js';
import { PostgresDurableMemoryRepository } from './durableMemoryRepository.js';
import { PostgresDurableMemoryDomainRepository } from './durableMemoryDomainRepository.js';

export interface ManualForgeSessionScope {
  ownerId: string;
  channelId: string;
  sessionId: string;
  generation: number;
  leaseOwner: string;
}

export type ManualForgeContextErrorCode =
  | 'invalid_session_scope'
  | 'runtime_session_unavailable'
  | 'recent_chat_unavailable'
  | 'context_scope_mismatch'
  | 'bot_authorization_unavailable'
  | 'chat_not_connected'
  | 'database_unavailable';

export class ManualForgeContextError extends Error {
  override readonly name = 'ManualForgeContextError';
  constructor(readonly code: ManualForgeContextErrorCode) {
    super('Manual Forge context is unavailable: ' + code);
  }
}

interface LatestChatEventRow {
  current_session_id: string;
  id: string | null;
  aggregate_type: string | null;
  aggregate_id: string | null;
  event_type: string | null;
  payload: unknown;
  created_at: Date | string | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateScope(scope: ManualForgeSessionScope): void {
  if (
    !scope ||
    !UUID_PATTERN.test(scope.ownerId) ||
    !UUID_PATTERN.test(scope.channelId) ||
    !UUID_PATTERN.test(scope.sessionId) ||
    !Number.isSafeInteger(scope.generation) ||
    scope.generation < 1 ||
    typeof scope.leaseOwner !== 'string' ||
    !scope.leaseOwner.trim() ||
    scope.leaseOwner.length > 160
  ) {
    throw new ManualForgeContextError('invalid_session_scope');
  }
}

export class ManualForgeContextAssembler {
  private readonly channelContext: ChannelContextAssembler;
  private readonly memory: DurableMemoryRetrievalService;

  constructor(private readonly pool: Pool) {
    this.channelContext = new ChannelContextAssembler(pool);
    this.memory = new DurableMemoryRetrievalService(
      new PostgresDurableMemoryRepository(pool),
      new PostgresDurableMemoryDomainRepository(pool),
    );
  }

  async assemble(scope: ManualForgeSessionScope): Promise<ChannelContext> {
    validateScope(scope);

    let latest: LatestChatEventRow | undefined;
    try {
      const result = await this.pool.query<LatestChatEventRow>(
        "SELECT session.id AS current_session_id, event.id, event.aggregate_type, " +
          "event.aggregate_id, event.event_type, event.payload, event.created_at " +
          "FROM channel_sessions AS session " +
          "JOIN channels AS channel ON channel.id = session.channel_id " +
          "JOIN twitch_accounts AS account ON account.id = session.twitch_account_id " +
          "JOIN app_users AS owner ON owner.id = account.owner_id " +
          "LEFT JOIN LATERAL (" +
            "SELECT outbox.id, outbox.aggregate_type, outbox.aggregate_id, outbox.event_type, " +
              "outbox.payload, outbox.created_at " +
            "FROM outbox_events AS outbox " +
            "WHERE outbox.aggregate_type = 'channel_session' " +
              "AND outbox.aggregate_id = session.id::text " +
              "AND outbox.event_type = 'twitch.chat.message.received' " +
              "AND outbox.payload->>'generation' = session.generation::text " +
            "ORDER BY outbox.created_at DESC, outbox.id DESC LIMIT 1" +
          ") AS event ON TRUE " +
          "WHERE owner.id = $1 AND channel.id = $2 AND session.id = $3 " +
            "AND session.generation = $4 AND session.lease_owner = $5 " +
            "AND session.desired_state = 'running' AND session.runtime_status = 'running' " +
            "AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp() " +
            "AND account.auth_status = 'active' AND account.revoked_at IS NULL " +
            "AND owner.status = 'active' LIMIT 1",
        [scope.ownerId, scope.channelId, scope.sessionId, scope.generation, scope.leaseOwner],
      );
      latest = result.rows[0];
    } catch {
      throw new ManualForgeContextError('database_unavailable');
    }

    if (!latest) throw new ManualForgeContextError('runtime_session_unavailable');
    if (
      !latest.id || !latest.aggregate_type || !latest.aggregate_id ||
      !latest.event_type || !latest.created_at
    ) {
      throw new ManualForgeContextError('recent_chat_unavailable');
    }

    const event: OutboxDispatchEvent = {
      id: latest.id,
      aggregateType: latest.aggregate_type,
      aggregateId: latest.aggregate_id,
      eventType: latest.event_type,
      payload: latest.payload,
      createdAt: latest.created_at instanceof Date
        ? latest.created_at.toISOString()
        : new Date(latest.created_at).toISOString(),
      attemptCount: 0,
    };

    let context: ChannelContext;
    try {
      context = await this.channelContext.assemble(event);
    } catch {
      throw new ManualForgeContextError('database_unavailable');
    }

    if (
      context.ownerId !== scope.ownerId ||
      context.channel.id !== scope.channelId ||
      context.session.id !== scope.sessionId ||
      context.session.generation !== scope.generation
    ) {
      throw new ManualForgeContextError('context_scope_mismatch');
    }
    if (context.bot.authorizationStatus !== 'active') {
      throw new ManualForgeContextError('bot_authorization_unavailable');
    }
    if (context.session.chatStatus !== 'connected') {
      throw new ManualForgeContextError('chat_not_connected');
    }

    let memory: DurableMemoryRetrievalResult;
    try {
      const liveStreamContext = context.streamMetadata.availability === 'live';
      memory = await this.memory.retrieve(scope.ownerId, scope.channelId, {
        recentMessages: context.recentChat.map((message) => ({
          userId: message.userId,
          login: message.login,
          text: message.text,
        })),
        ...(liveStreamContext && context.streamMetadata.title
          ? { streamTitle: context.streamMetadata.title }
          : {}),
        ...(liveStreamContext && context.streamMetadata.category
          ? { streamCategory: context.streamMetadata.category }
          : {}),
        sessionKey: scope.sessionId + ':' + scope.generation,
        tokenBudget: 1_000,
      });
    } catch {
      throw new ManualForgeContextError('database_unavailable');
    }

    return {
      ...context,
      memory: {
        schemaVersion: 1,
        contextBlock: memory.contextBlock,
        estimatedTokens: memory.estimatedTokens,
        counts: {
          memories: memory.memories.length,
          profiles: memory.profiles.length,
          jokes: memory.jokes.length,
          episodes: memory.episodes.length,
        },
      },
    };
  }
}
