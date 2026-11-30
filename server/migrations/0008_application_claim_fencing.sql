-- Stage 9.3d: fence every outbox consumer delivery attempt independently
-- of process-level worker_id. Legacy in-flight rows cannot prove which attempt
-- owns them, so they are returned to pending for safe redelivery.
ALTER TABLE outbox_consumer_deliveries
  ADD COLUMN claim_token UUID,
  ADD COLUMN lease_epoch BIGINT NOT NULL DEFAULT 0;

-- Preserve monotonicity across the pre-fencing deployment: attempt_count is
-- the durable count of all earlier claims for this delivery.
UPDATE outbox_consumer_deliveries
   SET lease_epoch = attempt_count::bigint;

UPDATE outbox_consumer_deliveries
   SET status = 'pending',
       available_at = clock_timestamp(),
       lease_owner = NULL,
       lease_until = NULL,
       claim_token = NULL,
       updated_at = clock_timestamp()
 WHERE status = 'processing';

ALTER TABLE outbox_consumer_deliveries
  ADD CONSTRAINT outbox_consumer_deliveries_claim_fence_check
  CHECK (
    (status = 'processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL
      AND claim_token IS NOT NULL AND lease_epoch >= 1)
    OR
    (status <> 'processing' AND lease_owner IS NULL AND lease_until IS NULL AND claim_token IS NULL)
  );

ALTER TABLE outbox_consumer_deliveries
  ADD CONSTRAINT outbox_consumer_deliveries_lease_epoch_check
  CHECK (lease_epoch >= 0);


-- A previous-version application process may still be inside a provider call.
-- Its evaluation can no longer be associated with the new delivery attempt,
-- so preserve the no-replay rule and block stale completion.
UPDATE channel_decisions
   SET status = 'indeterminate',
       reason_code = 'evaluation_interrupted',
       lease_owner = NULL,
       lease_until = NULL,
       updated_at = clock_timestamp()
 WHERE status = 'evaluating';
