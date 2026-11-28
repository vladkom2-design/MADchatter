import type { Pool } from 'pg';
import type { NormalizedTwitchChatMessage } from '../eventsub/chatMessage.js';

export interface TwitchChatEventContext {
  sessionId: string;
  generation: number;
  leaseOwner: string;
}

export type TwitchChatPipelineAcceptResult = 'accepted' | 'duplicate' | 'stale_generation';

export interface TwitchChatEventPipeline {
  accept(
    message: NormalizedTwitchChatMessage,
    context: TwitchChatEventContext,
  ): Promise<TwitchChatPipelineAcceptResult>;
}

/**
 * Durable handoff boundary for the future application/AI pipeline.
 *
 * One PostgreSQL transaction fences the Runtime generation, inserts an
 * idempotency record, and writes the canonical chat event to outbox_events.
 * The Redis Stream consumer ACKs only after this transaction commits.
 */
export class PostgresTwitchChatEventPipeline implements TwitchChatEventPipeline {
  constructor(
    private readonly pool: Pool,
    private readonly consumerName = 'twitch-chat-pipeline-v1',
  ) {
    if (!consumerName.trim()) throw new Error('Invalid Twitch chat pipeline consumer name');
  }

  async accept(
    message: NormalizedTwitchChatMessage,
    context: TwitchChatEventContext,
  ): Promise<TwitchChatPipelineAcceptResult> {
    const client = await this.pool.connect();
    if (
      !message.eventSubMessageId.trim() ||
      !message.messageId.trim() ||
      !context.sessionId.trim() ||
      !context.leaseOwner.trim() ||
      !Number.isSafeInteger(context.generation) ||
      context.generation < 1
    ) {
      throw new Error('Invalid Twitch chat event or Runtime session context');
    }
    const receivedAt = new Date(message.receivedAt);
    if (!Number.isFinite(receivedAt.getTime())) throw new Error('Invalid Twitch chat receivedAt timestamp');
    const eventId = 'twitch:eventsub:' + message.eventSubMessageId;
    try {
      await client.query('BEGIN');
      const inserted = await client.query<{ event_id: string }>(
        `INSERT INTO runtime_inbox (event_id, consumer, result_code)
         VALUES ($1, $2, 'processing')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, this.consumerName],
      );

      if (inserted.rowCount !== 1) {
        await client.query('COMMIT');
        return 'duplicate';
      }

      const session = await client.query<{ id: string }>(
        `SELECT session.id
           FROM channel_sessions AS session
           JOIN channels AS channel ON channel.id = session.channel_id
          WHERE session.id = $1
            AND session.generation = $2
            AND session.lease_owner = $3
            AND channel.broadcaster_id = $5
            AND (
              (session.desired_state = 'running' AND session.lease_until > NOW())
              OR
              (session.desired_state = 'stopped' AND COALESCE(session.stopped_at, session.lease_until) IS NOT NULL
               AND $4::timestamptz <= COALESCE(session.stopped_at, session.lease_until))
            )
          FOR UPDATE OF session`,
        [
          context.sessionId,
          context.generation,
          context.leaseOwner,
          receivedAt.toISOString(),
          message.broadcasterUserId,
        ],
      );

      if (session.rowCount !== 1) {
        await client.query(
          `UPDATE runtime_inbox SET result_code = 'stale_generation', processed_at = NOW()
            WHERE event_id = $1`,
          [eventId],
        );
        await client.query('COMMIT');
        return 'stale_generation';
      }

      const payload = {
        sessionId: context.sessionId,
        generation: context.generation,
        eventSubMessageId: message.eventSubMessageId,
        chatMessageId: message.messageId,
        message,
      };
      await client.query(
        `INSERT INTO outbox_events (
           aggregate_type, aggregate_id, event_type, payload
         ) VALUES ('channel_session', $1, 'twitch.chat.message.received', $2::jsonb)`,
        [context.sessionId, JSON.stringify(payload)],
      );
      await client.query(
        `UPDATE runtime_inbox SET result_code = 'accepted', processed_at = NOW()
          WHERE event_id = $1`,
        [eventId],
      );
      await client.query('COMMIT');
      return 'accepted';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
