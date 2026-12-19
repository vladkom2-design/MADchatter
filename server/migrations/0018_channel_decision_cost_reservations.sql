-- Stage 14.2a: owner/month cost reservations for autonomous Twitch channel decisions.
-- Uses the exact Stage 13.3b rate cards and shared owner monthly budget counters.
-- A channel decision has at most one reservation; uncertain provider outcomes spend
-- the full reservation so a restart cannot silently refund a potentially billed call.

CREATE TABLE channel_decision_cost_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id UUID NOT NULL UNIQUE REFERENCES channel_decisions(id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  channel_session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  lease_owner TEXT NOT NULL CHECK (length(btrim(lease_owner)) BETWEEN 1 AND 160),
  directly_addressed BOOLEAN NOT NULL DEFAULT FALSE,
  vision_required BOOLEAN NOT NULL DEFAULT FALSE,
  vision_required BOOLEAN NOT NULL DEFAULT FALSE,
  month_start DATE NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'openai-compatible', 'gemini', 'anthropic')),
  model TEXT NOT NULL CHECK (length(btrim(model)) BETWEEN 1 AND 200),
  input_token_ceiling INTEGER NOT NULL CHECK (input_token_ceiling BETWEEN 1 AND 1000000),
  output_token_ceiling INTEGER NOT NULL CHECK (output_token_ceiling BETWEEN 1 AND 8192),
  input_microusd_per_million_tokens BIGINT NOT NULL CHECK (input_microusd_per_million_tokens > 0),
  output_microusd_per_million_tokens BIGINT NOT NULL CHECK (output_microusd_per_million_tokens > 0),
  reserved_microusd BIGINT NOT NULL CHECK (reserved_microusd > 0),
  provider_call_started_at TIMESTAMPTZ,
  actual_microusd BIGINT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'released', 'settled', 'indeterminate')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT channel_decision_cost_budget_scope_fk
    FOREIGN KEY (owner_id, month_start)
    REFERENCES ai_owner_monthly_budgets(owner_id, month_start) ON DELETE CASCADE,
  CONSTRAINT channel_decision_cost_reservation_usage_check CHECK (
    (status IN ('reserved', 'released') AND actual_microusd IS NULL AND input_tokens IS NULL AND output_tokens IS NULL)
    OR
    (status IN ('settled', 'indeterminate') AND actual_microusd IS NOT NULL AND actual_microusd >= 0
      AND ((input_tokens IS NULL AND output_tokens IS NULL)
        OR (input_tokens >= 0 AND output_tokens >= 0)))
  )
);

CREATE INDEX channel_decision_cost_reservations_owner_month_idx
  ON channel_decision_cost_reservations(owner_id, month_start, status);

CREATE INDEX channel_decision_cost_reservations_session_idx
  ON channel_decision_cost_reservations(channel_session_id, session_generation, created_at DESC);