import type { Pool, PoolClient } from 'pg';
import type { AIOperationClaim } from './aiOperationRuntimeRepository.js';
import type { GenerationProviderName } from './generationProviderRepository.js';

export interface AIOperationCostReservation {
  id: string;
  operationId: string;
  ownerId: string;
  monthStart: string;
  provider: GenerationProviderName;
  model: string;
  reservedMicrousd: string;
}
export interface AIOperationPricingRequest {
  provider: GenerationProviderName;
  model: string;
  inputTokenCeiling: number;
  outputTokenCeiling: number;
}
export interface ProviderTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}
export interface AIOwnerMonthlyBudgetSnapshot {
  monthStart: string;
  budgetMicrousd: string | null;
  reservedMicrousd: string;
  spentMicrousd: string;
  remainingMicrousd: string | null;
  providerConfigured: boolean;
  rateCardAvailable: boolean;
}
export type AIOperationCostBudgetErrorCode =
  | 'invalid_cost_reservation' | 'operation_claim_unavailable'
  | 'generation_provider_not_configured' | 'generation_provider_changed'
  | 'model_rate_card_missing' | 'monthly_budget_not_configured'
  | 'monthly_budget_exceeded' | 'budget_below_committed_usage' | 'invalid_monthly_budget' | 'cost_reservation_unavailable'
  | 'database_unavailable';

export class AIOperationCostBudgetError extends Error {
  override readonly name = 'AIOperationCostBudgetError';
  constructor(readonly code: AIOperationCostBudgetErrorCode) {
    super('AI operation cost guard rejected the request: ' + code);
  }
}

interface RateCardRow {
  provider: GenerationProviderName;
  model: string;
  input_microusd_per_million_tokens: string | number;
  output_microusd_per_million_tokens: string | number;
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
  operation_id: string;
  owner_id: string;
  month_start: string;
  provider: GenerationProviderName;
  model: string;
  reserved_microusd: string | number;
  input_microusd_per_million_tokens: string | number;
  output_microusd_per_million_tokens: string | number;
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
    throw new AIOperationCostBudgetError('database_unavailable');
  }
}
function validateClaim(claim: AIOperationClaim): void {
  if (
    !claim ||
    !UUID_PATTERN.test(claim.id) ||
    !UUID_PATTERN.test(claim.ownerId) ||
    !UUID_PATTERN.test(claim.channelId) ||
    !UUID_PATTERN.test(claim.channelSessionId) ||
    !UUID_PATTERN.test(claim.claimToken) ||
    !UUID_PATTERN.test(claim.runtimeSession.id) ||
    !UUID_PATTERN.test(claim.runtimeSession.channelId) ||
    claim.runtimeSession.id !== claim.channelSessionId ||
    claim.runtimeSession.channelId !== claim.channelId ||
    claim.runtimeSession.generation !== claim.sessionGeneration ||
    typeof claim.workerId !== 'string' ||
    !claim.workerId.trim() ||
    !Number.isSafeInteger(claim.leaseEpoch) ||
    claim.leaseEpoch < 1
  ) throw new AIOperationCostBudgetError('invalid_cost_reservation');
}
function validatePricing(input: AIOperationPricingRequest): void {
  if (
    !input ||
    !['openai', 'openai-compatible', 'gemini', 'anthropic'].includes(input.provider) ||
    typeof input.model !== 'string' ||
    !input.model.trim() ||
    input.model.length > 200 ||
    !Number.isSafeInteger(input.inputTokenCeiling) ||
    input.inputTokenCeiling < 1 ||
    input.inputTokenCeiling > 1_000_000 ||
    !Number.isSafeInteger(input.outputTokenCeiling) ||
    input.outputTokenCeiling < 1 ||
    input.outputTokenCeiling > 8_192
  ) throw new AIOperationCostBudgetError('invalid_cost_reservation');
}
export function calculateMicrousdCost(input: {
  inputTokens: number;
  outputTokens: number;
  inputRateMicrousdPerMillion: bigint;
  outputRateMicrousdPerMillion: bigint;
}): bigint {
  if (
    !Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0 ||
    !Number.isSafeInteger(input.outputTokens) || input.outputTokens < 0 ||
    input.inputRateMicrousdPerMillion < 0n || input.outputRateMicrousdPerMillion < 0n ||
    input.inputRateMicrousdPerMillion > MAX_INT64 || input.outputRateMicrousdPerMillion > MAX_INT64
  ) throw new AIOperationCostBudgetError('invalid_cost_reservation');
  const numerator =
    BigInt(input.inputTokens) * input.inputRateMicrousdPerMillion +
    BigInt(input.outputTokens) * input.outputRateMicrousdPerMillion;
  const cost = (numerator + 999_999n) / 1_000_000n;
  if (cost > MAX_INT64) throw new AIOperationCostBudgetError('invalid_cost_reservation');
  return cost;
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
function toReservation(row: ReservationRow): AIOperationCostReservation {
  return {
    id: row.id,
    operationId: row.operation_id,
    ownerId: row.owner_id,
    monthStart: row.month_start,
    provider: row.provider,
    model: row.model,
    reservedMicrousd: String(row.reserved_microusd),
  };
}

export class PostgresAIOperationCostBudgetRepository {
  constructor(private readonly pool: Pool) {}

  async getOwnerMonthlyBudget(ownerId: string): Promise<AIOwnerMonthlyBudgetSnapshot> {
    if (!UUID_PATTERN.test(ownerId)) throw new AIOperationCostBudgetError('invalid_monthly_budget');
    try {
      const result = await this.pool.query<{
        month_start: string;
        budget_microusd: string | null;
        reserved_microusd: string | null;
        spent_microusd: string | null;
        provider_configured: boolean;
        rate_card_available: boolean;
      }>(
        "WITH current_month AS (" +
          "SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date AS month_start" +
        ") " +
        "SELECT current_month.month_start::text AS month_start, budget.budget_microusd::text AS budget_microusd, " +
          "COALESCE(budget.reserved_microusd, 0)::text AS reserved_microusd, " +
          "COALESCE(budget.spent_microusd, 0)::text AS spent_microusd, " +
          "EXISTS (SELECT 1 FROM owner_generation_provider_configs config WHERE config.owner_id = $1) AS provider_configured, " +
          "EXISTS (SELECT 1 FROM owner_generation_provider_configs config " +
            "JOIN ai_model_rate_cards rate ON rate.provider = config.provider AND rate.model = config.model AND rate.active = TRUE " +
            "WHERE config.owner_id = $1) AS rate_card_available " +
        "FROM current_month LEFT JOIN ai_owner_monthly_budgets AS budget " +
          "ON budget.owner_id = $1 AND budget.month_start = current_month.month_start",
        [ownerId],
      );
      const row = result.rows[0];
      if (!row) throw new AIOperationCostBudgetError('database_unavailable');
      const reserved = toBigInt(row.reserved_microusd ?? '0');
      const spent = toBigInt(row.spent_microusd ?? '0');
      const budget = row.budget_microusd === null ? null : toBigInt(row.budget_microusd);
      return {
        monthStart: row.month_start,
        budgetMicrousd: budget?.toString() ?? null,
        reservedMicrousd: reserved.toString(),
        spentMicrousd: spent.toString(),
        remainingMicrousd: budget === null ? null : (budget > reserved + spent ? budget - reserved - spent : 0n).toString(),
        providerConfigured: row.provider_configured === true,
        rateCardAvailable: row.rate_card_available === true,
      };
    } catch (error) {
      if (error instanceof AIOperationCostBudgetError) throw error;
      throw new AIOperationCostBudgetError('database_unavailable');
    }
  }

  async setOwnerMonthlyBudget(ownerId: string, budgetMicrousd: string): Promise<AIOwnerMonthlyBudgetSnapshot> {
    if (!UUID_PATTERN.test(ownerId) || !/^[1-9][0-9]{0,14}$/.test(budgetMicrousd)) {
      throw new AIOperationCostBudgetError('invalid_monthly_budget');
    }
    const requested = BigInt(budgetMicrousd);
    if (requested < 10_000n || requested > 10_000_000_000n) {
      throw new AIOperationCostBudgetError('invalid_monthly_budget');
    }
    try {
      await transaction(this.pool, async (client) => {
        const owner = await client.query<{ id: string }>(
          "SELECT id FROM app_users WHERE id = $1 AND status = 'active' FOR UPDATE",
          [ownerId],
        );
        if (!owner.rows[0]) throw new AIOperationCostBudgetError('invalid_monthly_budget');
        const month = await client.query<{ month_start: string }>(
          "SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text AS month_start",
        );
        const monthStart = month.rows[0]?.month_start;
        if (!monthStart) throw new AIOperationCostBudgetError('database_unavailable');
        await client.query(
          'INSERT INTO ai_owner_monthly_budgets (owner_id, month_start, budget_microusd) ' +
            'VALUES ($1, $2::date, $3::bigint) ON CONFLICT (owner_id, month_start) DO NOTHING',
          [ownerId, monthStart, budgetMicrousd],
        );
        const selected = await client.query<BudgetRow>(
          'SELECT owner_id, month_start::text AS month_start, budget_microusd, reserved_microusd, spent_microusd ' +
            'FROM ai_owner_monthly_budgets WHERE owner_id = $1 AND month_start = $2::date FOR UPDATE',
          [ownerId, monthStart],
        );
        const current = selected.rows[0];
        if (!current) throw new AIOperationCostBudgetError('database_unavailable');
        const committed = toBigInt(current.reserved_microusd) + toBigInt(current.spent_microusd);
        if (requested < committed) throw new AIOperationCostBudgetError('budget_below_committed_usage');
        await client.query(
          'UPDATE ai_owner_monthly_budgets SET budget_microusd = $3::bigint, updated_at = clock_timestamp() ' +
            'WHERE owner_id = $1 AND month_start = $2::date',
          [ownerId, monthStart, budgetMicrousd],
        );
      });
      return this.getOwnerMonthlyBudget(ownerId);
    } catch (error) {
      if (error instanceof AIOperationCostBudgetError) throw error;
      throw new AIOperationCostBudgetError('database_unavailable');
    }
  }

  async canExecuteForSession(session: {
    id: string;
    channelId: string;
    generation: number;
    leaseOwner: string;
  }): Promise<boolean> {
    try {
      const result = await this.pool.query<{ ready: boolean }>(
        "SELECT EXISTS (" +
          "SELECT 1 FROM channel_sessions AS session " +
          "JOIN twitch_accounts AS account ON account.id = session.twitch_account_id " +
          "JOIN app_users AS owner ON owner.id = account.owner_id " +
          "JOIN owner_generation_provider_configs AS config ON config.owner_id = owner.id " +
          "JOIN ai_model_rate_cards AS rate ON rate.provider = config.provider AND rate.model = config.model AND rate.active = TRUE " +
          "JOIN ai_owner_monthly_budgets AS budget ON budget.owner_id = owner.id " +
          "AND budget.month_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date " +
          "WHERE session.id = $1 AND session.channel_id = $2 AND session.generation = $3 AND session.lease_owner = $4 " +
          "AND session.desired_state = 'running' AND session.runtime_status = 'running' " +
          "AND session.chat_status = 'connected' AND session.lease_until > clock_timestamp() " +
          "AND account.auth_status = 'active' AND account.revoked_at IS NULL AND owner.status = 'active' " +
          "AND budget.budget_microusd > budget.reserved_microusd + budget.spent_microusd " +
          "AND EXISTS (SELECT 1 FROM ai_operations AS operation WHERE operation.owner_id = owner.id " +
          "AND operation.channel_id = session.channel_id AND operation.channel_session_id = session.id " +
          "AND operation.session_generation = session.generation AND operation.status = 'queued')" +
        ") AS ready",
        [session.id, session.channelId, session.generation, session.leaseOwner],
      );
      return result.rows[0]?.ready === true;
    } catch {
      return false;
    }
  }

  async reserveForClaim(
    claim: AIOperationClaim,
    pricing: AIOperationPricingRequest,
  ): Promise<AIOperationCostReservation> {
    validateClaim(claim);
    validatePricing(pricing);
    try {
      return await transaction(this.pool, async (client) => {
        const scope = await client.query<{ id: string }>(
          'SELECT operation.id ' +
            'FROM ai_operations AS operation ' +
            'JOIN channel_sessions AS session ON session.id = operation.channel_session_id ' +
            'JOIN twitch_accounts AS account ON account.id = session.twitch_account_id ' +
            'JOIN app_users AS owner ON owner.id = account.owner_id ' +
            'WHERE operation.id = $1 AND operation.owner_id = $2 AND operation.channel_id = $3 ' +
            'AND operation.channel_session_id = $4 AND operation.session_generation = $5 ' +
            'AND operation.status = \'running\' AND operation.attempt_count = 0 ' +
            'AND operation.provider_call_started_at IS NULL ' +
            'AND operation.claim_token = $6 AND operation.lease_owner = $7 AND operation.lease_epoch = $8 ' +
            'AND operation.lease_until > clock_timestamp() ' +
            'AND session.lease_owner = $9 AND session.generation = $5 AND session.desired_state = \'running\' ' +
            'AND session.runtime_status = \'running\' AND session.chat_status = \'connected\' ' +
            'AND session.lease_until > clock_timestamp() ' +
            'AND account.owner_id = operation.owner_id AND account.auth_status = \'active\' ' +
            'AND account.revoked_at IS NULL AND owner.status = \'active\' ' +
            'FOR UPDATE OF operation, session, account, owner',
          [
            claim.id, claim.ownerId, claim.channelId, claim.channelSessionId,
            claim.sessionGeneration, claim.claimToken, claim.workerId,
            claim.leaseEpoch, claim.runtimeSession.leaseOwner,
          ],
        );
        if (!scope.rows[0]) throw new AIOperationCostBudgetError('operation_claim_unavailable');

        const configured = await client.query<{ provider: string; model: string }>(
          'SELECT provider, model FROM owner_generation_provider_configs WHERE owner_id = $1',
          [claim.ownerId],
        );
        const providerConfig = configured.rows[0];
        if (!providerConfig) throw new AIOperationCostBudgetError('generation_provider_not_configured');
        if (providerConfig.provider !== pricing.provider || providerConfig.model !== pricing.model) {
          throw new AIOperationCostBudgetError('generation_provider_changed');
        }

        const rateResult = await client.query<RateCardRow>(
          'SELECT provider, model, input_microusd_per_million_tokens, output_microusd_per_million_tokens ' +
            'FROM ai_model_rate_cards WHERE provider = $1 AND model = $2 AND active = TRUE FOR SHARE',
          [pricing.provider, pricing.model],
        );
        const rate = rateResult.rows[0];
        if (!rate) throw new AIOperationCostBudgetError('model_rate_card_missing');
        const inputRate = toBigInt(rate.input_microusd_per_million_tokens);
        const outputRate = toBigInt(rate.output_microusd_per_million_tokens);

        const monthResult = await client.query<{ month_start: string }>(
          "SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text AS month_start",
        );
        const monthStart = monthResult.rows[0]?.month_start;
        if (!monthStart) throw new AIOperationCostBudgetError('database_unavailable');

        const budgetResult = await client.query<BudgetRow>(
          'SELECT owner_id, month_start::text AS month_start, budget_microusd, reserved_microusd, spent_microusd ' +
            'FROM ai_owner_monthly_budgets WHERE owner_id = $1 AND month_start = $2::date FOR UPDATE',
          [claim.ownerId, monthStart],
        );
        const budget = budgetResult.rows[0];
        if (!budget) throw new AIOperationCostBudgetError('monthly_budget_not_configured');

        const existing = await client.query<ReservationRow>(
          'SELECT id, operation_id, owner_id, month_start::text AS month_start, provider, model, ' +
            'reserved_microusd, input_microusd_per_million_tokens, output_microusd_per_million_tokens, status ' +
            'FROM ai_operation_cost_reservations WHERE operation_id = $1 AND claim_epoch = $2 FOR UPDATE',
          [claim.id, claim.leaseEpoch],
        );
        const old = existing.rows[0];
        if (old) {
          if (old.status === 'reserved' && old.provider === pricing.provider && old.model === pricing.model) {
            return toReservation(old);
          }
          throw new AIOperationCostBudgetError('cost_reservation_unavailable');
        }

        const amount = calculateMicrousdCost({
          inputTokens: pricing.inputTokenCeiling,
          outputTokens: pricing.outputTokenCeiling,
          inputRateMicrousdPerMillion: inputRate,
          outputRateMicrousdPerMillion: outputRate,
        });
        if (amount < 1n) throw new AIOperationCostBudgetError('model_rate_card_missing');

        const limit = toBigInt(budget.budget_microusd);
        const reserved = toBigInt(budget.reserved_microusd);
        const spent = toBigInt(budget.spent_microusd);
        if (spent + reserved + amount > limit) {
          throw new AIOperationCostBudgetError('monthly_budget_exceeded');
        }

        await client.query(
          'UPDATE ai_owner_monthly_budgets SET reserved_microusd = reserved_microusd + $3::bigint, updated_at = clock_timestamp() ' +
            'WHERE owner_id = $1 AND month_start = $2::date',
          [claim.ownerId, monthStart, amount.toString()],
        );
        const inserted = await client.query<ReservationRow>(
          'INSERT INTO ai_operation_cost_reservations ' +
            '(operation_id, owner_id, channel_id, claim_epoch, month_start, provider, model, ' +
            'input_token_ceiling, output_token_ceiling, input_microusd_per_million_tokens, ' +
            'output_microusd_per_million_tokens, reserved_microusd, status) ' +
            "VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12, 'reserved') RETURNING " +
            'id, operation_id, owner_id, month_start::text AS month_start, provider, model, reserved_microusd, ' +
            'input_microusd_per_million_tokens, output_microusd_per_million_tokens, status',
          [
            claim.id, claim.ownerId, claim.channelId, claim.leaseEpoch, monthStart,
            pricing.provider, pricing.model, pricing.inputTokenCeiling, pricing.outputTokenCeiling,
            inputRate.toString(), outputRate.toString(), amount.toString(),
          ],
        );
        const row = inserted.rows[0];
        if (!row) throw new AIOperationCostBudgetError('database_unavailable');
        return toReservation(row);
      });
    } catch (error) {
      if (error instanceof AIOperationCostBudgetError) throw error;
      throw new AIOperationCostBudgetError('database_unavailable');
    }
  }

  async releaseBeforeProviderCall(reservation: AIOperationCostReservation): Promise<boolean> {
    return this.finishReservation(reservation, 'released', null);
  }
  async settleAfterProviderCall(
    reservation: AIOperationCostReservation,
    usage: ProviderTokenUsage | null,
  ): Promise<boolean> {
    const completeUsage = usage !== null &&
      usage.inputTokens !== null && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
      usage.outputTokens !== null && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0;
    return this.finishReservation(reservation, 'settled', completeUsage ? usage : null);
  }
  async markIndeterminate(reservation: AIOperationCostReservation): Promise<boolean> {
    return this.finishReservation(reservation, 'indeterminate', null);
  }

  private async finishReservation(
    reservation: AIOperationCostReservation,
    status: 'released' | 'settled' | 'indeterminate',
    usage: ProviderTokenUsage | null,
  ): Promise<boolean> {
    try {
      return await transaction(this.pool, async (client) => {
        const selected = await client.query<ReservationRow>(
          'SELECT id, operation_id, owner_id, month_start::text AS month_start, provider, model, ' +
            'reserved_microusd, input_microusd_per_million_tokens, output_microusd_per_million_tokens, status ' +
            'FROM ai_operation_cost_reservations WHERE id = $1 AND operation_id = $2 ' +
            'AND owner_id = $3 AND status = \'reserved\' FOR UPDATE',
          [reservation.id, reservation.operationId, reservation.ownerId],
        );
        const row = selected.rows[0];
        if (!row) return false;

        const amount = toBigInt(row.reserved_microusd);
        let actual: bigint | null = null;
        let inputTokens: number | null = null;
        let outputTokens: number | null = null;
        if (status === 'settled' && usage &&
            usage.inputTokens !== null && usage.outputTokens !== null) {
          inputTokens = usage.inputTokens;
          outputTokens = usage.outputTokens;
          actual = calculateMicrousdCost({
            inputTokens,
            outputTokens,
            inputRateMicrousdPerMillion: toBigInt(row.input_microusd_per_million_tokens),
            outputRateMicrousdPerMillion: toBigInt(row.output_microusd_per_million_tokens),
          });
        } else if (status === 'indeterminate' || status === 'settled') {
          actual = amount;
        }

        await client.query(
          'UPDATE ai_owner_monthly_budgets SET reserved_microusd = GREATEST(0, reserved_microusd - $3::bigint), ' +
            'spent_microusd = spent_microusd + $4::bigint, updated_at = clock_timestamp() ' +
            'WHERE owner_id = $1 AND month_start = $2::date',
          [row.owner_id, row.month_start, amount.toString(), (actual ?? 0n).toString()],
        );
        await client.query(
          'UPDATE ai_operation_cost_reservations SET status = $2, actual_microusd = $3::bigint, ' +
            'input_tokens = $4, output_tokens = $5, updated_at = clock_timestamp() WHERE id = $1',
          [row.id, status, actual?.toString() ?? null, inputTokens, outputTokens],
        );
        return true;
      });
    } catch {
      throw new AIOperationCostBudgetError('database_unavailable');
    }
  }
}
