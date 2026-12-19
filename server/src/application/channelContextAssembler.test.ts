import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';

import {
  ChannelContextAssembler,
  ChannelContextAssemblyError,
} from './channelContextAssembler.js';
import type { OutboxDispatchEvent } from './outboxDispatcher.js';

const currentMessage = {
  eventSubMessageId: 'eventsub-current',
  messageId: 'chat-current',
  broadcasterUserId: 'broadcaster-1',
  broadcasterUserLogin: 'streamer',
  broadcasterUserName: 'Streamer',
  chatterUserId: 'bot-1',
  chatterUserLogin: 'madchatter',
  chatterUserName: 'MADchatter',
  text: 'Current message',
  timestamp: '2026-11-28T19:00:00.000Z',
  receivedAt: '2026-11-28T19:00:00.000Z',
  reply: null,
  isMe: true,
};

const contextRow = {
  ownerId: 'owner-1',
  sessionId: 'session-1',
  generation: 7,
  sessionStartedAt: new Date('2026-11-28T18:00:00.000Z'),
  chatStatus: 'connected',
  channelId: 'channel-1',
  broadcasterId: 'broadcaster-1',
  channelLogin: 'streamer',
  channelDisplayName: 'Streamer',
  language: 'ru',
  personaConfig: {
    botIdentityMode: 'custom',
    botIdentityStory: 'A regular from chat.',
    activePersonaId: 'persona-1',
    config: {
      humorLevel: 81,
      chaosLevel: 29,
      customDirectives: 'Stay natural.',
      additionalInstructions: 'Be concise.',
      activeProfiles: ['Gremlin', 'Analyst'],
      primaryProfile: 'Gremlin',
      emoteDensity: 'heavy',
      toxicityFilter: 'family',
      lengthPreference: 'short',
      generationMode: 'chat',
    },
  },
  participationConfig: {
    participationProfile: 'stream_companion',
    participationManualMode: 'direct_only',
    participationAwarenessEnabled: false,
    botsGlobalStop: true,
    quietUntil: '2026-11-28T19:10:00.000Z',
  },
  settingsUpdatedAt: new Date('2026-11-28T17:00:00.000Z'),
  botUserId: 'bot-1',
  botLogin: 'madchatter',
  botDisplayName: 'MADchatter',
  botAuthStatus: 'active',
  botRevokedAt: null,
};

function makeEvent(overrides: Partial<OutboxDispatchEvent> = {}): OutboxDispatchEvent {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    aggregateType: 'channel_session',
    aggregateId: 'session-1',
    eventType: 'twitch.chat.message.received',
    payload: { sessionId: 'session-1', generation: 7, message: currentMessage },
    createdAt: '2026-11-28T19:00:00.000Z',
    attemptCount: 1,
    ...overrides,
  };
}

function oldPayload(messageId: string, text: string, timestamp: string) {
  return {
    sessionId: 'session-1',
    generation: 7,
    message: {
      ...currentMessage,
      eventSubMessageId: 'eventsub-' + messageId,
      messageId,
      chatterUserId: 'viewer-1',
      chatterUserLogin: 'viewer',
      chatterUserName: 'Viewer',
      text,
      timestamp,
      isMe: false,
    },
  };
}

test('assembler reads only the referenced channel session and returns bounded persona, participation and chat context', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      if (sql.includes('FROM channel_sessions AS session')) return { rows: [contextRow], rowCount: 1 };
      return {
        rows: [
          { id: 'old-event-2', createdAt: new Date('2026-11-28T18:59:00.000Z'), payload: oldPayload('chat-old-2', 'second', '2026-11-28T18:59:00.000Z') },
          { id: 'old-event-1', createdAt: new Date('2026-11-28T18:58:00.000Z'), payload: oldPayload('chat-old-1', 'first', '2026-11-28T18:58:00.000Z') },
        ],
        rowCount: 2,
      };
    },
  } as unknown as Pool;

  const context = await new ChannelContextAssembler(pool).assemble(makeEvent());

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.values, ['session-1', 7, 'broadcaster-1']);
  assert.match(calls[1]?.sql ?? '', /aggregate_id = \$1/);
  assert.match(calls[1]?.sql ?? '', /\(created_at, id\) < \(\$3::timestamptz, \$4::uuid\)/);
  assert.deepEqual(calls[1]?.values, [
    'session-1', 'twitch.chat.message.received', '2026-11-28T19:00:00.000Z',
    '00000000-0000-4000-8000-000000000010', 24,
  ]);

  assert.equal(context.schemaVersion, 4);
  assert.equal(context.ownerId, 'owner-1');
  assert.deepEqual(context.memory, { schemaVersion: 1, contextBlock: '', estimatedTokens: 0, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } });
  assert.equal(context.channel.login, 'streamer');
  assert.equal(context.channel.language, 'ru');
  assert.equal(context.session.generation, 7);
  assert.deepEqual(context.bot, {
    userId: 'bot-1', login: 'madchatter', displayName: 'MADchatter', authorizationStatus: 'active',
  });
  assert.equal(context.persona.identityMode, 'custom');
  assert.equal(context.persona.identityStory, 'A regular from chat.');
  assert.equal(context.persona.humorLevel, 81);
  assert.equal(context.persona.chaosLevel, 29);
  assert.equal(context.persona.primaryProfile, 'Gremlin');
  assert.equal(context.persona.toxicityFilter, 'family');
  assert.equal(context.participation.profile, 'stream_companion');
  assert.equal(context.participation.manualMode, 'direct_only');
  assert.equal(context.participation.awarenessEnabled, false);
  assert.equal(context.participation.globalStop, true);
  assert.equal(context.participation.quietUntil, '2026-11-28T19:10:00.000Z');
  assert.equal(context.participation.streamCompanionLimits?.messagesPerHour, 30);
  assert.deepEqual(context.recentChat.map((item) => item.messageId), ['chat-old-1', 'chat-old-2', 'chat-current']);
  assert.equal(context.recentChat[2]?.role, 'bot');
  assert.equal(context.streamMetadata.availability, 'not_collected');
  assert.equal(context.streamMetadata.title, null);
  assert.equal(context.settings.configured, true);
});

test('assembler rejects unsupported event types before touching the database', async () => {
  let queries = 0;
  const pool = { query: async () => { queries += 1; return { rows: [] }; } } as unknown as Pool;
  await assert.rejects(
    new ChannelContextAssembler(pool).assemble(makeEvent({ eventType: 'twitch.channel.follow' })),
    (error: unknown) => error instanceof ChannelContextAssemblyError && error.code === 'unsupported_event',
  );
  assert.equal(queries, 0);
});

test('assembler rejects mismatched event session and malformed current chat payload', async () => {
  const pool = {
    query: async (sql: string) => sql.includes('FROM channel_sessions AS session')
      ? { rows: [contextRow] }
      : { rows: [] },
  } as unknown as Pool;
  const assembler = new ChannelContextAssembler(pool);

  await assert.rejects(
    assembler.assemble(makeEvent({
      payload: { sessionId: 'another-session', generation: 7, message: currentMessage },
    })),
    (error: unknown) => error instanceof ChannelContextAssemblyError && error.code === 'invalid_event_payload',
  );

  await assert.rejects(
    assembler.assemble(makeEvent({
      payload: { sessionId: 'session-1', generation: 7, message: { ...currentMessage, text: '' } },
    })),
    (error: unknown) => error instanceof ChannelContextAssemblyError && error.code === 'invalid_event_payload',
  );
});

test('assembler drops historical messages from a different broadcaster', async () => {
  const unrelated = oldPayload('chat-unrelated', 'must not enter context', '2026-11-28T18:59:00.000Z');
  unrelated.message.broadcasterUserId = 'another-broadcaster';
  const pool = {
    query: async (sql: string) => sql.includes('FROM channel_sessions AS session')
      ? { rows: [contextRow] }
      : { rows: [{ id: 'foreign-event', createdAt: new Date('2026-11-28T18:59:00.000Z'), payload: unrelated }] },
  } as unknown as Pool;

  const context = await new ChannelContextAssembler(pool).assemble(makeEvent());
  assert.deepEqual(context.recentChat.map((item) => item.messageId), ['chat-current']);
});

test('assembler exposes fresh live metadata, offline channel fallback and fails closed on stale snapshots', async () => {
  const assembleRow = async (row: typeof contextRow & Record<string, unknown>, maxStreamMetadataAgeMs = 180_000) => {
    const pool = {
      query: async (sql: string) => sql.includes('FROM channel_sessions AS session')
        ? { rows: [row] } : { rows: [] },
    } as unknown as Pool;
    return new ChannelContextAssembler(pool, { maxStreamMetadataAgeMs }).assemble(makeEvent());
  };
  const live = await assembleRow({
    ...contextRow, streamStatus: 'live', streamObservedAt: new Date(),
    streamId: 'stream-123', streamTitle: 'Live title', streamCategoryId: '509658',
    streamCategoryName: 'Just Chatting', streamLanguage: 'ru',
    streamStartedAt: new Date(Date.now() - 300_000), viewerCount: 123,
    streamTags: Array.from({ length: 25 }, (_, index) => 'tag-' + index),
    channelTitle: 'Channel title', channelCategoryId: '509658',
    channelCategoryName: 'Just Chatting', broadcasterLanguage: 'ru',
    channelTags: ['channel-tag'], contentClassificationLabels: ['Mature'],
  });
  assert.equal(live.schemaVersion, 4);
  assert.equal(live.streamMetadata.availability, 'live');
  assert.equal(live.streamMetadata.streamId, 'stream-123');
  assert.equal(live.streamMetadata.title, 'Live title');
  assert.equal(live.streamMetadata.category, 'Just Chatting');
  assert.equal(live.streamMetadata.viewerCount, 123);
  assert.equal(live.streamMetadata.tags.length, 20);
  assert.equal(live.streamMetadata.channelTitle, 'Channel title');
  assert.deepEqual(live.streamMetadata.contentClassificationLabels, ['Mature']);
  assert.ok((live.streamMetadata.ageMs ?? Number.MAX_SAFE_INTEGER) <= 5_000);

  const offline = await assembleRow({
    ...contextRow, streamStatus: 'offline', streamObservedAt: new Date(),
    streamId: null, streamType: null, streamTitle: null, streamCategoryId: null,
    streamCategoryName: null, streamLanguage: null, streamStartedAt: null,
    viewerCount: null, streamTags: [], channelTitle: 'Last channel title',
    channelCategoryId: '509658', channelCategoryName: 'Last known category',
    broadcasterLanguage: 'ru', channelTags: ['fallback-tag'], contentClassificationLabels: [],
  });
  assert.equal(offline.streamMetadata.availability, 'offline');
  assert.equal(offline.streamMetadata.title, null);
  assert.equal(offline.streamMetadata.category, null);
  assert.equal(offline.streamMetadata.channelTitle, 'Last channel title');
  assert.equal(offline.streamMetadata.channelCategory, 'Last known category');
  assert.deepEqual(offline.streamMetadata.channelTags, ['fallback-tag']);

  const stale = await assembleRow({
    ...contextRow, streamStatus: 'live',
    streamObservedAt: new Date(Date.now() - 181_000),
    streamId: 'stale-stream', streamType: 'live', streamTitle: 'Stale title',
    streamCategoryName: 'Stale category', viewerCount: 999, streamTags: ['stale'],
    channelTitle: 'Stale channel title',
  });
  assert.equal(stale.streamMetadata.availability, 'unknown');
  assert.equal(stale.streamMetadata.streamId, null);
  assert.equal(stale.streamMetadata.title, null);
  assert.equal(stale.streamMetadata.viewerCount, null);
  assert.equal(stale.streamMetadata.channelTitle, null);
  assert.ok((stale.streamMetadata.ageMs ?? 0) >= 181_000);
});

test('assembler builds transcript-only context without inventing a chat message', async () => {
  const startedAt = new Date(Date.now() - 8_000).toISOString();
  const endedAt = new Date(Date.now() - 3_000).toISOString();
  const streamId = 'stream-transcript-123';
  const row = {
    ...contextRow,
    streamStatus: 'live',
    streamObservedAt: new Date(),
    streamId,
    streamTitle: 'A live test stream',
  };
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('FROM channel_sessions AS session')) return { rows: [row] };
      return { rows: [] };
    },
  } as unknown as Pool;
  const event = makeEvent({
    eventType: 'twitch.stream.transcript.finalized',
    createdAt: endedAt,
    payload: {
      sessionId: 'session-1',
      generation: 7,
      streamId,
      segment: {
        id: 'tr_segment_123',
        text: 'Стример комментирует текущий игровой момент.',
        startedAt,
        endedAt,
      },
    },
  });

  const context = await new ChannelContextAssembler(pool).assemble(event);

  assert.equal(context.schemaVersion, 4);
  assert.equal(context.event.type, 'twitch.stream.transcript.finalized');
  assert.equal(context.event.currentMessage, null);
  assert.equal(context.event.transcriptStreamId, streamId);
  assert.deepEqual(context.event.transcriptSegment, {
    id: 'tr_segment_123',
    text: 'Стример комментирует текущий игровой момент.',
    startedAt,
    endedAt,
    speakerAttribution: 'unknown',
  });
  assert.equal(context.streamMetadata.availability, 'live');
  assert.equal(context.streamMetadata.streamId, streamId);
  assert.deepEqual(context.recentChat, []);
  assert.equal(calls.length, 2);
});

test('assembler rejects transcript opportunities for a stale or different current stream', async () => {
  const startedAt = new Date(Date.now() - 8_000).toISOString();
  const endedAt = new Date(Date.now() - 3_000).toISOString();
  const event = makeEvent({
    eventType: 'twitch.stream.transcript.finalized',
    createdAt: endedAt,
    payload: {
      sessionId: 'session-1',
      generation: 7,
      streamId: 'old-stream',
      segment: { id: 'tr_old', text: 'Old stream speech', startedAt, endedAt },
    },
  });
  const pool = {
    query: async (sql: string) => sql.includes('FROM channel_sessions AS session')
      ? { rows: [{
          ...contextRow,
          streamStatus: 'live',
          streamObservedAt: new Date(),
          streamId: 'current-stream',
        }] }
      : { rows: [] },
  } as unknown as Pool;

  await assert.rejects(
    new ChannelContextAssembler(pool).assemble(event),
    (error: unknown) => error instanceof ChannelContextAssemblyError && error.code === 'context_not_found',
  );
});

test('assembler fails closed when the session, broadcaster or active owner cannot be resolved', async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  await assert.rejects(
    new ChannelContextAssembler(pool).assemble(makeEvent()),
    (error: unknown) => error instanceof ChannelContextAssemblyError && error.code === 'context_not_found',
  );
});

test('assembler enforces history bounds and clamps persona text and values', async () => {
  assert.throws(
    () => new ChannelContextAssembler({} as Pool, { maxRecentMessages: 51 }),
    /Invalid channel context assembler configuration/,
  );
  assert.throws(
    () => new ChannelContextAssembler({} as Pool, { maxStreamMetadataAgeMs: 20_000 }),
    /Invalid channel context assembler configuration/,
  );

  const row = {
    ...contextRow,
    personaConfig: {
      config: {
        humorLevel: 999,
        chaosLevel: -10,
        customDirectives: 'x'.repeat(10_000),
        activeProfiles: Array.from({ length: 20 }, (_, index) => 'Profile ' + index),
        emoteDensity: 'invalid',
      },
    },
    participationConfig: {},
    settingsUpdatedAt: null,
    botAuthStatus: 'reauth_required',
  };
  const pool = {
    query: async (sql: string) => sql.includes('FROM channel_sessions AS session')
      ? { rows: [row] }
      : { rows: [] },
  } as unknown as Pool;

  const context = await new ChannelContextAssembler(pool, { maxRecentMessages: 1 }).assemble(makeEvent());
  assert.equal(context.persona.humorLevel, 100);
  assert.equal(context.persona.chaosLevel, 0);
  assert.equal(context.persona.customDirectives.length, 4_000);
  assert.equal(context.persona.activeProfiles.length, 12);
  assert.equal(context.persona.emoteDensity, 'moderate');
  assert.equal(context.participation.profile, 'standard');
  assert.equal(context.participation.quietUntil, null);
  assert.equal(context.participation.streamCompanionLimits, null);
  assert.equal(context.bot.authorizationStatus, 'reauth_required');
  assert.equal(context.recentChat.length, 1);
  assert.equal(context.settings.configured, false);
});
