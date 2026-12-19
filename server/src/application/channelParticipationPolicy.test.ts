import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChannelContext } from './channelContextAssembler.js';
import {
  evaluateOptionalParticipation,
  DEFAULT_HUMAN_CONVERSATION_MESSAGE_THRESHOLD,
  DEFAULT_HUMAN_CONVERSATION_SPEAKER_THRESHOLD,
  DEFAULT_HUMAN_CONVERSATION_WINDOW_MS,
} from './channelParticipationPolicy.js';

function context(patch: Partial<{
  awarenessEnabled: boolean;
  manualMode: 'auto' | 'quiet' | 'direct_only';
  recentChat: ChannelContext['recentChat'];
  timestamp: string;
}> = {}): ChannelContext {
  const timestamp = patch.timestamp ?? '2026-11-28T19:00:00.000Z';
  return {
    participation: {
      awarenessEnabled: patch.awarenessEnabled ?? true,
      manualMode: patch.manualMode ?? 'auto',
    },
    event: {
      currentMessage: {
        timestamp,
      },
      transcriptSegment: null,
      createdAt: timestamp,
    },
    recentChat: patch.recentChat ?? [],
  } as unknown as ChannelContext;
}

function humanMessage(
  messageId: string,
  userId: string,
  role: 'streamer' | 'viewer' | 'bot',
  timestamp: string,
): ChannelContext['recentChat'][number] {
  return {
    eventId: 'event-' + messageId,
    messageId,
    userId,
    login: userId,
    displayName: userId,
    role,
    text: 'A chat message',
    timestamp,
    replyTo: null,
  };
}

// Keep the human-activity threshold deterministic and independent of model output.
test('active human conversation suppresses optional participation using bounded recent chat', () => {
  const now = Date.parse('2026-11-28T19:00:00.000Z');
  const chat = [
    humanMessage('1', 'viewer-a', 'viewer', new Date(now - 12_000).toISOString()),
    humanMessage('2', 'viewer-b', 'viewer', new Date(now - 8_000).toISOString()),
    humanMessage('3', 'viewer-a', 'viewer', new Date(now - 4_000).toISOString()),
    humanMessage('4', 'viewer-b', 'viewer', new Date(now).toISOString()),
  ];
  assert.equal(DEFAULT_HUMAN_CONVERSATION_MESSAGE_THRESHOLD, 4);
  assert.equal(DEFAULT_HUMAN_CONVERSATION_SPEAKER_THRESHOLD, 2);
  assert.equal(DEFAULT_HUMAN_CONVERSATION_WINDOW_MS, 20_000);
  assert.equal(
    evaluateOptionalParticipation(context({ recentChat: chat }), false),
    'active_human_conversation',
  );
});

test('direct address, non-auto mode and disabled awareness bypass optional-conversation restraint', () => {
  const now = Date.parse('2026-11-28T19:00:00.000Z');
  const chat = [
    humanMessage('1', 'viewer-a', 'viewer', new Date(now - 12_000).toISOString()),
    humanMessage('2', 'viewer-b', 'viewer', new Date(now - 8_000).toISOString()),
    humanMessage('3', 'viewer-a', 'viewer', new Date(now - 4_000).toISOString()),
    humanMessage('4', 'viewer-b', 'viewer', new Date(now).toISOString()),
  ];
  assert.equal(evaluateOptionalParticipation(context({ recentChat: chat }), true), null);
  assert.equal(
    evaluateOptionalParticipation(context({ recentChat: chat, manualMode: 'quiet' }), false),
    null,
  );
  assert.equal(
    evaluateOptionalParticipation(context({ recentChat: chat, awarenessEnabled: false }), false),
    null,
  );
});

test('bot output, stale activity and a single speaker do not create a false busy-chat signal', () => {
  const now = Date.parse('2026-11-28T19:00:00.000Z');
  const botOnly = Array.from({ length: 4 }, (_, index) =>
    humanMessage(String(index), 'bot-1', 'bot', new Date(now - index * 1_000).toISOString()),
  );
  assert.equal(evaluateOptionalParticipation(context({ recentChat: botOnly }), false), null);

  const stale = Array.from({ length: 4 }, (_, index) =>
    humanMessage(String(index), index % 2 ? 'viewer-a' : 'viewer-b', 'viewer',
      new Date(now - 30_000 - index * 1_000).toISOString()),
  );
  assert.equal(evaluateOptionalParticipation(context({ recentChat: stale }), false), null);

  const oneSpeaker = Array.from({ length: 4 }, (_, index) =>
    humanMessage(String(index), 'viewer-a', 'viewer', new Date(now - index * 1_000).toISOString()),
  );
  assert.equal(evaluateOptionalParticipation(context({ recentChat: oneSpeaker }), false), null);
});
