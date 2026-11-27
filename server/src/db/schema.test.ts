import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const migrationPath = join(dirname(fileURLToPath(import.meta.url)), '../../migrations/0001_foundation.sql');

test('Foundation migration creates the expected core tables and constraints', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  for (const table of ['app_users', 'twitch_accounts', 'web_sessions', 'channels', 'channel_settings', 'channel_sessions', 'session_events', 'outbox_events', 'runtime_inbox']) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`, 'i'));
  }
  assert.match(sql, /access_token_ciphertext BYTEA NOT NULL/i);
  assert.match(sql, /refresh_token_ciphertext BYTEA NOT NULL/i);
  assert.match(sql, /token_hash BYTEA NOT NULL UNIQUE/i);
  assert.match(sql, /WHERE desired_state = 'running'/i);
});


test('Foundation migration enforces enum-like values and non-negative counters', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  const drizzleSchema = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'schema.ts'), 'utf8');

  assert.match(sql, /role TEXT NOT NULL DEFAULT 'owner' CHECK \\(role IN \\('owner', 'admin'\\)\\)/i);
  assert.match(sql, /status TEXT NOT NULL DEFAULT 'active' CHECK \\(status IN \\('active', 'disabled'\\)\\)/i);
  assert.match(sql, /desired_state TEXT NOT NULL DEFAULT 'stopped' CHECK \\(desired_state IN \\('running', 'stopped'\\)\\)/i);
  assert.match(sql, /generation BIGINT NOT NULL DEFAULT 0 CHECK \\(generation >= 0\\)/i);
  assert.match(sql, /severity TEXT NOT NULL DEFAULT 'info' CHECK \\(severity IN \\('debug', 'info', 'warn', 'error'\\)\\)/i);
  assert.match(sql, /attempt_count BIGINT NOT NULL DEFAULT 0 CHECK \\(attempt_count >= 0\\)/i);

  for (const constraint of [
    'app_users_role_check',
    'app_users_status_check',
    'channel_sessions_desired_state_check',
    'channel_sessions_generation_check',
    'session_events_severity_check',
    'outbox_events_attempt_count_check',
  ]) {
    assert.ok(drizzleSchema.includes(`check('${constraint}'`), `Drizzle schema is missing ${constraint}`);
  }
});

test('Drizzle session event index matches the SQL descending order', async () => {
  const sql = await readFile(migrationPath, 'utf8');
  const drizzleSchema = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'schema.ts'), 'utf8');
  assert.match(sql, /CREATE INDEX session_events_session_created_idx ON session_events\\(channel_session_id, created_at DESC\\)/i);
  assert.match(drizzleSchema, /table\\.createdAt\\.desc\\(\\)\\.nullsFirst\\(\\)/);
});
