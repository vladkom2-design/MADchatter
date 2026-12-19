import type { Pool, PoolClient } from 'pg';
import {
  AIOperationCostBudgetError,
  calculateMicrousdCost,
} from './aiOperationCostBudgetRepository.js';
import type { GenerationProviderName } from './generationProviderRepository.js';

export interface ChannelDecisionCostClaim {
  decisionId: string;
  ownerId: string;
  channelId: string;
  sessionId: string;
  generation: number;
  workerId: string;
  directlyAddressed: boolean;
  visionRequired: boolean;
}

export interface ChannelDecisionPricingRequest {
  provider: GenerationProviderName;
  model: string;
  inputTokenCeiling: number;
  outputTokenCeiling: number;
}

export interface ChannelDecisionCostReservation {
  id: string;
  decisionId: string;
  ownerId: string;
  channelId: string;
  monthStart: string;
  provider: GenerationProviderName;
  model: string;
  reservedMicrousd: string;
  providerCallStartedAt: Date | null;
  directlyAddressed: boolean;
  visionRequired: boolean;
}

export type ChannelDecisionCostErrorCode =
  | 'invalid_reservation' | 'decision_claim_unavailable'
  | 'generation_provider_not_configured' | 'generation_provider_changed'
  | 'model_rate_card_missing' | 'monthly_budget_not_configured'
  | 'monthly_budget_exceeded' | 'provider_handoff_already_started'
  | 'cost_reservation_unavailable' | 'database_unavailable';

export class ChannelDecisionCostError extends Error {
  override readonly name = 'ChannelDecisionCostError';
  constructor(readonly code: ChannelDecisionCostErrorCode) {
    super('Autonomous channel decision cost guard rejected the request: ' + code);
  }
}

interface BudgetRow {
  owner_id: string;
  month_start: string;
  budget_microusd: string | number;
  reserved_microusd: string | number;
  spent_microusd: string | number;
}

interface ReservationRow {
  id: string;
  decision_id: string;
  owner_id: string;
  channel_id: string;
  month_start: string;
  provider: GenerationProviderName;
  model: string;
  input_microusd_per_million_tokens: string | number;
  output_microusd_per_million_tokens: string | number;
  reserved_microusd: string | number;
  provider_call_started_at: Date | null;
  directly_addressed: boolean;
  vision_required: boolean;
  status: 'reserved' | 'released' | 'settled' | 'indeterminate';
}

const MAX_INT64 = 9_223_372_036_854_775_807n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toBigInt(value: string | number): bigint {
  try {
    const parsed = BigInt(value);
    if (parsed < 0n || parsed > MAX_INT64) throw new Error('range');
    return parsed;
  } catch {
    throw new ChannelDecisionCostError('database_unavailable');
  }
}

function validateClaim(value: ChannelDecisionCostClaim): void {
  if (!value || !UUID_PATTERN.test(value.decisionId) || !UUID_PATTERN.test(value.ownerId) ||
      !UUID_PATTERN.test(value.channelId) || !UUID_PATTERN.test(value.sessionId) ||
      !Number.isSafeInteger(value.generation) || value.generation < 1 ||
      typeof value.workerId !== 'string' || !value.workerId.trim() || value.workerId.length > 160 ||
      typeof value.directlyAddressed !== 'boolean' || typeof value.visionRequired !== 'boolean') {
    throw new ChannelDecisionCostError('invalid_reservation');
  }
}

function validatePricing(value: ChannelDecisionPricingRequest): void {
  if (!value || !['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(value.provider) ||
      typeof value.model !== 'string' || !value.model.trim() || value.model.length > 200 ||
      !Number.isSafeInteger(value.inputTokenCeiling) || value.inputTokenCeiling < 1 || value.inputTokenCeiling > 1_000_000 ||
      !Number.isSafeInteger(value.outputTokenCeiling) || value.outputTokenCeiling < 1 || value.outputTokenCeiling > 8_192) {
    throw new ChannelDecisionCostError('invalid_reservation');
  }
}

function toReservation(row: ReservationRow): ChannelDecisionCostReservation {
  return {
    id: row.id,
    decisionId: row.decision_id,
    ownerId: row.owner_id,
    channelId: row.channel_id,
    monthStart: row.month_start,
    provider: row.provider,
    model: row.model,
    reservedMicrousd: String(row.reserved_microusd),
    providerCallStartedAt: row.provider_call_started_at,
    directlyAddressed: row.directly_addressed,
    visionRequired: row.vision_required,
  };
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export class PostgresChannelDecisionCostBudgetRepository {
  constructor(private readonly pool: Pool) {}

  async reserveForDecision(
    claim: ChannelDecisionCostClaim,
    pricing: ChannelDecisionPricingRequest,
  ): Promise<ChannelDecisionCostReservation> {
    validateClaim(claim);
    validatePricing(pricing);
    try {
      return await transaction(this.pool, async (client) => {
        const scope = await client.query<{ decision_id: string; owner_id: string; channel_id: string }>(
          `SELECT decision.id AS decision_id, account.owner_id, session.channel_id
             FROM channel_decisions AS decision
             JOIN channel_sessions AS session ON session.id = decision.channel_session_id
             JOIN channels AS channel ON channel.id = session.channel_id
             JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
             JOIN app_users AS owner ON owner.id = account.owner_id
             JOIN channel_settings AS settings ON settings.channel_id = channel.id
            WHERE decision.id = $1 AND account.owner_id = $2 AND session.channel_id = $3
              AND session.id = $4 AND session.generation = $5
              AND decision.session_generation = $5 AND decision.status = 'evaluating'
              AND decision.lease_owner = $6 AND decision.lease_until > clock_timestamp()
              AND session.desired_state = 'running' AND session.runtime_status = 'running'
              AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp()
              AND account.auth_status = 'active' AND account.revoked_at IS NULL AND owner.status = 'active'
              AND COALESCE(settings.ai_config->>'enabled', 'false') = 'true'
              AND COALESCE(settings.participation_config->>'globalStop', 'false') <> 'true'
              AND COALESCE(settings.participation_config->>'botsGlobalStop', 'false') <> 'true'
              AND (COALESCE(settings.participation_config->>'manualMode',
                            settings.participation_config->>'participationManualMode', 'auto') = 'auto' OR $7::boolean = TRUE)
            FOR UPDATE OF decision, session, channel, account, owner, settings`,
          [claim.decisionId, claim.ownerId, claim.channelId, claim.sessionId, claim.generation, claim.workerId, claim.directlyAddressed],
        );
        const activeScope = scope.rows[0];
        if (!activeScope) throw new ChannelDecisionCostError('decision_claim_unavailable');

        const configured = await client.query<{ provider: string; model: string }>(
          'SELECT provider, model FROM owner_generation_provider_configs WHERE owner_id = $1 FOR SHARE',
          [claim.ownerId],
        );
        const provider = configured.rows[0];
        if (!provider) throw new ChannelDecisionCostError('generation_provider_not_configured');
        if (provider.provider !== pricing.provider || provider.model !== pricing.model) {
          throw new ChannelDecisionCostError('generation_provider_changed');
        }

        const existing = await client.query<ReservationRow>(
          `SELECT id, decision_id, owner_id, channel_id, month_start::text AS month_start, provider, model,
                  input_microusd_per_million_tokens, output_microusd_per_million_tokens, reserved_microusd,
                  provider_call_started_at, directly_addressed, vision_required, status
             FROM channel_decision_cost_reservations WHERE decision_id = $1 FOR UPDATE`,
          [claim.decisionId],
        );
        const previous = existing.rows[0];
        if (previous) {
          if (previous.status === 'reserved' && previous.provider_call_started_at === null &&
              previous.provider === pricing.provider && previous.model === pricing.model) {
            return toReservation(previous);
          }
          if (previous.provider_call_started_at !== null) {
            throw new ChannelDecisionCostError('provider_handoff_already_started');
          }
          throw new ChannelDecisionCostError('cost_reservation_unavailable');
        }

        const rateResult = await client.query<{
          input_microusd_per_million_tokens: string | number;
          output_microusd_per_million_tokens: string | number;
        }>(
          'SELECT input_microusd_per_million_tokens, output_microusd_per_million_tokens ' +
            'FROM ai_model_rate_cards WHERE provider = $1 AND model = $2 AND active = TRUE FOR SHARE',
          [pricing.provider, pricing.model],
        );
        const rate = rateResult.rows[0];
        if (!rate) throw new ChannelDecisionCostError('model_rate_card_missing');

        const monthResult = await client.query<{ month_start: string }>(
          `SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text AS month_start`,
        );
        const monthStart = monthResult.rows[0]?.month_start;
        if (!monthStart) throw new ChannelDecisionCostError('database_unavailable');
        const selectedBudget = await client.query<BudgetRow>(
          `SELECT owner_id, month_start::text AS month_start, budget_microusd, reserved_microusd, spent_microusd
             FROM ai_owner_monthly_budgets WHERE owner_id = $1 AND month_start = $2::date FOR UPDATE`,
          [claim.ownerId, monthStart],
        );
        const budget = selectedBudget.rows[0];
        if (!budget) throw new ChannelDecisionCostError('monthly_budget_not_configured');

        const inputRate = toBigInt(rate.input_microusd_per_million_tokens);
        const outputRate = toBigInt(rate.output_microusd_per_million_tokens);
        const amount = calculateMicrousdCost({
          inputTokens: pricing.inputTokenCeiling,
          outputTokens: pricing.outputTokenCeiling,
          inputRateMicrousdPerMillion: inputRate,
          outputRateMicrousdPerMillion: outputRate,
        });
        if (amount < 1n) throw new ChannelDecisionCostError('model_rate_card_missing');

        const limit = toBigInt(budget.budget_microusd);
        const reserved = toBigInt(budget.reserved_microusd);
        const spent = toBigInt(budget.spent_microusd);
        if (spent + reserved + amount > limit) throw new ChannelDecisionCostError('monthly_budget_exceeded');

        await client.query(
          `UPDATE ai_owner_monthly_budgets
              SET reserved_microusd = reserved_microusd + $3::bigint, updated_at = clock_timestamp()
            WHERE owner_id = $1 AND month_start = $2::date`,
          [claim.ownerId, monthStart, amount.toString()],
        );
        const inserted = await client.query<ReservationRow>(
          `INSERT INTO channel_decision_cost_reservations (
             decision_id, owner_id, channel_id, channel_session_id, session_generation, lease_owner, directly_addressed, vision_required,
             month_start, provider, model, input_token_ceiling, output_token_ceiling,
             input_microusd_per_million_tokens, output_microusd_per_million_tokens, reserved_microusd, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12, $13, $14, $15, $16, 'reserved')
           RETURNING id, decision_id, owner_id, channel_id, month_start::text AS month_start,
                     provider, model, input_microusd_per_million_tokens, output_microusd_per_million_tokens,
                     reserved_microusd, provider_call_started_at, directly_addressed, vision_required, status`,
          [claim.decisionId, claim.ownerId, claim.channelId, claim.sessionId, claim.generation,
            claim.workerId, claim.directlyAddressed, claim.visionRequired, monthStart, pricing.provider, pricing.model,
            pricing.inputTokenCeiling, pricing.outputTokenCeiling, inputRate.toString(),
            outputRate.toString(), amount.toString()],
        );
        const row = inserted.rows[0];
        if (!row) throw new ChannelDecisionCostError('database_unavailable');
        return toReservation(row);
      });
    } catch (error) {
      if (error instanceof ChannelDecisionCostError) throw error;
      if (error instanceof AIOperationCostBudgetError && error.code === 'invalid_cost_reservation') {
        throw new ChannelDecisionCostError('invalid_reservation');
      }
      throw new ChannelDecisionCostError('database_unavailable');
    }
  }

  async markProviderCallStarted(reservation: ChannelDecisionCostReservation): Promise<boolean> {
    if (!reservation || !UUID_PATTERN.test(reservation.id) || !UUID_PATTERN.test(reservation.decisionId) ||
        !UUID_PATTERN.test(reservation.ownerId) || !UUID_PATTERN.test(reservation.channelId)) {
      throw new ChannelDecisionCostError('invalid_reservation');
    }
    try {
      return await transaction(this.pool, async (client) => {
        const current = await client.query<{ id: string }>(
          `SELECT reservation.id
             FROM channel_decision_cost_reservations AS reservation
             JOIN channel_decisions AS decision ON decision.id = reservation.decision_id
             JOIN channel_sessions AS session ON session.id = reservation.channel_session_id
             JOIN twitch_accounts AS account ON account.id = session.twitch_account_id AND account.owner_id = reservation.owner_id
             JOIN app_users AS owner ON owner.id = account.owner_id
             JOIN channels AS channel ON channel.id = reservation.channel_id AND channel.id = session.channel_id
             JOIN owner_generation_provider_configs AS config ON config.owner_id = reservation.owner_id
             JOIN ai_model_rate_cards AS rate ON rate.provider = reservation.provider AND rate.model = reservation.model AND rate.active = TRUE
             JOIN channel_settings AS settings ON settings.channel_id = channel.id
            WHERE reservation.id = $1 AND reservation.decision_id = $2
              AND reservation.owner_id = $3 AND reservation.channel_id = $4
              AND reservation.status = 'reserved' AND reservation.provider_call_started_at IS NULL
              AND decision.status = 'evaluating' AND decision.lease_owner = reservation.lease_owner
              AND decision.lease_until > clock_timestamp()
              AND session.generation = reservation.session_generation
              AND session.desired_state = 'running' AND session.runtime_status = 'running'
              AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp()
              AND account.auth_status = 'active' AND account.revoked_at IS NULL AND owner.status = 'active'
              AND config.provider = reservation.provider AND config.model = reservation.model
              AND rate.input_microusd_per_million_tokens = reservation.input_microusd_per_million_tokens
              AND rate.output_microusd_per_million_tokens = reservation.output_microusd_per_million_tokens
              AND (reservation.vision_required = FALSE OR config.vision_enabled = TRUE)
              AND COALESCE(settings.ai_config->>'enabled', 'false') = 'true'
              AND COALESCE(settings.participation_config->>'globalStop', 'false') <> 'true'
              AND COALESCE(settings.participation_config->>'botsGlobalStop', 'false') <> 'true'
              AND (COALESCE(settings.participation_config->>'manualMode',
                            settings.participation_config->>'participationManualMode', 'auto') = 'auto'
                   OR reservation.directly_addressed = TRUE)
            FOR UPDATE OF reservation, decision, session, account, owner, channel, config, rate, settings`,
          [reservation.id, reservation.decisionId, reservation.ownerId, reservation.channelId],
        );
        if (!current.rows[0]) return false;
        const updated = await client.query(
          `UPDATE channel_decision_cost_reservations
              SET provider_call_started_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE id = $1 AND status = 'reserved' AND provider_call_started_at IS NULL`,
          [reservation.id],
        );
        return updated.rowCount === 1;
      });
    } catch {
      throw new ChannelDecisionCostError('database_unavailable');
    }
  }

  async releaseBeforeProviderCall(reservation: ChannelDecisionCostReservation): Promise<boolean> {
    return this.finishReservation(reservation, 'released', null);
  }

  async settleAfterProviderCall(
    reservation: ChannelDecisionCostReservation,
    usage: { inputTokens: number | null; outputTokens: number | null } | null,
  ): Promise<boolean> {
    const validUsage = usage !== null && usage.inputTokens !== null && usage.outputTokens !== null &&
      Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
      Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0;
    return this.finishReservation(reservation, 'settled', validUsage ? usage : null);
  }

  async markIndeterminate(reservation: ChannelDecisionCostReservation): Promise<boolean> {
    return this.finishReservation(reservation, 'indeterminate', null);
  }

  async reconcileExpiredReservations(limit = 100): Promise<{ released: number; indeterminate: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new ChannelDecisionCostError('invalid_reservation');
    }
    let released = 0;
    let indeterminate = 0;
    const candidates = await this.pool.query<{
      id: string; decision_id: string; owner_id: string; channel_id: string;
      month_start: string; provider: GenerationProviderName; model: string;
      reserved_microusd: string; provider_call_started_at: Date | null;
      directly_addressed: boolean; vision_required: boolean;
    }>(
      `SELECT reservation.id, reservation.decision_id, reservation.owner_id, reservation.channel_id,
              reservation.month_start::text AS month_start, reservation.provider, reservation.model,
              reservation.reserved_microusd, reservation.provider_call_started_at,
              reservation.directly_addressed, reservation.vision_required
         FROM channel_decision_cost_reservations AS reservation
         JOIN channel_decisions AS decision ON decision.id = reservation.decision_id
         JOIN channel_sessions AS session ON session.id = reservation.channel_session_id
         JOIN twitch_accounts AS account ON account.id = session.twitch_account_id AND account.owner_id = reservation.owner_id
         JOIN app_users AS owner ON owner.id = account.owner_id
        WHERE reservation.status = 'reserved'
          AND (decision.status <> 'evaluating' OR decision.lease_until <= clock_timestamp()
               OR session.lease_until <= clock_timestamp() OR session.generation <> reservation.session_generation
               OR session.desired_state <> 'running' OR session.runtime_status <> 'running' OR session.chat_status <> 'connected'
               OR account.auth_status <> 'active' OR account.revoked_at IS NOT NULL OR owner.status <> 'active')
        ORDER BY reservation.created_at ASC LIMIT $1`,
      [limit],
    );
    for (const row of candidates.rows) {
      const reservation: ChannelDecisionCostReservation = {
        id: row.id, decisionId: row.decision_id, ownerId: row.owner_id, channelId: row.channel_id,
        monthStart: row.month_start, provider: row.provider, model: row.model,
        reservedMicrousd: String(row.reserved_microusd), providerCallStartedAt: row.provider_call_started_at,
        directlyAddressed: row.directly_addressed,
        visionRequired: row.vision_required,
      };
      const completed = row.provider_call_started_at
        ? await this.markIndeterminate(reservation)
        : await this.releaseBeforeProviderCall(reservation);
      if (completed) {
        if (row.provider_call_started_at) indeterminate += 1;
        else released += 1;
      }
    }
    return { released, indeterminate };
  }

  private async finishReservation(
    reservation: ChannelDecisionCostReservation,
    status: 'released' | 'settled' | 'indeterminate',
    usage: { inputTokens: number | null; outputTokens: number | null } | null,
  ): Promise<boolean> {
    if (!reservation || !UUID_PATTERN.test(reservation.id) || !UUID_PATTERN.test(reservation.decisionId) ||
        !UUID_PATTERN.test(reservation.ownerId)) throw new ChannelDecisionCostError('invalid_reservation');
    try {
      return await transaction(this.pool, async (client) => {
        const result = await client.query<ReservationRow>(
          `SELECT id, decision_id, owner_id, channel_id, month_start::text AS month_start, provider, model,
                  input_microusd_per_million_tokens, output_microusd_per_million_tokens, reserved_microusd,
                  provider_call_started_at, directly_addressed, vision_required, status
             FROM channel_decision_cost_reservations
            WHERE id = $1 AND decision_id = $2 AND owner_id = $3 AND status = 'reserved' FOR UPDATE`,
          [reservation.id, reservation.decisionId, reservation.ownerId],
        );
        const row = result.rows[0];
        if (!row) return false;
        if (status === 'released' && row.provider_call_started_at !== null) {
          throw new ChannelDecisionCostError('provider_handoff_already_started');
        }
        if ((status === 'settled' || status === 'indeterminate') && row.provider_call_started_at === null) {
          throw new ChannelDecisionCostError('invalid_reservation');
        }
        const reserved = toBigInt(row.reserved_microusd);
        let actual: bigint | null = null;
        let inputTokens: number | null = null;
        let outputTokens: number | null = null;
        if (status === 'settled' && usage && usage.inputTokens !== null && usage.outputTokens !== null) {
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          actual = calculateMicrousdCost({
            inputTokens, outputTokens,
            inputRateMicrousdPerMillion: toBigInt(row.input_microusd_per_million_tokens),
            outputRateMicrousdPerMillion: toBigInt(row.output_microusd_per_million_tokens),
          });
        } else if (status === 'settled' || status === 'indeterminate') {
          actual = reserved;
        }
        await client.query(
          `UPDATE ai_owner_monthly_budgets
              SET reserved_microusd = GREATEST(0, reserved_microusd - $3::bigint),
                  spent_microusd = spent_microusd + $4::bigint, updated_at = clock_timestamp()
            WHERE owner_id = $1 AND month_start = $2::date`,
          [row.owner_id, row.month_start, reserved.toString(), (actual ?? 0n).toString()],
        );
        await client.query(
          `UPDATE channel_decision_cost_reservations
              SET status = $2, actual_microusd = $3::bigint, input_tokens = $4, output_tokens = $5,
                  updated_at = clock_timestamp() WHERE id = $1 AND status = 'reserved'`,
          [row.id, status, actual?.toString() ?? null, inputTokens, outputTokens],
        );
        return true;
      });
    } catch (error) {
      if (error instanceof ChannelDecisionCostError) throw error;
      throw new ChannelDecisionCostError('database_unavailable');
    }
  }
}