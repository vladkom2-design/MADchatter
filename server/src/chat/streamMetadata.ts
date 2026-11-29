export type TwitchStreamStatus = 'live' | 'offline';

export interface TwitchChannelStreamMetadataSnapshot {
  broadcasterId: string;
  streamStatus: TwitchStreamStatus;
  streamId: string | null;
  streamType: string | null;
  streamTitle: string | null;
  streamCategoryId: string | null;
  streamCategoryName: string | null;
  streamLanguage: string | null;
  streamStartedAt: string | null;
  viewerCount: number | null;
  streamTags: string[];
  channelTitle: string | null;
  channelCategoryId: string | null;
  channelCategoryName: string | null;
  broadcasterLanguage: string | null;
  channelTags: string[];
  contentClassificationLabels: string[];
  observedAt: string;
}

export interface TwitchStreamMetadataPollerSnapshot {
  started: boolean;
  inFlight: boolean;
  pollsSucceeded: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastObservedAt: string | null;
  lastErrorCode: string | null;
}

export const TWITCH_STREAM_METADATA_EVENT_VERSIONS = {
  'stream.online': '1',
  'stream.offline': '1',
  'channel.update': '2',
} as const;

export type TwitchStreamMetadataEventType = keyof typeof TWITCH_STREAM_METADATA_EVENT_VERSIONS;

export interface TwitchStreamMetadataEvent {
  eventSubMessageId: string;
  eventType: TwitchStreamMetadataEventType;
  broadcasterUserId: string;
  receivedAt: string;
}

export type TwitchStreamMetadataEventReconcileResult = 'accepted' | 'duplicate' | 'stale_generation';
