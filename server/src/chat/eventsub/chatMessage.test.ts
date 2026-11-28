import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EventSubMessageDeduplicator,
  normalizeChannelChatMessage,
  TwitchChatMessageParseError,
} from './chatMessage.js';

const event = {
  broadcaster_user_id: 'broadcaster-1',
  broadcaster_user_login: 'streamer',
  broadcaster_user_name: 'Streamer',
  chatter_user_id: 'viewer-1',
  chatter_user_login: 'viewer',
  chatter_user_name: 'Viewer',
  message_id: 'chat-message-1',
  message: {
    text: 'Hello @Streamer Kappa',
    fragments: [
      { type: 'text', text: 'Hello ' },
      { type: 'mention', text: '@Streamer', mention: {
        user_id: 'broadcaster-1',
        user_login: 'streamer',
        user_name: 'Streamer',
      } },
      { type: 'text', text: ' ' },
      { type: 'emote', text: 'Kappa', emote: { id: '25' } },
    ],
  },
  color: '#9147FF',
  badges: [{ set_id: 'subscriber', id: '12', info: '12' }],
  message_type: 'text',
  reply: {
    parent_message_id: 'parent-1',
    parent_message_body: 'Previous message',
    parent_user_id: 'viewer-2',
    parent_user_login: 'other_viewer',
    parent_user_name: 'OtherViewer',
  },
};

const parseOptions = {
  eventSubMessageId: 'eventsub-message-1',
  expectedBroadcasterUserId: 'broadcaster-1',
  expectedBotUserId: 'bot-1',
  receivedAt: new Date('2026-11-28T01:00:01.000Z'),
  messageTimestamp: '2026-11-28T01:00:00.123Z',
};

test('normalizes EventSub chat message identity, fragments, badges and reply metadata', () => {
  const message = normalizeChannelChatMessage(event, parseOptions);

  assert.equal(message.eventSubMessageId, 'eventsub-message-1');
  assert.equal(message.messageId, 'chat-message-1');
  assert.equal(message.broadcasterUserId, 'broadcaster-1');
  assert.equal(message.chatterUserId, 'viewer-1');
  assert.equal(message.text, 'Hello @Streamer Kappa');
  assert.equal(message.color, '#9147FF');
  assert.equal(message.fragments[1]?.mentionUserId, 'broadcaster-1');
  assert.equal(message.fragments[3]?.emoteId, '25');
  assert.deepEqual(message.badges, [{ setId: 'subscriber', id: '12', info: '12' }]);
  assert.equal(message.reply?.parentMessageId, 'parent-1');
  assert.equal(message.isMe, false);
  assert.equal(message.timestamp, '2026-11-28T01:00:00.123Z');
  assert.equal(message.receivedAt, '2026-11-28T01:00:01.000Z');
});

test('marks bot-authored messages using the subscribed bot identity', () => {
  const ownMessage = {
    ...event,
    chatter_user_id: 'bot-1',
    chatter_user_login: 'madchatter_bot',
    chatter_user_name: 'MADchatter Bot',
  };
  assert.equal(normalizeChannelChatMessage(ownMessage, parseOptions).isMe, true);
});

test('rejects events from a different broadcaster or malformed chat message', () => {
  assert.throws(
    () => normalizeChannelChatMessage({ ...event, broadcaster_user_id: 'other-channel' }, parseOptions),
    (error: unknown) => error instanceof TwitchChatMessageParseError && error.code === 'wrong_broadcaster',
  );
  assert.throws(
    () => normalizeChannelChatMessage({ ...event, message: null }, parseOptions),
    (error: unknown) => error instanceof TwitchChatMessageParseError && error.code === 'invalid_message',
  );
});

test('EventSub dedupe expires entries and enforces a bounded cache', () => {
  const cache = new EventSubMessageDeduplicator(100, 2);
  cache.add('one', 1_000);
  assert.equal(cache.has('one', 1_050), true);
  assert.equal(cache.has('one', 1_101), false);

  cache.add('one', 2_000);
  cache.add('two', 2_001);
  cache.add('three', 2_002);
  assert.equal(cache.has('one', 2_003), false);
  assert.equal(cache.has('two', 2_003), true);
  assert.equal(cache.has('three', 2_003), true);
});
