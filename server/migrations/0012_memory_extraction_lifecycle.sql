-- Stage 12.4: explicit, idempotent memory extraction lifecycle.
-- Provider calls are at-most-one attempt; ambiguous outcomes become indeterminate.

ALTER TABLE memory_extraction_runs
  ADD COLUMN request_hash TEXT NOT NULL DEFAULT repeat('0', 64),
  ADD COLUMN claim_token UUID,
  ADD COLUMN lease_owner TEXT,
  ADD COLUMN lease_until TIMESTAMPTZ,
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN provider_call_started_at TIMESTAMPTZ,
  ADD COLUMN indeterminate_at TIMESTAMPTZ,
  ADD COLUMN result_hash TEXT;

ALTER TABLE memory_extraction_runs
  DROP CONSTRAINT memory_extraction_runs_status_check;

ALTER TABLE memory_extraction_runs
  ADD CONSTRAINT memory_extraction_runs_status_check
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'indeterminate')),
  ADD CONSTRAINT memory_extraction_runs_request_hash_check
    CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT memory_extraction_runs_result_hash_check
    CHECK (result_hash IS NULL OR result_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT memory_extraction_runs_attempt_count_check
    CHECK (attempt_count BETWEEN 0 AND 1),
  ADD CONSTRAINT memory_extraction_runs_lease_check
    CHECK (
      (status = 'running' AND claim_token IS NOT NULL AND lease_owner IS NOT NULL
       AND lease_until IS NOT NULL AND attempt_count = 1)
      OR
      (status <> 'running' AND claim_token IS NULL AND lease_owner IS NULL AND lease_until IS NULL)
    ),
  ADD CONSTRAINT memory_extraction_runs_indeterminate_check
    CHECK ((status = 'indeterminate' AND indeterminate_at IS NOT NULL)
      OR (status <> 'indeterminate' AND indeterminate_at IS NULL)),
  ADD CONSTRAINT memory_extraction_runs_provider_started_check
    CHECK (provider_call_started_at IS NULL OR started_at IS NOT NULL);

CREATE UNIQUE INDEX memory_extraction_runs_one_active_uq
  ON memory_extraction_runs(owner_id, channel_id)
  WHERE status = 'running';

CREATE INDEX memory_extraction_runs_expired_lease_idx
  ON memory_extraction_runs(lease_until)
  WHERE status = 'running';
