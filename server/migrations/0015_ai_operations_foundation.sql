-- Stage 13.1: owner-scoped durable interactive AI operations.
-- Storage only: this migration does not enqueue provider calls or enable AI.

CREATE UNIQUE INDEX channel_sessions_id_channel_uq
  ON channel_sessions(id, channel_id);

CREATE TABLE ai_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  channel_session_id UUID NOT NULL,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  operation_type TEXT NOT NULL CHECK (operation_type IN ('forge.generate', 'forge.refine')),
  idempotency_key TEXT NOT NULL
    CHECK (length(idempotency_key) BETWEEN 16 AND 128 AND idempotency_key ~ '^[A-Za-z0-9._:-]+$'),
  request_hash CHAR(64) NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'indeterminate')),
  request_payload JSONB NOT NULL
    CHECK (jsonb_typeof(request_payload) = 'object' AND octet_length(request_payload::text) <= 32768),
  result_payload JSONB
    CHECK (result_payload IS NULL OR (jsonb_typeof(result_payload) = 'object' AND octet_length(result_payload::text) <= 65536)),
  provider_name TEXT
    CHECK (provider_name IS NULL OR provider_name IN ('openai', 'openai-compatible', 'gemini', 'anthropic')),
  model_name TEXT CHECK (model_name IS NULL OR length(model_name) BETWEEN 1 AND 200),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  safe_error_code TEXT CHECK (safe_error_code IS NULL OR safe_error_code ~ '^[a-z0-9_]{1,80}$'),
  claim_token UUID,
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 1),
  provider_call_started_at TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  indeterminate_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_operations_session_scope_fk
    FOREIGN KEY (channel_session_id, channel_id)
    REFERENCES channel_sessions(id, channel_id) ON DELETE CASCADE,
  CONSTRAINT ai_operations_owner_scope_uq UNIQUE (id, owner_id, channel_id),
  CONSTRAINT ai_operations_idempotency_uq UNIQUE (owner_id, operation_type, idempotency_key),
  CONSTRAINT ai_operations_lease_check CHECK (
    (status IN ('running', 'cancel_requested')
      AND claim_token IS NOT NULL AND lease_owner IS NOT NULL
      AND length(btrim(lease_owner)) BETWEEN 1 AND 160
      AND lease_until IS NOT NULL AND attempt_count = 1 AND lease_epoch >= 1)
    OR
    (status NOT IN ('running', 'cancel_requested')
      AND claim_token IS NULL AND lease_owner IS NULL AND lease_until IS NULL)
  ),
  CONSTRAINT ai_operations_finished_check CHECK (
    (status IN ('succeeded', 'failed', 'cancelled', 'indeterminate') AND finished_at IS NOT NULL)
    OR (status IN ('queued', 'running', 'cancel_requested') AND finished_at IS NULL)
  ),
  CONSTRAINT ai_operations_indeterminate_check CHECK (
    (status = 'indeterminate' AND indeterminate_at IS NOT NULL)
    OR (status <> 'indeterminate' AND indeterminate_at IS NULL)
  ),
  CONSTRAINT ai_operations_provider_started_check CHECK (
    provider_call_started_at IS NULL OR started_at IS NOT NULL
  )
);

CREATE INDEX ai_operations_pending_idx
  ON ai_operations(status, created_at, id) WHERE status = 'queued';
CREATE INDEX ai_operations_owner_history_idx
  ON ai_operations(owner_id, channel_id, created_at DESC, id DESC);
CREATE INDEX ai_operations_lease_expiry_idx
  ON ai_operations(lease_until) WHERE status IN ('running', 'cancel_requested');

CREATE TABLE ai_operation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL,
  owner_id UUID NOT NULL,
  channel_id UUID NOT NULL,
  sequence_number BIGINT NOT NULL CHECK (sequence_number >= 1),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'created', 'claimed', 'provider_call_started', 'cancellation_requested',
    'succeeded', 'failed', 'cancelled', 'indeterminate'
  )),
  from_status TEXT CHECK (from_status IS NULL OR from_status IN (
    'queued', 'running', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'indeterminate'
  )),
  to_status TEXT NOT NULL CHECK (to_status IN (
    'queued', 'running', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'indeterminate'
  )),
  safe_error_code TEXT CHECK (safe_error_code IS NULL OR safe_error_code ~ '^[a-z0-9_]{1,80}$'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND octet_length(metadata::text) <= 16384),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_operation_events_operation_scope_fk
    FOREIGN KEY (operation_id, owner_id, channel_id)
    REFERENCES ai_operations(id, owner_id, channel_id) ON DELETE CASCADE,
  CONSTRAINT ai_operation_events_sequence_uq UNIQUE (operation_id, sequence_number)
);

CREATE INDEX ai_operation_events_owner_history_idx
  ON ai_operation_events(owner_id, channel_id, operation_id, sequence_number);
