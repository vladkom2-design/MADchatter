import assert from 'node:assert/strict';
import test from 'node:test';
import type { AIOperationClaim } from './aiOperationRuntimeRepository.js';
import type { ChannelContext } from './channelContextAssembler.js';
import type { AIOperationCostReservation } from './aiOperationCostBudgetRepository.js';
import type { AIProviderGateway } from './providerGateway.js';
import { createManualForgeExecutor } from './manualForgeExecutor.js';

const claim: AIOperationClaim = {
  id: '33333333-3333-4333-8333-333333333333',
  ownerId: '44444444-4444-4444-8444-444444444444',
  channelId: '22222222-2222-4222-8222-222222222222',
  channelSessionId: '11111111-1111-4111-8111-111111111111',
  sessionGeneration: 1,
  operationType: 'forge.generate',
  input: { instruction: 'Придумай два сообщения', contextMode: 'recent_chat', candidateCount: 2 },
  claimToken: '55555555-5555-4555-8555-555555555555',
  workerId: 'worker-test',
  leaseEpoch: 1,
  leaseUntil: new Date(Date.now() + 30_000),
  attemptCount: 0,
  providerCallStartedAt: null,
  runtimeSession: {
    id: '11111111-1111-4111-8111-111111111111',
    channelId: '22222222-2222-4222-8222-222222222222',
    generation: 1,
    leaseOwner: 'runtime-test',
  },
};
const context = {
  schemaVersion: 3,
  ownerId: claim.ownerId,
  channel: { id: claim.channelId, broadcasterId: 'twitch-1', login: 'streamer', displayName: 'Streamer', language: 'ru' },
  session: { id: claim.channelSessionId, generation: 1, startedAt: null, chatStatus: 'connected' },
  bot: { userId: 'bot-1', login: 'madchatter', displayName: 'MADchatter', authorizationStatus: 'active' },
  persona: {
    identityMode: 'custom', identityStory: 'Regular viewer.', activePersonaId: null,
    customDirectives: '', additionalInstructions: '', humorLevel: 50, chaosLevel: 20,
    activeProfiles: [], primaryProfile: 'Hype', emoteDensity: 'moderate',
    toxicityFilter: 'standard', lengthPreference: 'short', generationMode: 'chat',
  },
  recentChat: [{
    eventId: 'event-1', messageId: 'message-1', userId: 'viewer-1', login: 'viewer',
    displayName: 'Viewer', role: 'viewer', text: 'Что за игра?', timestamp: '2026-12-11T00:00:00.000Z', replyTo: null,
  }],
  memory: { schemaVersion: 1, contextBlock: 'No relevant historical memories.', estimatedTokens: 12, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } },
  streamMetadata: {
    availability: 'offline', observedAt: null, ageMs: null, streamId: null, title: null,
    category: null, gameId: null, startedAt: null, viewerCount: null, language: null,
    tags: [], channelTitle: null, channelCategory: null, channelCategoryId: null,
    broadcasterLanguage: null, channelTags: [], contentClassificationLabels: [],
  },
} as unknown as ChannelContext;
const reservation: AIOperationCostReservation = {
  id: '66666666-6666-4666-8666-666666666666',
  operationId: claim.id, ownerId: claim.ownerId, monthStart: '2026-12-01',
  provider: 'openai', model: 'gpt-test', reservedMicrousd: '1000',
};

function createHarness(blockBudget = false) {
  const calls: string[] = [];
  const costRepo = {
    canExecuteForSession: async () => true,
    reserveForClaim: async () => {
      calls.push('reserve');
      if (blockBudget) throw Object.assign(new Error('blocked'), { code: 'monthly_budget_not_configured' });
      return reservation;
    },
    releaseBeforeProviderCall: async () => { calls.push('release'); return true; },
    settleAfterProviderCall: async () => { calls.push('settle'); return true; },
    markIndeterminate: async () => { calls.push('indeterminate'); return true; },
  };
  const providerRepo = {
    loadForOwner: async () => ({
      configuration: { provider: 'openai' as const, model: 'gpt-test', apiKey: 'secret' },
      visionEnabled: false,
    }),
  };
  const contextAssembler = { assemble: async () => context };
  const executor = createManualForgeExecutor({
    contextAssembler,
    generationProviderRepository: providerRepo as never,
    costBudgetRepository: costRepo as never,
    createGateway: () => ({
      generate: async () => {
        calls.push('provider');
        return {
          json: { candidates: ['Первый вариант', 'Второй вариант'] },
          text: '{"candidates":["Первый вариант","Второй вариант"]}',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          provider: 'openai',
          model: 'gpt-test',
          finishReason: 'stop',
        };
      },
    }) as unknown as AIProviderGateway,
  });
  return { executor, calls };
}

test('manual Forge reserves budget, crosses provider marker, settles usage and returns parsed candidates', async () => {
  const harness = createHarness();
  const result = await harness.executor.execute({
    claim, signal: new AbortController().signal,
    beginProviderCall: async () => { harness.calls.push('marker'); return true; },
  });
  assert.deepEqual(result.result, { candidates: ['Первый вариант', 'Второй вариант'] });
  assert.deepEqual(harness.calls, ['reserve', 'marker', 'provider', 'settle']);
});
test('manual Forge never crosses the provider marker when budget is not configured', async () => {
  const harness = createHarness(true);
  await assert.rejects(harness.executor.execute({
    claim, signal: new AbortController().signal,
    beginProviderCall: async () => { harness.calls.push('marker'); return true; },
  }));
  assert.deepEqual(harness.calls, ['reserve']);
});
test('manual Forge releases a reservation when the durable provider marker is rejected', async () => {
  const harness = createHarness();
  await assert.rejects(harness.executor.execute({
    claim, signal: new AbortController().signal,
    beginProviderCall: async () => false,
  }));
  assert.deepEqual(harness.calls, ['reserve', 'release']);
});
test('manual Forge marks the full reservation indeterminate after a provider failure', async () => {
  const harness = createHarness();
  const executor = createManualForgeExecutor({
    contextAssembler: { assemble: async () => context },
    generationProviderRepository: { loadForOwner: async () => ({ configuration: { provider: 'openai', model: 'gpt-test', apiKey: 'secret' }, visionEnabled: false }) } as never,
    costBudgetRepository: {
      canExecuteForSession: async () => true,
      reserveForClaim: async () => { harness.calls.push('reserve'); return reservation; },
      releaseBeforeProviderCall: async () => { harness.calls.push('release'); return true; },
      settleAfterProviderCall: async () => { harness.calls.push('settle'); return true; },
      markIndeterminate: async () => { harness.calls.push('indeterminate'); return true; },
    } as never,
    createGateway: () => ({
      generate: async () => { harness.calls.push('provider'); throw new Error('private provider response'); },
    }) as unknown as AIProviderGateway,
  });
  await assert.rejects(executor.execute({
    claim, signal: new AbortController().signal,
    beginProviderCall: async () => { harness.calls.push('marker'); return true; },
  }));
  assert.deepEqual(harness.calls, ['reserve', 'marker', 'provider', 'indeterminate']);
});

test('live Manual Forge reserves image-aware budget before capturing one server frame', async () => {
  const calls: string[] = [];
  const liveContext = {
    ...context,
    streamMetadata: {
      ...context.streamMetadata,
      availability: 'live',
      observedAt: '2026-12-11T00:00:00.000Z',
      ageMs: 5_000,
      streamId: 'live-stream-1',
      title: 'Тестовый эфир',
    },
  } as unknown as ChannelContext;
  const liveClaim: AIOperationClaim = {
    ...claim,
    input: { instruction: 'Учти происходящее в эфире', contextMode: 'live_stream', candidateCount: 1 },
  };
  const frame = {
    mimeType: 'image/jpeg' as const,
    dataBase64: 'AAECAwQ=',
  };
  let receivedImage: unknown = null;
  let receivedPrompt = '';
  let reservedInputCeiling = 0;
  let reservedOutputCeiling = 0;
  const executor = createManualForgeExecutor({
    contextAssembler: { assemble: async () => liveContext } as never,
    generationProviderRepository: {
      loadForOwner: async () => ({
        configuration: { provider: 'openai' as const, model: 'gpt-test', apiKey: 'secret' },
        visionEnabled: true,
      }),
    } as never,
    costBudgetRepository: {
      canExecuteForSession: async () => true,
      reserveForClaim: async (_claim: unknown, pricing: { inputTokenCeiling: number; outputTokenCeiling: number }) => {
        calls.push('reserve');
        reservedInputCeiling = pricing.inputTokenCeiling;
        reservedOutputCeiling = pricing.outputTokenCeiling;
        return reservation;
      },
      releaseBeforeProviderCall: async () => { calls.push('release'); return true; },
      settleAfterProviderCall: async () => { calls.push('settle'); return true; },
      markIndeterminate: async () => { calls.push('indeterminate'); return true; },
    } as never,
    visionEnabled: true,
    mediaProvider: {
      getSnapshot: () => ({ state: 'active', streamId: 'live-stream-1' }),
      getTranscript: async () => {
        calls.push('transcript');
        return [
          {
            text: 'Устаревший фрагмент, не относящийся к текущему кадру.',
            startedAt: new Date(Date.now() - 600_000).toISOString(),
            endedAt: new Date(Date.now() - 590_000).toISOString(),
          },
          {
            text: 'Сейчас попробуем пройти этот момент.',
            startedAt: new Date(Date.now() - 3_000).toISOString(),
            endedAt: new Date().toISOString(),
          },
        ];
      },
      captureFrame: async () => {
        calls.push('frame');
        return frame;
      },
    },
    createGateway: () => ({
      generate: async (request: { image?: unknown; messages: Array<{ content: string }> }) => {
        calls.push('provider');
        receivedImage = request.image;
        receivedPrompt = request.messages[0]?.content ?? '';
        return {
          json: { candidates: ['Реакция на происходящее'] },
          text: '{"candidates":["Реакция на происходящее"]}',
          usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
          provider: 'openai',
          model: 'gpt-test',
          finishReason: 'stop',
        };
      },
    }) as unknown as AIProviderGateway,
  });

  const result = await executor.execute({
    claim: liveClaim,
    signal: new AbortController().signal,
    beginProviderCall: async () => { calls.push('marker'); return true; },
  });

  assert.deepEqual(result.result, { candidates: ['Реакция на происходящее'] });
  assert.deepEqual(calls, ['transcript', 'reserve', 'frame', 'marker', 'provider', 'settle']);
  assert.deepEqual(receivedImage, frame);
  assert.match(receivedPrompt, /Сейчас попробуем пройти этот момент/);
  assert.doesNotMatch(receivedPrompt, /Устаревший фрагмент/);
  assert.ok(reservedInputCeiling >= 16_384);
  assert.equal(reservedOutputCeiling, 1_024);
});

test('live Manual Forge fails closed without vision capability and does not reserve or capture media', async () => {
  const calls: string[] = [];
  const liveContext = {
    ...context,
    streamMetadata: {
      ...context.streamMetadata,
      availability: 'live',
      observedAt: '2026-12-11T00:00:00.000Z',
      ageMs: 5_000,
      streamId: 'live-stream-1',
    },
  } as unknown as ChannelContext;
  const liveClaim: AIOperationClaim = {
    ...claim,
    input: { instruction: 'Учти происходящее в эфире', contextMode: 'live_stream', candidateCount: 1 },
  };
  const executor = createManualForgeExecutor({
    contextAssembler: { assemble: async () => liveContext } as never,
    generationProviderRepository: {
      loadForOwner: async () => ({
        configuration: { provider: 'openai' as const, model: 'gpt-test', apiKey: 'secret' },
        visionEnabled: false,
      }),
    } as never,
    costBudgetRepository: {
      canExecuteForSession: async () => true,
      reserveForClaim: async () => { calls.push('reserve'); return reservation; },
      releaseBeforeProviderCall: async () => { calls.push('release'); return true; },
      settleAfterProviderCall: async () => { calls.push('settle'); return true; },
      markIndeterminate: async () => { calls.push('indeterminate'); return true; },
    } as never,
    visionEnabled: true,
    mediaProvider: {
      getSnapshot: () => ({ state: 'active', streamId: 'live-stream-1' }),
      getTranscript: async () => { calls.push('transcript'); return []; },
      captureFrame: async () => { calls.push('frame'); return null; },
    },
    createGateway: () => ({
      generate: async () => { calls.push('provider'); throw new Error('must not call provider'); },
    }) as unknown as AIProviderGateway,
  });

  await assert.rejects(executor.execute({
    claim: liveClaim,
    signal: new AbortController().signal,
    beginProviderCall: async () => { calls.push('marker'); return true; },
  }), (error: unknown) =>
    error instanceof Error && 'code' in error &&
    (error as { code: string }).code === 'vision_disabled');
  assert.deepEqual(calls, []);
});

test('live Manual Forge releases its reservation when the current frame cannot be captured', async () => {
  const calls: string[] = [];
  const liveContext = {
    ...context,
    streamMetadata: {
      ...context.streamMetadata,
      availability: 'live',
      observedAt: '2026-12-11T00:00:00.000Z',
      ageMs: 5_000,
      streamId: 'live-stream-1',
    },
  } as unknown as ChannelContext;
  const liveClaim: AIOperationClaim = {
    ...claim,
    input: { instruction: 'Учти происходящее в эфире', contextMode: 'live_stream', candidateCount: 1 },
  };
  const executor = createManualForgeExecutor({
    contextAssembler: { assemble: async () => liveContext } as never,
    generationProviderRepository: {
      loadForOwner: async () => ({
        configuration: { provider: 'openai' as const, model: 'gpt-test', apiKey: 'secret' },
        visionEnabled: true,
      }),
    } as never,
    costBudgetRepository: {
      canExecuteForSession: async () => true,
      reserveForClaim: async () => { calls.push('reserve'); return reservation; },
      releaseBeforeProviderCall: async () => { calls.push('release'); return true; },
      settleAfterProviderCall: async () => { calls.push('settle'); return true; },
      markIndeterminate: async () => { calls.push('indeterminate'); return true; },
    } as never,
    visionEnabled: true,
    mediaProvider: {
      getSnapshot: () => ({ state: 'active', streamId: 'live-stream-1' }),
      getTranscript: async () => { calls.push('transcript'); return []; },
      captureFrame: async () => { calls.push('frame'); return null; },
    },
    createGateway: () => ({
      generate: async () => { calls.push('provider'); throw new Error('must not call provider'); },
    }) as unknown as AIProviderGateway,
  });

  await assert.rejects(executor.execute({
    claim: liveClaim,
    signal: new AbortController().signal,
    beginProviderCall: async () => { calls.push('marker'); return true; },
  }), (error: unknown) =>
    error instanceof Error && 'code' in error &&
    (error as { code: string }).code === 'frame_unavailable');
  assert.deepEqual(calls, ['transcript', 'reserve', 'frame', 'release']);
});

test('manual Forge refuses live_stream rather than silently downgrading context', async () => {
  const harness = createHarness();
  const liveClaim = { ...claim, input: { ...claim.input, contextMode: 'live_stream' as const } };
  await assert.rejects(harness.executor.execute({
    claim: liveClaim, signal: new AbortController().signal,
    beginProviderCall: async () => { harness.calls.push('marker'); return true; },
  }));
  assert.deepEqual(harness.calls, []);
});
