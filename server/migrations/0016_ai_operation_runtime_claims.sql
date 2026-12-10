-- Stage 13.2b: separate operation claims from paid-provider attempts.
-- Claiming a job is not a billable handoff. attempt_count changes only at the
-- explicit provider_call_started transaction immediately before external I/O.

ALTER TABLE ai_operations
  DROP CONSTRAINT ai_operations_lease_check;

ALTER TABLE ai_operations
  ADD CONSTRAINT ai_operations_lease_check CHECK (
    (status IN ('running', 'cancel_requested')
      AND claim_token IS NOT NULL
      AND lease_owner IS NOT NULL
      AND length(btrim(lease_owner)) BETWEEN 1 AND 160
      AND lease_until IS NOT NULL
      AND attempt_count BETWEEN 0 AND 1
      AND lease_epoch >= 1)
    OR
    (status NOT IN ('running', 'cancel_requested')
      AND claim_token IS NULL
      AND lease_owner IS NULL
      AND lease_until IS NULL)
  );

ALTER TABLE ai_operations
  ADD CONSTRAINT ai_operations_attempt_marker_check CHECK (
    (attempt_count = 0 AND provider_call_started_at IS NULL)
    OR
    (attempt_count = 1 AND provider_call_started_at IS NOT NULL)
  );

ALTER TABLE ai_operations
  ADD CONSTRAINT ai_operations_terminal_attempt_check CHECK (
    (status = 'succeeded' AND attempt_count = 1 AND provider_call_started_at IS NOT NULL AND result_payload IS NOT NULL)
    OR
    (status = 'indeterminate' AND attempt_count = 1 AND provider_call_started_at IS NOT NULL)
    OR
    (status IN ('failed', 'cancelled') AND attempt_count = 0 AND provider_call_started_at IS NULL)
    OR
    (status IN ('queued', 'running', 'cancel_requested'))
  );

ALTER TABLE ai_operation_events
  DROP CONSTRAINT ai_operation_events_event_type_check;

ALTER TABLE ai_operation_events
  ADD CONSTRAINT ai_operation_events_event_type_check CHECK (
    event_type IN (
      'created', 'claimed', 'provider_call_started', 'cancellation_requested',
      'requeued', 'succeeded', 'failed', 'cancelled', 'indeterminate'
    )
  );

CREATE INDEX ai_operations_session_queue_idx
  ON ai_operations(channel_id, channel_session_id, session_generation, created_at, id)
  WHERE status IN ('queued', 'running', 'cancel_requested');
