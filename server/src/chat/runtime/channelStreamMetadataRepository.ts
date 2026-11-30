import type { Pool, PoolClient } from 'pg';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import type { RuntimeWorkloadLease } from './workloadLeaseRepository.js';
import type { TwitchChannelStreamMetadataSnapshot, TwitchStreamMetadataEventType } from '../streamMetadata.js';

export type ChannelStreamMetadataRepositoryErrorCode = 'invalid_snapshot' | 'invalid_event' | 'database_unavailable' | 'session_lease_lost';
export type ChannelStreamMetadataEventSaveResult = 'accepted' | 'duplicate' | 'stale_generation';

const METADATA_EVENT_CONSUMER = 'twitch-stream-metadata-v1';
const METADATA_EVENT_ID_PREFIX = 'twitch:eventsub:stream-metadata:';

function isNullableBoundedText(value: unknown, maxLength: number): boolean {
  return value === null || (
    typeof value === 'string' && value.length > 0 &&
    value.length <= maxLength && value.trim() === value
  );
}

function isBoundedStringList(value: unknown, maxItems: number, maxItemLength: number): value is string[] {
  return Array.isArray(value) && value.length <= maxItems &&
    value.every((item) => typeof item === 'string' && item.length > 0 &&
      item.length <= maxItemLength && item.trim() === item);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function isValidSnapshot(
  session: RuntimeSessionIdentity,
  snapshot: TwitchChannelStreamMetadataSnapshot,
): boolean {
  return Boolean(session?.id && session.channelId && session.leaseOwner &&
    Number.isSafeInteger(session.generation) && session.generation >= 1 &&
    snapshot && snapshot.broadcasterId === session.broadcasterUserId &&
    isNullableBoundedText(snapshot.streamId, 100) &&
    isNullableBoundedText(snapshot.streamTitle, 500) &&
    isNullableBoundedText(snapshot.streamCategoryId, 100) &&
    isNullableBoundedText(snapshot.streamCategoryName, 200) &&
    isNullableBoundedText(snapshot.streamLanguage, 20) &&
    isNullableBoundedText(snapshot.channelTitle, 500) &&
    isNullableBoundedText(snapshot.channelCategoryId, 100) &&
    isNullableBoundedText(snapshot.channelCategoryName, 200) &&
    isNullableBoundedText(snapshot.broadcasterLanguage, 20) &&
    isBoundedStringList(snapshot.streamTags, 20, 50) &&
    isBoundedStringList(snapshot.channelTags, 20, 50) &&
    isBoundedStringList(snapshot.contentClassificationLabels, 20, 80) &&
    isTimestamp(snapshot.observedAt) &&
    (snapshot.streamStartedAt === null || isTimestamp(snapshot.streamStartedAt)) &&
    (snapshot.streamStatus === 'live' || snapshot.streamStatus === 'offline') &&
    (snapshot.streamStatus !== 'live' || (
      Boolean(snapshot.streamId) && snapshot.streamType === 'live' &&
      isTimestamp(snapshot.streamStartedAt) && snapshot.viewerCount !== null &&
      Number.isSafeInteger(snapshot.viewerCount) && snapshot.viewerCount >= 0
    )) &&
    (snapshot.streamStatus !== 'offline' || (
      snapshot.streamId === null && snapshot.streamType === null &&
      snapshot.streamTitle === null && snapshot.streamCategoryId === null &&
      snapshot.streamCategoryName === null && snapshot.streamLanguage === null &&
      snapshot.streamStartedAt === null && snapshot.viewerCount === null &&
      snapshot.streamTags.length === 0
    )));
}

export class ChannelStreamMetadataRepositoryError extends Error {
  override readonly name = 'ChannelStreamMetadataRepositoryError';
  constructor(readonly code: ChannelStreamMetadataRepositoryErrorCode) {
    super('Channel stream metadata persistence failed: ' + code);
  }
}

export class PostgresChannelStreamMetadataRepository {
  constructor(private readonly pool: Pool) {}

  async hasProcessedEvent(eventSubMessageId: string): Promise<boolean> {
    if (typeof eventSubMessageId !== 'string' || !eventSubMessageId.trim() || eventSubMessageId.length > 200) {
      throw new ChannelStreamMetadataRepositoryError('invalid_event');
    }
    try {
      const result = await this.pool.query(
        `SELECT 1
           FROM runtime_inbox
          WHERE event_id = $1 AND consumer = $2
            AND result_code IN ('accepted', 'stale_generation')
          LIMIT 1`,
        [METADATA_EVENT_ID_PREFIX + eventSubMessageId, METADATA_EVENT_CONSUMER],
      );
      return result.rowCount === 1;
    } catch {
      throw new ChannelStreamMetadataRepositoryError('database_unavailable');
    }
  }

  async saveSnapshot(
    session: RuntimeSessionIdentity,
    snapshot: TwitchChannelStreamMetadataSnapshot,
  ): Promise<void> {
    if (!isValidSnapshot(session, snapshot)) {
      throw new ChannelStreamMetadataRepositoryError('invalid_snapshot');
    }
    const client = await this.connect();
    try {
      await client.query('BEGIN');
      const saved = await this.writeSnapshot(client, session, snapshot);
      if (!saved) throw new ChannelStreamMetadataRepositoryError('session_lease_lost');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof ChannelStreamMetadataRepositoryError) throw error;
      throw new ChannelStreamMetadataRepositoryError('database_unavailable');
    } finally {
      client.release();
    }
  }

  /**
   * Commits the current Helix snapshot and the EventSub receipt atomically.
   * A failed fetch/write leaves no receipt, so a replay can safely retry.
   */
  async saveSnapshotForEvent(
    session: RuntimeSessionIdentity,
    snapshot: TwitchChannelStreamMetadataSnapshot,
    eventSubMessageId: string,
    eventType: TwitchStreamMetadataEventType,
    workloadLease: RuntimeWorkloadLease,
  ): Promise<ChannelStreamMetadataEventSaveResult> {
    if (
      !isValidSnapshot(session, snapshot) ||
      typeof eventSubMessageId !== 'string' || !eventSubMessageId.trim() ||
      eventSubMessageId.length > 200 ||
      !['stream.online', 'stream.offline', 'channel.update'].includes(eventType)
    ) {
      throw new ChannelStreamMetadataRepositoryError('invalid_event');
    }

    const client = await this.connect();
    try {
      await client.query('BEGIN');
      const receipt = await client.query<{ event_id: string }>(
        `INSERT INTO runtime_inbox (event_id, consumer, result_code)
         VALUES ($1, $2, 'processing')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [METADATA_EVENT_ID_PREFIX + eventSubMessageId, METADATA_EVENT_CONSUMER],
      );
      if (receipt.rowCount !== 1) {
        await client.query('COMMIT');
        return 'duplicate';
      }

      const workloadCurrent = await this.lockCurrentEventSubWorkload(client, session, workloadLease);
      const saved = workloadCurrent && await this.writeSnapshot(client, session, snapshot);
      if (!saved) {
        await client.query(
          `UPDATE runtime_inbox SET result_code = 'stale_generation', processed_at = CLOCK_TIMESTAMP()
            WHERE event_id = $1 AND consumer = $2`,
          [METADATA_EVENT_ID_PREFIX + eventSubMessageId, METADATA_EVENT_CONSUMER],
        );
        await client.query('COMMIT');
        return 'stale_generation';
      }

      await client.query(
        `UPDATE runtime_inbox SET result_code = 'accepted', processed_at = CLOCK_TIMESTAMP()
          WHERE event_id = $1 AND consumer = $2`,
        [METADATA_EVENT_ID_PREFIX + eventSubMessageId, METADATA_EVENT_CONSUMER],
      );
      await client.query('COMMIT');
      return 'accepted';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof ChannelStreamMetadataRepositoryError) throw error;
      throw new ChannelStreamMetadataRepositoryError('database_unavailable');
    } finally {
      client.release();
    }
  }

  /**
   * EventSub metadata callbacks are hints, not a replay queue. Unlike chat,
   * stale metadata callbacks are dropped after drain; the periodic Helix
   * poller remains the recovery path. Lock order matches workload claim/renew.
   */
  private async lockCurrentEventSubWorkload(
    client: PoolClient,
    session: RuntimeSessionIdentity,
    lease: RuntimeWorkloadLease,
  ): Promise<boolean> {
    if (
      lease.workloadType !== 'eventsub_ingress' ||
      lease.sessionId !== session.id ||
      lease.channelId !== session.channelId ||
      lease.sessionGeneration !== session.generation ||
      lease.parentLeaseOwner !== session.leaseOwner
    ) return false;

    const account = await client.query(
      `SELECT id FROM twitch_accounts
        WHERE id = $1 AND revoked_at IS NULL AND auth_status = 'active'
        FOR UPDATE`,
      [session.twitchAccountId],
    );
    if (account.rowCount !== 1) return false;

    const parent = await client.query(
      `SELECT id FROM channel_sessions
        WHERE id = $1 AND channel_id = $2 AND twitch_account_id = $3
          AND generation = $4 AND lease_owner = $5
          AND desired_state = 'running' AND lease_until > CLOCK_TIMESTAMP()
        FOR UPDATE`,
      [session.id, session.channelId, session.twitchAccountId, session.generation, session.leaseOwner],
    );
    if (parent.rowCount !== 1) return false;

    const child = await client.query(
      `SELECT id FROM runtime_workload_lease_grants
        WHERE id = $1 AND channel_id = $2 AND session_id = $3
          AND session_generation = $4 AND workload_type = 'eventsub_ingress'
          AND owner_id = $5 AND parent_lease_owner = $6 AND fencing_token = $7
          AND status = 'active' AND lease_until > CLOCK_TIMESTAMP()
        FOR UPDATE`,
      [
        lease.id, lease.channelId, lease.sessionId, lease.sessionGeneration,
        lease.ownerId, lease.parentLeaseOwner, lease.fencingToken,
      ],
    );
    return child.rowCount === 1;
  }

  private async connect(): Promise<PoolClient> {
    try {
      return await this.pool.connect();
    } catch {
      throw new ChannelStreamMetadataRepositoryError('database_unavailable');
    }
  }

  private async writeSnapshot(
    client: PoolClient,
    session: RuntimeSessionIdentity,
    snapshot: TwitchChannelStreamMetadataSnapshot,
  ): Promise<boolean> {
    const result = await client.query(
      `INSERT INTO channel_stream_snapshots (
         channel_id, session_id, session_generation, broadcaster_id, stream_status,
         stream_id, stream_type, stream_title, stream_category_id, stream_category_name,
         stream_language, stream_started_at, viewer_count, stream_tags, channel_title,
         channel_category_id, channel_category_name, broadcaster_language, channel_tags,
         content_classification_labels, observed_at
       )
       SELECT channel.id, session.id, session.generation, channel.broadcaster_id,
              $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12, $13::text[],
              $14, $15, $16, $17, $18::text[], $19::text[], $20::timestamptz
         FROM channel_sessions AS session
         JOIN channels AS channel ON channel.id = session.channel_id
        WHERE session.id = $1 AND session.generation = $2 AND session.lease_owner = $3
          AND session.desired_state = 'running' AND session.lease_until > NOW()
          AND session.channel_id = $22 AND channel.id = $22 AND channel.broadcaster_id = $21
       ON CONFLICT (channel_id) DO UPDATE SET
         session_id = EXCLUDED.session_id, session_generation = EXCLUDED.session_generation,
         broadcaster_id = EXCLUDED.broadcaster_id, stream_status = EXCLUDED.stream_status,
         stream_id = EXCLUDED.stream_id, stream_type = EXCLUDED.stream_type, stream_title = EXCLUDED.stream_title,
         stream_category_id = EXCLUDED.stream_category_id, stream_category_name = EXCLUDED.stream_category_name,
         stream_language = EXCLUDED.stream_language, stream_started_at = EXCLUDED.stream_started_at,
         viewer_count = EXCLUDED.viewer_count, stream_tags = EXCLUDED.stream_tags,
         channel_title = EXCLUDED.channel_title, channel_category_id = EXCLUDED.channel_category_id,
         channel_category_name = EXCLUDED.channel_category_name, broadcaster_language = EXCLUDED.broadcaster_language,
         channel_tags = EXCLUDED.channel_tags, content_classification_labels = EXCLUDED.content_classification_labels,
         observed_at = EXCLUDED.observed_at, updated_at = NOW()
       WHERE channel_stream_snapshots.session_generation < EXCLUDED.session_generation
          OR (channel_stream_snapshots.session_generation = EXCLUDED.session_generation
              AND channel_stream_snapshots.observed_at <= EXCLUDED.observed_at)
       RETURNING channel_id`,
      [session.id, session.generation, session.leaseOwner, snapshot.streamStatus, snapshot.streamId,
        snapshot.streamType, snapshot.streamTitle, snapshot.streamCategoryId, snapshot.streamCategoryName,
        snapshot.streamLanguage, snapshot.streamStartedAt, snapshot.viewerCount, snapshot.streamTags,
        snapshot.channelTitle, snapshot.channelCategoryId, snapshot.channelCategoryName, snapshot.broadcasterLanguage,
        snapshot.channelTags, snapshot.contentClassificationLabels, snapshot.observedAt, snapshot.broadcasterId, session.channelId],
    );
    return result.rowCount === 1;
  }
}
