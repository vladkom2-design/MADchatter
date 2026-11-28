import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatDashboardSseCursor,
  parseDashboardSseCursor,
  toDashboardChatEvent,
} from './dashboardEvents.js';

const sessionId = '8bb5a64e-2b9d-4c0a-a890-00ef2efad1a1';
const eventId = '3a6e48fc-66b2-45d0-9722-f3b260a780c1';

const message = {
  eventSubMessageId: 'event-1',
  messageId: 'message-1',
  broadcasterUserId: 'channel-1',
  broadcasterUserLogin: 'streamer',
  broadcasterUserName: 'Streamer',
  chatterUserId: 'viewer-1',
  chatterUserLogin: 'viewer',
  chatterUserName: 'Viewer',
  text: 'Hello',
  fragments: [{ type: 'text', text: 'Hello', emoteId: null, cheermotePrefix: null,
    cheermoteBits: null, cheermoteTier: null, mentionUserId: null,
    mentionUserLogin: null, mentionUserName: null }],
  color: '#AABBCC',
  badges: [{ setId: 'moderator', id: '1', info: '' }],
  messageType: 'text',
  timestamp: '2026-11-28T12:00:00.000Z',
  receivedAt: '2026-11-28T12:00:01.000Z',
  reply: null,
  isMe: false,
};

test('Dashboard projection preserves normalized chat fields but removes unknown payload keys', () => {
  const event = toDashboardChatEvent({
    sessionId,
    generation: 4,
    eventSubMessageId: 'event-1',
    chatMessageId: 'message-1',
    message,
    accessToken: 'must-not-leak',
    refreshToken: 'must-not-leak',
  });
  assert.ok(event);
  assert.equal(event.message.text, 'Hello');
  assert.equal(event.message.badges[0]?.setId, 'moderator');
  assert.equal('accessToken' in event, false);
  assert.equal(JSON.stringify(event).includes('must-not-leak'), false);
});

test('Dashboard projection rejects mismatched event/message identities', () => {
  assert.equal(toDashboardChatEvent({
    sessionId, generation: 1, eventSubMessageId: 'event-1',
    chatMessageId: 'different-message', message,
  }), null);
  assert.equal(toDashboardChatEvent({ sessionId, generation: 0, message }), null);
});

test('SSE cursor round-trips and rejects malformed or oversized values', () => {
  const cursor = {
    ownerId: sessionId,
    createdAt: '2026-11-28T12:00:01.123456Z',
    eventId,
  };
  const encoded = formatDashboardSseCursor(cursor);
  assert.deepEqual(parseDashboardSseCursor(encoded), cursor);
  assert.equal(parseDashboardSseCursor('not-a-cursor'), null);
  assert.equal(parseDashboardSseCursor('x'.repeat(200)), null);
  assert.equal(parseDashboardSseCursor(sessionId + '|2026-11-28T12:00:01.123Z|' + eventId), null);
});
