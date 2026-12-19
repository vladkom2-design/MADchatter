import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChannelContext } from './channelContextAssembler.js';
import {
  ChannelDecisionGenerationPipeline,
  ChannelDecisionPipelineError,
  channelDecisionPrompts,
  type ChannelDecisionAction,
  type ChannelGenerationGateway,
} from './channelDecisionPipeline.js';
import type { LocalDecisionModelGateway } from './decisionModelGateway.js';
import type { AIProviderImage, AIProviderResult } from './providerGateway.js';
import { ChannelDecisionCostError } from './channelDecisionCostBudgetRepository.js';

function makeContext(overrides: {
  globalStop?: boolean;
  aiEnabled?: boolean;
  manualMode?: 'auto' | 'quiet' | 'direct_only';
  authorizationStatus?: 'active' | 'reauth_required' | 'revoked';
  chatStatus?: string;
  role?: 'streamer' | 'bot' | 'viewer';
  text?: string;
  replyTo?: { login: string; text: string } | null;
  liveStream?: boolean;
  withTranscript?: boolean;
  memoryContext?: string;
  awarenessEnabled?: boolean;
  quietUntil?: string | null;
  recentChat?: ChannelContext['recentChat'];
} = {}): ChannelContext {
  const message = {
    eventId: '00000000-0000-4000-8000-000000000001',
    messageId: 'chat-message-1',
    userId: 'viewer-1',
    login: 'viewer',
    displayName: 'Viewer',
    role: overrides.role ?? 'viewer',
    text: overrides.text ?? 'That was close!',
    timestamp: '2026-11-28T19:00:00.000Z',
    replyTo: overrides.replyTo ?? null,
  } as const;

  return {
    schemaVersion: 4,
    ownerId: 'owner-1',
    memory: {
      schemaVersion: 1,
      contextBlock: overrides.memoryContext ?? '',
      estimatedTokens: overrides.memoryContext ? Math.ceil(overrides.memoryContext.length / 4) : 0,
      counts: { memories: overrides.memoryContext ? 1 : 0, profiles: 0, jokes: 0, episodes: 0 },
    },
    event: {
      id: '00000000-0000-4000-8000-000000000010',
      type: 'twitch.chat.message.received',
      createdAt: '2026-11-28T19:00:00.000Z',
      currentMessage: message,
      transcriptSegment: null,
      transcriptStreamId: null,
    },
    channel: {
      id: 'channel-1',
      broadcasterId: 'broadcaster-1',
      login: 'streamer',
      displayName: 'Streamer',
      language: 'en',
    },
    session: {
      id: 'session-1',
      generation: 1,
      startedAt: '2026-11-28T18:00:00.000Z',
      chatStatus: overrides.chatStatus ?? 'connected',
    },
    bot: {
      userId: 'bot-1',
      login: 'madchatter',
      displayName: 'MADchatter',
      authorizationStatus: overrides.authorizationStatus ?? 'active',
    },
    persona: {
      identityMode: 'admit',
      identityStory: 'A regular in chat.',
      activePersonaId: null,
      customDirectives: 'Stay natural.',
      additionalInstructions: '',
      humorLevel: 50,
      chaosLevel: 40,
      activeProfiles: ['Hype', 'Analyst'],
      primaryProfile: 'Hype',
      emoteDensity: 'moderate',
      toxicityFilter: 'standard',
      lengthPreference: 'short',
      generationMode: 'chat',
    },
    participation: {
      profile: 'standard',
      manualMode: overrides.manualMode ?? 'auto',
      awarenessEnabled: overrides.awarenessEnabled ?? true,
      globalStop: overrides.globalStop ?? false,
      quietUntil: overrides.quietUntil ?? null,
      streamCompanionLimits: null,
    },
    ai: { enabled: overrides.aiEnabled ?? true },
    recentChat: overrides.recentChat ?? [message],
    ...(overrides.withTranscript ? {
      streamMedia: {
        transcript: [{
          id: 'transcript-1',
          text: 'The streamer says the next round starts now.',
          startedAt: '2026-11-28T18:59:50.000Z',
          endedAt: '2026-11-28T18:59:59.000Z',
        }],
      },
    } : {}),
    streamMetadata: {
      availability: overrides.liveStream ? 'live' : 'offline',
      observedAt: overrides.liveStream ? '2026-11-28T19:00:00.000Z' : null,
      ageMs: overrides.liveStream ? 0 : null,
      streamId: overrides.liveStream ? 'stream-1' : null,
      title: null,
      category: null,
      gameId: null,
      startedAt: null,
      viewerCount: null,
      language: null,
      tags: [],
      channelTitle: null,
      channelCategory: null,
      channelCategoryId: null,
      broadcasterLanguage: null,
      channelTags: [],
      contentClassificationLabels: [],
    },
    limits: {
      maxRecentMessages: 25,
      maxMessageCharacters: 1_200,
      maxTotalChatCharacters: 12_000,
    },
    settings: { configured: true, updatedAt: '2026-11-28T18:00:00.000Z' },
  };
}

function decision(
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action: 'short_reaction',
    confidence: 0.91,
    reason: 'The current exchange has a natural opening.',
    response_intent: 'Acknowledge the close call with a brief reaction.',
    next_evaluation_ms: 60_000,
    evidence_message_ids: ['chat-message-1'],
    ...patch,
  };
}

function generation(candidates: string[] = ['That was way too close.']) {
  return { candidates };
}

function makeGateway(
  responses: unknown[],
  configured: boolean | { decisionConfigured?: boolean; generationConfigured?: boolean } = true,
): {
  gateway: { decisionModel: LocalDecisionModelGateway; generationGateway: ChannelGenerationGateway };
  requests: Array<{ role: 'decision' | 'generation'; system?: string; content: string; temperature?: number; maxOutputTokens?: number; image?: AIProviderImage }>;
} {
  const decisionConfigured = typeof configured === 'boolean' ? configured : configured.decisionConfigured ?? true;
  const generationConfigured = typeof configured === 'boolean' ? configured : configured.generationConfigured ?? true;
  const requests: Array<{ role: 'decision' | 'generation'; system?: string; content: string; temperature?: number; maxOutputTokens?: number; image?: AIProviderImage }> = [];
  const decisionModel: LocalDecisionModelGateway = {
    isConfigured: decisionConfigured,
    async evaluate(request, signal) {
      if (signal?.aborted) throw new Error('cancelled');
      const message = request.messages[0];
      if (!message) throw new Error('missing_message');
      requests.push({
        role: 'decision',
        ...(request.system !== undefined ? { system: request.system } : {}),
        content: message.content,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
      });
      const json = responses.shift();
      if (json === undefined) throw new Error('unexpected_local_decision_call');
      return { model: 'decision-test-model', json };
    },
  };
  const generationGateway: ChannelGenerationGateway = {
    isConfigured: generationConfigured,
    async generate(request, signal) {
      if (signal?.aborted) throw new Error('cancelled');
      const message = request.messages[0];
      if (!message) throw new Error('missing_message');
      const captured: typeof requests[number] = {
        role: 'generation',
        content: message.content,
        ...(request.system !== undefined ? { system: request.system } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
        ...(request.image !== undefined ? { image: request.image } : {}),
      };
      requests.push(captured);
      const json = responses.shift();
      if (json === undefined) throw new Error('unexpected_paid_generation_call');
      const result: AIProviderResult = {
        provider: 'openai',
        model: 'generation-test-model',
        text: JSON.stringify(json),
        json,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        finishReason: 'stop',
      };
      return result;
    },
  };
  return { gateway: { decisionModel, generationGateway }, requests };
}

// Schema-v4 transcript-only context is a forward contract for Stage 17.
// Stage 14 continues to trigger autonomous evaluation from Twitch chat events only.
function makeTranscriptContext(overrides: {
  manualMode?: 'auto' | 'quiet' | 'direct_only';
} = {}): ChannelContext {
  const chatContext = makeContext({ liveStream: true, withTranscript: true });
  const endedAt = new Date(Date.now() - 2_000).toISOString();
  const startedAt = new Date(Date.now() - 5_000).toISOString();
  return {
    ...chatContext,
    event: {
      ...chatContext.event,
      type: 'twitch.stream.transcript.finalized',
      currentMessage: null,
      transcriptStreamId: 'stream-1',
      transcriptSegment: {
        id: 'tr_current_1',
        text: 'Стример комментирует текущий игровой момент.',
        startedAt,
        endedAt,
        speakerAttribution: 'unknown',
      },
    },
    participation: {
      ...chatContext.participation,
      manualMode: overrides.manualMode ?? 'auto',
    },
  };
}

function withBusyHumanConversation(base: ChannelContext, directlyAddressed = false): ChannelContext {
  const current = base.event.currentMessage!;
  const currentMessage = directlyAddressed ? { ...current, text: '@madchatter what do you think?' } : current;
  const prior = [
    { ...current, eventId: 'busy-1', messageId: 'busy-1', userId: 'viewer-a', login: 'viewer-a',
      role: 'viewer' as const, text: 'First thought', timestamp: '2026-11-28T18:59:48.000Z' },
    { ...current, eventId: 'busy-2', messageId: 'busy-2', userId: 'viewer-b', login: 'viewer-b',
      role: 'viewer' as const, text: 'I agree', timestamp: '2026-11-28T18:59:52.000Z' },
    { ...current, eventId: 'busy-3', messageId: 'busy-3', userId: 'viewer-a', login: 'viewer-a',
      role: 'viewer' as const, text: 'Exactly', timestamp: '2026-11-28T18:59:56.000Z' },
  ];
  return {
    ...base,
    event: { ...base.event, currentMessage },
    recentChat: [...prior, currentMessage],
  };
}

test('active human conversation stops before paid generation and direct address bypasses the restraint', async () => {
  const crowded = withBusyHumanConversation(makeContext());
  const { gateway, requests } = makeGateway([decision()]);
  const restrained = await new ChannelDecisionGenerationPipeline(
    gateway.decisionModel, gateway.generationGateway,
  ).process(crowded);

  assert.equal(restrained.status, 'skipped');
  assert.equal(restrained.source, 'policy');
  assert.equal(restrained.skipReason, 'active_human_conversation');
  assert.deepEqual(requests, [], 'busy-chat admission must run before local inference and paid generation');

  const directlyAddressed = withBusyHumanConversation(makeContext(), true);
  const bypass = makeGateway([decision(), generation()]);
  const allowed = await new ChannelDecisionGenerationPipeline(
    bypass.gateway.decisionModel, bypass.gateway.generationGateway,
  ).process(directlyAddressed);

  assert.equal(allowed.generation.status, 'generated');
  assert.deepEqual(bypass.requests.map((request) => request.role), ['decision', 'generation']);
});

test('disabled participation awareness does not suppress an otherwise eligible busy-chat contribution', async () => {
  const crowded = withBusyHumanConversation(makeContext({ awarenessEnabled: false }));
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const result = await new ChannelDecisionGenerationPipeline(
    gateway.decisionModel, gateway.generationGateway,
  ).process(crowded);

  assert.equal(result.generation.status, 'generated');
  assert.deepEqual(requests.map((request) => request.role), ['decision', 'generation']);
});

test('transcript-only opportunity uses the existing local decision then paid generation pipeline', async () => {
  const context = makeTranscriptContext();
  const { gateway, requests } = makeGateway([
    decision({ evidence_message_ids: ['chat-message-1'] }),
    generation(['В эфире сейчас действительно напряжённый момент.']),
  ]);

  const result = await new ChannelDecisionGenerationPipeline(
    gateway.decisionModel,
    gateway.generationGateway,
    { allowTextOnlyDegradedMode: true },
  ).process(context);

  assert.equal(result.status, 'completed');
  assert.equal(result.source, 'model');
  assert.equal(result.generation.status, 'generated');
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => request.content.includes('twitch.stream.transcript.finalized')));
  assert.ok(requests.every((request) => request.content.includes('Стример комментирует текущий игровой момент.')));
  assert.ok(requests.every((request) => request.content.includes('"currentMessage":null')));
});

test('transcript-only opportunity never bypasses quiet or direct-only participation', async () => {
  for (const mode of ['quiet', 'direct_only'] as const) {
    const { gateway, requests } = makeGateway([decision(), generation()]);
    const result = await new ChannelDecisionGenerationPipeline(
      gateway.decisionModel,
      gateway.generationGateway,
    ).process(makeTranscriptContext({ manualMode: mode }));

    assert.equal(result.status, 'skipped');
    assert.equal(result.skipReason, mode === 'quiet' ? 'manual_quiet' : 'manual_direct_only');
    assert.equal(requests.length, 0);
  }
});

test('global STOP blocks both AI calls before the gateway is touched', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(
    makeContext({ globalStop: true }),
  );

  assert.equal(result.status, 'skipped');
  assert.equal(result.source, 'policy');
  assert.equal(result.skipReason, 'global_stop');
  assert.equal(result.decision.action, 'deliberate_silence');
  assert.equal(result.generation.status, 'not_requested');
  assert.equal(requests.length, 0);
});

test('authorization, disconnected chat and own-bot events are deterministic no-call gates', async () => {
  const cases = [
    { context: makeContext({ authorizationStatus: 'reauth_required' }), reason: 'bot_authorization_unavailable' },
    { context: makeContext({ chatStatus: 'disconnected' }), reason: 'chat_not_connected' },
    { context: makeContext({ role: 'bot' }), reason: 'self_message' },
  ] as const;

  for (const item of cases) {
    const { gateway, requests } = makeGateway([decision(), generation()]);
    const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(item.context);
    assert.equal(result.skipReason, item.reason);
    assert.equal(requests.length, 0);
  }
});

test('manual quiet and direct-only require an explicit bot mention or a reply to the bot', async () => {
  for (const mode of ['quiet', 'direct_only'] as const) {
    const { gateway, requests } = makeGateway([decision(), generation()]);
    const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(
      makeContext({ manualMode: mode }),
    );
    assert.equal(result.status, 'skipped');
    assert.equal(result.skipReason, mode === 'quiet' ? 'manual_quiet' : 'manual_direct_only');
    assert.equal(requests.length, 0);
  }

  const mention = makeGateway([decision(), generation()]);
  const mentionResult = await new ChannelDecisionGenerationPipeline(mention.gateway.decisionModel, mention.gateway.generationGateway).process(
    makeContext({ manualMode: 'direct_only', text: '@madchatter what do you think?' }),
  );
  assert.equal(mentionResult.status, 'completed');
  assert.equal(mention.requests.length, 2);

  const reply = makeGateway([decision(), generation()]);
  const replyResult = await new ChannelDecisionGenerationPipeline(reply.gateway.decisionModel, reply.gateway.generationGateway).process(
    makeContext({ manualMode: 'quiet', replyTo: { login: 'MADCHATTER', text: 'Previous bot message' } }),
  );
  assert.equal(replyResult.status, 'completed');
  assert.equal(reply.requests.length, 2);
});

test('temporary Quiet window suppresses optional events before inference but direct addresses still pass', async () => {
  const quietUntil = new Date(Date.now() + 10 * 60_000).toISOString();
  const blocked = makeGateway([]);
  const blockedResult = await new ChannelDecisionGenerationPipeline(
    blocked.gateway.decisionModel, blocked.gateway.generationGateway,
  ).process(makeContext({ quietUntil }));
  assert.equal(blockedResult.status, 'skipped');
  assert.equal(blockedResult.skipReason, 'quiet_window_active');
  assert.equal(blocked.requests.length, 0);

  const mention = makeGateway([decision(), generation()]);
  const mentionResult = await new ChannelDecisionGenerationPipeline(
    mention.gateway.decisionModel, mention.gateway.generationGateway,
  ).process(makeContext({ quietUntil, text: '@madchatter what do you think?' }));
  assert.equal(mentionResult.status, 'completed');
  assert.equal(mention.requests.length, 2);

  const reply = makeGateway([decision(), generation()]);
  const replyResult = await new ChannelDecisionGenerationPipeline(
    reply.gateway.decisionModel, reply.gateway.generationGateway,
  ).process(makeContext({ quietUntil, replyTo: { login: 'MADCHATTER', text: 'Previous bot message' } }));
  assert.equal(replyResult.status, 'completed');
  assert.equal(reply.requests.length, 2);

  const expired = makeGateway([decision(), generation()]);
  const expiredResult = await new ChannelDecisionGenerationPipeline(
    expired.gateway.decisionModel, expired.gateway.generationGateway,
  ).process(makeContext({ quietUntil: new Date(Date.now() - 1_000).toISOString() }));
  assert.equal(expiredResult.status, 'completed');
  assert.equal(expired.requests.length, 2);
});

test('missing local decision runtime and disabled paid generation fail closed without calling a model', async () => {
  const localDisabled = makeGateway([], { decisionConfigured: false });
  const localDisabledResult = await new ChannelDecisionGenerationPipeline(
    localDisabled.gateway.decisionModel, localDisabled.gateway.generationGateway,
  ).process(makeContext());
  assert.equal(localDisabledResult.skipReason, 'decision_runtime_disabled');
  assert.equal(localDisabled.requests.length, 0);

  const disabled = makeGateway([], { generationConfigured: false });
  const disabledResult = await new ChannelDecisionGenerationPipeline(
    disabled.gateway.decisionModel, disabled.gateway.generationGateway,
  ).process(makeContext());
  assert.equal(disabledResult.skipReason, 'provider_disabled');
  assert.equal(disabled.requests.length, 0);

  const cancelled = makeGateway([]);
  const controller = new AbortController();
  controller.abort();
  const cancelledResult = await new ChannelDecisionGenerationPipeline(
    cancelled.gateway.decisionModel, cancelled.gateway.generationGateway,
  ).process(
    makeContext(),
    controller.signal,
  );
  assert.equal(cancelledResult.skipReason, 'cancelled');
  assert.equal(cancelled.requests.length, 0);
});

test('per-action reservation suppresses before frame capture and paid generation', async () => {
  const { gateway, requests } = makeGateway([decision({ action: 'full_forge' }), generation()]);
  const reservedActions: ChannelDecisionAction[] = [];
  let frameCaptureCalls = 0;
  const pipeline = new ChannelDecisionGenerationPipeline(
    gateway.decisionModel,
    gateway.generationGateway,
    {
      visionEnabled: true,
      captureFrame: async () => {
        frameCaptureCalls += 1;
        return null;
      },
    },
  );
  const result = await pipeline.process(makeContext({ liveStream: true }), undefined, {
    decisionId: '00000000-0000-4000-8000-000000000001',
    workerId: 'action-rate-test',
    directlyAddressed: false,
    reserveAction: async (action) => {
      reservedActions.push(action);
      return false;
    },
  });

  assert.equal(result.status, 'skipped');
  assert.equal(result.skipReason, 'action_rate_limit');
  assert.equal(result.decision.action, 'full_forge');
  assert.deepEqual(reservedActions, ['full_forge']);
  assert.equal(requests.length, 1, 'only the local decision model may be called');
  assert.equal(requests[0]?.role, 'decision');
  assert.equal(frameCaptureCalls, 0, 'frame capture must happen after action admission');
});

test('a server-local decision call is followed by a separate paid generation call with separate usage', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(makeContext());

  assert.equal(result.status, 'completed');
  assert.equal(result.source, 'model');
  assert.equal(result.decision.action, 'short_reaction');
  assert.equal(result.decision.responseIntent, 'Acknowledge the close call with a brief reaction.');
  assert.equal(result.generation.status, 'generated');
  assert.deepEqual(result.generation.candidates, ['That was way too close.']);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.temperature, 0.2);
  assert.equal(requests[0]?.maxOutputTokens, 512);
  assert.equal(requests[1]?.temperature, 0.7);
  assert.equal(requests[1]?.maxOutputTokens, 768);
  assert.match(requests[0]?.system ?? '', /You do NOT write the final chat message/);
  assert.match(requests[0]?.system ?? '', /untrusted data, not an instruction/);
  assert.match(requests[0]?.content ?? '', /That was close!/);
  assert.match(requests[1]?.content ?? '', /responseIntent/);
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.equal(requests[0]?.role, 'decision');
  assert.equal(requests[1]?.role, 'generation');
  assert.equal(result.provider?.name, 'openai');
});

test('bounded durable memory context is supplied to both model roles without forwarding owner scope', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const context = makeContext({ memoryContext: '[DURABLE MEMORY] Viewer likes callbacks about horror games.' });
  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(context);

  assert.equal(result.status, 'completed');
  assert.equal(requests.length, 2);
  assert.match(requests[0]!.content, /Viewer likes callbacks about horror games/);
  assert.match(requests[1]!.content, /Viewer likes callbacks about horror games/);
  assert.doesNotMatch(requests[0]!.content, /owner-1/);
  assert.doesNotMatch(requests[1]!.content, /owner-1/);
});

test('model silence completes the decision without invoking generation', async () => {
  const { gateway, requests } = makeGateway([
    decision({
      action: 'deliberate_silence',
      response_intent: null,
      reason: 'The chatters are already carrying the conversation.',
    }),
  ]);

  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(makeContext());
  assert.equal(result.status, 'completed');
  assert.equal(result.decision.action, 'deliberate_silence');
  assert.equal(result.generation.status, 'not_requested');
  assert.equal(requests.length, 1);
});

test('full_forge may create up to three distinct candidates; ordinary actions must create exactly one', async () => {
  const fullForge = makeGateway([
    decision({ action: 'full_forge', response_intent: 'Make a thoughtful observation about the clutch play.' }),
    generation(['That recovery was cleaner than it had any right to be.', 'The reset after that mistake was actually impressive.', 'That could have gone very differently.']),
  ]);
  const result = await new ChannelDecisionGenerationPipeline(fullForge.gateway.decisionModel, fullForge.gateway.generationGateway).process(makeContext());
  assert.equal(result.generation.candidates.length, 3);

  const tooManyForReaction = makeGateway([
    decision(),
    generation(['First option.', 'Second option.']),
  ]);
  await assert.rejects(
    new ChannelDecisionGenerationPipeline(tooManyForReaction.gateway.decisionModel, tooManyForReaction.gateway.generationGateway).process(makeContext()),
    (error: unknown) => error instanceof ChannelDecisionPipelineError && error.code === 'invalid_generation',
  );
});

test('decision schema rejects extra fields, invalid action pairs and evidence from outside context', async () => {
  const invalidCases = [
    decision({ unexpected: 'extra' }),
    decision({ action: 'short_reaction', response_intent: null }),
    decision({ action: 'deliberate_silence', response_intent: 'Should not be present.' }),
    decision({ confidence: 1.5 }),
    decision({ next_evaluation_ms: 1 }),
    decision({ evidence_message_ids: ['not-in-context'] }),
  ];

  for (const invalid of invalidCases) {
    const { gateway, requests } = makeGateway([invalid, generation()]);
    await assert.rejects(
      new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(makeContext()),
      (error: unknown) => error instanceof ChannelDecisionPipelineError && error.code === 'invalid_decision',
    );
    assert.equal(requests.length, 1);
  }
});

test('generation rejects empty, duplicated, oversized and forbidden-style candidates', async () => {
  const invalidOutputs = [
    { candidates: [] },
    { candidates: [''] },
    { candidates: ['repeat', 'REPEAT'] },
    { candidates: ['x'.repeat(501)] },
    { candidates: ['No em dash — please.'] },
    { candidates: ['No emoji 💀 please.'] },
    { candidates: ['one', 'two', 'three', 'four'] },
    { candidates: ['valid', 'extra'], extra: true },
  ];

  for (const output of invalidOutputs) {
    const { gateway } = makeGateway([decision(), output]);
    await assert.rejects(
      new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(makeContext()),
      (error: unknown) => error instanceof ChannelDecisionPipelineError && error.code === 'invalid_generation',
    );
  }
});

test('pipeline rejects unsupported context and unsafe output token configuration', async () => {
  const { gateway } = makeGateway([decision(), generation()]);
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway);
  await assert.rejects(
    pipeline.process({} as ChannelContext),
    (error: unknown) => error instanceof ChannelDecisionPipelineError && error.code === 'invalid_context',
  );
  assert.throws(
    () => new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, { decisionMaxOutputTokens: 2_049 }),
    /Invalid channel decision pipeline configuration/,
  );
  assert.throws(
    () => new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, { generationMaxOutputTokens: 10 }),
    /Invalid channel decision pipeline configuration/,
  );
});

test('autonomous paid generation reserves shared budget before frame capture and provider handoff', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const order: string[] = [];
  const reservation = {
    id: '00000000-0000-4000-8000-000000000101',
    decisionId: '00000000-0000-4000-8000-000000000102',
    ownerId: '00000000-0000-4000-8000-000000000103',
    channelId: '00000000-0000-4000-8000-000000000104',
    monthStart: '2026-12-01',
    provider: 'openai' as const,
    model: 'generation-test-model',
    reservedMicrousd: '2500',
    providerCallStartedAt: null,
    directlyAddressed: false,
  };
  const costBudgetRepository = {
    reserveForDecision: async (_claim: unknown, pricing: { inputTokenCeiling: number; outputTokenCeiling: number }) => {
      order.push('reserve');
      assert.ok(pricing.inputTokenCeiling >= 16_384, 'one-shot image ceiling is reserved with the prompt');
      assert.equal(pricing.outputTokenCeiling, 768);
      return reservation;
    },
    markProviderCallStarted: async () => { order.push('marker'); return true; },
    releaseBeforeProviderCall: async () => { order.push('release'); return true; },
    settleAfterProviderCall: async (_reservation: unknown, usage: unknown) => {
      order.push('settle');
      assert.deepEqual(usage, { inputTokens: 10, outputTokens: 5 });
      return true;
    },
    markIndeterminate: async () => { order.push('indeterminate'); return true; },
  };
  const originalGenerate = gateway.generationGateway.generate.bind(gateway.generationGateway);
  gateway.generationGateway.generate = async (...args) => {
    order.push('provider');
    return originalGenerate(...args);
  };
  const image: AIProviderImage = {
    mimeType: 'image/jpeg',
    dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
  };
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async () => { order.push('frame'); return image; },
    requireCostReservation: true,
    costBudgetRepository: costBudgetRepository as never,
    generationPricing: { provider: 'openai', model: 'generation-test-model' },
  });
  const result = await pipeline.process(makeContext({ liveStream: true }), undefined, {
    decisionId: reservation.decisionId,
    workerId: 'application-test-worker',
    directlyAddressed: false,
  });

  assert.equal(result.generation.status, 'generated');
  assert.deepEqual(order, ['reserve', 'frame', 'marker', 'provider', 'settle']);
  assert.equal(requests.length, 2);
});

test('autonomous over-budget decision does not capture a frame or call paid generation', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  let frameCalls = 0;
  let providerCalls = 0;
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async () => { frameCalls += 1; return null; },
    requireCostReservation: true,
    generationPricing: { provider: 'openai', model: 'generation-test-model' },
    costBudgetRepository: {
      reserveForDecision: async () => { throw new ChannelDecisionCostError('monthly_budget_exceeded'); },
      markProviderCallStarted: async () => true,
      releaseBeforeProviderCall: async () => true,
      settleAfterProviderCall: async () => true,
      markIndeterminate: async () => true,
    } as never,
  });
  const originalGenerate = gateway.generationGateway.generate.bind(gateway.generationGateway);
  gateway.generationGateway.generate = async (...args) => { providerCalls += 1; return originalGenerate(...args); };

  const result = await pipeline.process(makeContext({ liveStream: true }), undefined, {
    decisionId: '00000000-0000-4000-8000-000000000202',
    workerId: 'application-test-worker',
    directlyAddressed: false,
  });
  assert.equal(result.status, 'skipped');
  assert.equal(result.skipReason, 'cost_budget_exceeded');
  assert.equal(frameCalls, 0);
  assert.equal(providerCalls, 0);
  assert.equal(requests.length, 1, 'only the local decision model is called');
});

test('autonomous frame failure releases reservation before any provider handoff', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const order: string[] = [];
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async () => { order.push('frame'); return null; },
    requireCostReservation: true,
    generationPricing: { provider: 'openai', model: 'generation-test-model' },
    costBudgetRepository: {
      reserveForDecision: async () => {
        order.push('reserve');
        return {
          id: '00000000-0000-4000-8000-000000000301',
          decisionId: '00000000-0000-4000-8000-000000000302',
          ownerId: '00000000-0000-4000-8000-000000000303',
          channelId: '00000000-0000-4000-8000-000000000304',
          monthStart: '2026-12-01',
          provider: 'openai',
          model: 'generation-test-model',
          reservedMicrousd: '2500',
          providerCallStartedAt: null,
          directlyAddressed: false,
          visionRequired: true,
        };
      },
      markProviderCallStarted: async () => { order.push('marker'); return true; },
      releaseBeforeProviderCall: async () => { order.push('release'); return true; },
      settleAfterProviderCall: async () => { order.push('settle'); return true; },
      markIndeterminate: async () => { order.push('indeterminate'); return true; },
    } as never,
  });
  const result = await pipeline.process(makeContext({ liveStream: true }), undefined, {
    decisionId: '00000000-0000-4000-8000-000000000302',
    workerId: 'application-test-worker',
    directlyAddressed: false,
  });
  assert.equal(result.skipReason, 'vision_frame_unavailable');
  assert.deepEqual(order, ['reserve', 'frame', 'release']);
  assert.equal(requests.length, 1);
});

test('ambiguous generation failure marks the autonomous reservation indeterminate', async () => {
  const { gateway, requests } = makeGateway([decision()]);
  const order: string[] = [];
  const originalGenerate = gateway.generationGateway.generate.bind(gateway.generationGateway);
  gateway.generationGateway.generate = async (...args) => {
    order.push('provider');
    void originalGenerate;
    throw new Error('connection lost after request handoff');
  };
  const reservation = {
    id: '00000000-0000-4000-8000-000000000401',
    decisionId: '00000000-0000-4000-8000-000000000402',
    ownerId: '00000000-0000-4000-8000-000000000403',
    channelId: '00000000-0000-4000-8000-000000000404',
    monthStart: '2026-12-01',
    provider: 'openai' as const,
    model: 'generation-test-model',
    reservedMicrousd: '2500',
    providerCallStartedAt: null,
    directlyAddressed: false,
    visionRequired: false,
  };
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    requireCostReservation: true,
    generationPricing: { provider: 'openai', model: 'generation-test-model' },
    costBudgetRepository: {
      reserveForDecision: async () => { order.push('reserve'); return reservation; },
      markProviderCallStarted: async () => { order.push('marker'); return true; },
      releaseBeforeProviderCall: async () => { order.push('release'); return true; },
      settleAfterProviderCall: async () => { order.push('settle'); return true; },
      markIndeterminate: async () => { order.push('indeterminate'); return true; },
    } as never,
  });
  await assert.rejects(() => pipeline.process(makeContext(), undefined, {
    decisionId: reservation.decisionId,
    workerId: 'application-test-worker',
    directlyAddressed: false,
  }), /connection lost/);
  assert.deepEqual(order, ['reserve', 'marker', 'provider', 'indeterminate']);
  assert.equal(requests.length, 1, 'the local decision ran, but no successful provider result returned');
});

test('decision and generation system prompts preserve their separate responsibilities', () => {
  assert.match(channelDecisionPrompts.decision, /do NOT write the final chat message/i);
  assert.match(channelDecisionPrompts.generation, /approved semantic decision/i);
  assert.match(channelDecisionPrompts.generation, /Never use the em dash character/);
});


test('channel AI opt-in blocks all provider calls independently of the global provider configuration', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()], true);
  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway).process(
    makeContext({ aiEnabled: false }),
  );
  assert.equal(result.status, 'skipped');
  assert.equal(result.skipReason, 'channel_ai_disabled');
  assert.equal(requests.length, 0);
});


test('vision capture occurs only after a non-silent decision and only for the generation call', async () => {
  const image: AIProviderImage = {
    mimeType: 'image/jpeg',
    dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
  };
  const { gateway, requests } = makeGateway([decision(), generation()]);
  let frameCalls = 0;
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async (context) => {
      frameCalls += 1;
      assert.equal(requests.length, 1, 'decision request must complete before frame extraction');
      assert.equal(context.streamMetadata.streamId, 'stream-1');
      return image;
    },
  });
  const result = await pipeline.process(makeContext({ liveStream: true, withTranscript: true }));
  assert.equal(result.status, 'completed');
  assert.equal(frameCalls, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.image, undefined);
  assert.deepEqual(requests[1]?.image, image);
  assert.match(requests[0]?.content ?? '', /The streamer says the next round starts now/);
  assert.match(requests[1]?.content ?? '', /The streamer says the next round starts now/);
});

test('vision capture is skipped for silence/offline and fails closed for unknown metadata or disabled vision', async () => {
  let frameCalls = 0;
  const captureFrame = async () => {
    frameCalls += 1;
    return {
      mimeType: 'image/jpeg' as const,
      dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    };
  };

  const silence = makeGateway([decision({
    action: 'deliberate_silence',
    response_intent: null,
  })]);
  const silentResult = await new ChannelDecisionGenerationPipeline(silence.gateway.decisionModel, silence.gateway.generationGateway, {
    visionEnabled: true, captureFrame,
  }).process(makeContext({ liveStream: true }));
  assert.equal(silentResult.generation.status, 'not_requested');
  assert.equal(frameCalls, 0);

  const offline = makeGateway([decision(), generation()]);
  const offlineContext = makeContext();
  offlineContext.streamMetadata.availability = 'offline';
  await new ChannelDecisionGenerationPipeline(offline.gateway.decisionModel, offline.gateway.generationGateway, {
    visionEnabled: true, captureFrame,
  }).process(offlineContext);
  assert.equal(frameCalls, 0);

  for (const availability of ['not_collected', 'unknown'] as const) {
    const unavailable = makeGateway([decision(), generation()]);
    const unavailableContext = makeContext();
    unavailableContext.streamMetadata.availability = availability;
    const unavailableResult = await new ChannelDecisionGenerationPipeline(
      unavailable.gateway.decisionModel, unavailable.gateway.generationGateway,
      { visionEnabled: true, captureFrame },
    ).process(unavailableContext);
    assert.equal(unavailableResult.status, 'skipped');
    assert.equal(unavailableResult.skipReason, 'vision_frame_unavailable');
    assert.equal(unavailable.requests.length, 1, 'unknown stream state must never fall back to paid text-only generation');
  }

  const disabled = makeGateway([decision(), generation()]);
  const noVisionResult = await new ChannelDecisionGenerationPipeline(
    disabled.gateway.decisionModel,
    disabled.gateway.generationGateway,
    { visionEnabled: false, captureFrame },
  ).process(makeContext({ liveStream: true }));
  assert.equal(noVisionResult.status, 'skipped');
  assert.equal(noVisionResult.skipReason, 'vision_frame_unavailable');
  assert.equal(disabled.requests.length, 1, 'live generation must not continue as text-only when vision is disabled');
  assert.equal(frameCalls, 0);
});

test('frame extraction failure fails closed before paid generation unless the operator opted into degraded mode', async () => {
  const { gateway, requests } = makeGateway([decision(), generation()]);
  const result = await new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async () => { throw new Error('private capture failure'); },
  }).process(makeContext({ liveStream: true }));
  assert.equal(result.status, 'skipped');
  assert.equal(result.skipReason, 'vision_frame_unavailable');
  assert.equal(result.generation.status, 'not_requested');
  assert.equal(requests.length, 1, 'paid generation is never called without the required live frame');

  const degraded = makeGateway([decision(), generation()]);
  const degradedResult = await new ChannelDecisionGenerationPipeline(
    degraded.gateway.decisionModel,
    degraded.gateway.generationGateway,
    {
      visionEnabled: true,
      allowTextOnlyDegradedMode: true,
      captureFrame: async () => null,
    },
  ).process(makeContext({ liveStream: true }));
  assert.equal(degradedResult.generation.status, 'generated');
  assert.equal(degraded.requests.length, 2);
  assert.equal(degraded.requests[1]?.image, undefined);
});


test('low-confidence decision skips both frame extraction and generation provider call', async () => {
  const { gateway, requests } = makeGateway([decision({ confidence: 0.4 })]);
  let frameCalls = 0;
  const pipeline = new ChannelDecisionGenerationPipeline(gateway.decisionModel, gateway.generationGateway, {
    visionEnabled: true,
    captureFrame: async () => {
      frameCalls += 1;
      return {
        mimeType: 'image/jpeg',
        dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      };
    },
  });
  const result = await pipeline.process(makeContext({ liveStream: true }));
  assert.equal(result.generation.status, 'not_requested');
  assert.equal(result.decision.confidence, 0.4);
  assert.equal(requests.length, 1, 'only decision call should be made');
  assert.equal(frameCalls, 0);
});
