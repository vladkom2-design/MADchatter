CREATE TABLE channel_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_event_id UUID NOT NULL UNIQUE REFERENCES outbox_events(id) ON DELETE CASCADE,
  channel_session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  status TEXT NOT NULL DEFAULT 'evaluating'
    CHECK (status IN ('evaluating', 'suppressed', 'intent_created', 'indeterminate')),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  action TEXT,
  confidence NUMERIC(4, 3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  reason_code TEXT,
  decision_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (status = 'evaluating' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
    OR
    (status <> 'evaluating' AND lease_owner IS NULL AND lease_until IS NULL)
  )
);

CREATE INDEX channel_decisions_session_created_idx
  ON channel_decisions (channel_session_id, created_at DESC);

CREATE TABLE response_send_intents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id UUID NOT NULL UNIQUE REFERENCES channel_decisions(id) ON DELETE CASCADE,
  outbox_event_id UUID NOT NULL UNIQUE REFERENCES outbox_events(id) ON DELETE CASCADE,
  channel_session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  content_hash CHAR(64) NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  directly_addressed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 1),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  twitch_message_id TEXT,
  last_error_code TEXT,
  dispatch_started_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (status = 'dispatching' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
    OR
    (status <> 'dispatching' AND lease_owner IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status = 'sent' AND sent_at IS NOT NULL AND twitch_message_id IS NOT NULL)
    OR
    (status <> 'sent' AND sent_at IS NULL AND twitch_message_id IS NULL)
  )
);

CREATE UNIQUE INDEX response_send_intents_session_content_uq
  ON response_send_intents (channel_session_id, session_generation, content_hash)
  WHERE status <> 'cancelled';

CREATE INDEX response_send_intents_pending_idx
  ON response_send_intents (channel_session_id, session_generation, created_at, id)
  WHERE status = 'pending';

CREATE INDEX response_send_intents_dispatch_lease_idx
  ON response_send_intents (lease_until)
  WHERE status = 'dispatching';
