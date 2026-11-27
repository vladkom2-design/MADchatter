import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = join(currentDirectory, '../../migrations/0001_foundation.sql');
const schemaPath = join(currentDirectory, 'schema.ts');

test('Foundation migration creates the expected core tables and protected token fields', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  for (const table of ['app_users', 'twitch_accounts', 'web_sessions', 'channels', 'channel_settings', 'channel_sessions', 'session_events', 'outbox_events', 'runtime_inbox']) {
    assert.ok(sql.includes(`CREATE TABLE ${table} (`), `Missing table: ${table}`);
  }
  assert.ok(sql.includes('access_token_ciphertext BYTEA NOT NULL'));
  assert.ok(sql.includes('refresh_token_ciphertext BYTEA NOT NULL'));
  assert.ok(sql.includes('token_hash BYTEA NOT NULL UNIQUE'));
  assert.ok(sql.includes("WHERE desired_state = 'running'"));
});

test('SQL migration and Drizzle schema contain the same important CHECK constraints', async () => {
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
    assert.ok(sql.includes(constraint), `SQL migration is missing: ${constraint}`);
  }

  const drizzleConstraints = [
    'app_users_role_check',
    'app_users_status_check',
    'channel_sessions_desired_state_check',
    'channel_sessions_generation_check',
    'session_events_severity_check',
    'outbox_events_attempt_count_check',
  ];
  for (const constraint of drizzleConstraints) {
    assert.ok(drizzleSchema.includes(`check('${constraint}'`), `Drizzle schema is missing: ${constraint}`);
  }
});

test('Drizzle session event index matches the SQL descending order', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  const drizzleSchema = await readFile(schemaPath, 'utf8');
  assert.ok(sql.includes('CREATE INDEX session_events_session_created_idx ON session_events(channel_session_id, created_at DESC)'));
  assert.ok(drizzleSchema.includes('table.createdAt.desc().nullsFirst()'));
});
