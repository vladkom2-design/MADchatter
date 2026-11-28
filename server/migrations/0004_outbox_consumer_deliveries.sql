CREATE TABLE outbox_consumer_deliveries (
  consumer_name TEXT NOT NULL,
  outbox_event_id UUID NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'delivered', 'dead_letter')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_name, outbox_event_id),
  CHECK (
    (status = 'processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
    OR
    (status <> 'processing' AND lease_owner IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status = 'delivered' AND delivered_at IS NOT NULL)
    OR
    (status <> 'delivered' AND delivered_at IS NULL)
  ),
  CHECK (
    (status = 'dead_letter' AND dead_lettered_at IS NOT NULL)
    OR
    (status <> 'dead_letter' AND dead_lettered_at IS NULL)
  )
);

CREATE INDEX outbox_consumer_deliveries_pending_idx
  ON outbox_consumer_deliveries (consumer_name, available_at, outbox_event_id)
  WHERE status = 'pending';

CREATE INDEX outbox_consumer_deliveries_expired_lease_idx
  ON outbox_consumer_deliveries (consumer_name, lease_until)
  WHERE status = 'processing';
