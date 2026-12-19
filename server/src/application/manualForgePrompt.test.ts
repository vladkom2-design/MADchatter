import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelContext } from './channelContextAssembler.js';
import type { ManualAIOperationInput } from './aiOperationRepository.js';
import {
  buildManualForgePrompt,
  ManualForgePromptError,
  parseManualForgeCandidates,
} from './manualForgePrompt.js';

// Manual Forge uses the shared ChannelContext v4 contract.
const context = {
  schemaVersion: 4,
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

test('live-stream Forge requires fresh stream metadata and an attached server frame', () => {
  const operation: ManualAIOperationInput = {
    instruction: 'Учитывай происходящее на экране',
    contextMode: 'live_stream',
    candidateCount: 1,
  };
  assert.throws(() => buildManualForgePrompt({
    operationType: 'forge.generate',
    operation,
    context,
  }), (error: unknown) =>
    error instanceof ManualForgePromptError && error.code === 'live_frame_required');

  const liveContext = {
    ...context,
    streamMetadata: {
      ...context.streamMetadata,
      availability: 'live',
      observedAt: '2026-12-11T00:00:00.000Z',
      ageMs: 5_000,
      streamId: 'stream-1',
      title: 'Тестовый эфир',
    },
  } as unknown as ChannelContext;
  const prompt = buildManualForgePrompt({
    operationType: 'forge.generate',
    operation,
    context: liveContext,
    hasImage: true,
    transcriptSegments: [{
      text: 'Сейчас попробуем пройти этот момент.',
      startedAt: '2026-12-11T00:00:00.000Z',
      endedAt: '2026-12-11T00:00:03.000Z',
    }],
  });
  assert.match(prompt.user, /liveStreamEvidence/);
  assert.match(prompt.user, /Сейчас попробуем пройти этот момент/);
  assert.match(prompt.user, /speakerAttribution/);
  assert.doesNotMatch(prompt.user, /stream-1|session-private-id|owner-private-id/);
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

test('live-stream Refine preserves the draft and adds bounded server evidence', () => {
  const liveContext = {
    ...context,
    streamMetadata: {
      ...context.streamMetadata,
      availability: 'live',
      observedAt: new Date().toISOString(),
      ageMs: 2_000,
      streamId: 'live-stream-refine',
      title: 'Текущий эфир',
    },
  } as unknown as ChannelContext;
  const prompt = buildManualForgePrompt({
    operationType: 'forge.refine',
    operation: {
      instruction: 'Сделай естественнее с учётом текущей ситуации',
      contextMode: 'live_stream',
      candidateText: 'Ну да, сейчас самое время для такого манёвра',
    },
    context: liveContext,
    hasImage: true,
    transcriptSegments: [{
      text: 'Осторожно, сейчас будет поворот.',
      startedAt: new Date(Date.now() - 3_000).toISOString(),
      endedAt: new Date().toISOString(),
    }],
  });

  assert.equal(prompt.expectedCandidateCount, 1);
  assert.match(prompt.user, /Refine the supplied draft/);
  assert.match(prompt.user, /Ну да, сейчас самое время для такого манёвра/);
  assert.match(prompt.user, /Осторожно, сейчас будет поворот/);
  assert.match(prompt.user, /one fresh server-captured JPEG/);
});

test('candidate parsing requires exact count, uniqueness and safe chat style', () => {
  assert.deepEqual(parseManualForgeCandidates({ candidates: ['Первый', 'Второй'] }, 2), ['Первый', 'Второй']);
  assert.deepEqual(parseManualForgeCandidates('{"candidates":["Один"]}', 1), ['Один']);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Один'] }, 2), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Один', ' один '] }, 2), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Привет 😀'] }, 1), ManualForgePromptError);
  assert.throws(() => parseManualForgeCandidates({ candidates: ['Привет — чат'] }, 1), ManualForgePromptError);
});
