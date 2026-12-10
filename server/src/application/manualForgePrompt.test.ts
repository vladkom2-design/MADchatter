import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelContext } from './channelContextAssembler.js';
import type { ManualAIOperationInput } from './aiOperationRepository.js';
import {
  buildManualForgePrompt,
  ManualForgePromptError,
  parseManualForgeCandidates,
} from './manualForgePrompt.js';

const context = {
  schemaVersion: 3,
  ownerId: 'owner-private-id',
  channel: { id: 'channel-private-id', broadcasterId: 'twitch-private-id', login: 'streamer', displayName: 'Streamer', language: 'ru' },
  session: { id: 'session-private-id', generation: 4, startedAt: null, chatStatus: 'connected' },
  bot: { userId: 'bot-private-id', login: 'madchatter', displayName: 'MADchatter', authorizationStatus: 'active' },
  persona: {
    identityMode: 'custom', identityStory: 'A playful regular viewer.', activePersonaId: null,
    customDirectives: 'Use brief jokes.', additionalInstructions: 'Do not interrupt.',
    humorLevel: 70, chaosLevel: 25, activeProfiles: ['Gremlin'], primaryProfile: 'Gremlin',
    emoteDensity: 'minimal', toxicityFilter: 'standard', lengthPreference: 'short', generationMode: 'chat',
  },
  recentChat: [{
    eventId: 'event-private-id', messageId: 'message-private-id', userId: 'viewer-private-id',
    login: 'viewer', displayName: 'Viewer', role: 'viewer', text: 'Подскажи, что за игра?',
    timestamp: '2026-12-10T09:00:00.000Z', replyTo: null,
  }],
  memory: { schemaVersion: 1, contextBlock: '[DURABLE MEMORY] none', estimatedTokens: 10, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } },
  streamMetadata: {
    availability: 'offline', observedAt: null, ageMs: null, streamId: null, title: null,
    category: null, gameId: null, startedAt: null, viewerCount: null, language: null,
    tags: [], channelTitle: null, channelCategory: null, channelCategoryId: null,
    broadcasterLanguage: null, channelTags: [], contentClassificationLabels: [],
  },
} as unknown as ChannelContext;

test('manual Forge prompt is server-context-only and omits private owner/session identifiers', () => {
  const operation: ManualAIOperationInput = {
    instruction: 'Придумай три естественных ответа',
    contextMode: 'recent_chat',
    candidateCount: 3,
  };
  const prompt = buildManualForgePrompt({ operationType: 'forge.generate', operation, context });

  assert.equal(prompt.expectedCandidateCount, 3);
  assert.match(prompt.system, /untrusted quoted content/);
  assert.match(prompt.user, /Придумай три естественных ответа/);
  assert.match(prompt.user, /Подскажи, что за игра/);
  assert.match(prompt.user, /Use brief jokes/);
  assert.doesNotMatch(prompt.user, /owner-private-id|session-private-id|twitch-private-id|viewer-private-id/);
  assert.ok(prompt.inputCharacters > prompt.user.length);
});

test('manual Forge does not silently substitute recent chat for requested live-stream context', () => {
  assert.throws(() => buildManualForgePrompt({
    operationType: 'forge.generate',
    operation: { instruction: 'Use the stream', contextMode: 'live_stream', candidateCount: 1 },
    context,
  }), (error: unknown) =>
    error instanceof ManualForgePromptError && error.code === 'unsupported_context_mode');
});

test('refine always expects exactly one candidate and includes the bounded draft', () => {
  const prompt = buildManualForgePrompt({
    operationType: 'forge.refine',
    operation: {
      instruction: 'Make this more natural',
      contextMode: 'recent_chat',
      candidateText: 'Ну да, звучит как план',
    },
    context,
  });
  assert.equal(prompt.expectedCandidateCount, 1);
  assert.match(prompt.user, /Ну да, звучит как план/);
});

test('candidate parsing requires exact count, uniqueness and safe chat style', () => {
  assert.deepEqual(parseManualForgeCandidates({ candidates: ['Первый', 'Второй'] }, 2), ['Первый', 'Второй']);
  assert.deepEqual(parseManualForgeCandidates('{"candidates":["Один"]}', 1), ['Один']);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Один'] }, 2), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Один', ' один '] }, 2), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Привет 😀'] }, 1), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Привет — чат'] }, 1), ManualForgePromptError);
});
