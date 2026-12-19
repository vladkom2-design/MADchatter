import type { ChannelContext } from './channelContextAssembler.js';

export const DEFAULT_HUMAN_CONVERSATION_WINDOW_MS = 20_000;
export const DEFAULT_HUMAN_CONVERSATION_MESSAGE_THRESHOLD = 4;
export const DEFAULT_HUMAN_CONVERSATION_SPEAKER_THRESHOLD = 2;
const MAX_FUTURE_CLOCK_SKEW_MS = 2_000;

export type ChannelParticipationSuppressionReason = 'active_human_conversation';

/**
 * A deterministic restraint gate for optional AutoForge contributions.
 *
 * It uses only bounded chat already present in ChannelContext. Direct addresses
 * bypass it, while streamer/viewer messages count as human activity and the
 * bot's own messages never make a conversation look busy.
 */
export function evaluateOptionalParticipation(
  context: ChannelContext,
  directlyAddressed: boolean,
): ChannelParticipationSuppressionReason | null {
  if (!context.participation.awarenessEnabled || directlyAddressed ||
      context.participation.manualMode !== 'auto') return null;

  const referenceValue = context.event.currentMessage?.timestamp ??
    context.event.transcriptSegment?.endedAt ?? context.event.createdAt;
  const referenceTime = Date.parse(referenceValue);
  if (!Number.isFinite(referenceTime)) return null;

  const lowerBound = referenceTime - DEFAULT_HUMAN_CONVERSATION_WINDOW_MS;
  const recentHumanMessages = context.recentChat.filter((message) => {
    if (message.role !== 'streamer' && message.role !== 'viewer') return false;
    if (!message.userId.trim()) return false;
    const timestamp = Date.parse(message.timestamp);
    return Number.isFinite(timestamp) &&
      timestamp >= lowerBound &&
      timestamp <= referenceTime + MAX_FUTURE_CLOCK_SKEW_MS;
  });

  if (recentHumanMessages.length < DEFAULT_HUMAN_CONVERSATION_MESSAGE_THRESHOLD) return null;
  const distinctHumanSpeakers = new Set(recentHumanMessages.map((message) => message.userId));
  if (distinctHumanSpeakers.size < DEFAULT_HUMAN_CONVERSATION_SPEAKER_THRESHOLD) return null;

  return 'active_human_conversation';
}
