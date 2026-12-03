import { sql } from 'drizzle-orm';
import { bigint, boolean, char, check, customType, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid, primaryKey, foreignKey } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const appUsers = pgTable('app_users', {
  id: uuid('id').primaryKey().defaultRandom(),
  twitchUserId: text('twitch_user_id').notNull(),
  login: text('login').notNull(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('owner'),
  status: text('status').notNull().default('active'),
  ...timestamps,
}, (table) => [
  uniqueIndex('app_users_twitch_user_id_uq').on(table.twitchUserId),
  check('app_users_role_check', sql`${table.role} IN ('owner', 'admin')`),
  check('app_users_status_check', sql`${table.status} IN ('active', 'disabled')`),
]);

export const twitchAccounts = pgTable('twitch_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'restrict' }),
  twitchUserId: text('twitch_user_id').notNull(),
  login: text('login').notNull(),
  displayName: text('display_name').notNull(),
  scopes: text('scopes').array().notNull().default(sql`ARRAY[]::text[]`),
  accessTokenCiphertext: bytea('access_token_ciphertext').notNull(),
  refreshTokenCiphertext: bytea('refresh_token_ciphertext').notNull(),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
  encryptionKeyVersion: text('encryption_key_version').notNull(),
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  authStatus: text('auth_status').$type<'active' | 'reauth_required'>().notNull().default('active'),
  reauthRequiredAt: timestamp('reauth_required_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('twitch_accounts_twitch_user_id_uq').on(table.twitchUserId),
  index('twitch_accounts_owner_id_idx').on(table.ownerId),
  index('twitch_accounts_auth_validation_idx')
    .on(table.authStatus, table.updatedAt)
    .where(sql`${table.revokedAt} IS NULL AND ${table.authStatus} = 'active'`),
  check('twitch_accounts_auth_status_check', sql`${table.authStatus} IN ('active', 'reauth_required')`),
]);

export const webSessions = pgTable('web_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  tokenHash: bytea('token_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  userAgentHash: bytea('user_agent_hash'),
}, (table) => [
  uniqueIndex('web_sessions_token_hash_uq').on(table.tokenHash),
  index('web_sessions_owner_expires_idx').on(table.ownerId, table.expiresAt),
]);

export const ownerGenerationProviderConfigs = pgTable('owner_generation_provider_configs', {
  ownerId: uuid('owner_id').primaryKey().references(() => appUsers.id, { onDelete: 'cascade' }),
  provider: text('provider').$type<'openai' | 'openai-compatible' | 'gemini' | 'anthropic'>().notNull(),
  model: text('model').notNull(),
  baseUrl: text('base_url'),
  apiKeyCiphertext: bytea('api_key_ciphertext').notNull(),
  encryptionKeyVersion: text('encryption_key_version').notNull(),
  visionEnabled: boolean('vision_enabled').notNull().default(false),
  timeoutMs: integer('timeout_ms').notNull().default(45_000),
  healthState: text('health_state').$type<'not_checked' | 'ready' | 'unavailable'>().notNull().default('not_checked'),
  healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
  lastSafeErrorCode: text('last_safe_error_code'),
  ...timestamps,
}, (table) => [
  index('owner_generation_provider_configs_updated_idx').on(table.updatedAt.desc()),
  check('owner_generation_provider_configs_provider_check', sql`${table.provider} IN ('openai', 'openai-compatible', 'gemini', 'anthropic')`),
  check('owner_generation_provider_configs_model_check', sql`length(btrim(${table.model})) BETWEEN 1 AND 200`),
  check('owner_generation_provider_configs_key_version_check', sql`length(btrim(${table.encryptionKeyVersion})) BETWEEN 1 AND 64`),
  check('owner_generation_provider_configs_secret_check', sql`octet_length(${table.apiKeyCiphertext}) BETWEEN 29 AND 4200`),
  check('owner_generation_provider_configs_timeout_check', sql`${table.timeoutMs} BETWEEN 1000 AND 180000`),
  check('owner_generation_provider_configs_health_state_check', sql`${table.healthState} IN ('not_checked', 'ready', 'unavailable')`),
  check('owner_generation_provider_configs_health_error_check', sql`${table.lastSafeErrorCode} IS NULL OR length(${table.lastSafeErrorCode}) BETWEEN 1 AND 80`),
  check('owner_generation_provider_configs_base_url_check', sql`(${table.provider} = 'openai-compatible' AND ${table.baseUrl} IS NOT NULL AND length(btrim(${table.baseUrl})) BETWEEN 1 AND 2048) OR (${table.provider} <> 'openai-compatible' AND ${table.baseUrl} IS NULL)`),
]);

export const channels = pgTable('channels', {
  id: uuid('id').primaryKey().defaultRandom(),
  broadcasterId: text('broadcaster_id').notNull(),
  login: text('login').notNull(),
  displayName: text('display_name').notNull(),
  profileImageUrl: text('profile_image_url'),
  ...timestamps,
}, (table) => [
  uniqueIndex('channels_broadcaster_id_uq').on(table.broadcasterId),
  uniqueIndex('channels_login_lower_uq').on(sql`lower(${table.login})`),
]);

export const channelSettings = pgTable('channel_settings', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  language: text('language').notNull().default('ru'),
  personaConfig: jsonb('persona_config').notNull().default(sql`'{}'::jsonb`),
  participationConfig: jsonb('participation_config').notNull().default(sql`'{}'::jsonb`),
  mediaConfig: jsonb('media_config').notNull().default(sql`'{}'::jsonb`),
  aiConfig: jsonb('ai_config').notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const channelSessions = pgTable('channel_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'restrict' }),
  twitchAccountId: uuid('twitch_account_id').notNull().references(() => twitchAccounts.id, { onDelete: 'restrict' }),
  desiredState: text('desired_state').notNull().default('stopped'),
  runtimeStatus: text('runtime_status').notNull().default('stopped'),
  chatStatus: text('chat_status').notNull().default('disconnected'),
  mediaStatus: text('media_status').notNull().default('offline'),
  decisionStatus: text('decision_status').notNull().default('idle'),
  responseStatus: text('response_status').notNull().default('idle'),
  generation: bigint('generation', { mode: 'number' }).notNull().default(0),
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  lastErrorCode: text('last_error_code'),
  lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  index('channel_sessions_desired_lease_idx').on(table.desiredState, table.leaseUntil),
  index('channel_sessions_channel_created_idx').on(table.channelId, table.createdAt),
  uniqueIndex('channel_sessions_one_running_per_channel_uq').on(table.channelId).where(sql`${table.desiredState} = 'running'`),
  check('channel_sessions_desired_state_check', sql`${table.desiredState} IN ('running', 'stopped')`),
  check('channel_sessions_generation_check', sql`${table.generation} >= 0`),
]);

export const sessionEvents = pgTable('session_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  channelSessionId: uuid('channel_session_id').notNull().references(() => channelSessions.id, { onDelete: 'cascade' }),
  eventType: text('event_type').notNull(),
  severity: text('severity').notNull().default('info'),
  code: text('code').notNull(),
  safeMessage: text('safe_message').notNull(),
  metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('session_events_session_created_idx').on(table.channelSessionId, table.createdAt.desc().nullsFirst()),
  check('session_events_severity_check', sql`${table.severity} IN ('debug', 'info', 'warn', 'error')`),
]);

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  aggregateType: text('aggregate_type').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  attemptCount: bigint('attempt_count', { mode: 'number' }).notNull().default(0),
}, (table) => [
  index('outbox_events_pending_idx').on(table.createdAt).where(sql`${table.publishedAt} IS NULL`),
  index('outbox_events_session_chat_cursor_idx').on(table.aggregateId, table.createdAt, table.id)
    .where(sql`${table.aggregateType} = 'channel_session' AND ${table.eventType} = 'twitch.chat.message.received'`),
  check('outbox_events_attempt_count_check', sql`${table.attemptCount} >= 0`),
]);

export const outboxConsumerDeliveries = pgTable('outbox_consumer_deliveries', {
  consumerName: text('consumer_name').notNull(),
  outboxEventId: uuid('outbox_event_id').notNull().references(() => outboxEvents.id, { onDelete: 'cascade' }),
  status: text('status').$type<'pending' | 'processing' | 'delivered' | 'dead_letter'>().notNull().default('pending'),
  attemptCount: bigint('attempt_count', { mode: 'number' }).notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  claimToken: uuid('claim_token'),
  leaseEpoch: bigint('lease_epoch', { mode: 'bigint' }).notNull().default(sql`0`),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
  lastErrorCode: text('last_error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'outbox_consumer_deliveries_pkey', columns: [table.consumerName, table.outboxEventId] }),
  index('outbox_consumer_deliveries_pending_idx').on(table.consumerName, table.availableAt, table.outboxEventId)
    .where(sql`\${table.status} = 'pending'`),
  index('outbox_consumer_deliveries_expired_lease_idx').on(table.consumerName, table.leaseUntil)
    .where(sql`\${table.status} = 'processing'`),
  check('outbox_consumer_deliveries_status_check', sql`\${table.status} IN ('pending', 'processing', 'delivered', 'dead_letter')`),
  check('outbox_consumer_deliveries_attempt_count_check', sql`\${table.attemptCount} >= 0`),
  check('outbox_consumer_deliveries_lease_check', sql`(\${table.status} = 'processing' AND \${table.leaseOwner} IS NOT NULL AND \${table.leaseUntil} IS NOT NULL AND \${table.claimToken} IS NOT NULL AND \${table.leaseEpoch} >= 1) OR (\${table.status} <> 'processing' AND \${table.leaseOwner} IS NULL AND \${table.leaseUntil} IS NULL AND \${table.claimToken} IS NULL)`),
  check('outbox_consumer_deliveries_lease_epoch_check', sql`\${table.leaseEpoch} >= 0`),
  check('outbox_consumer_deliveries_delivered_check', sql`(\${table.status} = 'delivered' AND \${table.deliveredAt} IS NOT NULL) OR (\${table.status} <> 'delivered' AND \${table.deliveredAt} IS NULL)`),
  check('outbox_consumer_deliveries_dead_letter_check', sql`(\${table.status} = 'dead_letter' AND \${table.deadLetteredAt} IS NOT NULL) OR (\${table.status} <> 'dead_letter' AND \${table.deadLetteredAt} IS NULL)`),
]);


export const channelDecisions = pgTable('channel_decisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  outboxEventId: uuid('outbox_event_id').notNull().unique().references(() => outboxEvents.id, { onDelete: 'cascade' }),
  channelSessionId: uuid('channel_session_id').notNull().references(() => channelSessions.id, { onDelete: 'cascade' }),
  sessionGeneration: bigint('session_generation', { mode: 'number' }).notNull(),
  status: text('status').$type<'evaluating' | 'suppressed' | 'intent_created' | 'indeterminate'>().notNull().default('evaluating'),
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  action: text('action'),
  confidence: numeric('confidence', { precision: 4, scale: 3 }),
  reasonCode: text('reason_code'),
  decisionPayload: jsonb('decision_payload').notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('channel_decisions_session_created_idx').on(table.channelSessionId, table.createdAt.desc()),
  check('channel_decisions_generation_check', sql`${table.sessionGeneration} >= 1`),
  check('channel_decisions_status_check', sql`${table.status} IN ('evaluating', 'suppressed', 'intent_created', 'indeterminate')`),
  check('channel_decisions_confidence_check', sql`${table.confidence} IS NULL OR ${table.confidence} BETWEEN 0 AND 1`),
  check('channel_decisions_lease_check', sql`(${table.status} = 'evaluating' AND ${table.leaseOwner} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL) OR (${table.status} <> 'evaluating' AND ${table.leaseOwner} IS NULL AND ${table.leaseUntil} IS NULL)`),
]);

export const responseSendIntents = pgTable('response_send_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  decisionId: uuid('decision_id').notNull().unique().references(() => channelDecisions.id, { onDelete: 'cascade' }),
  outboxEventId: uuid('outbox_event_id').notNull().unique().references(() => outboxEvents.id, { onDelete: 'cascade' }),
  channelSessionId: uuid('channel_session_id').notNull().references(() => channelSessions.id, { onDelete: 'cascade' }),
  sessionGeneration: bigint('session_generation', { mode: 'number' }).notNull(),
  message: text('message').notNull(),
  contentHash: char('content_hash', { length: 64 }).notNull(),
  directlyAddressed: boolean('directly_addressed').notNull().default(false),
  status: text('status').$type<'pending' | 'dispatching' | 'sent' | 'dropped' | 'unknown' | 'cancelled'>().notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  twitchMessageId: text('twitch_message_id'),
  lastErrorCode: text('last_error_code'),
  dispatchStartedAt: timestamp('dispatch_started_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('response_send_intents_session_content_uq')
    .on(table.channelSessionId, table.sessionGeneration, table.contentHash)
    .where(sql`${table.status} <> 'cancelled'`),
  index('response_send_intents_pending_idx')
    .on(table.channelSessionId, table.sessionGeneration, table.createdAt, table.id)
    .where(sql`${table.status} = 'pending'`),
  index('response_send_intents_dispatch_lease_idx').on(table.leaseUntil)
    .where(sql`${table.status} = 'dispatching'`),
  check('response_send_intents_generation_check', sql`${table.sessionGeneration} >= 1`),
  check('response_send_intents_message_check', sql`length(${table.message}) BETWEEN 1 AND 500`),
  check('response_send_intents_attempt_count_check', sql`${table.attemptCount} BETWEEN 0 AND 1`),
  check('response_send_intents_status_check', sql`${table.status} IN ('pending', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled')`),
  check('response_send_intents_lease_check', sql`(${table.status} = 'dispatching' AND ${table.leaseOwner} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL) OR (${table.status} <> 'dispatching' AND ${table.leaseOwner} IS NULL AND ${table.leaseUntil} IS NULL)`),
  check('response_send_intents_sent_check', sql`(${table.status} = 'sent' AND ${table.sentAt} IS NOT NULL AND ${table.twitchMessageId} IS NOT NULL) OR (${table.status} <> 'sent' AND ${table.sentAt} IS NULL AND ${table.twitchMessageId} IS NULL)`),
]);


export const twitchChatSendLanes = pgTable('twitch_chat_send_lanes', {
  botUserId: text('bot_user_id').primaryKey(),
  lastSequence: bigint('last_sequence', { mode: 'bigint' }).notNull().default(0n),
  activeMessageId: uuid('active_message_id'),
  leaseOwner: text('lease_owner'),
  claimToken: uuid('claim_token'),
  leaseEpoch: bigint('lease_epoch', { mode: 'bigint' }).notNull().default(0n),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  check('twitch_chat_send_lanes_bot_user_check', sql`length(btrim(${table.botUserId})) BETWEEN 1 AND 64`),
  check('twitch_chat_send_lanes_sequence_check', sql`${table.lastSequence} >= 0`),
  check('twitch_chat_send_lanes_epoch_check', sql`${table.leaseEpoch} >= 0`),
  check('twitch_chat_send_lanes_lease_check', sql`(${table.activeMessageId} IS NULL AND ${table.leaseOwner} IS NULL AND ${table.claimToken} IS NULL AND ${table.leaseUntil} IS NULL) OR (${table.activeMessageId} IS NOT NULL AND ${table.leaseOwner} IS NOT NULL AND ${table.claimToken} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL AND ${table.leaseEpoch} >= 1)`),
]);

export const twitchChatSendQueue = pgTable('twitch_chat_send_queue', {
  id: uuid('id').primaryKey().defaultRandom(),
  botUserId: text('bot_user_id').notNull(),
  broadcasterUserId: text('broadcaster_user_id').notNull(),
  channelSessionId: uuid('channel_session_id').notNull().references(() => channelSessions.id, { onDelete: 'cascade' }),
  sessionGeneration: bigint('session_generation', { mode: 'number' }).notNull(),
  sequenceNumber: bigint('sequence_number', { mode: 'bigint' }).notNull(),
  sourceType: text('source_type').$type<'manual' | 'ai'>().notNull(),
  sourceId: uuid('source_id').notNull(),
  responseSendIntentId: uuid('response_send_intent_id').unique().references(() => responseSendIntents.id, { onDelete: 'cascade' }),
  message: text('message').notNull(),
  replyParentMessageId: text('reply_parent_message_id'),
  status: text('status').$type<'queued' | 'dispatching' | 'sent' | 'dropped' | 'unknown' | 'cancelled'>().notNull().default('queued'),
  attemptCount: integer('attempt_count').notNull().default(0),
  leaseOwner: text('lease_owner'),
  claimToken: uuid('claim_token'),
  leaseEpoch: bigint('lease_epoch', { mode: 'bigint' }).notNull().default(0n),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  dispatchStartedAt: timestamp('dispatch_started_at', { withTimezone: true }),
  twitchMessageId: text('twitch_message_id'),
  lastErrorCode: text('last_error_code'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  uniqueIndex('twitch_chat_send_queue_bot_sequence_uq').on(table.botUserId, table.sequenceNumber),
  uniqueIndex('twitch_chat_send_queue_bot_source_uq').on(table.botUserId, table.sourceType, table.sourceId),
  index('twitch_chat_send_queue_pending_idx').on(table.botUserId, table.sequenceNumber)
    .where(sql`${table.status} = 'queued'`),
  index('twitch_chat_send_queue_active_lease_idx').on(table.botUserId, table.leaseUntil)
    .where(sql`${table.status} = 'dispatching'`),
  index('twitch_chat_send_queue_session_idx').on(table.channelSessionId, table.sessionGeneration, table.sequenceNumber),
  check('twitch_chat_send_queue_bot_user_check', sql`length(btrim(${table.botUserId})) BETWEEN 1 AND 64`),
  check('twitch_chat_send_queue_broadcaster_check', sql`length(btrim(${table.broadcasterUserId})) BETWEEN 1 AND 64`),
  check('twitch_chat_send_queue_generation_check', sql`${table.sessionGeneration} >= 1`),
  check('twitch_chat_send_queue_sequence_check', sql`${table.sequenceNumber} >= 1`),
  check('twitch_chat_send_queue_source_check', sql`${table.sourceType} IN ('manual', 'ai')`),
  check('twitch_chat_send_queue_source_link_check', sql`(${table.sourceType} = 'manual' AND ${table.responseSendIntentId} IS NULL) OR (${table.sourceType} = 'ai' AND ${table.responseSendIntentId} IS NOT NULL AND ${table.sourceId} = ${table.responseSendIntentId})`),
  check('twitch_chat_send_queue_message_check', sql`length(${table.message}) BETWEEN 1 AND 500`),
  check('twitch_chat_send_queue_attempt_check', sql`${table.attemptCount} BETWEEN 0 AND 1`),
  check('twitch_chat_send_queue_epoch_check', sql`${table.leaseEpoch} >= 0`),
  check('twitch_chat_send_queue_status_check', sql`${table.status} IN ('queued', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled')`),
  check('twitch_chat_send_queue_lease_check', sql`(${table.status} = 'dispatching' AND ${table.leaseOwner} IS NOT NULL AND ${table.claimToken} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL AND ${table.leaseEpoch} >= 1) OR (${table.status} <> 'dispatching' AND ${table.leaseOwner} IS NULL AND ${table.claimToken} IS NULL AND ${table.leaseUntil} IS NULL)`),
  check('twitch_chat_send_queue_sent_check', sql`(${table.status} = 'sent' AND ${table.sentAt} IS NOT NULL AND ${table.twitchMessageId} IS NOT NULL) OR (${table.status} <> 'sent' AND ${table.sentAt} IS NULL AND ${table.twitchMessageId} IS NULL)`),
  check('twitch_chat_send_queue_not_dispatched_check', sql`(${table.status} <> 'queued') OR ${table.dispatchStartedAt} IS NULL`),
]);

export const runtimeInbox = pgTable('runtime_inbox', {
  eventId: text('event_id').primaryKey(),
  consumer: text('consumer').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  resultCode: text('result_code').notNull(),
});

export const channelStreamSnapshots = pgTable('channel_stream_snapshots', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => channelSessions.id, { onDelete: 'cascade' }),
  sessionGeneration: bigint('session_generation', { mode: 'number' }).notNull(),
  broadcasterId: text('broadcaster_id').notNull(),
  streamStatus: text('stream_status').notNull(),
  streamId: text('stream_id'),
  streamType: text('stream_type'),
  streamTitle: text('stream_title'),
  streamCategoryId: text('stream_category_id'),
  streamCategoryName: text('stream_category_name'),
  streamLanguage: text('stream_language'),
  streamStartedAt: timestamp('stream_started_at', { withTimezone: true }),
  viewerCount: integer('viewer_count'),
  streamTags: text('stream_tags').array().notNull().default(sql`ARRAY[]::text[]`),
  channelTitle: text('channel_title'),
  channelCategoryId: text('channel_category_id'),
  channelCategoryName: text('channel_category_name'),
  broadcasterLanguage: text('broadcaster_language'),
  channelTags: text('channel_tags').array().notNull().default(sql`ARRAY[]::text[]`),
  contentClassificationLabels: text('content_classification_labels').array().notNull().default(sql`ARRAY[]::text[]`),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  ...timestamps,
}, (table) => [
  index('channel_stream_snapshots_observed_idx').on(table.observedAt.desc()),
  check('channel_stream_snapshots_generation_check', sql`${table.sessionGeneration} >= 1`),
  check('channel_stream_snapshots_status_check', sql`${table.streamStatus} IN ('live', 'offline')`),
  check('channel_stream_snapshots_viewers_check', sql`${table.viewerCount} IS NULL OR ${table.viewerCount} >= 0`),
  check('channel_stream_snapshots_stream_shape_check', sql`(${table.streamStatus} = 'live' AND ${table.streamId} IS NOT NULL AND ${table.streamType} = 'live') OR (${table.streamStatus} = 'offline' AND ${table.streamId} IS NULL AND ${table.streamType} IS NULL AND ${table.streamTitle} IS NULL AND ${table.streamCategoryId} IS NULL AND ${table.streamCategoryName} IS NULL AND ${table.streamLanguage} IS NULL AND ${table.streamStartedAt} IS NULL AND ${table.viewerCount} IS NULL AND cardinality(${table.streamTags}) = 0)`),
]);


export const runtimeWorkloadLeaseCounters = pgTable('runtime_workload_lease_counters', {
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  workloadType: text('workload_type').notNull(),
  lastFencingToken: bigint('last_fencing_token', { mode: 'bigint' }).notNull().default(0n),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'runtime_workload_lease_counters_pkey', columns: [table.channelId, table.workloadType] }),
  check('runtime_workload_lease_counters_workload_type_check', sql.raw("workload_type ~ '^[a-z][a-z0-9_]{0,63}$'")),
  check('runtime_workload_lease_counters_fence_check', sql.raw('last_fencing_token >= 0')),
]);

export const runtimeWorkloadLeaseGrants = pgTable('runtime_workload_lease_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => channelSessions.id, { onDelete: 'restrict' }),
  sessionGeneration: bigint('session_generation', { mode: 'number' }).notNull(),
  workloadType: text('workload_type').notNull(),
  ownerId: text('owner_id').notNull(),
  parentLeaseOwner: text('parent_lease_owner').notNull(),
  fencingToken: bigint('fencing_token', { mode: 'bigint' }).notNull(),
  status: text('status').$type<'active' | 'draining' | 'released' | 'expired' | 'revoked'>().notNull().default('active'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
  acquiredAt: timestamp('acquired_at', { withTimezone: true }).notNull().defaultNow(),
  drainStartedAt: timestamp('drain_started_at', { withTimezone: true }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  uniqueIndex('runtime_workload_lease_token_uq').on(table.channelId, table.workloadType, table.fencingToken),
  uniqueIndex('runtime_workload_lease_one_owner_uq')
    .on(table.channelId, table.workloadType)
    .where(sql.raw("status IN ('active', 'draining')")),
  index('runtime_workload_lease_session_fence_idx')
    .on(table.sessionId, table.workloadType, table.fencingToken.desc()),
  index('runtime_workload_lease_expiry_idx')
    .on(table.leaseUntil)
    .where(sql.raw("status IN ('active', 'draining')")),
  check('runtime_workload_lease_generation_check', sql.raw('session_generation >= 1')),
  check('runtime_workload_lease_workload_type_check', sql.raw("workload_type ~ '^[a-z][a-z0-9_]{0,63}$'")),
  check('runtime_workload_lease_owner_check', sql.raw('length(btrim(owner_id)) BETWEEN 1 AND 200')),
  check('runtime_workload_lease_parent_owner_check', sql.raw('length(btrim(parent_lease_owner)) BETWEEN 1 AND 200')),
  check('runtime_workload_lease_fence_check', sql.raw('fencing_token > 0')),
  check('runtime_workload_lease_status_check', sql.raw("status IN ('active', 'draining', 'released', 'expired', 'revoked')")),
  check('runtime_workload_lease_active_drain_check', sql.raw("(status <> 'active' OR drain_started_at IS NULL) AND (status <> 'draining' OR drain_started_at IS NOT NULL)")),
  check('runtime_workload_lease_released_check', sql.raw("(status = 'released' AND released_at IS NOT NULL) OR (status <> 'released' AND released_at IS NULL)")),
  check('runtime_workload_lease_expired_check', sql.raw("(status = 'expired' AND expired_at IS NOT NULL) OR (status <> 'expired' AND expired_at IS NULL)")),
  check('runtime_workload_lease_revoked_check', sql.raw("(status = 'revoked' AND revoked_at IS NOT NULL) OR (status <> 'revoked' AND revoked_at IS NULL)")),
]);


export const durableMemories = pgTable('durable_memories', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<'long_term' | 'golden'>().notNull().default('long_term'),
  memoryType: text('memory_type').$type<'fact' | 'trait' | 'story' | 'event' | 'preference' | 'opinion' | 'milestone'>().notNull().default('fact'),
  subject: text('subject').$type<'streamer' | 'chatter' | 'chat_general' | 'bot_self'>().notNull().default('chat_general'),
  subjectUserId: text('subject_user_id'),
  subjectLogin: text('subject_login'),
  content: text('content').notNull(),
  context: text('context').notNull().default(''),
  summary: text('summary').notNull().default(''),
  tags: text('tags').array().notNull().default(sql`ARRAY[]::text[]`),
  strength: numeric('strength', { precision: 4, scale: 3 }).notNull().default('0.500'),
  confidence: numeric('confidence', { precision: 4, scale: 3 }).notNull().default('0.500'),
  isVerified: boolean('is_verified').notNull().default(false),
  isPinned: boolean('is_pinned').notNull().default(false),
  status: text('status').$type<'active' | 'archived'>().notNull().default('active'),
  sourceType: text('source_type').$type<'manual' | 'chat' | 'audio' | 'visual' | 'inferred' | 'director' | 'transcript' | 'episode' | 'import' | 'system'>().notNull().default('chat'),
  sourceId: text('source_id'),
  provenance: jsonb('provenance').notNull().default(sql`'{}'::jsonb`),
  referenceCount: integer('reference_count').notNull().default(0),
  lastReferencedAt: timestamp('last_referenced_at', { withTimezone: true }),
  lastDecayedAt: timestamp('last_decayed_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  importedFromId: text('imported_from_id'),
  importBatchId: uuid('import_batch_id'),
  ...timestamps,
}, (table) => [
  uniqueIndex('durable_memories_imported_uq').on(table.ownerId, table.channelId, table.importedFromId),
  uniqueIndex('durable_memories_scope_identity_uq').on(table.id, table.ownerId, table.channelId),
  index('durable_memories_scope_active_idx').on(table.ownerId, table.channelId, table.status, table.updatedAt.desc()),
  index('durable_memories_subject_idx').on(table.ownerId, table.channelId, table.subjectUserId),
  index('durable_memories_expiry_idx').on(table.expiresAt),
  check('durable_memories_kind_check', sql`${table.kind} IN ('long_term', 'golden')`),
  check('durable_memories_type_check', sql`${table.memoryType} IN ('fact', 'trait', 'story', 'event', 'preference', 'opinion', 'milestone')`),
  check('durable_memories_subject_check', sql`${table.subject} IN ('streamer', 'chatter', 'chat_general', 'bot_self')`),
  check('durable_memories_content_check', sql`length(btrim(${table.content})) BETWEEN 1 AND 4000`),
  check('durable_memories_summary_check', sql`length(${table.summary}) <= 1000`),
  check('durable_memories_strength_check', sql`${table.strength} BETWEEN 0 AND 1`),
  check('durable_memories_confidence_check', sql`${table.confidence} BETWEEN 0 AND 1`),
  check('durable_memories_status_check', sql`${table.status} IN ('active', 'archived')`),
  check('durable_memories_source_check', sql`${table.sourceType} IN ('manual', 'chat', 'audio', 'visual', 'inferred', 'director', 'transcript', 'episode', 'import', 'system')`),
  check('durable_memories_reference_count_check', sql`${table.referenceCount} >= 0`),
]);

export const durableUserProfiles = pgTable('durable_user_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  twitchUserId: text('twitch_user_id').notNull(),
  username: text('username').notNull(),
  displayName: text('display_name').notNull().default(''),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  totalMessages: integer('total_messages').notNull().default(0),
  messagesThisSession: integer('messages_this_session').notNull().default(0),
  relationship: text('relationship').notNull().default('stranger'),
  traits: text('traits').array().notNull().default(sql`ARRAY[]::text[]`),
  interests: text('interests').array().notNull().default(sql`ARRAY[]::text[]`),
  knownFacts: text('known_facts').array().notNull().default(sql`ARRAY[]::text[]`),
  sharedJokes: text('shared_jokes').array().notNull().default(sql`ARRAY[]::text[]`),
  interactionHistory: jsonb('interaction_history').notNull().default(sql`'[]'::jsonb`),
  notes: text('notes').notNull().default(''),
  isVip: boolean('is_vip').notNull().default(false),
  rapportScore: numeric('rapport_score', { precision: 5, scale: 2 }).notNull().default('50'),
  isBlocked: boolean('is_blocked').notNull().default(false),
  provenance: jsonb('provenance').notNull().default(sql`'{}'::jsonb`),
  lastObservedAt: timestamp('last_observed_at', { withTimezone: true }),
  importedFromId: text('imported_from_id'),
  importBatchId: uuid('import_batch_id'),
  ...timestamps,
}, (table) => [
  uniqueIndex('durable_user_profiles_twitch_user_uq').on(table.ownerId, table.channelId, table.twitchUserId),
  uniqueIndex('durable_user_profiles_imported_uq').on(table.ownerId, table.channelId, table.importedFromId),
  index('durable_user_profiles_scope_idx').on(table.ownerId, table.channelId, table.username),
  check('durable_user_profiles_rapport_check', sql`${table.rapportScore} BETWEEN 0 AND 100`),
  check('durable_user_profiles_totals_check', sql`${table.totalMessages} >= 0 AND ${table.messagesThisSession} >= 0`),
  check('durable_user_profiles_relationship_check', sql`${table.relationship} IN ('stranger', 'acquaintance', 'regular', 'friend', 'inner_circle')`),
]);

export const durableInsideJokes = pgTable('durable_inside_jokes', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  origin: text('origin').notNull().default(''),
  originTimestamp: timestamp('origin_timestamp', { withTimezone: true }),
  punchline: text('punchline').notNull(),
  context: text('context').notNull().default(''),
  participants: text('participants').array().notNull().default(sql`ARRAY[]::text[]`),
  variations: jsonb('variations').notNull().default(sql`'[]'::jsonb`),
  strength: numeric('strength', { precision: 4, scale: 3 }).notNull().default('0.500'),
  usageCount: integer('usage_count').notNull().default(0),
  status: text('status').$type<'active' | 'fading' | 'retired'>().notNull().default('active'),
  provenance: jsonb('provenance').notNull().default(sql`'{}'::jsonb`),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastDecayedAt: timestamp('last_decayed_at', { withTimezone: true }),
  importedFromId: text('imported_from_id'),
  importBatchId: uuid('import_batch_id'),
  ...timestamps,
}, (table) => [
  uniqueIndex('durable_inside_jokes_imported_uq').on(table.ownerId, table.channelId, table.importedFromId),
  index('durable_inside_jokes_scope_idx').on(table.ownerId, table.channelId, table.status, table.strength.desc()),
  check('durable_inside_jokes_punchline_check', sql`length(btrim(${table.punchline})) BETWEEN 1 AND 1000`),
  check('durable_inside_jokes_context_check', sql`length(${table.context}) <= 2000`),
  check('durable_inside_jokes_strength_check', sql`${table.strength} BETWEEN 0 AND 1`),
  check('durable_inside_jokes_usage_check', sql`${table.usageCount} >= 0`),
  check('durable_inside_jokes_status_check', sql`${table.status} IN ('active', 'fading', 'retired')`),
]);

export const durablePersonalityStates = pgTable('durable_personality_states', {
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  state: jsonb('state').notNull().default(sql`'{}'::jsonb`),
  stateVersion: integer('state_version').notNull().default(1),
  provenance: jsonb('provenance').notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'durable_personality_states_pkey', columns: [table.ownerId, table.channelId] }),
  check('durable_personality_states_version_check', sql`${table.stateVersion} >= 1`),
]);

export const durableEpisodes = pgTable('durable_episodes', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  sessionKey: text('session_key'),
  title: text('title').notNull(),
  summary: text('summary').notNull(),
  topics: text('topics').array().notNull().default(sql`ARRAY[]::text[]`),
  participants: jsonb('participants').notNull().default(sql`'[]'::jsonb`),
  kind: text('kind').$type<'conversation' | 'shared_joke' | 'milestone' | 'conflict' | 'achievement' | 'callback' | 'stream_event' | 'relationship' | 'agent_interaction' | 'other'>().notNull().default('other'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
  significance: numeric('significance', { precision: 4, scale: 3 }).notNull().default('0.500'),
  confidence: numeric('confidence', { precision: 4, scale: 3 }).notNull().default('0.500'),
  humanEvidence: boolean('human_evidence').notNull().default(true),
  streamerInvolved: boolean('streamer_involved').notNull().default(false),
  agentRole: jsonb('agent_role'),
  evidenceMomentIds: text('evidence_moment_ids').array().notNull().default(sql`ARRAY[]::text[]`),
  evidenceLines: text('evidence_lines').array().notNull().default(sql`ARRAY[]::text[]`),
  relatedEpisodeIds: text('related_episode_ids').array().notNull().default(sql`ARRAY[]::text[]`),
  eventData: jsonb('event_data'),
  isPinned: boolean('is_pinned').notNull().default(false),
  retention: text('retention').$type<'persistent' | 'session'>().notNull().default('persistent'),
  state: text('state').$type<'open' | 'retained' | 'compacted' | 'archived'>().notNull().default('retained'),
  sourceSessionId: uuid('source_session_id').references(() => channelSessions.id, { onDelete: 'set null' }),
  provenance: jsonb('provenance').notNull().default(sql`'{}'::jsonb`),
  recallCount: integer('recall_count').notNull().default(0),
  lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
  importedFromId: text('imported_from_id'),
  importBatchId: uuid('import_batch_id'),
  ...timestamps,
}, (table) => [
  uniqueIndex('durable_episodes_imported_uq').on(table.ownerId, table.channelId, table.importedFromId),
  index('durable_episodes_scope_idx').on(table.ownerId, table.channelId, table.state, table.endedAt.desc()),
  check('durable_episodes_significance_check', sql`${table.significance} BETWEEN 0 AND 1`),
  check('durable_episodes_confidence_check', sql`${table.confidence} BETWEEN 0 AND 1`),
  check('durable_episodes_kind_check', sql`${table.kind} IN ('conversation', 'shared_joke', 'milestone', 'conflict', 'achievement', 'callback', 'stream_event', 'relationship', 'agent_interaction', 'other')`),
  check('durable_episodes_time_check', sql`${table.endedAt} >= ${table.startedAt}`),
  check('durable_episodes_retention_check', sql`${table.retention} IN ('persistent', 'session')`),
  check('durable_episodes_state_check', sql`${table.state} IN ('open', 'retained', 'compacted', 'archived')`),
  check('durable_episodes_recall_count_check', sql`${table.recallCount} >= 0`),
]);

export const durableMemoryLinks = pgTable('durable_memory_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  sourceMemoryId: uuid('source_memory_id').notNull(),
  targetMemoryId: uuid('target_memory_id').notNull(),
  relation: text('relation').$type<'related' | 'supports' | 'contradicts' | 'callback'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('durable_memory_links_relation_uq').on(table.ownerId, table.channelId, table.sourceMemoryId, table.targetMemoryId, table.relation),
  index('durable_memory_links_target_idx').on(table.ownerId, table.channelId, table.targetMemoryId),
  foreignKey({ name: 'durable_memory_links_source_scope_fk', columns: [table.sourceMemoryId, table.ownerId, table.channelId], foreignColumns: [durableMemories.id, durableMemories.ownerId, durableMemories.channelId] }).onDelete('cascade'),
  foreignKey({ name: 'durable_memory_links_target_scope_fk', columns: [table.targetMemoryId, table.ownerId, table.channelId], foreignColumns: [durableMemories.id, durableMemories.ownerId, durableMemories.channelId] }).onDelete('cascade'),
  check('durable_memory_links_not_self_check', sql`${table.sourceMemoryId} <> ${table.targetMemoryId}`),
  check('durable_memory_links_relation_check', sql`${table.relation} IN ('related', 'supports', 'contradicts', 'callback')`),
]);

export const memoryExtractionRuns = pgTable('memory_extraction_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull().default('0'.repeat(64)),
  status: text('status').$type<'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'indeterminate'>().notNull().default('queued'),
  sourceIds: jsonb('source_ids').notNull().default(sql`'[]'::jsonb`),
  resultCounts: jsonb('result_counts').notNull().default(sql`'{}'::jsonb`),
  providerName: text('provider_name'),
  modelName: text('model_name'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  safeErrorCode: text('safe_error_code'),
  claimToken: uuid('claim_token'),
  leaseOwner: text('lease_owner'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  attemptCount: integer('attempt_count').notNull().default(0),
  providerCallStartedAt: timestamp('provider_call_started_at', { withTimezone: true }),
  resultHash: text('result_hash'),
  indeterminateAt: timestamp('indeterminate_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  ...timestamps,
}, (table) => [
  uniqueIndex('memory_extraction_runs_idempotency_uq').on(table.ownerId, table.channelId, table.idempotencyKey),
  uniqueIndex('memory_extraction_runs_one_active_uq').on(table.ownerId, table.channelId)
    .where(sql`${table.status} = 'running'`),
  index('memory_extraction_runs_scope_idx').on(table.ownerId, table.channelId, table.createdAt.desc()),
  index('memory_extraction_runs_expired_lease_idx').on(table.leaseUntil)
    .where(sql`${table.status} = 'running'`),
  check('memory_extraction_runs_status_check', sql`${table.status} IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'indeterminate')`),
  check('memory_extraction_runs_tokens_check', sql`(${table.inputTokens} IS NULL OR ${table.inputTokens} >= 0) AND (${table.outputTokens} IS NULL OR ${table.outputTokens} >= 0)`),
  check('memory_extraction_runs_request_hash_check', sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check('memory_extraction_runs_result_hash_check', sql`${table.resultHash} IS NULL OR ${table.resultHash} ~ '^[a-f0-9]{64}$'`),
  check('memory_extraction_runs_attempt_count_check', sql`${table.attemptCount} BETWEEN 0 AND 1`),
  check('memory_extraction_runs_lease_check', sql`(${table.status} = 'running' AND ${table.claimToken} IS NOT NULL AND ${table.leaseOwner} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL AND ${table.attemptCount} = 1) OR (${table.status} <> 'running' AND ${table.claimToken} IS NULL AND ${table.leaseOwner} IS NULL AND ${table.leaseUntil} IS NULL)`),
  check('memory_extraction_runs_indeterminate_check', sql`(${table.status} = 'indeterminate' AND ${table.indeterminateAt} IS NOT NULL) OR (${table.status} <> 'indeterminate' AND ${table.indeterminateAt} IS NULL)`),
  check('memory_extraction_runs_provider_started_check', sql`${table.providerCallStartedAt} IS NULL OR ${table.startedAt} IS NOT NULL`),
]);

export const memoryImportBatches = pgTable('memory_import_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  domain: text('domain').$type<'memories' | 'profiles' | 'jokes' | 'personality' | 'episodes'>().notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  sourceDatabase: text('source_database').notNull().default('madchatter-memory'),
  sourceVersion: integer('source_version').notNull().default(2),
  manifestChecksum: text('manifest_checksum').notNull(),
  status: text('status').$type<'created' | 'uploading' | 'uploaded' | 'previewed' | 'applying' | 'verifying' | 'completed' | 'paused' | 'failed' | 'rolled_back'>().notNull().default('created'),
  sourceCount: integer('source_count').notNull().default(0),
  acceptedCount: integer('accepted_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  conflictCount: integer('conflict_count').notNull().default(0),
  cursor: jsonb('cursor').notNull().default(sql`'{}'::jsonb`),
  ...timestamps,
}, (table) => [
  uniqueIndex('memory_import_batches_idempotency_uq').on(table.ownerId, table.channelId, table.idempotencyKey),
  index('memory_import_batches_scope_idx').on(table.ownerId, table.channelId, table.createdAt.desc()),
  check('memory_import_batches_source_version_check', sql`${table.sourceVersion} >= 1`),
  check('memory_import_batches_checksum_check', sql`length(${table.manifestChecksum}) = 64`),
  check('memory_import_batches_status_check', sql`${table.status} IN ('created', 'uploading', 'uploaded', 'previewed', 'applying', 'verifying', 'completed', 'paused', 'failed', 'rolled_back')`),
]);

export const schema = { durableMemories, durableUserProfiles, durableInsideJokes, durablePersonalityStates, durableEpisodes, durableMemoryLinks, memoryExtractionRuns, memoryImportBatches, appUsers, twitchAccounts, webSessions, ownerGenerationProviderConfigs, channels, channelSettings, channelSessions, channelStreamSnapshots, runtimeWorkloadLeaseCounters, runtimeWorkloadLeaseGrants, sessionEvents, outboxEvents, outboxConsumerDeliveries, channelDecisions, responseSendIntents, twitchChatSendLanes, twitchChatSendQueue, runtimeInbox };
`),
  check('memory_extraction_runs_result_hash_check', sql`${table.resultHash} IS NULL OR ${table.resultHash} ~ '^[a-f0-9]{64}

export const memoryImportBatches = pgTable('memory_import_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  domain: text('domain').$type<'memories' | 'profiles' | 'jokes' | 'personality' | 'episodes'>().notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  sourceDatabase: text('source_database').notNull().default('madchatter-memory'),
  sourceVersion: integer('source_version').notNull().default(2),
  manifestChecksum: text('manifest_checksum').notNull(),
  status: text('status').$type<'created' | 'uploading' | 'uploaded' | 'previewed' | 'applying' | 'verifying' | 'completed' | 'paused' | 'failed' | 'rolled_back'>().notNull().default('created'),
  sourceCount: integer('source_count').notNull().default(0),
  acceptedCount: integer('accepted_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  conflictCount: integer('conflict_count').notNull().default(0),
  cursor: jsonb('cursor').notNull().default(sql`'{}'::jsonb`),
  ...timestamps,
}, (table) => [
  uniqueIndex('memory_import_batches_idempotency_uq').on(table.ownerId, table.channelId, table.idempotencyKey),
  index('memory_import_batches_scope_idx').on(table.ownerId, table.channelId, table.createdAt.desc()),
  check('memory_import_batches_source_version_check', sql`${table.sourceVersion} >= 1`),
  check('memory_import_batches_checksum_check', sql`length(${table.manifestChecksum}) = 64`),
  check('memory_import_batches_status_check', sql`${table.status} IN ('created', 'uploading', 'uploaded', 'previewed', 'applying', 'verifying', 'completed', 'paused', 'failed', 'rolled_back')`),
]);

export const schema = { durableMemories, durableUserProfiles, durableInsideJokes, durablePersonalityStates, durableEpisodes, durableMemoryLinks, memoryExtractionRuns, memoryImportBatches, appUsers, twitchAccounts, webSessions, ownerGenerationProviderConfigs, channels, channelSettings, channelSessions, channelStreamSnapshots, runtimeWorkloadLeaseCounters, runtimeWorkloadLeaseGrants, sessionEvents, outboxEvents, outboxConsumerDeliveries, channelDecisions, responseSendIntents, twitchChatSendLanes, twitchChatSendQueue, runtimeInbox };
`),
  check('memory_extraction_runs_attempt_count_check', sql`${table.attemptCount} BETWEEN 0 AND 1`),
  check('memory_extraction_runs_lease_check', sql`(${table.status} = 'running' AND ${table.claimToken} IS NOT NULL AND ${table.leaseOwner} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL AND ${table.attemptCount} = 1) OR (${table.status} <> 'running' AND ${table.claimToken} IS NULL AND ${table.leaseOwner} IS NULL AND ${table.leaseUntil} IS NULL)`),
  check('memory_extraction_runs_indeterminate_check', sql`(${table.status} = 'indeterminate' AND ${table.indeterminateAt} IS NOT NULL) OR (${table.status} <> 'indeterminate' AND ${table.indeterminateAt} IS NULL)`),
  check('memory_extraction_runs_provider_started_check', sql`${table.providerCallStartedAt} IS NULL OR ${table.startedAt} IS NOT NULL`),
]);

export const memoryImportBatches = pgTable('memory_import_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => appUsers.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  domain: text('domain').$type<'memories' | 'profiles' | 'jokes' | 'personality' | 'episodes'>().notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  sourceDatabase: text('source_database').notNull().default('madchatter-memory'),
  sourceVersion: integer('source_version').notNull().default(2),
  manifestChecksum: text('manifest_checksum').notNull(),
  status: text('status').$type<'created' | 'uploading' | 'uploaded' | 'previewed' | 'applying' | 'verifying' | 'completed' | 'paused' | 'failed' | 'rolled_back'>().notNull().default('created'),
  sourceCount: integer('source_count').notNull().default(0),
  acceptedCount: integer('accepted_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  conflictCount: integer('conflict_count').notNull().default(0),
  cursor: jsonb('cursor').notNull().default(sql`'{}'::jsonb`),
  ...timestamps,
}, (table) => [
  uniqueIndex('memory_import_batches_idempotency_uq').on(table.ownerId, table.channelId, table.idempotencyKey),
  index('memory_import_batches_scope_idx').on(table.ownerId, table.channelId, table.createdAt.desc()),
  check('memory_import_batches_source_version_check', sql`${table.sourceVersion} >= 1`),
  check('memory_import_batches_checksum_check', sql`length(${table.manifestChecksum}) = 64`),
  check('memory_import_batches_status_check', sql`${table.status} IN ('created', 'uploading', 'uploaded', 'previewed', 'applying', 'verifying', 'completed', 'paused', 'failed', 'rolled_back')`),
]);

export const schema = { durableMemories, durableUserProfiles, durableInsideJokes, durablePersonalityStates, durableEpisodes, durableMemoryLinks, memoryExtractionRuns, memoryImportBatches, appUsers, twitchAccounts, webSessions, ownerGenerationProviderConfigs, channels, channelSettings, channelSessions, channelStreamSnapshots, runtimeWorkloadLeaseCounters, runtimeWorkloadLeaseGrants, sessionEvents, outboxEvents, outboxConsumerDeliveries, channelDecisions, responseSendIntents, twitchChatSendLanes, twitchChatSendQueue, runtimeInbox };
