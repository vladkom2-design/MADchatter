import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = join(currentDirectory, '../../migrations/0001_foundation.sql');
const lifecycleMigrationPath = join(currentDirectory, '../../migrations/0002_twitch_account_auth_status.sql');
const dashboardCursorMigrationPath = join(currentDirectory, '../../migrations/0003_outbox_dashboard_chat_cursor.sql');
const outboxDeliveryMigrationPath = join(currentDirectory, '../../migrations/0004_outbox_consumer_deliveries.sql');
const responsePolicyMigrationPath = join(currentDirectory, '../../migrations/0005_response_policy_delivery.sql');
const streamMetadataMigrationPath = join(currentDirectory, '../../migrations/0006_channel_stream_metadata.sql');
const workloadLeaseMigrationPath = join(currentDirectory, '../../migrations/0007_runtime_workload_leases.sql');
const applicationClaimFencingMigrationPath = join(currentDirectory, '../../migrations/0008_application_claim_fencing.sql');
const durableTwitchSendQueueMigrationPath = join(currentDirectory, '../../migrations/0009_durable_twitch_send_queue.sql');
const ownerGenerationProviderMigrationPath = join(currentDirectory, '../../migrations/0010_owner_generation_provider.sql');
const schemaPath = join(currentDirectory, 'schema.ts');
const aiOperationRuntimeMigrationPath = join(currentDirectory, '../../migrations/0016_ai_operation_runtime_claims.sql');
const aiOperationCostBudgetMigrationPath = join(currentDirectory, '../../migrations/0017_ai_operation_cost_budgets.sql');
const channelDecisionCostBudgetMigrationPath = join(currentDirectory, '../../migrations/0018_channel_decision_cost_reservations.sql');

test('Foundation migration creates the expected core tables and protected token fields', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  for (const table of ['app_users', 'twitch_accounts', 'web_sessions', 'channels', 'channel_settings', 'channel_sessions', 'session_events', 'outbox_events', 'runtime_inbox']) {
    assert.ok(sql.includes('CREATE TABLE ' + table + ' ('), 'Missing table: ' + table);
  }
  assert.ok(sql.includes('access_token_ciphertext BYTEA NOT NULL'));
  assert.ok(sql.includes('refresh_token_ciphertext BYTEA NOT NULL'));
  assert.ok(sql.includes('token_hash BYTEA NOT NULL UNIQUE'));
  assert.ok(sql.includes("WHERE desired_state = 'running'"));
});

test('SQL migrations and Drizzle schema contain the same Twitch auth lifecycle state', async () => {
  const sql = await readFile(lifecycleMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes("auth_status TEXT NOT NULL DEFAULT 'active'"));
  assert.ok(sql.includes('reauth_required_at TIMESTAMPTZ'));
  assert.ok(sql.includes("CHECK (auth_status IN ('active', 'reauth_required'))"));
  assert.ok(sql.includes('twitch_accounts_auth_validation_idx'));
  assert.ok(drizzleSchema.includes("authStatus: text('auth_status')"));
  assert.ok(drizzleSchema.includes("reauthRequiredAt: timestamp('reauth_required_at'"));
  assert.ok(drizzleSchema.includes("check('twitch_accounts_auth_status_check'"));
});

test('SQL migration and Drizzle schema contain the same important Foundation CHECK constraints', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  const sqlConstraints = [
    "role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin'))",
    "status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'))",
    "desired_state TEXT NOT NULL DEFAULT 'stopped' CHECK (desired_state IN ('running', 'stopped'))",
    'generation BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0)',
    "severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('debug', 'info', 'warn', 'error'))",
    'attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)',
  ];
  for (const constraint of sqlConstraints) {
    assert.ok(sql.includes(constraint), 'SQL migration is missing: ' + constraint);
  }

  const drizzleConstraints = [
    'app_users_role_check',
    'app_users_status_check',
    'channel_sessions_desired_state_check',
    'channel_sessions_generation_check',
    'session_events_severity_check',
    'outbox_events_attempt_count_check',
    'twitch_accounts_auth_status_check',
  ];
  for (const constraint of drizzleConstraints) {
    assert.ok(drizzleSchema.includes("check('" + constraint + "'"), 'Drizzle schema is missing: ' + constraint);
  }
});

test('Drizzle session event index matches the SQL descending order', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('CREATE INDEX session_events_session_created_idx ON session_events(channel_session_id, created_at DESC)'));
  assert.ok(drizzleSchema.includes('table.createdAt.desc().nullsFirst()'));
});


test('Dashboard outbox cursor index matches the Drizzle schema', async () => {
  const sql = await readFile(dashboardCursorMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('CREATE INDEX outbox_events_session_chat_cursor_idx'));
  assert.ok(sql.includes('ON outbox_events (aggregate_id, created_at, id)'));
  assert.ok(sql.includes("event_type = 'twitch.chat.message.received'"));
  assert.ok(drizzleSchema.includes("index('outbox_events_session_chat_cursor_idx')"));
  assert.ok(drizzleSchema.includes('table.aggregateId, table.createdAt, table.id'));
});


test('Outbox consumer delivery migration and Drizzle schema enforce leased, consumer-scoped delivery state', async () => {
  const sql = await readFile(outboxDeliveryMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('CREATE TABLE outbox_consumer_deliveries'));
  assert.ok(sql.includes('PRIMARY KEY (consumer_name, outbox_event_id)'));
  assert.ok(sql.includes("CHECK (status IN ('pending', 'processing', 'delivered', 'dead_letter'))"));
  assert.ok(sql.includes('outbox_consumer_deliveries_pending_idx'));
  assert.ok(sql.includes('outbox_consumer_deliveries_expired_lease_idx'));
  assert.ok(drizzleSchema.includes("pgTable('outbox_consumer_deliveries'"));
  assert.ok(drizzleSchema.includes("primaryKey({ name: 'outbox_consumer_deliveries_pkey'"));
  assert.ok(drizzleSchema.includes("index('outbox_consumer_deliveries_pending_idx')"));
});

test('Channel stream metadata migration persists bounded current snapshots with session generation fencing', async () => {
  const sql = await readFile(streamMetadataMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('CREATE TABLE channel_stream_snapshots'));
  assert.ok(sql.includes('channel_id UUID PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE'));
  assert.ok(sql.includes('session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE'));
  assert.ok(sql.includes("CHECK (stream_status IN ('live', 'offline'))"));
  assert.ok(sql.includes('CHECK (session_generation >= 1)'));
  assert.ok(sql.includes('CHECK (viewer_count IS NULL OR viewer_count >= 0)'));
  assert.ok(sql.includes('channel_stream_snapshots_observed_idx'));
  assert.ok(drizzleSchema.includes('table.observedAt.desc()'));
  assert.ok(drizzleSchema.includes("pgTable('channel_stream_snapshots'"));
  assert.ok(drizzleSchema.includes("check('channel_stream_snapshots_stream_shape_check'"));
});

test('Response policy migration persists unique decisions and one-shot send intents with safe lifecycle constraints', async () => {
  const sql = await readFile(responsePolicyMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('CREATE TABLE channel_decisions'));
  assert.ok(sql.includes('outbox_event_id UUID NOT NULL UNIQUE'));
  assert.ok(sql.includes("CHECK (status IN ('evaluating', 'suppressed', 'intent_created', 'indeterminate'))"));
  assert.ok(sql.includes('CREATE TABLE response_send_intents'));
  assert.ok(sql.includes("CHECK (attempt_count BETWEEN 0 AND 1)"));
  assert.ok(sql.includes("CHECK (status IN ('pending', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled'))"));
  assert.ok(sql.includes('message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500)'));
  assert.ok(sql.includes('response_send_intents_session_content_uq'));
  assert.ok(sql.includes('response_send_intents_dispatch_lease_idx'));
  assert.ok(drizzleSchema.includes("pgTable('channel_decisions'"));
  assert.ok(drizzleSchema.includes("pgTable('response_send_intents'"));
  assert.ok(drizzleSchema.includes("check('response_send_intents_attempt_count_check'"));
});


test('Runtime workload lease migration and Drizzle schema persist monotonic, fenced child ownership history', async () => {
  const sql = await readFile(workloadLeaseMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('CREATE TABLE runtime_workload_lease_counters'));
  assert.ok(sql.includes('PRIMARY KEY (channel_id, workload_type)'));
  assert.ok(sql.includes('last_fencing_token BIGINT NOT NULL DEFAULT 0'));
  assert.ok(sql.includes('CREATE TABLE runtime_workload_lease_grants'));
  assert.ok(sql.includes('CREATE UNIQUE INDEX runtime_workload_lease_token_uq'));
  assert.ok(sql.includes('runtime_workload_lease_one_owner_uq'));
  assert.ok(sql.includes("status IN ('active', 'draining')"));
  assert.ok(sql.includes("status IN ('active', 'draining', 'released', 'expired', 'revoked')"));
  assert.ok(sql.includes('session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE RESTRICT'));

  assert.ok(drizzleSchema.includes("pgTable('runtime_workload_lease_counters'"));
  assert.ok(drizzleSchema.includes("pgTable('runtime_workload_lease_grants'"));
  assert.ok(drizzleSchema.includes("primaryKey({ name: 'runtime_workload_lease_counters_pkey'"));
  assert.ok(drizzleSchema.includes("uniqueIndex('runtime_workload_lease_one_owner_uq')"));
  assert.ok(drizzleSchema.includes("check('runtime_workload_lease_fence_check'"));
});


test('Application outbox claims use per-attempt tokens and monotonic lease epochs', async () => {
  const sql = await readFile(applicationClaimFencingMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('ADD COLUMN claim_token UUID'));
  assert.ok(sql.includes('ADD COLUMN lease_epoch BIGINT NOT NULL DEFAULT 0'));
  assert.ok(sql.includes('SET lease_epoch = attempt_count::bigint'));
  assert.ok(sql.includes("UPDATE channel_decisions"));
  assert.ok(sql.includes("SET status = 'indeterminate'"));
  assert.ok(sql.includes("WHERE status = 'processing'"), 'legacy in-flight deliveries are reset before the stronger lease constraint is installed');
  assert.ok(sql.includes('outbox_consumer_deliveries_claim_fence_check'));
  assert.ok(sql.includes('claim_token IS NOT NULL AND lease_epoch >= 1'));
  assert.ok(drizzleSchema.includes("claimToken: uuid('claim_token')"));
  assert.ok(drizzleSchema.includes("leaseEpoch: bigint('lease_epoch', { mode: 'bigint' })"));
  assert.ok(drizzleSchema.includes('outbox_consumer_deliveries_lease_epoch_check'));
});


test('Durable Twitch sender migration and Drizzle schema share bot-scoped FIFO and fenced claim state', async () => {
  const sql = await readFile(durableTwitchSendQueueMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('CREATE TABLE twitch_chat_send_lanes'));
  assert.ok(sql.includes('CREATE TABLE twitch_chat_send_queue'));
  assert.ok(sql.includes('bot_user_id TEXT PRIMARY KEY'));
  assert.ok(sql.includes('UNIQUE (bot_user_id, sequence_number)'));
  assert.ok(sql.includes('UNIQUE (bot_user_id, source_type, source_id)'));
  assert.ok(sql.includes('claim_token UUID'));
  assert.ok(sql.includes('lease_epoch BIGINT NOT NULL DEFAULT 0'));
  assert.ok(sql.includes("status IN ('queued', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled')"));
  assert.ok(sql.includes("dispatch_started_at IS NULL"));
  assert.ok(sql.includes("SET status = 'unknown'"));
  assert.ok(sql.includes("source_type = 'ai'"));

  assert.ok(drizzleSchema.includes("pgTable('twitch_chat_send_lanes'"));
  assert.ok(drizzleSchema.includes("pgTable('twitch_chat_send_queue'"));
  assert.ok(drizzleSchema.includes("uniqueIndex('twitch_chat_send_queue_bot_sequence_uq')"));
  assert.ok(drizzleSchema.includes("uniqueIndex('twitch_chat_send_queue_bot_source_uq')"));
  assert.ok(drizzleSchema.includes("claimToken: uuid('claim_token')"));
  assert.ok(drizzleSchema.includes("leaseEpoch: bigint('lease_epoch', { mode: 'bigint' })"));
});


test('Stage 11 owner generation provider migration and Drizzle schema protect encrypted owner-scoped credentials', async () => {
  const sql = await readFile(ownerGenerationProviderMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('CREATE TABLE owner_generation_provider_configs'));
  assert.ok(sql.includes('owner_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE'));
  assert.ok(sql.includes('api_key_ciphertext BYTEA NOT NULL'));
  assert.ok(sql.includes("provider IN ('openai', 'openai-compatible', 'gemini', 'anthropic')"));
  assert.ok(sql.includes('encryption_key_version TEXT NOT NULL'));
  assert.ok(sql.includes('vision_enabled BOOLEAN NOT NULL DEFAULT FALSE'));
  assert.ok(sql.includes('timeout_ms INTEGER NOT NULL DEFAULT 45000'));
  assert.ok(sql.includes("health_state TEXT NOT NULL DEFAULT 'not_checked'"));
  assert.ok(sql.includes('health_checked_at TIMESTAMPTZ'));
  assert.ok(sql.includes('last_safe_error_code TEXT'));

  assert.ok(sql.includes('owner_generation_provider_configs_updated_idx'));

  assert.ok(drizzleSchema.includes("pgTable('owner_generation_provider_configs'"));
  assert.ok(drizzleSchema.includes("apiKeyCiphertext: bytea('api_key_ciphertext')"));
  assert.ok(drizzleSchema.includes("ownerId: uuid('owner_id').primaryKey()"));
  assert.ok(drizzleSchema.includes("check('owner_generation_provider_configs_secret_check'"));
  assert.ok(drizzleSchema.includes("check('owner_generation_provider_configs_health_state_check'"));
  assert.ok(drizzleSchema.includes("check('owner_generation_provider_configs_health_error_check'"));
  assert.ok(drizzleSchema.includes('ownerGenerationProviderConfigs'));
});


const durableMemoryMigrationPath = join(currentDirectory, '../../migrations/0011_durable_memory_foundation.sql');
const durableMemoryImportMigrationPath = join(currentDirectory, '../../migrations/0013_resumable_memory_import_journal.sql');
const durableMemoryRollbackMigrationPath = join(currentDirectory, '../../migrations/0014_import_batch_record_links.sql');
const durableMemoryLifecycleMigrationPath = join(currentDirectory, '../../migrations/0012_memory_extraction_lifecycle.sql');

test('Stage 12 durable memory migration and Drizzle schema define scoped stores and resumable import metadata', async () => {
  const sql = await readFile(durableMemoryMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  for (const table of [
    'durable_memories', 'durable_user_profiles', 'durable_inside_jokes',
    'durable_personality_states', 'durable_episodes', 'durable_memory_links',
    'memory_extraction_runs', 'memory_import_batches',
  ]) {
    assert.ok(sql.includes('CREATE TABLE ' + table + ' ('), 'SQL migration is missing: ' + table);
    assert.ok(drizzleSchema.includes("pgTable('" + table + "'"), 'Drizzle schema is missing: ' + table);
  }

  assert.ok(sql.includes('owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE'));
  assert.ok(sql.includes('channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE'));
  assert.ok(sql.includes('UNIQUE (owner_id, channel_id, twitch_user_id)'));
  assert.ok(sql.includes('UNIQUE (owner_id, channel_id, idempotency_key)'));
  assert.ok(sql.includes('manifest_checksum TEXT NOT NULL'));
  assert.ok(sql.includes("status IN ('created', 'uploading', 'uploaded', 'previewed', 'applying', 'verifying', 'completed', 'paused', 'failed', 'rolled_back')"));
  assert.ok(sql.includes("kind IN ('long_term', 'golden')"));
  assert.ok(sql.includes("relation IN ('related', 'supports', 'contradicts', 'callback')"));
  assert.ok(sql.includes('durable_memories_tags_idx'));
  assert.ok(sql.includes('durable_episodes_topics_idx'));
  assert.ok(sql.includes("memory_type TEXT NOT NULL DEFAULT 'fact'"));
  assert.ok(sql.includes("relationship IN ('stranger', 'acquaintance', 'regular', 'friend', 'inner_circle')"));
  assert.ok(sql.includes("status IN ('active', 'fading', 'retired')"));
  assert.ok(sql.includes("state IN ('open', 'retained', 'compacted', 'archived')"));
  assert.ok(sql.includes('UNIQUE (id, owner_id, channel_id)'));
  assert.ok(sql.includes('FOREIGN KEY (source_memory_id, owner_id, channel_id)'));
  assert.ok(sql.includes('FOREIGN KEY (target_memory_id, owner_id, channel_id)'));
  assert.ok(sql.includes('interaction_history JSONB'));
  assert.ok(sql.includes('evidence_moment_ids TEXT[]'));
  assert.ok(drizzleSchema.includes('durable_memory_links_source_scope_fk'));
  assert.ok(drizzleSchema.includes('durable_memory_links_target_scope_fk'));
  assert.ok(drizzleSchema.includes('memoryType: text(\'memory_type\')'));
  assert.ok(drizzleSchema.includes('sessionKey: text(\'session_key\')'));

  for (const name of [
    'durable_memories_scope_active_idx', 'durable_user_profiles_scope_idx',
    'durable_inside_jokes_scope_idx', 'durable_episodes_scope_idx',
    'memory_extraction_runs_scope_idx', 'memory_import_batches_scope_idx',
  ]) {
    assert.ok(sql.includes(name), 'Missing scoped index: ' + name);
  }
  assert.ok(drizzleSchema.includes('durableMemories, durableUserProfiles, durableInsideJokes'));
  assert.ok(drizzleSchema.includes('memoryExtractionRuns, memoryImportBatches'));
});

test('Stage 12.4 extraction lifecycle is durable, single-attempt and non-retriable after ambiguity', async () => {
  const sql = await readFile(durableMemoryLifecycleMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  for (const column of [
    'request_hash TEXT NOT NULL', 'claim_token UUID', 'lease_owner TEXT',
    'lease_until TIMESTAMPTZ', 'attempt_count INTEGER NOT NULL DEFAULT 0',
    'provider_call_started_at TIMESTAMPTZ', 'indeterminate_at TIMESTAMPTZ', 'result_hash TEXT',
  ]) assert.ok(sql.includes(column), 'Missing extraction lifecycle field: ' + column);
  assert.ok(sql.includes("status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'indeterminate')"));
  assert.ok(sql.includes('attempt_count BETWEEN 0 AND 1'));
  assert.ok(sql.includes('memory_extraction_runs_one_active_uq'));
  assert.ok(sql.includes('memory_extraction_runs_expired_lease_idx'));
  assert.match(sql, /status = 'running'\s+AND claim_token IS NOT NULL\s+AND lease_owner IS NOT NULL\s+AND lease_until IS NOT NULL/);
  assert.ok(sql.includes("status = 'indeterminate' AND indeterminate_at IS NOT NULL"));
  assert.ok(drizzleSchema.includes("status: text('status').$type<'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'indeterminate'>()"));
  assert.ok(drizzleSchema.includes("claimToken: uuid('claim_token')"));
  assert.ok(drizzleSchema.includes("attemptCount: integer('attempt_count')"));
  assert.ok(drizzleSchema.includes("uniqueIndex('memory_extraction_runs_one_active_uq')"));
  assert.ok(drizzleSchema.includes("check('memory_extraction_runs_indeterminate_check'"));
});

test('Stage 12.5 migration and Drizzle schema define resumable chunks, rollback journal and channel notes', async () => {
  const sql = await readFile(durableMemoryImportMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  for (const table of ['durable_channel_memory_notes', 'memory_import_chunks', 'memory_import_operations']) {
    assert.ok(sql.includes('CREATE TABLE ' + table + ' ('), 'SQL migration missing: ' + table);
    assert.ok(drizzleSchema.includes("pgTable('" + table + "'"), 'Drizzle schema missing: ' + table);
  }
  assert.ok(sql.includes('UNIQUE (owner_id, channel_id, import_id, domain)'));
  assert.ok(sql.includes('UNIQUE (batch_id, chunk_index)'));
  assert.ok(sql.includes('payload_checksum TEXT NOT NULL'));
  assert.ok(sql.includes('before_snapshot JSONB'));
  assert.ok(sql.includes("rollback_state IN ('not_required', 'pending', 'rolled_back', 'conflict')"));
  assert.ok(sql.includes('FOREIGN KEY (batch_id, owner_id, channel_id)'));
  assert.ok(sql.includes('FOREIGN KEY (chunk_id, owner_id, channel_id)'));
  assert.ok(drizzleSchema.includes('memoryImportChunks'));
  assert.ok(drizzleSchema.includes('memoryImportOperations'));
  assert.ok(drizzleSchema.includes('durableChannelMemoryNotes'));
  assert.ok(drizzleSchema.includes('memory_import_operations_rollback_check'));
});

test('Stage 12.5 rollback migration adds scoped batch links to all imported record stores', async () => {
  const sql = await readFile(durableMemoryRollbackMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  for (const table of ['durable_memories', 'durable_user_profiles', 'durable_inside_jokes', 'durable_episodes']) {
    assert.ok(sql.includes('ALTER TABLE ' + table), 'missing batch link migration for ' + table);
    assert.ok(sql.includes(table + '_import_batch_fk'), 'missing batch foreign key for ' + table);
    assert.ok(sql.includes(table + '_import_batch_idx'), 'missing scoped import index for ' + table);
    assert.ok(drizzleSchema.includes("importBatchId: uuid('import_batch_id')"), 'missing Drizzle importBatchId field');
  }
  assert.equal((sql.match(/REFERENCES memory_import_batches\(id\)/g) ?? []).length, 4);
});

const aiOperationsMigrationPath = join(currentDirectory, '../../migrations/0015_ai_operations_foundation.sql');

test('Stage 13.1 operation migration and Drizzle schema provide owner/session-scoped durable jobs', async () => {
  const sql = await readFile(aiOperationsMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  for (const table of ['ai_operations', 'ai_operation_events']) {
    assert.ok(sql.includes('CREATE TABLE ' + table + ' ('), 'SQL migration missing: ' + table);
    assert.ok(drizzleSchema.includes("pgTable('" + table + "'"), 'Drizzle schema missing: ' + table);
  }
  assert.ok(sql.includes('UNIQUE (owner_id, operation_type, idempotency_key)'));
  assert.ok(sql.includes('FOREIGN KEY (channel_session_id, channel_id)'));
  assert.ok(sql.includes('FOREIGN KEY (operation_id, owner_id, channel_id)'));
  assert.ok(sql.includes('UNIQUE (operation_id, sequence_number)'));
  assert.ok(sql.includes("status IN ('queued', 'running', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'indeterminate')"));
  assert.ok(sql.includes('octet_length(request_payload::text) <= 32768'));
  assert.ok(sql.includes('octet_length(result_payload::text) <= 65536'));
  assert.ok(drizzleSchema.includes("uniqueIndex('channel_sessions_id_channel_uq')"));
  assert.ok(drizzleSchema.includes("uniqueIndex('ai_operations_idempotency_uq')"));
  assert.ok(drizzleSchema.includes("check('ai_operations_lease_check'"));
  assert.ok(drizzleSchema.includes("foreignKey({ name: 'ai_operation_events_operation_scope_fk'"));
  assert.ok(drizzleSchema.includes('aiOperations, aiOperationEvents'));
});


test('AI operation claims separate worker leases from the one-shot provider attempt marker', async () => {
  const sql = await readFile(aiOperationRuntimeMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');

  assert.ok(sql.includes('DROP CONSTRAINT ai_operations_lease_check'));
  assert.ok(sql.includes('attempt_count BETWEEN 0 AND 1'));
  assert.ok(sql.includes('ai_operations_attempt_marker_check'));
  assert.ok(sql.includes('provider_call_started_at IS NOT NULL'));
  assert.ok(sql.includes("'requeued'"));
  assert.ok(sql.includes('ai_operations_session_queue_idx'));

  assert.ok(drizzleSchema.includes("check('ai_operations_attempt_marker_check'"));
  assert.ok(drizzleSchema.includes("check('ai_operations_terminal_attempt_check'"));
  assert.ok(drizzleSchema.includes("index('ai_operations_session_queue_idx')"));
  assert.ok(drizzleSchema.includes("'requeued', 'succeeded'"));
});


test('Stage 14.2a autonomous decision cost reservations share the owner/month budget and mirror Drizzle', async () => {
  const sql = await readFile(channelDecisionCostBudgetMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('CREATE TABLE channel_decision_cost_reservations'));
  for (const column of [
    'decision_id UUID NOT NULL UNIQUE',
    'owner_id UUID NOT NULL REFERENCES app_users(id)',
    'channel_session_id UUID NOT NULL REFERENCES channel_sessions(id)',
    'session_generation BIGINT NOT NULL',
    'directly_addressed BOOLEAN NOT NULL DEFAULT FALSE',
    'vision_required BOOLEAN NOT NULL DEFAULT FALSE',
    'vision_required BOOLEAN NOT NULL DEFAULT FALSE',
    'provider_call_started_at TIMESTAMPTZ',
    'reserved_microusd BIGINT NOT NULL',
    'actual_microusd BIGINT',
  ]) assert.ok(sql.includes(column), 'SQL migration missing autonomous reservation field: ' + column);

  assert.ok(sql.includes('REFERENCES ai_owner_monthly_budgets(owner_id, month_start) ON DELETE CASCADE'));
  assert.ok(sql.includes('channel_decision_cost_reservations_owner_month_idx'));
  assert.ok(sql.includes('channel_decision_cost_reservations_session_idx'));
  assert.ok(sql.includes("status IN ('reserved', 'released', 'settled', 'indeterminate')"));
  assert.ok(drizzleSchema.includes("pgTable('channel_decision_cost_reservations'"));
  assert.ok(drizzleSchema.includes('channelDecisionCostReservations'));
  assert.ok(drizzleSchema.includes("providerCallStartedAt: timestamp('provider_call_started_at'"));
  assert.ok(drizzleSchema.includes('channel_decision_cost_budget_scope_fk'));
  assert.ok(drizzleSchema.includes('channel_decision_cost_reservation_usage_check'));
});

test('Stage 13.3b cost guard has operator-managed rate cards and owner-scoped monthly budget reservations', async () => {
  const sql = await readFile(aiOperationCostBudgetMigrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  for (const table of ['ai_model_rate_cards', 'ai_owner_monthly_budgets', 'ai_operation_cost_reservations']) {
    assert.ok(sql.includes('CREATE TABLE ' + table + ' ('), 'SQL migration missing: ' + table);
    assert.ok(drizzleSchema.includes("pgTable('" + table + "'"), 'Drizzle schema missing: ' + table);
  }
  assert.ok(sql.includes('input_microusd_per_million_tokens BIGINT'));
  assert.ok(sql.includes('output_microusd_per_million_tokens BIGINT'));
  assert.ok(sql.includes('PRIMARY KEY (owner_id, month_start)'));
  assert.ok(sql.includes('ai_operation_cost_reservations_one_active_uq'));
  assert.ok(sql.includes('ai_operation_cost_reservations_claim_uq'));
  assert.ok(sql.includes('ai_operation_cost_reservations_budget_scope_fk'));
  assert.ok(drizzleSchema.includes('aiModelRateCards, aiOwnerMonthlyBudgets, aiOperationCostReservations'));
  assert.ok(drizzleSchema.includes("uniqueIndex('ai_operation_cost_reservations_one_active_uq')"));
});
