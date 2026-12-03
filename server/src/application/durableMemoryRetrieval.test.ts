import assert from 'node:assert/strict';
import test from 'node:test';
import type { DurableMemory } from './durableMemoryRepository.js';
import { DurableMemoryRetrievalService } from './durableMemoryRetrieval.js';

function memory(id: string, patch: Partial<DurableMemory> = {}): DurableMemory {
  return {
    id,
    kind: 'long_term',
    memoryType: 'fact',
    subject: 'chat_general',
    subjectUserId: null,
    subjectLogin: null,
    content: 'Зритель любит Phasmophobia и часто играет на стриме',
    context: 'Наблюдалось в нескольких эфирах',
    summary: '',
    tags: ['игра', 'Phasmophobia'],
    strength: 0.8,
    confidence: 0.9,
    isVerified: false,
    isPinned: false,
    status: 'active',
    sourceType: 'chat',
    sourceId: null,
    referenceCount: 0,
    lastReferencedAt: null,
    lastDecayedAt: null,
    expiresAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...patch,
  };
}

function buildService(overrides: {
  memories?: DurableMemory[];
  profiles?: Record<string, unknown>[];
  jokes?: Record<string, unknown>[];
  episodes?: Record<string, unknown>[];
} = {}) {
  const recalledMemories: string[] = [];
  const recalledEpisodes: string[] = [];
  const memoryRepository = {
    listMemories: async () => overrides.memories ?? [],
    markRecalled: async (_owner: string, _channel: string, id: string) => {
      recalledMemories.push(id);
      return true;
    },
  };
  const domainRepository = {
    listProfiles: async () => overrides.profiles ?? [],
    listJokes: async () => overrides.jokes ?? [],
    listEpisodes: async () => overrides.episodes ?? [],
    readPersonality: async () => ({ mood: 'gremlin', comfortLevel: 70, sessionCount: 4, dominantTraits: ['chaotic'] }),
    markEpisodeRecalled: async (_owner: string, _channel: string, id: string) => {
      recalledEpisodes.push(id);
      return true;
    },
  };
  return {
    service: new DurableMemoryRetrievalService(
      memoryRepository as never,
      domainRepository as never,
    ),
    recalledMemories,
    recalledEpisodes,
  };
}

test('durable retrieval prioritizes Golden Memory and selects only relevant records', async () => {
  const { service, recalledMemories } = buildService({
    memories: [
      memory('irrelevant', {
        content: 'Воспоминание о другом сюжете',
        tags: ['кулинария'],
        kind: 'long_term',
        strength: 0.1,
      }),
      memory('golden', {
        content: 'Golden Memory: важный факт о стримере',
        tags: ['стример'],
        kind: 'golden',
        isPinned: true,
        strength: 0.5,
      }),
      memory('viewer-memory', {
        content: 'Viewer любит Phasmophobia',
        subject: 'chatter',
        subjectUserId: 'viewer-1',
        subjectLogin: 'viewer',
        tags: ['Phasmophobia'],
      }),
    ],
  });

  const result = await service.retrieve('owner-1', 'channel-1', {
    recentMessages: [{ userId: 'viewer-1', login: 'viewer', text: 'Phasmophobia снова страшная' }],
    activeTopics: ['Phasmophobia'],
    tokenBudget: 600,
    now: Date.parse('2026-12-03T00:00:00.000Z'),
  });

  assert.ok(result.memories.some((item) => item.record.id === 'golden'));
  assert.ok(result.memories.some((item) => item.record.id === 'viewer-memory'));
  assert.ok(!result.memories.some((item) => item.record.id === 'irrelevant'));
  assert.ok(result.contextBlock.includes('DURABLE MEMORY'));
  assert.ok(result.contextBlock.includes('Golden Memory'));
  assert.ok(result.estimatedTokens <= 540);
  assert.deepEqual(new Set(recalledMemories), new Set(result.memories.map((item) => item.record.id)));
});

test('durable retrieval does not inject arbitrary transcript text and remains bounded', async () => {
  const many = Array.from({ length: 60 }, (_, index) => memory('memory-' + index, {
    content: 'Факт ' + index + ': ' + 'важная история стрима '.repeat(30),
    tags: ['история', 'стрим'],
    strength: 0.9,
  }));
  const { service } = buildService({ memories: many });
  const result = await service.retrieve('owner-1', 'channel-1', {
    recentMessages: [],
    transcriptText: 'СЕКРЕТНЫЙ ТРАНСКРИПТ должен влиять только на поиск',
    activeTopics: ['стрим'],
    tokenBudget: 300,
  });

  assert.ok(result.memories.length <= 12);
  assert.ok(result.estimatedTokens <= 270);
  assert.ok(!result.contextBlock.includes('СЕКРЕТНЫЙ ТРАНСКРИПТ'));
});

test('durable retrieval includes only non-blocked profiles of active viewers', async () => {
  const { service } = buildService({
    profiles: [
      { twitchUserId: 'viewer-1', username: 'viewer', relationship: 'regular', traits: ['helpful'], knownFacts: [], isBlocked: false },
      { twitchUserId: 'viewer-2', username: 'other', relationship: 'friend', traits: [], knownFacts: [], isBlocked: false },
      { twitchUserId: 'viewer-3', username: 'blocked', relationship: 'stranger', traits: [], knownFacts: [], isBlocked: true },
    ],
  });
  const result = await service.retrieve('owner-1', 'channel-1', {
    recentMessages: [{ userId: 'viewer-1', login: 'viewer', text: 'привет' }],
    tokenBudget: 400,
  });
  assert.deepEqual(result.profiles.map((profile) => profile.username), ['viewer']);
  assert.ok(result.contextBlock.includes('@viewer'));
  assert.ok(!result.contextBlock.includes('@blocked'));
});

test('durable retrieval rejects invalid or unbounded caller budgets', async () => {
  const { service } = buildService();
  await assert.rejects(
    service.retrieve('owner-1', 'channel-1', { recentMessages: [], tokenBudget: 20 }),
    /durable_memory_retrieval_invalid_context/,
  );
  await assert.rejects(
    service.retrieve('owner-1', 'channel-1', {
      recentMessages: Array.from({ length: 51 }, () => ({ login: 'viewer', text: 'x' })),
      tokenBudget: 500,
    }),
    /durable_memory_retrieval_invalid_context/,
  );
});
