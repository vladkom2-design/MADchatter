import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelContext } from './channelContextAssembler.js';
import type { ChannelDecisionPipelineResult } from './channelDecisionPipeline.js';
import {
  evaluateResponsePolicy,
  ResponseDecisionRepository,
  ResponseEvaluationInProgressError,
  ResponsePolicyApplicationService,
} from './responsePolicy.js';
import type { ChannelDecisionGenerationPipeline } from './channelDecisionPipeline.js';

function context(patch: Partial<{
  globalStop: boolean;
  authorizationStatus: 'active' | 'reauth_required' | 'revoked';
  chatStatus: string;
  manualMode: 'auto' | 'quiet' | 'direct_only';
  role: 'streamer' | 'bot' | 'viewer';
  text: string;
  replyLogin: string | null;
  quietUntil: string | null;
}> = {}): ChannelContext {
  const message = {
    eventId: 'event-1', messageId: 'chat-1', userId: 'viewer-1',
    login: 'viewer', displayName: 'Viewer', role: patch.role ?? 'viewer',
    text: patch.text ?? 'That was close!', timestamp: '2026-11-28T19:00:00.000Z',
    replyTo: patch.replyLogin ? { login: patch.replyLogin, text: 'Previous message' } : null,
  } as const;
  return {
    schemaVersion: 4,
    ownerId: 'owner-1',
    memory: { schemaVersion: 1, contextBlock: '', estimatedTokens: 0, counts: { memories: 0, profiles: 0, jokes: 0, episodes: 0 } },
    event: { id: '00000000-0000-4000-8000-000000000001', type: 'twitch.chat.message.received',
      createdAt: '2026-11-28T19:00:00.000Z', currentMessage: message,
      transcriptSegment: null, transcriptStreamId: null },
    channel: { id: 'channel-1', broadcasterId: 'broadcaster-1', login: 'streamer',
      displayName: 'Streamer', language: 'en' },
    session: { id: 'session-1', generation: 1, startedAt: null, chatStatus: patch.chatStatus ?? 'connected' },
    bot: { userId: 'bot-1', login: 'madchatter', displayName: 'MADchatter',
      authorizationStatus: patch.authorizationStatus ?? 'active' },
    persona: {
      identityMode: 'admit', identityStory: '', activePersonaId: null, customDirectives: '',
      additionalInstructions: '', humorLevel: 50, chaosLevel: 50, activeProfiles: [],
      primaryProfile: '', emoteDensity: 'moderate', toxicityFilter: 'standard',
      lengthPreference: 'short', generationMode: 'chat',
    },
    ai: { enabled: true },
    participation: { profile: 'standard', manualMode: patch.manualMode ?? 'auto',
      awarenessEnabled: true, globalStop: patch.globalStop ?? false,
      quietUntil: patch.quietUntil ?? null, streamCompanionLimits: null },
    recentChat: [message], streamMetadata: {
      availability: 'not_collected', observedAt: null, ageMs: null, streamId: null,
      title: null, category: null, gameId: null, startedAt: null, viewerCount: null,
      language: null, tags: [], channelTitle: null, channelCategory: null,
      channelCategoryId: null, broadcasterLanguage: null, channelTags: [],
      contentClassificationLabels: [],
    },
    limits: { maxRecentMessages: 25, maxMessageCharacters: 1200, maxTotalChatCharacters: 12000 },
    settings: { configured: true, updatedAt: null },
  };
}

function result(candidate = 'Nice one!'): ChannelDecisionPipelineResult {
  return {
    eventId: '00000000-0000-4000-8000-000000000001', status: 'completed', source: 'model',
    skipReason: null, decision: { action: 'short_reaction', confidence: 0.9,
      reason: 'Natural opening', responseIntent: 'React briefly', nextEvaluationMs: 60000,
      evidenceMessageIds: ['chat-1'] },
    generation: { status: 'generated', candidates: [candidate] },
    provider: { name: 'openai', model: 'test' },
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
  };
}

function transcriptContext(patch: {
  manualMode?: 'auto' | 'quiet' | 'direct_only';
  globalStop?: boolean;
} = {}): ChannelContext {
  const base = context({
    manualMode: patch.manualMode ?? 'auto',
    globalStop: patch.globalStop ?? false,
  });
  const endedAt = new Date().toISOString();
  const startedAt = new Date(Date.now() - 3_000).toISOString();
  return {
    ...base,
    event: {
      ...base.event,
      type: 'twitch.stream.transcript.finalized',
      currentMessage: null,
      transcriptStreamId: 'live-stream-1',
      transcriptSegment: {
        id: 'tr_policy_1',
        text: 'Стример комментирует игровой момент.',
        startedAt,
        endedAt,
        speakerAttribution: 'unknown',
      },
    },
    streamMetadata: {
      ...base.streamMetadata,
      availability: 'live',
      observedAt: endedAt,
      ageMs: 1_000,
      streamId: 'live-stream-1',
    },
  };
}

test('transcript opportunities can pass automatic mode but never masquerade as direct mentions', () => {
  const automatic = evaluateResponsePolicy(transcriptContext(), result());
  assert.equal(automatic.status, 'approved');
  if (automatic.status === 'approved') assert.equal(automatic.directlyAddressed, false);

  for (const mode of ['quiet', 'direct_only'] as const) {
    const blocked = evaluateResponsePolicy(transcriptContext({ manualMode: mode }), result());
    assert.equal(blocked.status, 'suppressed');
    if (blocked.status === 'suppressed') assert.equal(blocked.reasonCode, 'manual_mode');
  }

  const stopped = evaluateResponsePolicy(transcriptContext({ globalStop: true }), result());
  assert.equal(stopped.status, 'suppressed');
  if (stopped.status === 'suppressed') assert.equal(stopped.reasonCode, 'global_stop');
});

test('response policy blocks STOP, invalid authorization, disconnected chat and own messages', () => {
  const cases = [
    [context({ globalStop: true }), 'global_stop'],
    [context({ authorizationStatus: 'reauth_required' }), 'bot_authorization_unavailable'],
    [context({ chatStatus: 'disconnected' }), 'chat_not_connected'],
    [context({ role: 'bot' }), 'self_message'],
  ] as const;
  for (const [input, reason] of cases) {
    const decision = evaluateResponsePolicy(input, result());
    assert.equal(decision.status, 'suppressed');
    if (decision.status === 'suppressed') assert.equal(decision.reasonCode, reason);
  }
});

test('quiet and direct-only permit only a direct mention or a reply to the bot', () => {
  for (const mode of ['quiet', 'direct_only'] as const) {
    const blocked = evaluateResponsePolicy(context({ manualMode: mode }), result());
    assert.equal(blocked.status, 'suppressed');
    if (blocked.status === 'suppressed') assert.equal(blocked.reasonCode, 'manual_mode');

    const mention = evaluateResponsePolicy(
      context({ manualMode: mode, text: '@madchatter what do you think?' }), result(),
    );
    assert.equal(mention.status, 'approved');
    if (mention.status === 'approved') assert.equal(mention.directlyAddressed, true);

    const reply = evaluateResponsePolicy(
      context({ manualMode: mode, replyLogin: 'MADCHATTER' }), result(),
    );
    assert.equal(reply.status, 'approved');
  }
});

test('temporary Quiet window blocks optional candidates but permits direct mentions and replies', () => {
  const quietUntil = new Date(Date.now() + 10 * 60_000).toISOString();
  const blocked = evaluateResponsePolicy(context({ quietUntil }), result());
  assert.equal(blocked.status, 'suppressed');
  if (blocked.status === 'suppressed') assert.equal(blocked.reasonCode, 'quiet_window_active');

  const mention = evaluateResponsePolicy(
    context({ quietUntil, text: '@madchatter answer this' }), result(),
  );
  assert.equal(mention.status, 'approved');
  const reply = evaluateResponsePolicy(
    context({ quietUntil, replyLogin: 'madchatter' }), result(),
  );
  assert.equal(reply.status, 'approved');

  const expired = evaluateResponsePolicy(
    context({ quietUntil: new Date(Date.now() - 1_000).toISOString() }), result(),
  );
  assert.equal(expired.status, 'approved');
  const stop = evaluateResponsePolicy(context({ quietUntil, globalStop: true, text: '@madchatter answer this' }), result());
  assert.equal(stop.status, 'suppressed');
  if (stop.status === 'suppressed') assert.equal(stop.reasonCode, 'global_stop');
});

test('silence, skipped decisions and low confidence never produce a sendable candidate', () => {
  const silence = result();
  silence.decision.action = 'deliberate_silence';
  silence.generation = { status: 'not_requested', candidates: [] };
  assert.equal(
    (evaluateResponsePolicy(context(), silence) as { reasonCode?: string }).reasonCode,
    'deliberate_silence',
  );

  const skipped = { ...result(), status: 'skipped' as const, source: 'none' as const };
  assert.equal(
    (evaluateResponsePolicy(context(), skipped) as { reasonCode?: string }).reasonCode,
    'pipeline_skipped',
  );

  const low = result();
  low.decision.confidence = 0.2;
  assert.equal(
    (evaluateResponsePolicy(context(), low) as { reasonCode?: string }).reasonCode,
    'low_confidence',
  );
});

test('candidate validation rejects duplicates, em dashes, pictographic emoji, controls and oversize output', () => {
  const candidates = [
    ['That was close!', 'duplicate_recent_message'],
    ['A — B', 'invalid_candidate'],
    ['GG 🔥', 'invalid_candidate'],
    ['hello\u0001world', 'invalid_candidate'],
    ['x'.repeat(501), 'candidate_too_long'],
    ['', 'missing_candidate'],
  ] as const;
  for (const [candidate, reason] of candidates) {
    const value = evaluateResponsePolicy(context(), result(candidate));
    assert.equal(value.status, 'suppressed');
    if (value.status === 'suppressed') assert.equal(value.reasonCode, reason);
  }
});

test('approved output is trimmed and deterministically hashed', () => {
  const first = evaluateResponsePolicy(context(), result('  Nice   one!  '));
  const second = evaluateResponsePolicy(context(), result('nice one!'));
  assert.equal(first.status, 'approved');
  assert.equal(second.status, 'approved');
  if (first.status === 'approved' && second.status === 'approved') {
    assert.equal(first.message, 'Nice   one!');
    assert.equal(first.contentHash, second.contentHash);
    assert.equal(first.contentHash.length, 64);
  }
});

test('near-duplicate bot messages are suppressed using recent lexical overlap', () => {
  const base = context();
  const current = base.event.currentMessage!;
  const previousBotMessage = {
    ...current,
    eventId: 'bot-event-1',
    messageId: 'bot-message-1',
    userId: 'bot-1',
    login: 'madchatter',
    displayName: 'MADchatter',
    role: 'bot' as const,
    text: 'That was a really great clutch play there, nice work',
    timestamp: '2026-11-28T18:59:30.000Z',
  };
  const input = { ...base, recentChat: [previousBotMessage, current] };
  const value = evaluateResponsePolicy(input, result('That was a great clutch play there, nice work'));
  assert.equal(value.status, 'suppressed');
  if (value.status === 'suppressed') assert.equal(value.reasonCode, 'near_duplicate_bot_message');
});

test('near-duplicate detection recognizes Cyrillic bot replies', () => {
  const base = context();
  const current = base.event.currentMessage!;
  const previousBotMessage = {
    ...current,
    eventId: 'bot-event-ru',
    messageId: 'bot-message-ru',
    userId: 'bot-1',
    login: 'madchatter',
    displayName: 'MADchatter',
    role: 'bot' as const,
    text: 'Это был действительно отличный момент, очень красиво сыграно',
    timestamp: '2026-11-28T18:59:30.000Z',
  };
  const input = { ...base, recentChat: [previousBotMessage, current] };
  const value = evaluateResponsePolicy(input, result('Это был действительно отличный момент, красиво сыграно'));
  assert.equal(value.status, 'suppressed');
  if (value.status === 'suppressed') assert.equal(value.reasonCode, 'near_duplicate_bot_message');
});

test('pre-generation participation suppression keeps its deterministic reason in the decision ledger', () => {
  const pipeline = {
    ...result(),
    status: 'skipped' as const,
    source: 'policy' as const,
    skipReason: 'active_human_conversation' as const,
    generation: { status: 'not_requested' as const, candidates: [] },
  };
  const value = evaluateResponsePolicy(context(), pipeline);
  assert.equal(value.status, 'suppressed');
  if (value.status === 'suppressed') assert.equal(value.reasonCode, 'active_human_conversation');
});

test('application service never repeats model work for a concurrent or completed event', async () => {
  let pipelineCalls = 0;
  const pipeline = {
    async process() {
      pipelineCalls += 1;
      return result();
    },
  } as unknown as ChannelDecisionGenerationPipeline;
  const decisions = {
    async beginEvaluation() { return { status: 'in_progress' as const }; },
  } as unknown as ResponseDecisionRepository;
  const service = new ResponsePolicyApplicationService(decisions, pipeline, 'worker-test');

  await assert.rejects(
    service.process(context()),
    (error: unknown) => error instanceof ResponseEvaluationInProgressError &&
      error.code === 'evaluation_in_progress',
  );
  assert.equal(pipelineCalls, 0);
});

test('application service claims the event before running the provider and marks failures indeterminate', async () => {
  let pipelineCalls = 0;
  let markedIndeterminate = false;
  const pipeline = {
    async process() {
      pipelineCalls += 1;
      throw new Error('provider failure must not be persisted verbatim');
    },
  } as unknown as ChannelDecisionGenerationPipeline;
  const decisions = {
    async beginEvaluation(input: { eventId: string; sessionId: string; generation: number; broadcasterUserId: string }) {
      assert.equal(input.eventId, context().event.id);
      assert.equal(input.sessionId, 'session-1');
      assert.equal(input.generation, 1);
      assert.equal(input.broadcasterUserId, 'broadcaster-1');
      return { status: 'claimed' as const, decisionId: 'decision-1' };
    },
    async markIndeterminate(eventId: string, workerId: string) {
      assert.equal(eventId, context().event.id);
      assert.equal(workerId, 'worker-test');
      markedIndeterminate = true;
      return true;
    },
  } as unknown as ResponseDecisionRepository;
  const service = new ResponsePolicyApplicationService(decisions, pipeline, 'worker-test');

  await assert.rejects(service.process(context()), /provider failure/);
  assert.equal(pipelineCalls, 1);
  assert.equal(markedIndeterminate, true);
});
