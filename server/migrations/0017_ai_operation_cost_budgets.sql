-- Stage 13.3b: explicit model rate cards and owner-scoped monthly cost budgets.
-- Prices are operator-managed. No provider request is allowed without both an
-- active exact provider/model rate card and a current owner/month budget row.
-- Monetary values are integer micro-USD to avoid floating-point accounting.

CREATE TABLE ai_model_rate_cards (
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'openai-compatible', 'gemini', 'anthropic')),
  model TEXT NOT NULL CHECK (length(btrim(model)) BETWEEN 1 AND 200),
  input_microusd_per_million_tokens BIGINT NOT NULL CHECK (input_microusd_per_million_tokens > 0),
  output_microusd_per_million_tokens BIGINT NOT NULL CHECK (output_microusd_per_million_tokens > 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, model)
);

CREATE TABLE ai_owner_monthly_budgets (
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  month_start DATE NOT NULL,
  budget_microusd BIGINT NOT NULL CHECK (budget_microusd > 0),
  reserved_microusd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
  spent_microusd BIGINT NOT NULL DEFAULT 0 CHECK (spent_microusd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, month_start)
);

CREATE TABLE ai_operation_cost_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL,
  owner_id UUID NOT NULL,
  channel_id UUID NOT NULL,
  claim_epoch BIGINT NOT NULL CHECK (claim_epoch >= 1),
  month_start DATE NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_token_ceiling INTEGER NOT NULL CHECK (input_token_ceiling BETWEEN 1 AND 1000000),
  output_token_ceiling INTEGER NOT NULL CHECK (output_token_ceiling BETWEEN 1 AND 8192),
  input_microusd_per_million_tokens BIGINT NOT NULL CHECK (input_microusd_per_million_tokens > 0),
  output_microusd_per_million_tokens BIGINT NOT NULL CHECK (output_microusd_per_million_tokens > 0),
  reserved_microusd BIGINT NOT NULL CHECK (reserved_microusd > 0),
  actual_microusd BIGINT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'released', 'settled', 'indeterminate')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_operation_cost_reservations_operation_scope_fk
    FOREIGN KEY (operation_id, owner_id, channel_id)
    REFERENCES ai_operations(id, owner_id, channel_id) ON DELETE CASCADE,
  CONSTRAINT ai_operation_cost_reservations_budget_scope_fk
    FOREIGN KEY (owner_id, month_start)
    REFERENCES ai_owner_monthly_budgets(owner_id, month_start) ON DELETE CASCADE,
  CONSTRAINT ai_operation_cost_reservations_actual_check CHECK (
    (status IN ('reserved', 'released') AND actual_microusd IS NULL AND input_tokens IS NULL AND output_tokens IS NULL)
    OR
    (status IN ('settled', 'indeterminate') AND actual_microusd IS NOT NULL AND actual_microusd >= 0
      AND ((input_tokens IS NULL AND output_tokens IS NULL)
        OR (input_tokens >= 0 AND output_tokens >= 0)))
  ),
  CONSTRAINT ai_operation_cost_reservations_claim_uq UNIQUE (operation_id, claim_epoch)
);

CREATE UNIQUE INDEX ai_operation_cost_reservations_one_active_uq
  ON ai_operation_cost_reservations(operation_id)
  WHERE status = 'reserved';

CREATE INDEX ai_operation_cost_reservations_owner_month_idx
  ON ai_operation_cost_reservations(owner_id, month_start, status);
