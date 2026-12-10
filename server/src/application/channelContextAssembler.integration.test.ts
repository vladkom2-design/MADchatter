import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';

import { closeDatabase, pool } from '../db/client.js';
import { PostgresChannelStreamMetadataRepository, ChannelStreamMetadataRepositoryError } from '../chat/runtime/channelStreamMetadataRepository.js';
import type { RuntimeSessionIdentity } from '../chat/runtime/runtimeSessionRepository.js';
import { RuntimeWorkloadLeaseRepository } from '../chat/runtime/workloadLeaseRepository.js';
import { ChannelContextAssembler } from './channelContextAssembler.js';
import { ManualForgeContextAssembler } from './manualForgeContextAssembler.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerTwitchId = 'context-owner-' + suffix;
const botTwitchId = 'context-bot-' + suffix;
const broadcasterId = 'context-channel-' + suffix;
const leaseOwner = 'context-runtime-' + suffix;

let ownerId: string | null = null;
let accountId: string | null = null;
let channelId: string | null = null;
let sessionId: string | null = null;
let nextSessionId: string | null = null;
const eventIds: string[] = [];
const metadataEventIds: string[] = [];

function makeChatMessage(messageId: string, userId: string, login: string, name: string, text: string, timestamp: string, isMe = false) {
  return {
    eventSubMessageId: 'eventsub-' + messageId,
    messageId,
    broadcasterUserId: broadcasterId,
    broadcasterUserLogin: 'context_streamer',
    broadcasterUserName: 'Context Streamer',
    chatterUserId: userId,
    chatterUserLogin: login,
    chatterUserName: name,
    text,
    fragments: [],
    color: null,
    badges: [],
    messageType: 'text',
    timestamp,
    receivedAt: timestamp,
    reply: null,
    isMe,
  };
}

async function insertChatEvent(
  messageId: string,
  text: string,
  createdAt: Date,
  userId: string,
  login: string,
  name: string,
  isMe = false,
  target: { sessionId: string; generation: number } = { sessionId: sessionId!, generation: 1 },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload, created_at)
     VALUES ($1, 'channel_session', $2, 'twitch.chat.message.received', $3::jsonb, $4)`,
    [
      id,
      target.sessionId,
      JSON.stringify({
        sessionId: target.sessionId,
        generation: target.generation,
        eventSubMessageId: 'eventsub-' + messageId,
        chatMessageId: messageId,
        message: makeChatMessage(messageId, userId, login, name, text, createdAt.toISOString(), isMe),
      }),
      createdAt,
    ],
  );
  eventIds.push(id);
  return id;
}

after(async () => {
  if (eventIds.length) {
    await pool.query('DELETE FROM outbox_events WHERE id = ANY($1::uuid[])', [eventIds]).catch(() => undefined);
  }
  if (metadataEventIds.length) {
    await pool.query('DELETE FROM runtime_inbox WHERE event_id = ANY($1::text[])', [metadataEventIds]).catch(() => undefined);
  }
  if (sessionId || nextSessionId) {
    await pool.query(
      'DELETE FROM runtime_workload_lease_grants WHERE session_id = ANY($1::uuid[])',
      [[sessionId, nextSessionId].filter(Boolean)],
    ).catch(() => undefined);
    await pool.query(
      'DELETE FROM channel_sessions WHERE id = ANY($1::uuid[])',
      [[sessionId, nextSessionId].filter(Boolean)],
    ).catch(() => undefined);
  }
  if (channelId) await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  if (accountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('Channel context is assembled from persisted settings and earlier messages in its own session', async () => {
  const owner = await pool.query<{ id: string }>(
    `INSERT INTO app_users (twitch_user_id, login, display_name, role, status)
     VALUES ($1, $2, $3, 'owner', 'active') RETURNING id`,
    [ownerTwitchId, 'context_owner_' + suffix.slice(0, 10), 'Context Test Owner'],
  );
  ownerId = owner.rows[0]!.id;

  const account = await pool.query<{ id: string }>(
    `INSERT INTO twitch_accounts (
       owner_id, twitch_user_id, login, display_name, scopes,
       access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status
     ) VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'],
               $5, $6, 'integration-v1', 'active')
     RETURNING id`,
    [
      ownerId, botTwitchId, 'context_bot_' + suffix.slice(0, 10), 'Context Test Bot',
      Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh'),
    ],
  );
  accountId = account.rows[0]!.id;

  const channel = await pool.query<{ id: string }>(
    `INSERT INTO channels (broadcaster_id, login, display_name)
     VALUES ($1, 'context_streamer', 'Context Streamer') RETURNING id`,
    [broadcasterId],
  );
  channelId = channel.rows[0]!.id;

  const session = await pool.query<{ id: string }>(
    `INSERT INTO channel_sessions (
       channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, 'running', 'running', 'connected', 1, $3, NOW() + INTERVAL '5 minutes', NOW())
     RETURNING id`,
    [channelId, accountId, leaseOwner],
  );
  sessionId = session.rows[0]!.id;

  await pool.query(
    `INSERT INTO channel_settings (channel_id, language, persona_config, participation_config, ai_config)
     VALUES ($1, 'en', $2::jsonb, $3::jsonb, '{"enabled":true}'::jsonb)`,
    [
      channelId,
      JSON.stringify({
        botIdentityMode: 'custom',
        botIdentityStory: 'A familiar member of this community.',
        config: {
          humorLevel: 68,
          chaosLevel: 22,
          activeProfiles: ['Analyst'],
          primaryProfile: 'Analyst',
          customDirectives: 'Do not interrupt active human conversations.',
        },
      }),
      JSON.stringify({
        profile: 'standard',
        manualMode: 'quiet',
        awarenessEnabled: true,
        globalStop: false,
      }),
    ],
  );

  const runtimeIdentity: RuntimeSessionIdentity = {
    id: sessionId!,
    channelId: channelId!,
    twitchAccountId: accountId!,
    broadcasterUserId: broadcasterId,
    generation: 1,
    leaseOwner,
    leaseUntil: new Date(Date.now() + 5 * 60_000),
    desiredState: 'running',
  };
  const workloadLeaseRepository = new RuntimeWorkloadLeaseRepository(pool);
  const workloadLease = await workloadLeaseRepository.claim({
    session: runtimeIdentity,
    workloadType: 'eventsub_ingress',
    ownerId: 'eventsub-' + suffix,
    leaseTtlMs: 30_000,
  });
  assert.ok(workloadLease);

  const metadataRepository = new PostgresChannelStreamMetadataRepository(pool);
  const liveSnapshot = {
    broadcasterId,
    streamStatus: 'live' as const,
    streamId: 'stream-' + suffix,
    streamType: 'live',
    streamTitle: 'A live integration stream',
    streamCategoryId: '509658',
    streamCategoryName: 'Just Chatting',
    streamLanguage: 'ru',
    streamStartedAt: new Date(Date.now() - 60_000).toISOString(),
    viewerCount: 321,
    streamTags: ['integration', 'live'],
    channelTitle: 'Channel fallback title',
    channelCategoryId: '509658',
    channelCategoryName: 'Just Chatting',
    broadcasterLanguage: 'ru',
    channelTags: ['channel-tag'],
    contentClassificationLabels: ['Mature'],
    observedAt: new Date().toISOString(),
  };
  await metadataRepository.saveSnapshot(runtimeIdentity, liveSnapshot);
  await assert.rejects(
    metadataRepository.saveSnapshot(runtimeIdentity, {
      ...liveSnapshot,
      streamTitle: 'Older snapshot must not replace the current one',
      observedAt: new Date(Date.now() - 60_000).toISOString(),
    }),
    (error: unknown) => error instanceof ChannelStreamMetadataRepositoryError && error.code === 'session_lease_lost',
  );
  const persistedSnapshot = await pool.query<{ stream_title: string }>(
    'SELECT stream_title FROM channel_stream_snapshots WHERE channel_id = $1',
    [channelId],
  );
  assert.equal(persistedSnapshot.rows[0]?.stream_title, 'A live integration stream');

  await assert.rejects(
    metadataRepository.saveSnapshot(runtimeIdentity, {
      ...liveSnapshot,
      streamTags: Array.from({ length: 21 }, (_, index) => 'tag-' + index),
    }),
    (error: unknown) => error instanceof ChannelStreamMetadataRepositoryError && error.code === 'invalid_snapshot',
  );
  await assert.rejects(
    metadataRepository.saveSnapshot({ ...runtimeIdentity, generation: 2 }, liveSnapshot),
    (error: unknown) => error instanceof ChannelStreamMetadataRepositoryError && error.code === 'session_lease_lost',
  );

  // A stale worker with the correct generation but wrong lease owner must not
  // be able to overwrite the current snapshot, even with a newer observation.
  await assert.rejects(
    metadataRepository.saveSnapshot(
      { ...runtimeIdentity, leaseOwner: leaseOwner + '-stale-worker' },
      {
        ...liveSnapshot,
        streamTitle: 'Wrong lease owner must not replace the current snapshot',
        observedAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ),
    (error: unknown) => error instanceof ChannelStreamMetadataRepositoryError && error.code === 'session_lease_lost',
  );
  const snapshotAfterWrongLease = await pool.query<{ stream_title: string }>(
    'SELECT stream_title FROM channel_stream_snapshots WHERE channel_id = $1',
    [channelId],
  );
  assert.equal(snapshotAfterWrongLease.rows[0]?.stream_title, 'A live integration stream');

  const olderTime = new Date(Date.now() - 60_000);
  const currentTime = new Date();
  await insertChatEvent(
    'older-' + suffix, 'Earlier chat message', olderTime,
    'viewer-' + suffix, 'viewer', 'Viewer',
  );
  const currentEventId = await insertChatEvent(
    'current-' + suffix, 'Message that triggered assembly', currentTime,
    botTwitchId, 'context_bot_' + suffix.slice(0, 10), 'Context Test Bot', true,
  );

  const eventResult = await pool.query<{
    id: string;
    aggregate_type: string;
    aggregate_id: string;
    event_type: string;
    payload: unknown;
    created_at: Date;
  }>(
    `SELECT id, aggregate_type, aggregate_id, event_type, payload, created_at
       FROM outbox_events WHERE id = $1`,
    [currentEventId],
  );
  const source = eventResult.rows[0]!;
  const context = await new ChannelContextAssembler(pool).assemble({
    id: source.id,
    aggregateType: source.aggregate_type,
    aggregateId: source.aggregate_id,
    eventType: source.event_type,
    payload: source.payload,
    createdAt: source.created_at.toISOString(),
    attemptCount: 1,
  });

  assert.equal(context.channel.id, channelId);
  assert.equal(context.channel.language, 'en');
  assert.equal(context.session.id, sessionId);
  assert.equal(context.persona.identityMode, 'custom');
  assert.equal(context.persona.identityStory, 'A familiar member of this community.');
  assert.equal(context.persona.humorLevel, 68);
  assert.equal(context.persona.primaryProfile, 'Analyst');
  assert.equal(context.participation.manualMode, 'quiet');
  assert.equal(context.ai.enabled, true);

  const manualContext = await new ManualForgeContextAssembler(pool).assemble({
    ownerId: ownerId!,
    channelId: channelId!,
    sessionId: sessionId!,
    generation: 1,
    leaseOwner,
  });
  assert.equal(manualContext.ownerId, ownerId);
  assert.equal(manualContext.channel.id, channelId);
  assert.equal(manualContext.session.id, sessionId);
  assert.equal(manualContext.session.generation, 1);
  assert.equal(manualContext.bot.authorizationStatus, 'active');
  assert.equal(manualContext.session.chatStatus, 'connected');
  assert.equal(manualContext.recentChat.length, 2);
  assert.equal(manualContext.memory.schemaVersion, 1);
  assert.ok(manualContext.memory.contextBlock.length > 0);

  await assert.rejects(
    new ManualForgeContextAssembler(pool).assemble({
      ownerId: randomUUID(),
      channelId: channelId!,
      sessionId: sessionId!,
      generation: 1,
      leaseOwner,
    }),
    (error: unknown) =>
      error instanceof Error && 'code' in error &&
      (error as { code: string }).code === 'runtime_session_unavailable',
  );

  assert.equal(context.recentChat.length, 2);
  assert.equal(context.recentChat[0]?.text, 'Earlier chat message');
  assert.equal(context.recentChat[1]?.text, 'Message that triggered assembly');
  assert.equal(context.recentChat[1]?.role, 'bot');
  assert.equal(context.streamMetadata.availability, 'live');
  assert.equal(context.streamMetadata.title, 'A live integration stream');
  assert.equal(context.streamMetadata.category, 'Just Chatting');
  assert.equal(context.streamMetadata.viewerCount, 321);
  assert.deepEqual(context.streamMetadata.tags, ['integration', 'live']);
  assert.equal(context.streamMetadata.channelTitle, 'Channel fallback title');

  await pool.query(
    `UPDATE channel_stream_snapshots SET observed_at = NOW() - INTERVAL '10 minutes' WHERE channel_id = $1`,
    [channelId],
  );
  const staleContext = await new ChannelContextAssembler(pool).assemble({
    id: source.id, aggregateType: source.aggregate_type, aggregateId: source.aggregate_id,
    eventType: source.event_type, payload: source.payload, createdAt: source.created_at.toISOString(), attemptCount: 1,
  });
  assert.equal(staleContext.streamMetadata.availability, 'unknown');
  assert.equal(staleContext.streamMetadata.title, null);

  await metadataRepository.saveSnapshot(runtimeIdentity, {
    ...liveSnapshot,
    streamStatus: 'offline',
    streamId: null,
    streamType: null,
    streamTitle: null,
    streamCategoryId: null,
    streamCategoryName: null,
    streamLanguage: null,
    streamStartedAt: null,
    viewerCount: null,
    streamTags: [],
    channelTitle: 'Offline channel title',
    channelCategoryId: '509658',
    channelCategoryName: 'Last known category',
    observedAt: new Date().toISOString(),
  });
  const offlineContext = await new ChannelContextAssembler(pool).assemble({
    id: source.id, aggregateType: source.aggregate_type, aggregateId: source.aggregate_id,
    eventType: source.event_type, payload: source.payload, createdAt: source.created_at.toISOString(), attemptCount: 1,
  });
  assert.equal(offlineContext.streamMetadata.availability, 'offline');
  assert.equal(offlineContext.streamMetadata.title, null);
  assert.equal(offlineContext.streamMetadata.channelTitle, 'Offline channel title');
  assert.equal(offlineContext.streamMetadata.channelCategory, 'Last known category');
  assert.equal(offlineContext.streamMetadata.viewerCount, null);
  assert.deepEqual(offlineContext.streamMetadata.tags, []);

  // EventSub receipt and authoritative Helix snapshot commit atomically.
  const eventSubMessageId = 'eventsub-metadata-' + suffix;
  const durableEventId = 'twitch:eventsub:stream-metadata:' + eventSubMessageId;
  metadataEventIds.push(durableEventId);
  const eventSnapshot = {
    ...liveSnapshot,
    streamTitle: 'Refreshed by EventSub reconciliation',
    viewerCount: 456,
    observedAt: new Date(Date.now() + 1_000).toISOString(),
  };
  assert.equal(
    await metadataRepository.saveSnapshotForEvent(
      runtimeIdentity, eventSnapshot, eventSubMessageId, 'stream.online', workloadLease,
    ),
    'accepted',
  );
  assert.equal(await metadataRepository.hasProcessedEvent(eventSubMessageId), true);
  assert.equal(
    await metadataRepository.saveSnapshotForEvent(
      runtimeIdentity,
      { ...eventSnapshot, streamTitle: 'Duplicate must not overwrite the accepted snapshot',
        observedAt: new Date(Date.now() + 2_000).toISOString() },
      eventSubMessageId,
      'stream.online',
      workloadLease,
    ),
    'duplicate',
  );
  const eventPersistedSnapshot = await pool.query<{ stream_title: string; viewer_count: number }>(
    'SELECT stream_title, viewer_count FROM channel_stream_snapshots WHERE channel_id = $1',
    [channelId],
  );
  assert.equal(eventPersistedSnapshot.rows[0]?.stream_title, 'Refreshed by EventSub reconciliation');
  assert.equal(eventPersistedSnapshot.rows[0]?.viewer_count, 456);
  const eventRefreshedContext = await new ChannelContextAssembler(pool).assemble({
    id: source.id, aggregateType: source.aggregate_type, aggregateId: source.aggregate_id,
    eventType: source.event_type, payload: source.payload,
    createdAt: source.created_at.toISOString(), attemptCount: 1,
  });
  assert.equal(eventRefreshedContext.streamMetadata.title, 'Refreshed by EventSub reconciliation');
  assert.equal(eventRefreshedContext.streamMetadata.viewerCount, 456);

  const staleEventMessageId = 'eventsub-stale-metadata-' + suffix;
  metadataEventIds.push('twitch:eventsub:stream-metadata:' + staleEventMessageId);
  assert.equal(
    await metadataRepository.saveSnapshotForEvent(
      { ...runtimeIdentity, leaseOwner: leaseOwner + '-stale-worker' },
      { ...eventSnapshot, streamTitle: 'Stale worker must not be accepted',
        observedAt: new Date(Date.now() + 3_000).toISOString() },
      staleEventMessageId,
      'channel.update',
      workloadLease,
    ),
    'stale_generation',
  );
  assert.equal(await metadataRepository.hasProcessedEvent(staleEventMessageId), true);

  const rejectedEventMessageId = 'eventsub-invalid-metadata-' + suffix;
  await assert.rejects(
    metadataRepository.saveSnapshotForEvent(
      runtimeIdentity,
      { ...eventSnapshot, streamTags: Array.from({ length: 21 }, (_, index) => 'tag-' + index) },
      rejectedEventMessageId,
      'channel.update',
      workloadLease,
    ),
    (error: unknown) => error instanceof ChannelStreamMetadataRepositoryError && error.code === 'invalid_event',
  );
  assert.equal(await metadataRepository.hasProcessedEvent(rejectedEventMessageId), false);

  // A new Runtime generation must not inherit the previous generation's snapshot.
  await pool.query(
    `UPDATE channel_sessions
        SET desired_state = 'stopped', runtime_status = 'stopped', chat_status = 'disconnected',
            stopped_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [sessionId],
  );
  const nextSession = await pool.query<{ id: string }>(
    `INSERT INTO channel_sessions (
       channel_id, twitch_account_id, desired_state, runtime_status, chat_status,
       generation, lease_owner, lease_until, started_at
     ) VALUES ($1, $2, 'running', 'running', 'connected', 2, $3,
               NOW() + INTERVAL '5 minutes', NOW())
     RETURNING id`,
    [channelId, accountId, leaseOwner + '-next'],
  );
  nextSessionId = nextSession.rows[0]!.id;
  const nextEventId = await insertChatEvent(
    'next-generation-' + suffix, 'Message in the new Runtime generation', new Date(),
    botTwitchId, 'context_bot_' + suffix.slice(0, 10), 'Context Test Bot', true,
    { sessionId: nextSessionId, generation: 2 },
  );
  const nextEventResult = await pool.query<{
    id: string;
    aggregate_type: string;
    aggregate_id: string;
    event_type: string;
    payload: unknown;
    created_at: Date;
  }>(
    `SELECT id, aggregate_type, aggregate_id, event_type, payload, created_at
       FROM outbox_events WHERE id = $1`,
    [nextEventId],
  );
  const nextSource = nextEventResult.rows[0]!;
  const nextContext = await new ChannelContextAssembler(pool).assemble({
    id: nextSource.id,
    aggregateType: nextSource.aggregate_type,
    aggregateId: nextSource.aggregate_id,
    eventType: nextSource.event_type,
    payload: nextSource.payload,
    createdAt: nextSource.created_at.toISOString(),
    attemptCount: 1,
  });
  assert.equal(nextContext.session.generation, 2);
  assert.equal(nextContext.streamMetadata.availability, 'not_collected');
  assert.equal(nextContext.streamMetadata.title, null);
  assert.equal(context.settings.configured, true);
});
