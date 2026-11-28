import type { Pool } from 'pg';
import type { RuntimeSessionIdentity } from './runtimeSessionRepository.js';
import type { TwitchChannelStreamMetadataSnapshot } from '../streamMetadata.js';

export type ChannelStreamMetadataRepositoryErrorCode = 'invalid_snapshot' | 'database_unavailable' | 'session_lease_lost';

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

export class ChannelStreamMetadataRepositoryError extends Error {
  override readonly name = 'ChannelStreamMetadataRepositoryError';
  constructor(readonly code: ChannelStreamMetadataRepositoryErrorCode) {
    super('Channel stream metadata persistence failed: ' + code);
  }
}

export class PostgresChannelStreamMetadataRepository {
  constructor(private readonly pool: Pool) {}

  async saveSnapshot(session: RuntimeSessionIdentity, snapshot: TwitchChannelStreamMetadataSnapshot): Promise<void> {
    if (!session?.id || !session.channelId || !session.leaseOwner ||
        !Number.isSafeInteger(session.generation) || session.generation < 1 ||
        !snapshot || snapshot.broadcasterId !== session.broadcasterUserId ||
        !isNullableBoundedText(snapshot.streamId, 100) ||
        !isNullableBoundedText(snapshot.streamTitle, 500) ||
        !isNullableBoundedText(snapshot.streamCategoryId, 100) ||
        !isNullableBoundedText(snapshot.streamCategoryName, 200) ||
        !isNullableBoundedText(snapshot.streamLanguage, 20) ||
        !isNullableBoundedText(snapshot.channelTitle, 500) ||
        !isNullableBoundedText(snapshot.channelCategoryId, 100) ||
        !isNullableBoundedText(snapshot.channelCategoryName, 200) ||
        !isNullableBoundedText(snapshot.broadcasterLanguage, 20) ||
        !isBoundedStringList(snapshot.streamTags, 20, 50) ||
        !isBoundedStringList(snapshot.channelTags, 20, 50) ||
        !isBoundedStringList(snapshot.contentClassificationLabels, 20, 80) ||
        !isTimestamp(snapshot.observedAt) ||
        (snapshot.streamStartedAt !== null && !isTimestamp(snapshot.streamStartedAt)) ||
        (snapshot.streamStatus !== 'live' && snapshot.streamStatus !== 'offline') ||
        (snapshot.streamStatus === 'live' && (!snapshot.streamId || snapshot.streamType !== 'live' ||
          !isTimestamp(snapshot.streamStartedAt) || snapshot.viewerCount === null ||
          !Number.isSafeInteger(snapshot.viewerCount) || snapshot.viewerCount < 0)) ||
        (snapshot.streamStatus === 'offline' && (snapshot.streamId !== null || snapshot.streamType !== null ||
          snapshot.streamTitle !== null || snapshot.streamCategoryId !== null || snapshot.streamCategoryName !== null ||
          snapshot.streamLanguage !== null || snapshot.streamStartedAt !== null || snapshot.viewerCount !== null ||
          snapshot.streamTags.length !== 0))) {
      throw new ChannelStreamMetadataRepositoryError('invalid_snapshot');
    }

    let result;
    try {
      result = await this.pool.query(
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
    } catch { throw new ChannelStreamMetadataRepositoryError('database_unavailable'); }
    if (result.rowCount !== 1) throw new ChannelStreamMetadataRepositoryError('session_lease_lost');
  }
}
