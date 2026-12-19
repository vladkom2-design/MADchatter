import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { enqueueAIChatSend } from '../chat/runtime/postgresTwitchChatSendDispatcher.js';
import type { ChannelContext } from './channelContextAssembler.js';
import {
  DEFAULT_RESPONSE_MINIMUM_CONFIDENCE,
  type ChannelDecisionAction,
  type ChannelDecisionGenerationPipeline,
  type ChannelDecisionPipelineResult,
} from './channelDecisionPipeline.js';

export type ResponsePolicyReason =
  | 'global_stop' | 'bot_authorization_unavailable' | 'chat_not_connected'
  | 'self_message' | 'manual_mode' | 'pipeline_skipped' | 'deliberate_silence'
  | 'low_confidence' | 'missing_candidate' | 'invalid_candidate' | 'candidate_too_long'
  | 'duplicate_recent_message' | 'session_not_active' | 'rate_limit'
  | 'duplicate_content' | 'near_duplicate_bot_message' | 'action_rate_limit'
  | 'active_human_conversation' | 'quiet_window_active' | 'evaluation_interrupted' | 'lease_lost'
  | 'channel_ai_disabled' | 'provider_disabled' | 'decision_runtime_disabled'
  | 'vision_frame_unavailable' | 'evaluation_rate_limit' | 'shadow_mode'
  | 'cost_budget_not_configured' | 'cost_budget_exceeded' | 'cost_rate_card_missing'
  | 'cost_budget_unavailable' | 'cost_budget_claim_unavailable';

export type ResponsePolicyEvaluation =
  | { status: 'suppressed'; reasonCode: ResponsePolicyReason; action: string; confidence: number }
  | {
      status: 'approved'; reasonCode: 'approved'; action: string; confidence: number;
      message: string; contentHash: string; directlyAddressed: boolean;
    };

export interface PerActionResponseRateLimit {
  maxPerTenMinutes: number;
  maxPerHour: number;
  cooldownMs: number;
}

export const DEFAULT_PER_ACTION_RESPONSE_RATE_LIMITS: Partial<Record<ChannelDecisionAction, PerActionResponseRateLimit>> = {
  full_forge: { maxPerTenMinutes: 3, maxPerHour: 10, cooldownMs: 30_000 },
  short_reaction: { maxPerTenMinutes: 6, maxPerHour: 20, cooldownMs: 15_000 },
  emote_only: { maxPerTenMinutes: 8, maxPerHour: 30, cooldownMs: 10_000 },
  quick_followup: { maxPerTenMinutes: 4, maxPerHour: 15, cooldownMs: 20_000 },
};

export interface ResponsePolicyConfig {
  workerId: string;
  perActionRateLimits?: Partial<Record<ChannelDecisionAction, PerActionResponseRateLimit>>;
  minimumConfidence?: number;
  minimumIntervalMs?: number;
  companionMinimumIntervalMs?: number;
  messagesPerTenMinutes?: number;
  messagesPerHour?: number;
  evaluationLeaseMs?: number;
  evaluationsPerTenMinutes?: number;
  evaluationsPerHour?: number;
  deliveryMode?: 'shadow' | 'active';
}

export interface BeginResponseEvaluationInput {
  eventId: string;
  sessionId: string;
  generation: number;
  broadcasterUserId: string;
  workerId?: string;
}

export type BeginResponseEvaluationResult =
  | { status: 'claimed'; decisionId: string }
  | { status: 'in_progress' }
  | { status: 'duplicate' }
  | { status: 'indeterminate' }
  | { status: 'suppressed'; reasonCode: ResponsePolicyReason }
  | { status: 'rate_limited' };

export interface CompleteResponseEvaluationInput {
  context: ChannelContext;
  result: ChannelDecisionPipelineResult;
  workerId?: string;
}

export type CompleteResponseEvaluationResult =
  | { status: 'suppressed'; reasonCode: ResponsePolicyReason; decisionId: string }
  | { status: 'intent_created'; decisionId: string; intentId: string; message: string }
  | { status: 'lease_lost' };

export type ResponseApplicationResult =
  | { status: 'not_claimed'; claim: Exclude<BeginResponseEvaluationResult, { status: 'claimed' }> }
  | {
      status: 'evaluated';
      pipeline: ChannelDecisionPipelineResult;
      persistence: CompleteResponseEvaluationResult;
    };

interface DecisionRow {
  id: string;
  status: 'evaluating' | 'suppressed' | 'intent_created' | 'indeterminate';
  lease_owner: string | null;
  lease_active: boolean;
  channel_session_id?: string;
  session_generation?: number | string;
}

interface SessionPolicyRow {
  id: string;
  generation: number | string;
  desired_state: string;
  runtime_status: string;
  chat_status: string;
  lease_active: boolean;
  auth_status: string;
  revoked_at: Date | string | null;
  owner_status: string;
  participation_config: unknown;
  ai_config: unknown;
}

interface RateRow {
  last_ten_minutes: number | string;
  last_hour: number | string;
  followups_since_latest_opener: number | string;
  milliseconds_since_latest: number | string | null;
}

interface PerActionRateRow {
  last_ten_minutes: number | string;
  last_hour: number | string;
  milliseconds_since_latest: number | string | null;
}

interface ResponseActivityAdmissionRow {
  last_ten_minutes: number | string;
  last_hour: number | string;
  milliseconds_since_latest: number | string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return isRecord(value) ? value : {};
}

function directAddress(context: ChannelContext): boolean {
  const login = context.bot.login.trim();
  const currentMessage = context.event.currentMessage;
  if (!login || !currentMessage) return false;
  const escaped = login.replace(/[.*+?^()|[\]\\]/g, '\\$&');
  const mention = new RegExp('(^|[^a-z0-9_])@' + escaped + '(?=$|[^a-z0-9_])', 'i');
  return mention.test(currentMessage.text) ||
    currentMessage.replyTo?.login.toLowerCase() === login.toLowerCase();
}
function normalizedText(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function hashContent(value: string): string {
  return createHash('sha256').update(normalizedText(value)).digest('hex');
}

const NEAR_DUPLICATE_WINDOW_MS = 10 * 60 * 1_000;
const NEAR_DUPLICATE_MINIMUM_UNIQUE_TOKENS = 5;
const NEAR_DUPLICATE_JACCARD_THRESHOLD = 0.82;

function lexicalTokens(value: string): Set<string> {
  return new Set(normalizedText(value).match(/[\p{L}\p{N}]+/gu) ?? []);
}

function isLexicalNearDuplicate(candidate: string, previous: string): boolean {
  const candidateTokens = lexicalTokens(candidate);
  const previousTokens = lexicalTokens(previous);
  if (candidateTokens.size < NEAR_DUPLICATE_MINIMUM_UNIQUE_TOKENS ||
      previousTokens.size < NEAR_DUPLICATE_MINIMUM_UNIQUE_TOKENS) return false;

  let intersection = 0;
  for (const token of candidateTokens) {
    if (previousTokens.has(token)) intersection += 1;
  }
  const union = candidateTokens.size + previousTokens.size - intersection;
  return union > 0 && intersection / union >= NEAR_DUPLICATE_JACCARD_THRESHOLD;
}

function isNearDuplicateOfRecentBotMessage(context: ChannelContext, candidate: string): boolean {
  const referenceValue = context.event.currentMessage?.timestamp ??
    context.event.transcriptSegment?.endedAt ?? context.event.createdAt;
  const referenceTime = Date.parse(referenceValue);
  if (!Number.isFinite(referenceTime)) return false;

  return context.recentChat.some((message) => {
    if (message.role !== 'bot' || message.messageId === context.event.currentMessage?.messageId) return false;
    const timestamp = Date.parse(message.timestamp);
    if (!Number.isFinite(timestamp) || timestamp > referenceTime ||
        referenceTime - timestamp > NEAR_DUPLICATE_WINDOW_MS) return false;
    return isLexicalNearDuplicate(candidate, message.text);
  });
}

function suppressed(
  reasonCode: ResponsePolicyReason,
  result: ChannelDecisionPipelineResult,
): ResponsePolicyEvaluation {
  return { status: 'suppressed', reasonCode, action: result.decision.action, confidence: result.decision.confidence };
}

/** Pure final gate: a model candidate is never permission to send by itself. */
export function evaluateResponsePolicy(
  context: ChannelContext,
  result: ChannelDecisionPipelineResult,
  config: Pick<ResponsePolicyConfig, 'minimumConfidence'> = {},
): ResponsePolicyEvaluation {
  if (!context || result.eventId !== context.event.id) return suppressed('pipeline_skipped', result);
  if (context.participation.globalStop) return suppressed('global_stop', result);
  if (context.bot.authorizationStatus !== 'active') return suppressed('bot_authorization_unavailable', result);
  if (context.session.chatStatus !== 'connected') return suppressed('chat_not_connected', result);
  if (context.event.currentMessage?.role === 'bot') return suppressed('self_message', result);

  const addressed = directAddress(context);
  const quietUntilMs = context.participation.quietUntil
    ? Date.parse(context.participation.quietUntil) : Number.NaN;
  if (quietUntilMs > Date.now() && !addressed) return suppressed('quiet_window_active', result);
  if (context.participation.manualMode !== 'auto' && !addressed) return suppressed('manual_mode', result);
  if (result.status === 'skipped' && result.skipReason === 'channel_ai_disabled') return suppressed('channel_ai_disabled', result);
  if (result.status === 'skipped' && result.skipReason === 'provider_disabled') return suppressed('provider_disabled', result);
  if (result.status === 'skipped' && result.skipReason === 'decision_runtime_disabled') return suppressed('decision_runtime_disabled', result);
  if (result.status === 'skipped' && result.skipReason === 'vision_frame_unavailable') return suppressed('vision_frame_unavailable', result);
  if (result.status === 'skipped' && result.skipReason === 'active_human_conversation') return suppressed('active_human_conversation', result);
  if (result.status === 'skipped' && result.skipReason === 'action_rate_limit') return suppressed('action_rate_limit', result);
  if (result.status === 'skipped' && result.skipReason === 'quiet_window_active') return suppressed('quiet_window_active', result);
  if (result.status === 'skipped' && result.skipReason === 'cost_budget_not_configured') return suppressed('cost_budget_not_configured', result);
  if (result.status === 'skipped' && result.skipReason === 'cost_budget_exceeded') return suppressed('cost_budget_exceeded', result);
  if (result.status === 'skipped' && result.skipReason === 'cost_rate_card_missing') return suppressed('cost_rate_card_missing', result);
  if (result.status === 'skipped' && result.skipReason === 'cost_budget_claim_unavailable') return suppressed('cost_budget_claim_unavailable', result);
  if (result.status === 'skipped' && result.skipReason === 'cost_budget_unavailable') return suppressed('cost_budget_unavailable', result);
  if (result.status !== 'completed' || result.source !== 'model') return suppressed('pipeline_skipped', result);
  if (result.decision.action === 'deliberate_silence') return suppressed('deliberate_silence', result);
  if (!Number.isFinite(result.decision.confidence) || result.decision.confidence < (config.minimumConfidence ?? DEFAULT_RESPONSE_MINIMUM_CONFIDENCE)) {
    return suppressed('low_confidence', result);
  }
  if (result.generation.status !== 'generated') return suppressed('missing_candidate', result);

  const candidate = result.generation.candidates[0]?.trim();
  if (!candidate) return suppressed('missing_candidate', result);
  if (candidate.includes('—') || /\p{Extended_Pictographic}/u.test(candidate) ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(candidate)) {
    return suppressed('invalid_candidate', result);
  }
  if ([...candidate].length > 500) return suppressed('candidate_too_long', result);

  const normalizedCandidate = normalizedText(candidate);
  if (!normalizedCandidate ||
      context.recentChat.some((message) => normalizedText(message.text) === normalizedCandidate)) {
    return suppressed('duplicate_recent_message', result);
  }
  if (isNearDuplicateOfRecentBotMessage(context, candidate)) {
    return suppressed('near_duplicate_bot_message', result);
  }

  return {
    status: 'approved', reasonCode: 'approved',
    action: result.decision.action, confidence: result.decision.confidence,
    message: candidate, contentHash: hashContent(candidate), directlyAddressed: addressed,
  };
}

function safeWorkerId(value: string): string {
  const workerId = value.trim();
  if (!workerId || workerId.length > 160) throw new Error('Invalid response policy worker ID');
  return workerId;
}

function manualMode(config: Record<string, unknown>): string {
  const value = config.manualMode ?? config.participationManualMode;
  return value === 'quiet' || value === 'direct_only' ? value : 'auto';
}

function safeTokenCount(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeModelIdentifier(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const model = value.trim();
  return model.length > 0 && model.length <= 200 && /^[a-z0-9._:/-]+$/i.test(model) ? model : null;
}

function decisionPayload(
  result: ChannelDecisionPipelineResult,
  evaluation: ResponsePolicyEvaluation,
): string {
  const usage = result.usage ? {
    inputTokens: safeTokenCount(result.usage.inputTokens),
    outputTokens: safeTokenCount(result.usage.outputTokens),
    totalTokens: safeTokenCount(result.usage.totalTokens),
  } : null;
  return JSON.stringify({
    action: result.decision.action,
    confidence: result.decision.confidence,
    skipReason: result.skipReason,
    providerCalled: result.source === 'model' && result.provider !== null,
    provider: result.provider ? {
      name: result.provider.name,
      model: safeModelIdentifier(result.provider.model),
    } : null,
    usage,
    wouldSend: evaluation.status === 'approved',
    contentHash: evaluation.status === 'approved' ? evaluation.contentHash : null,
    policyReason: evaluation.reasonCode,
  });
}

/**
 * Persists one evaluation per source outbox event. Expired evaluations become
 * indeterminate instead of calling the provider again after an uncertain crash.
 */
export class ResponseDecisionRepository {
  private readonly workerId: string;
  private readonly evaluationLeaseMs: number;
  private readonly minimumConfidence: number;
  private readonly minimumIntervalMs: number;
  private readonly companionMinimumIntervalMs: number;
  private readonly messagesPerTenMinutes: number;
  private readonly messagesPerHour: number;
  private readonly evaluationsPerTenMinutes: number;
  private readonly evaluationsPerHour: number;
  private readonly perActionRateLimits: Partial<Record<ChannelDecisionAction, PerActionResponseRateLimit>>;
  private readonly deliveryMode: 'shadow' | 'active';

  constructor(private readonly pool: Pool, config: ResponsePolicyConfig) {
    this.workerId = safeWorkerId(config.workerId);
    this.evaluationLeaseMs = config.evaluationLeaseMs ?? 300_000;
    this.minimumConfidence = config.minimumConfidence ?? DEFAULT_RESPONSE_MINIMUM_CONFIDENCE;
    this.minimumIntervalMs = config.minimumIntervalMs ?? 15_000;
    this.companionMinimumIntervalMs = config.companionMinimumIntervalMs ?? 90_000;
    this.messagesPerTenMinutes = config.messagesPerTenMinutes ?? 8;
    this.messagesPerHour = config.messagesPerHour ?? 30;
    this.evaluationsPerTenMinutes = config.evaluationsPerTenMinutes ?? 20;
    this.evaluationsPerHour = config.evaluationsPerHour ?? 60;
    this.perActionRateLimits = {
      ...DEFAULT_PER_ACTION_RESPONSE_RATE_LIMITS,
      ...config.perActionRateLimits,
    };
    this.deliveryMode = config.deliveryMode ?? 'active';

    const invalidPerActionLimit = Object.values(this.perActionRateLimits).some((limits) =>
      limits !== undefined && (
        !Number.isSafeInteger(limits.maxPerTenMinutes) || limits.maxPerTenMinutes < 1 ||
        !Number.isSafeInteger(limits.maxPerHour) || limits.maxPerHour < limits.maxPerTenMinutes ||
        !Number.isSafeInteger(limits.cooldownMs) || limits.cooldownMs < 0
      ),
    );
    if (invalidPerActionLimit ||
        (this.deliveryMode !== 'shadow' && this.deliveryMode !== 'active') ||
        !Number.isSafeInteger(this.evaluationLeaseMs) || this.evaluationLeaseMs < 30_000 ||
        this.evaluationLeaseMs > 900_000 ||
        !Number.isFinite(this.minimumConfidence) || this.minimumConfidence < 0 || this.minimumConfidence > 1 ||
        !Number.isSafeInteger(this.minimumIntervalMs) || this.minimumIntervalMs < 1_000 ||
        !Number.isSafeInteger(this.companionMinimumIntervalMs) ||
        this.companionMinimumIntervalMs < this.minimumIntervalMs ||
        !Number.isSafeInteger(this.messagesPerTenMinutes) || this.messagesPerTenMinutes < 1 ||
        !Number.isSafeInteger(this.messagesPerHour) || this.messagesPerHour < this.messagesPerTenMinutes ||
        !Number.isSafeInteger(this.evaluationsPerTenMinutes) || this.evaluationsPerTenMinutes < 1 ||
        !Number.isSafeInteger(this.evaluationsPerHour) || this.evaluationsPerHour < this.evaluationsPerTenMinutes) {
      throw new Error('Invalid response policy configuration');
    }
  }

  async reserveAction(input: {
    decisionId: string;
    sessionId: string;
    generation: number;
    workerId: string;
    action: ChannelDecisionAction;
  }): Promise<boolean> {
    const workerId = safeWorkerId(input.workerId);
    if (!input.decisionId.trim() || !input.sessionId.trim() ||
        !Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new Error('Invalid per-action response reservation identity');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize all action reservations on this channel so overlapping local model calls
      // cannot both pass the same per-action cooldown and rolling caps.
      await client.query(
        `SELECT channel.id
           FROM channels AS channel
           JOIN channel_sessions AS session ON session.channel_id = channel.id
          WHERE session.id = $1 AND session.generation = $2
          FOR UPDATE OF channel`,
        [input.sessionId, input.generation],
      );
      const claimed = await client.query<{ id: string }>(
        `UPDATE channel_decisions
            SET action = $5, updated_at = NOW()
          WHERE id = $1 AND channel_session_id = $2 AND session_generation = $3
            AND status = 'evaluating' AND lease_owner = $4 AND lease_until > NOW()
          RETURNING id`,
        [input.decisionId, input.sessionId, input.generation, workerId, input.action],
      );
      if (!claimed.rows[0]) throw new Error('Per-action response reservation lost its evaluation lease');

      const limits = this.perActionRateLimits[input.action];
      if (!limits) {
        await client.query('COMMIT');
        return true;
      }

      const activity = await client.query<PerActionRateRow>(
        `WITH action_activity AS (
           SELECT intent.created_at
             FROM response_send_intents AS intent
             JOIN channel_decisions AS decision ON decision.id = intent.decision_id
            WHERE intent.channel_session_id = $1 AND intent.session_generation = $2
              AND intent.status <> 'cancelled' AND decision.action = $3
           UNION ALL
           SELECT shadow_decision.created_at
             FROM channel_decisions AS shadow_decision
            WHERE shadow_decision.channel_session_id = $1
              AND shadow_decision.session_generation = $2
              AND shadow_decision.reason_code = 'shadow_mode'
              AND shadow_decision.decision_payload->>'wouldSend' = 'true'
              AND shadow_decision.action = $3
           UNION ALL
           SELECT GREATEST(pending_decision.created_at, pending_decision.updated_at) AS created_at
             FROM channel_decisions AS pending_decision
            WHERE pending_decision.channel_session_id = $1
              AND pending_decision.session_generation = $2
              AND pending_decision.status = 'evaluating'
              AND pending_decision.lease_until > NOW()
              AND pending_decision.action = $3
              AND pending_decision.id <> $4
         )
         SELECT
           COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '10 minutes') AS last_ten_minutes,
           COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '1 hour') AS last_hour,
           EXTRACT(EPOCH FROM (NOW() - MAX(activity.created_at))) * 1000 AS milliseconds_since_latest
           FROM action_activity AS activity`,
        [input.sessionId, input.generation, input.action, input.decisionId],
      );
      const counts = activity.rows[0];
      const reached =
        Number(counts?.last_ten_minutes ?? 0) >= limits.maxPerTenMinutes ||
        Number(counts?.last_hour ?? 0) >= limits.maxPerHour ||
        Number(counts?.milliseconds_since_latest ?? Number.POSITIVE_INFINITY) < limits.cooldownMs;
      await client.query('COMMIT');
      return !reached;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async beginEvaluation(input: BeginResponseEvaluationInput): Promise<BeginResponseEvaluationResult> {
    const workerId = safeWorkerId(input.workerId ?? this.workerId);
    if (!input.eventId.trim() || !input.sessionId.trim() || !input.broadcasterUserId.trim() ||
        !Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new Error('Invalid response evaluation identity');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize channel evaluations before claiming budget so concurrent events and
      // Runtime restarts cannot race past the per-channel provider-call limits.
      await client.query(
        `SELECT channel.id
           FROM channels AS channel
           JOIN channel_sessions AS session ON session.channel_id = channel.id
          WHERE session.id = $1
          FOR UPDATE OF channel`,
        [input.sessionId],
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO channel_decisions (
           outbox_event_id, channel_session_id, session_generation,
           status, lease_owner, lease_until
         )
         SELECT source.id, session.id, session.generation, 'evaluating', $5,
                NOW() + ($6::bigint * INTERVAL '1 millisecond')
           FROM outbox_events AS source
           JOIN channel_sessions AS session
             ON session.id = $2 AND session.generation = $3
           JOIN channels AS channel ON channel.id = session.channel_id
          WHERE source.id = $1
            AND source.aggregate_type = 'channel_session'
            AND source.aggregate_id = session.id
            AND source.event_type = 'twitch.chat.message.received'
            AND source.payload->>'sessionId' = session.id::text
            AND source.payload->>'generation' = session.generation::text
            AND source.payload->'message'->>'broadcasterUserId' = channel.broadcaster_id
            AND channel.broadcaster_id = $4
         ON CONFLICT (outbox_event_id) DO NOTHING
         RETURNING id`,
        [input.eventId, input.sessionId, input.generation, input.broadcasterUserId, workerId, this.evaluationLeaseMs],
      );
      const created = inserted.rows[0];
      if (created) {
        const sessionState = await client.query<SessionPolicyRow>(
          `SELECT session.id, session.generation, session.desired_state, session.runtime_status, session.chat_status,
                  (session.lease_until > NOW()) AS lease_active,
                  account.auth_status, account.revoked_at, owner.status AS owner_status,
                  COALESCE(settings.participation_config, '{}'::jsonb) AS participation_config,
                  COALESCE(settings.ai_config, '{}'::jsonb) AS ai_config
             FROM channel_sessions AS session
             JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
             JOIN app_users AS owner ON owner.id = account.owner_id
             LEFT JOIN channel_settings AS settings ON settings.channel_id = session.channel_id
            WHERE session.id = $1`,
          [input.sessionId],
        );
        const state = sessionState.rows[0];
        let earlyReason: ResponsePolicyReason | null = null;
        if (!state || Number(state.generation) !== input.generation ||
            state.desired_state !== 'running' || state.runtime_status !== 'running' || !state.lease_active) {
          earlyReason = 'session_not_active';
        } else if (state.auth_status !== 'active' || state.revoked_at !== null ||
                   state.owner_status !== 'active') {
          earlyReason = 'bot_authorization_unavailable';
        } else if (state.chat_status !== 'connected') {
          earlyReason = 'chat_not_connected';
        } else {
          const participation = asRecord(state.participation_config);
          if (participation.globalStop === true || participation.botsGlobalStop === true) {
            earlyReason = 'global_stop';
          } else if (asRecord(state.ai_config).enabled !== true) {
            earlyReason = 'channel_ai_disabled';
          }
        }
        if (earlyReason) {
          await client.query(
            `UPDATE channel_decisions
                SET status = 'suppressed', reason_code = $3,
                    decision_payload = $4::jsonb,
                    lease_owner = NULL, lease_until = NULL, updated_at = NOW()
              WHERE id = $1 AND status = 'evaluating' AND lease_owner = $2`,
            [created.id, workerId, earlyReason, JSON.stringify({
              providerCalled: false, policyReason: earlyReason,
            })],
          );
          await client.query('COMMIT');
          return { status: 'suppressed', reasonCode: earlyReason };
        }

        // Bound provider spend independently from message-send pacing. One active
        // Runtime lease serializes the channel worker; this row is already durable
        // so rate-limited source events will not be reconsidered later.
        const budget = await client.query<{ last_ten_minutes: number | string; last_hour: number | string }>(
          `SELECT
             COUNT(*) FILTER (WHERE decision.created_at >= NOW() - INTERVAL '10 minutes') AS last_ten_minutes,
             COUNT(*) FILTER (WHERE decision.created_at >= NOW() - INTERVAL '1 hour') AS last_hour
             FROM channel_decisions AS decision
             JOIN channel_sessions AS decision_session
               ON decision_session.id = decision.channel_session_id
            WHERE decision_session.channel_id = (
                    SELECT channel_id FROM channel_sessions WHERE id = $1
                  )
              AND decision.outbox_event_id <> $2
              AND decision.reason_code IS DISTINCT FROM 'evaluation_rate_limit'
              AND (
                decision.decision_payload->>'providerCalled' = 'true'
                OR decision.status IN ('indeterminate', 'evaluating')
              )`,
          [input.sessionId, input.eventId],
        );
        const recent = budget.rows[0];
        if (Number(recent?.last_ten_minutes ?? 0) >= this.evaluationsPerTenMinutes ||
            Number(recent?.last_hour ?? 0) >= this.evaluationsPerHour) {
          await client.query(
            `UPDATE channel_decisions
                SET status = 'suppressed', reason_code = 'evaluation_rate_limit',
                    decision_payload = '{"policyReason":"evaluation_rate_limit"}'::jsonb,
                    lease_owner = NULL, lease_until = NULL, updated_at = NOW()
              WHERE id = $1 AND status = 'evaluating' AND lease_owner = $2`,
            [created.id, workerId],
          );
          await client.query('COMMIT');
          return { status: 'rate_limited' };
        }
        // Apply the global response pacing before the local decision model.
        // Durable sends, prior Shadow approvals and in-flight evaluations reserve
        // a response slot, so a busy event stream cannot spend paid generation first.
        const responseActivity = await client.query<ResponseActivityAdmissionRow>(
          `WITH response_activity AS (
             SELECT intent.created_at
               FROM response_send_intents AS intent
              WHERE intent.channel_session_id = $1 AND intent.session_generation = $2
                AND intent.status <> 'cancelled'
             UNION ALL
             SELECT shadow_decision.created_at
               FROM channel_decisions AS shadow_decision
              WHERE shadow_decision.channel_session_id = $1
                AND shadow_decision.session_generation = $2
                AND shadow_decision.reason_code = 'shadow_mode'
                AND shadow_decision.decision_payload->>'wouldSend' = 'true'
             UNION ALL
             SELECT COALESCE(manual_send.sent_at, manual_send.dispatch_started_at) AS created_at
               FROM twitch_chat_send_queue AS manual_send
              WHERE manual_send.channel_session_id = $1
                AND manual_send.session_generation = $2
                AND manual_send.source_type = 'manual'
                AND manual_send.status IN ('dispatching', 'sent', 'unknown')
                AND COALESCE(manual_send.sent_at, manual_send.dispatch_started_at) IS NOT NULL
             UNION ALL
             SELECT pending_decision.created_at
               FROM channel_decisions AS pending_decision
              WHERE pending_decision.channel_session_id = $1
                AND pending_decision.session_generation = $2
                AND pending_decision.status = 'evaluating'
                AND pending_decision.lease_until > NOW()
                AND pending_decision.id <> $3
           )
           SELECT
             COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '10 minutes') AS last_ten_minutes,
             COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '1 hour') AS last_hour,
             EXTRACT(EPOCH FROM (NOW() - MAX(activity.created_at))) * 1000 AS milliseconds_since_latest
             FROM response_activity AS activity`,
          [input.sessionId, input.generation, created.id],
        );
        const responseCounts = responseActivity.rows[0];
        const responsePacingReached =
          Number(responseCounts?.last_ten_minutes ?? 0) >= this.messagesPerTenMinutes ||
          Number(responseCounts?.last_hour ?? 0) >= this.messagesPerHour ||
          Number(responseCounts?.milliseconds_since_latest ?? Number.POSITIVE_INFINITY) < this.minimumIntervalMs;
        if (responsePacingReached) {
          await client.query(
            `UPDATE channel_decisions
                SET status = 'suppressed', reason_code = 'rate_limit',
                    decision_payload = '{"providerCalled":false,"policyReason":"rate_limit"}'::jsonb,
                    lease_owner = NULL, lease_until = NULL, updated_at = NOW()
              WHERE id = $1 AND status = 'evaluating' AND lease_owner = $2`,
            [created.id, workerId],
          );
          await client.query('COMMIT');
          return { status: 'suppressed', reasonCode: 'rate_limit' };
        }
        await client.query('COMMIT');
        return { status: 'claimed', decisionId: created.id };
      }

      const existing = await client.query<DecisionRow>(
        `SELECT id, status, lease_owner, channel_session_id, session_generation,
                (lease_until > NOW()) AS lease_active
           FROM channel_decisions
          WHERE outbox_event_id = $1
          FOR UPDATE`,
        [input.eventId],
      );
      const row = existing.rows[0];
      if (!row) throw new Error('Response evaluation source event is missing or does not match its channel session');
      if (row.channel_session_id !== input.sessionId || Number(row.session_generation) !== input.generation) {
        throw new Error('Response decision event is already bound to another channel session generation');
      }
      if (row.status === 'evaluating' && !row.lease_active) {
        await client.query(
          `UPDATE channel_decisions
              SET status = 'indeterminate', reason_code = 'evaluation_interrupted',
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND status = 'evaluating' AND lease_until <= NOW()`,
          [row.id],
        );
        await client.query('COMMIT');
        return { status: 'indeterminate' };
      }
      await client.query('COMMIT');
      return row.status === 'evaluating' ? { status: 'in_progress' } : { status: 'duplicate' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async completeEvaluation(
    input: CompleteResponseEvaluationInput,
  ): Promise<CompleteResponseEvaluationResult> {
    const { context, result } = input;
    const workerId = safeWorkerId(input.workerId ?? this.workerId);
    const evaluation = evaluateResponsePolicy(context, result, { minimumConfidence: this.minimumConfidence });
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      const claim = await client.query<DecisionRow>(
        `SELECT id, status, lease_owner, (lease_until > NOW()) AS lease_active
           FROM channel_decisions WHERE outbox_event_id = $1 FOR UPDATE`,
        [context.event.id],
      );
      const decision = claim.rows[0];
      if (!decision || decision.status !== 'evaluating' ||
          decision.lease_owner !== workerId || !decision.lease_active) {
        await client.query('ROLLBACK');
        return { status: 'lease_lost' };
      }

      const activeSession = await client.query<SessionPolicyRow>(
        `SELECT session.id, session.generation, session.desired_state, session.runtime_status, session.chat_status,
                (session.lease_until > NOW()) AS lease_active,
                account.auth_status, account.revoked_at, owner.status AS owner_status,
                settings.participation_config, settings.ai_config
           FROM channel_sessions AS session
           JOIN channels AS channel ON channel.id = session.channel_id
           JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
           JOIN app_users AS owner ON owner.id = account.owner_id
           LEFT JOIN channel_settings AS settings ON settings.channel_id = channel.id
          WHERE session.id = $1 AND channel.broadcaster_id = $2
          FOR UPDATE OF session`,
        [context.session.id, context.channel.broadcasterId],
      );
      const session = activeSession.rows[0];
      let reasonCode: ResponsePolicyReason | null =
        evaluation.status === 'suppressed' ? evaluation.reasonCode : null;

      if (!session || Number(session.generation) !== context.session.generation ||
          session.desired_state !== 'running' || session.runtime_status !== 'running' || session.chat_status !== 'connected' ||
          !session.lease_active || session.auth_status !== 'active' ||
          session.revoked_at !== null || session.owner_status !== 'active') {
        reasonCode = 'session_not_active';
      }

      const currentParticipation = asRecord(session?.participation_config);
      if (session && asRecord(session.ai_config).enabled !== true) {
        reasonCode = 'channel_ai_disabled';
      }
      if (currentParticipation.globalStop === true || currentParticipation.botsGlobalStop === true) {
        reasonCode = 'global_stop';
      }
      const mode = manualMode(currentParticipation);
      const addressed = evaluation.status === 'approved' && evaluation.directlyAddressed;
      if (!reasonCode && (mode === 'quiet' || mode === 'direct_only') && !addressed) {
        reasonCode = 'manual_mode';
      }
      const quietUntilMs = typeof currentParticipation.quietUntil === 'string'
        ? Date.parse(currentParticipation.quietUntil) : Number.NaN;
      if (!reasonCode && quietUntilMs > Date.now() && !addressed) {
        reasonCode = 'quiet_window_active';
      }

      if (reasonCode) {
        await client.query(
          `UPDATE channel_decisions
              SET status = 'suppressed', action = $3, confidence = $4,
                  reason_code = $5, decision_payload = $6::jsonb,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND lease_owner = $2`,
          [decision.id, workerId, result.decision.action, result.decision.confidence, reasonCode,
            decisionPayload(result, {
              status: 'suppressed', reasonCode, action: result.decision.action,
              confidence: result.decision.confidence,
            })],
        );
        await client.query('COMMIT');
        return { status: 'suppressed', reasonCode, decisionId: decision.id };
      }

      const approved = evaluation as Extract<ResponsePolicyEvaluation, { status: 'approved' }>;
      const rate = await client.query<RateRow>(
        `WITH response_activity AS (
           SELECT intent.created_at, decision.action
             FROM response_send_intents AS intent
             JOIN channel_decisions AS decision ON decision.id = intent.decision_id
            WHERE intent.channel_session_id = $1 AND intent.session_generation = $2
              AND intent.status <> 'cancelled'
           UNION ALL
           SELECT shadow_decision.created_at, shadow_decision.action
             FROM channel_decisions AS shadow_decision
            WHERE shadow_decision.channel_session_id = $1
              AND shadow_decision.session_generation = $2
              AND shadow_decision.reason_code = 'shadow_mode'
              AND shadow_decision.decision_payload->>'wouldSend' = 'true'
            UNION ALL
            SELECT COALESCE(manual_send.sent_at, manual_send.dispatch_started_at) AS created_at,
                   'manual'::text AS action
              FROM twitch_chat_send_queue AS manual_send
             WHERE manual_send.channel_session_id = $1
               AND manual_send.session_generation = $2
               AND manual_send.source_type = 'manual'
               AND manual_send.status IN ('dispatching', 'sent', 'unknown')
               AND COALESCE(manual_send.sent_at, manual_send.dispatch_started_at) IS NOT NULL
         )
         SELECT
           COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '10 minutes') AS last_ten_minutes,
           COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '1 hour') AS last_hour,
           COUNT(*) FILTER (
             WHERE activity.action = 'quick_followup'
               AND activity.created_at > COALESCE((
                 SELECT MAX(opener.created_at)
                   FROM response_activity AS opener
                  WHERE opener.action <> 'quick_followup'
               ), '-infinity'::timestamptz)
           ) AS followups_since_latest_opener,
           EXTRACT(EPOCH FROM (NOW() - MAX(activity.created_at))) * 1000 AS milliseconds_since_latest
           FROM response_activity AS activity`,
        [context.session.id, context.session.generation],
      );
      const counts = rate.rows[0];
      const isCompanion = context.participation.profile === 'stream_companion';
      const isFollowup = result.decision.action === 'quick_followup';
      const minimumGap = isCompanion
        ? (isFollowup ? 15_000 : this.companionMinimumIntervalMs)
        : this.minimumIntervalMs;
      const followupLimitReached = isCompanion && isFollowup &&
        Number(counts?.followups_since_latest_opener ?? 0) >= 2;
      if (Number(counts?.last_ten_minutes ?? 0) >= this.messagesPerTenMinutes ||
          Number(counts?.last_hour ?? 0) >= this.messagesPerHour ||
          followupLimitReached ||
          Number(counts?.milliseconds_since_latest ?? Number.POSITIVE_INFINITY) < minimumGap) {
        await client.query(
          `UPDATE channel_decisions
              SET status = 'suppressed', action = $3, confidence = $4,
                  reason_code = 'rate_limit', decision_payload = $5::jsonb,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND lease_owner = $2`,
          [decision.id, workerId, approved.action, approved.confidence,
            decisionPayload(result, {
              status: 'suppressed', reasonCode: 'rate_limit',
              action: approved.action, confidence: approved.confidence,
            })],
        );
        await client.query('COMMIT');
        return { status: 'suppressed', reasonCode: 'rate_limit', decisionId: decision.id };
      }

      const actionLimits = this.perActionRateLimits[approved.action as ChannelDecisionAction];
      if (actionLimits) {
        const actionActivity = await client.query<PerActionRateRow>(
          `WITH action_activity AS (
             SELECT intent.created_at
               FROM response_send_intents AS intent
               JOIN channel_decisions AS action_decision ON action_decision.id = intent.decision_id
              WHERE intent.channel_session_id = $1 AND intent.session_generation = $2
                AND intent.status <> 'cancelled' AND action_decision.action = $3
             UNION ALL
             SELECT shadow_decision.created_at
               FROM channel_decisions AS shadow_decision
              WHERE shadow_decision.channel_session_id = $1
                AND shadow_decision.session_generation = $2
                AND shadow_decision.reason_code = 'shadow_mode'
                AND shadow_decision.decision_payload->>'wouldSend' = 'true'
                AND shadow_decision.action = $3
             UNION ALL
             SELECT GREATEST(pending_decision.created_at, pending_decision.updated_at) AS created_at
               FROM channel_decisions AS pending_decision
              WHERE pending_decision.channel_session_id = $1
                AND pending_decision.session_generation = $2
                AND pending_decision.status = 'evaluating'
                AND pending_decision.lease_until > NOW()
                AND pending_decision.action = $3
                AND pending_decision.id <> $4
           )
           SELECT
             COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '10 minutes') AS last_ten_minutes,
             COUNT(*) FILTER (WHERE activity.created_at >= NOW() - INTERVAL '1 hour') AS last_hour,
             EXTRACT(EPOCH FROM (NOW() - MAX(activity.created_at))) * 1000 AS milliseconds_since_latest
             FROM action_activity AS activity`,
          [context.session.id, context.session.generation, approved.action, decision.id],
        );
        const actionCounts = actionActivity.rows[0];
        const actionRateReached =
          Number(actionCounts?.last_ten_minutes ?? 0) >= actionLimits.maxPerTenMinutes ||
          Number(actionCounts?.last_hour ?? 0) >= actionLimits.maxPerHour ||
          Number(actionCounts?.milliseconds_since_latest ?? Number.POSITIVE_INFINITY) < actionLimits.cooldownMs;
        if (actionRateReached) {
          await client.query(
            `UPDATE channel_decisions
                SET status = 'suppressed', action = $3, confidence = $4,
                    reason_code = 'action_rate_limit', decision_payload = $5::jsonb,
                    lease_owner = NULL, lease_until = NULL, updated_at = NOW()
              WHERE id = $1 AND lease_owner = $2`,
            [decision.id, workerId, approved.action, approved.confidence,
              decisionPayload(result, {
                status: 'suppressed', reasonCode: 'action_rate_limit',
                action: approved.action, confidence: approved.confidence,
              })],
          );
          await client.query('COMMIT');
          return { status: 'suppressed', reasonCode: 'action_rate_limit', decisionId: decision.id };
        }
      }

      const duplicate = await client.query(
        `SELECT 1 FROM response_send_intents
          WHERE channel_session_id = $1 AND session_generation = $2
            AND content_hash = $3 AND status <> 'cancelled'
         UNION ALL
         SELECT 1 FROM channel_decisions
          WHERE channel_session_id = $1 AND session_generation = $2
            AND reason_code = 'shadow_mode'
            AND decision_payload->>'wouldSend' = 'true'
            AND decision_payload->>'contentHash' = $3
         LIMIT 1`,
        [context.session.id, context.session.generation, approved.contentHash],
      );
      if (duplicate.rowCount) {
        await client.query(
          `UPDATE channel_decisions
              SET status = 'suppressed', action = $3, confidence = $4,
                  reason_code = 'duplicate_content', decision_payload = $5::jsonb,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND lease_owner = $2`,
          [decision.id, workerId, approved.action, approved.confidence,
            decisionPayload(result, {
              status: 'suppressed', reasonCode: 'duplicate_content',
              action: approved.action, confidence: approved.confidence,
            })],
        );
        await client.query('COMMIT');
        return { status: 'suppressed', reasonCode: 'duplicate_content', decisionId: decision.id };
      }

      if (this.deliveryMode === 'shadow') {
        // A shadow decision is durable and rate-limited, but its candidate text is never persisted
        // and no response_send_intent is created. Store only a one-way content hash for dedupe.
        await client.query(
          `UPDATE channel_decisions
              SET status = 'suppressed', action = $3, confidence = $4,
                  reason_code = 'shadow_mode', decision_payload = $5::jsonb,
                  lease_owner = NULL, lease_until = NULL, updated_at = NOW()
            WHERE id = $1 AND lease_owner = $2`,
          [decision.id, workerId, approved.action, approved.confidence,
            decisionPayload(result, evaluation)],
        );
        await client.query('COMMIT');
        return { status: 'suppressed', reasonCode: 'shadow_mode', decisionId: decision.id };
      }

      const insertedIntent = await client.query<{ id: string }>(
        `INSERT INTO response_send_intents (
           decision_id, outbox_event_id, channel_session_id, session_generation,
           message, content_hash, directly_addressed, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
         RETURNING id`,
        [decision.id, context.event.id, context.session.id, context.session.generation,
          approved.message, approved.contentHash, approved.directlyAddressed],
      );
      const intent = insertedIntent.rows[0];
      if (!intent) throw new Error('Response send intent insert returned no row');

      await enqueueAIChatSend(client, {
        responseSendIntentId: intent.id,
        sessionId: context.session.id,
        sessionGeneration: context.session.generation,
        message: approved.message,
      });

      await client.query(
        `UPDATE channel_decisions
            SET status = 'intent_created', action = $3, confidence = $4,
                reason_code = 'approved', decision_payload = $5::jsonb,
                lease_owner = NULL, lease_until = NULL, updated_at = NOW()
          WHERE id = $1 AND lease_owner = $2`,
        [decision.id, workerId, approved.action, approved.confidence,
          decisionPayload(result, evaluation)],
      );
      await client.query('COMMIT');
      return { status: 'intent_created', decisionId: decision.id, intentId: intent.id, message: approved.message };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async markIndeterminate(
    eventId: string,
    workerId = this.workerId,
    reasonCode = 'evaluation_failed',
  ): Promise<boolean> {
    const code = /^[a-z0-9_]{1,80}$/i.test(reasonCode) ? reasonCode : 'evaluation_failed';
    const result = await this.pool.query(
      `UPDATE channel_decisions
          SET status = 'indeterminate', reason_code = $3,
              lease_owner = NULL, lease_until = NULL, updated_at = NOW()
        WHERE outbox_event_id = $1 AND status = 'evaluating'
          AND lease_owner = $2 AND lease_until > NOW()`,
      [eventId, safeWorkerId(workerId), code],
    );
    return result.rowCount === 1;
  }
}

export class ResponseEvaluationInProgressError extends Error {
  readonly code = 'evaluation_in_progress';

  constructor() {
    super('Another worker currently owns this response evaluation.');
    this.name = 'ResponseEvaluationInProgressError';
  }
}

/** Enforces the order: durable claim -> model calls -> final policy -> atomic send intent. */
export class ResponsePolicyApplicationService {
  constructor(
    private readonly decisions: ResponseDecisionRepository,
    private readonly pipeline: ChannelDecisionGenerationPipeline,
    private readonly workerId: string,
  ) {
    safeWorkerId(workerId);
  }

  async process(context: ChannelContext, signal?: AbortSignal, attemptWorkerId = this.workerId): Promise<ResponseApplicationResult> {
    const workerId = safeWorkerId(attemptWorkerId);
    const claim = await this.decisions.beginEvaluation({
      eventId: context.event.id,
      sessionId: context.session.id,
      generation: context.session.generation,
      broadcasterUserId: context.channel.broadcasterId,
      workerId,
    });
    if (claim.status === 'in_progress') throw new ResponseEvaluationInProgressError();
    if (claim.status !== 'claimed') return { status: 'not_claimed', claim };

    try {
      const pipeline = await this.pipeline.process(context, signal, {
        decisionId: claim.decisionId,
        workerId,
        directlyAddressed: directAddress(context),
        reserveAction: (action) => this.decisions.reserveAction({
          decisionId: claim.decisionId,
          sessionId: context.session.id,
          generation: context.session.generation,
          workerId,
          action,
        }),
      });
      const persistence = await this.decisions.completeEvaluation({
        context, result: pipeline, workerId,
      });
      return { status: 'evaluated', pipeline, persistence };
    } catch (error) {
      await this.decisions.markIndeterminate(context.event.id, workerId);
      throw error;
    }
  }
}
