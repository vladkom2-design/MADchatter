import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { closeDatabase, pool } from '../db/client.js';
import { DurableMemoryImportService, memoryImportChecksum } from './durableMemoryImportService.js';

const suffix = randomUUID().replaceAll('-', '');
const ownerTwitchId = 'import-owner-' + suffix;
const botTwitchId = 'import-bot-' + suffix;
const broadcasterId = 'import-channel-' + suffix;
let ownerId: string | null = null;
let accountId: string | null = null;
let channelId: string | null = null;
let sessionId: string | null = null;

after(async () => {
  if (sessionId) await pool.query('DELETE FROM channel_sessions WHERE id = $1', [sessionId]).catch(() => undefined);
  if (channelId) await pool.query('DELETE FROM channels WHERE id = $1', [channelId]).catch(() => undefined);
  if (accountId) await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [accountId]).catch(() => undefined);
  if (ownerId) await pool.query('DELETE FROM app_users WHERE id = $1', [ownerId]).catch(() => undefined);
  await closeDatabase();
});

test('memory import uploads, previews, applies, verifies, exports and rolls back only unchanged rows', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [ownerTwitchId, 'import_owner_' + suffix.slice(0, 10), 'Import Test Owner'],
  );
  ownerId = owner.rows[0]!.id;
  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status) " +
    "VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'integration-v1', 'active') RETURNING id",
    [ownerId, botTwitchId, 'import_bot_' + suffix.slice(0, 10), 'Import Test Bot', Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  accountId = account.rows[0]!.id;
  const channel = await pool.query<{ id: string }>(
    "INSERT INTO channels (broadcaster_id, login, display_name) VALUES ($1, 'import_streamer', 'Import Streamer') RETURNING id",
    [broadcasterId],
  );
  channelId = channel.rows[0]!.id;
  const session = await pool.query<{ id: string }>(
    "INSERT INTO channel_sessions (channel_id, twitch_account_id, desired_state, runtime_status, chat_status, generation, lease_owner, lease_until, started_at) " +
    "VALUES ($1, $2, 'running', 'running', 'connected', 1, 'import-test', NOW() + INTERVAL '5 minutes', NOW()) RETURNING id",
    [channelId, accountId],
  );
  sessionId = session.rows[0]!.id;

  const service = new DurableMemoryImportService({ pool, botUserId: botTwitchId, broadcasterUserId: broadcasterId });
  const sourceRecords = [{
    id: 'legacy-memory-001',
    type: 'fact',
    subject: 'chat_general',
    content: 'The channel often plays co-op horror games',
    summary: 'Co-op horror games',
    tags: ['horror', 'co-op'],
    strength: 0.8,
    confidence: 0.9,
    isVerified: false,
    isPinned: false,
    source: 'manual',
    referenceCount: 2,
    createdAt: Date.now() - 7 * 86_400_000,
  }];
  const importId = randomUUID();
  const manifest = {
    schemaVersion: 1,
    importId,
    idempotencyKey: 'integration-import-' + suffix.slice(0, 12),
    sourceDatabase: 'madchatter-memory',
    sourceVersion: 2,
    sourceChannel: 'import_streamer',
    domains: [{
      domain: 'memories',
      recordCount: 1,
      chunkCount: 1,
      checksum: memoryImportChecksum(sourceRecords),
    }],
  };

  const created = await service.createImport(ownerId!, manifest);
  assert.equal(created.batches[0]?.status, 'created');
  await service.uploadChunk(ownerId!, importId, 'memories', 0, sourceRecords);
  const preview = await service.preview(ownerId!, importId, 'memories');
  assert.equal((preview.preview as Record<string, unknown>)?.wouldInsert, 1);

  const applying = await service.applyImport(ownerId!, importId);
  assert.equal(applying.batches[0]?.appliedChunkCount, 1);
  const verified = await service.verifyImport(ownerId!, importId);
  assert.equal(verified.batches[0]?.status, 'completed');
  assert.equal(verified.batches[0]?.acceptedCount, 1);

  const exported = await service.exportDomain(ownerId!, 'memories', undefined, 10);
  const exportedMemory = (exported.records as Array<Record<string, unknown>>)[0];
  assert.equal(exportedMemory?.id, 'legacy-memory-001');
  assert.equal(exportedMemory?.createdAt, sourceRecords[0]!.createdAt);
  const insertedMemory = await pool.query<{ created_at: Date; status: string }>(
    "SELECT created_at, status FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = 'legacy-memory-001'",
    [ownerId, channelId],
  );
  assert.equal(new Date(insertedMemory.rows[0]!.created_at).getTime(), sourceRecords[0]!.createdAt);
  assert.equal(insertedMemory.rows[0]!.status, 'active');

  await service.rollbackImport(ownerId!, importId);
  const remaining = await pool.query(
    "SELECT id FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = 'legacy-memory-001'",
    [ownerId, channelId],
  );
  assert.equal(remaining.rows.length, 0);
});

test('rollback preserves a memory row edited after import and reports a conflict', async () => {
  const owner = await pool.query<{ id: string }>(
    "INSERT INTO app_users (twitch_user_id, login, display_name, role, status) VALUES ($1, $2, $3, 'owner', 'active') RETURNING id",
    [ownerTwitchId + '-2', 'import_owner2_' + suffix.slice(0, 8), 'Import Test Owner 2'],
  );
  const secondOwnerId = owner.rows[0]!.id;
  const account = await pool.query<{ id: string }>(
    "INSERT INTO twitch_accounts (owner_id, twitch_user_id, login, display_name, scopes, access_token_ciphertext, refresh_token_ciphertext, encryption_key_version, auth_status) " +
    "VALUES ($1, $2, $3, $4, ARRAY['user:read:chat','user:write:chat'], $5, $6, 'integration-v1', 'active') RETURNING id",
    [secondOwnerId, botTwitchId + '-2', 'import_bot2_' + suffix.slice(0, 8), 'Import Test Bot 2', Buffer.from('encrypted-access'), Buffer.from('encrypted-refresh')],
  );
  const secondAccountId = account.rows[0]!.id;
  const channel = await pool.query<{ id: string }>(
    "INSERT INTO channels (broadcaster_id, login, display_name) VALUES ($1, 'import_streamer2', 'Import Streamer 2') RETURNING id",
    [broadcasterId + '-2'],
  );
  const secondChannelId = channel.rows[0]!.id;
  const session = await pool.query<{ id: string }>(
    "INSERT INTO channel_sessions (channel_id, twitch_account_id, desired_state, runtime_status, chat_status, generation, lease_owner, lease_until, started_at) " +
    "VALUES ($1, $2, 'running', 'running', 'connected', 1, 'import-test-2', NOW() + INTERVAL '5 minutes', NOW()) RETURNING id",
    [secondChannelId, secondAccountId],
  );
  const secondSessionId = session.rows[0]!.id;
  try {
    const service = new DurableMemoryImportService({
      pool, botUserId: botTwitchId + '-2', broadcasterUserId: broadcasterId + '-2',
    });
    const sourceRecords = [{
      id: 'legacy-memory-modified',
      type: 'fact',
      subject: 'chat_general',
      content: 'Original imported value',
      summary: 'Original',
      tags: [],
      strength: 0.7,
      confidence: 0.8,
      isVerified: false,
      isPinned: false,
      source: 'manual',
      referenceCount: 0,
    }];
    const importId = randomUUID();
    await service.createImport(secondOwnerId, {
      schemaVersion: 1, importId, idempotencyKey: 'modified-import-' + suffix.slice(0, 10),
      sourceDatabase: 'madchatter-memory', sourceVersion: 2, sourceChannel: 'import_streamer2',
      domains: [{ domain: 'memories', recordCount: 1, chunkCount: 1, checksum: memoryImportChecksum(sourceRecords) }],
    });
    await service.uploadChunk(secondOwnerId, importId, 'memories', 0, sourceRecords);
    await service.preview(secondOwnerId, importId, 'memories');
    await service.applyImport(secondOwnerId, importId);
    await service.verifyImport(secondOwnerId, importId);
    await pool.query(
      "UPDATE durable_memories SET content = 'Edited after import' WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = 'legacy-memory-modified'",
      [secondOwnerId, secondChannelId],
    );
    const rolledBack = await service.rollbackImport(secondOwnerId, importId);
    assert.equal(rolledBack.batches[0]?.status, 'rolled_back');
    assert.equal(rolledBack.batches[0]?.conflictCount, 1);
    const row = await pool.query<{ content: string }>(
      "SELECT content FROM durable_memories WHERE owner_id = $1 AND channel_id = $2 AND imported_from_id = 'legacy-memory-modified'",
      [secondOwnerId, secondChannelId],
    );
    assert.equal(row.rows[0]?.content, 'Edited after import');
  } finally {
    await pool.query('DELETE FROM channel_sessions WHERE id = $1', [secondSessionId]).catch(() => undefined);
    await pool.query('DELETE FROM channels WHERE id = $1', [secondChannelId]).catch(() => undefined);
    await pool.query('DELETE FROM twitch_accounts WHERE id = $1', [secondAccountId]).catch(() => undefined);
    await pool.query('DELETE FROM app_users WHERE id = $1', [secondOwnerId]).catch(() => undefined);
  }
});
