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