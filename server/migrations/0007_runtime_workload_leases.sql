CREATE TABLE runtime_workload_lease_counters (
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  workload_type TEXT NOT NULL CHECK (workload_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  last_fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (last_fencing_token >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel_id, workload_type)
);

CREATE TABLE runtime_workload_lease_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE RESTRICT,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  workload_type TEXT NOT NULL CHECK (workload_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  owner_id TEXT NOT NULL CHECK (length(btrim(owner_id)) BETWEEN 1 AND 200),
  parent_lease_owner TEXT NOT NULL CHECK (length(btrim(parent_lease_owner)) BETWEEN 1 AND 200),
  fencing_token BIGINT NOT NULL CHECK (fencing_token > 0),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'draining', 'released', 'expired', 'revoked')),
  lease_until TIMESTAMPTZ NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  drain_started_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  expired_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (status <> 'active' OR drain_started_at IS NULL),
  CHECK (status <> 'draining' OR drain_started_at IS NOT NULL),
  CHECK ((status = 'released' AND released_at IS NOT NULL) OR (status <> 'released' AND released_at IS NULL)),
  CHECK ((status = 'expired' AND expired_at IS NOT NULL) OR (status <> 'expired' AND expired_at IS NULL)),
  CHECK ((status = 'revoked' AND revoked_at IS NOT NULL) OR (status <> 'revoked' AND revoked_at IS NULL))
);

CREATE UNIQUE INDEX runtime_workload_lease_token_uq
  ON runtime_workload_lease_grants(channel_id, workload_type, fencing_token);

CREATE UNIQUE INDEX runtime_workload_lease_one_owner_uq
  ON runtime_workload_lease_grants(channel_id, workload_type)
  WHERE status IN ('active', 'draining');

CREATE INDEX runtime_workload_lease_session_fence_idx
  ON runtime_workload_lease_grants(session_id, workload_type, fencing_token DESC);

CREATE INDEX runtime_workload_lease_expiry_idx
  ON runtime_workload_lease_grants(lease_until)
  WHERE status IN ('active', 'draining');
