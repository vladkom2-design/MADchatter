import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMemoryImportPlan, canonicalImportJson } from './durableMemoryImportClient.js';

test('unified import plan builds domain chunks and stable manifest checksums', async () => {
  const memories = Array.from({ length: 205 }, (_, index) => ({
    id: 'memory-' + index,
    type: 'fact',
    subject: 'chat_general',
    content: 'Memory ' + index,
    strength: 0.7,
    confidence: 0.8,
    tags: [],
  }));
  const plan = await buildMemoryImportPlan({
    channel: 'MyChannel',
    autoMemory: {
      memories,
      profiles: [{ username: 'viewer', traits: ['helpful'], knownFacts: [] }],
      jokes: [],
      personality: { mood: 'playful', apiKey: 'must-not-export' },
    },
    episodicMemory: { episodes: [{ id: 'episode-1', title: 'raid', summary: 'A raid happened', startedAt: 1, endedAt: 2, participants: [], topics: [] }] },
    ltm: {
      longTermMemory: 'A long running memory',
      goldenMemoryId: 'memory-0',
      pinnedMemories: [{
        id: 'memory-1', type: 'chat', content: 'Pinned memory', label: 'Pinned', timestamp: 123,
        imageUrl: 'https://example.test/private-image.png',
      }],
    },
  }, '950e8400-e29b-41d4-a716-446655440000', 'local-import-001');

  assert.equal(plan.manifest.sourceChannel, 'mychannel');
  assert.equal(plan.manifest.sourceVersion, 1);
  assert.equal(plan.manifest.domains.length, 7);
  assert.deepEqual(plan.manifest.domains.find((domain) => domain.domain === 'memories') && {
    recordCount: plan.manifest.domains.find((domain) => domain.domain === 'memories')!.recordCount,
    chunkCount: plan.manifest.domains.find((domain) => domain.domain === 'memories')!.chunkCount,
  }, { recordCount: 205, chunkCount: 3 });
  assert.equal(plan.chunks.memories[0]?.length, 100);
  assert.equal(plan.chunks.memories[1]?.length, 100);
  assert.equal(plan.chunks.memories[2]?.length, 5);
  assert.equal(plan.manifest.domains.every((domain) => /^[a-f0-9]{64}$/.test(domain.checksum)), true);
  assert.deepEqual(plan.records.channel_notes[0], {
    longTermMemory: 'A long running memory',
    pinnedMemories: [{ id: 'memory-1', type: 'chat', content: 'Pinned memory', label: 'Pinned', timestamp: 123 }],
    goldenMemoryId: 'memory-0',
  });
  assert.equal(canonicalImportJson(plan.records.personality[0]).includes('apiKey'), false);
  assert.equal(canonicalImportJson(plan.records.channel_notes[0]).includes('imageUrl'), false);
});

test('unified import plan rejects missing channel and does not mutate supplied local records', async () => {
  await assert.rejects(() => buildMemoryImportPlan({ channel: '' }));
  const profile = { username: 'viewer', traits: ['regular'] };
  const entry = { channel: 'streamer', autoMemory: { profiles: [profile] } };
  const before = JSON.stringify(entry);
  await buildMemoryImportPlan(entry);
  assert.equal(JSON.stringify(entry), before);
});
