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
