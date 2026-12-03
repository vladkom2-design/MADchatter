-- Stage 12.5: resumable owner/channel-scoped IndexedDB import/export journal.
-- Chunks survive restarts. Rollback uses before/after hashes and never
-- overwrites a destination row that changed after the import.

ALTER TABLE memory_import_batches
  ADD COLUMN import_id UUID,
  ADD COLUMN expected_chunk_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN uploaded_chunk_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN applied_chunk_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN verified_at TIMESTAMPTZ,
  ADD COLUMN rolled_back_at TIMESTAMPTZ;

UPDATE memory_import_batches SET import_id = id WHERE import_id IS NULL;
ALTER TABLE memory_import_batches ALTER COLUMN import_id SET NOT NULL;

ALTER TABLE memory_import_batches
  DROP CONSTRAINT memory_import_batches_domain_check,
  ADD CONSTRAINT memory_import_batches_domain_check
    CHECK (domain IN ('memories', 'profiles', 'jokes', 'personality', 'episodes', 'channel_notes', 'links')),
  ADD CONSTRAINT memory_import_batches_counts_check
    CHECK (
      source_count >= 0 AND accepted_count >= 0 AND skipped_count >= 0 AND conflict_count >= 0
      AND expected_chunk_count BETWEEN 0 AND 10000
      AND uploaded_chunk_count BETWEEN 0 AND expected_chunk_count
      AND applied_chunk_count BETWEEN 0 AND uploaded_chunk_count
    ),
  ADD CONSTRAINT memory_import_batches_identity_scope_uq UNIQUE (id, owner_id, channel_id),
  ADD CONSTRAINT memory_import_batches_import_domain_uq UNIQUE (owner_id, channel_id, import_id, domain);

ALTER TABLE durable_memory_links
  ADD COLUMN imported_from_id TEXT,
  ADD COLUMN import_batch_id UUID REFERENCES memory_import_batches(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX durable_memory_links_imported_uq
  ON durable_memory_links(owner_id, channel_id, imported_from_id);

ALTER TABLE durable_personality_states
  ADD COLUMN import_batch_id UUID REFERENCES memory_import_batches(id) ON DELETE SET NULL;

CREATE TABLE durable_channel_memory_notes (
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  long_term_memory TEXT NOT NULL DEFAULT '' CHECK (length(long_term_memory) <= 20000),
  pinned_memories JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(pinned_memories) = 'array'),
  golden_memory_id TEXT,
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  imported_from_id TEXT,
  import_batch_id UUID REFERENCES memory_import_batches(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, channel_id),
  UNIQUE (owner_id, channel_id, imported_from_id)
);

CREATE TABLE memory_import_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 9999),
  payload_checksum TEXT NOT NULL CHECK (payload_checksum ~ '^[a-f0-9]{64}$'),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'array'),
  record_count INTEGER NOT NULL CHECK (record_count BETWEEN 1 AND 100),
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'applying', 'applied', 'failed')),
  accepted_count INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (batch_id, owner_id, channel_id)
    REFERENCES memory_import_batches(id, owner_id, channel_id) ON DELETE CASCADE,
  UNIQUE (batch_id, chunk_index),
  UNIQUE (id, owner_id, channel_id),
  CHECK (accepted_count + skipped_count + conflict_count <= record_count),
  CHECK ((status = 'applied' AND applied_at IS NOT NULL) OR (status <> 'applied' AND applied_at IS NULL))
);
CREATE INDEX memory_import_chunks_resume_idx
  ON memory_import_chunks(owner_id, channel_id, batch_id, status, chunk_index);

CREATE TABLE memory_import_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  chunk_id UUID NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN ('memories', 'profiles', 'jokes', 'personality', 'episodes', 'channel_notes', 'links')),
  source_record_id TEXT NOT NULL CHECK (length(btrim(source_record_id)) BETWEEN 1 AND 200),
  target_record_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('inserted', 'updated', 'skipped', 'conflict')),
  before_snapshot JSONB,
  resulting_hash TEXT CHECK (resulting_hash IS NULL OR resulting_hash ~ '^[a-f0-9]{64}$'),
  applied_at TIMESTAMPTZ,
  rollback_state TEXT NOT NULL DEFAULT 'not_required'
    CHECK (rollback_state IN ('not_required', 'pending', 'rolled_back', 'conflict')),
  rollback_conflict_code TEXT,
  rolled_back_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (batch_id, owner_id, channel_id)
    REFERENCES memory_import_batches(id, owner_id, channel_id) ON DELETE CASCADE,
  FOREIGN KEY (chunk_id, owner_id, channel_id)
    REFERENCES memory_import_chunks(id, owner_id, channel_id) ON DELETE CASCADE,
  UNIQUE (batch_id, domain, source_record_id),
  CHECK (
    (action IN ('inserted', 'updated') AND resulting_hash IS NOT NULL AND applied_at IS NOT NULL
      AND rollback_state IN ('pending', 'rolled_back', 'conflict'))
    OR
    (action IN ('skipped', 'conflict') AND resulting_hash IS NULL AND applied_at IS NULL
      AND rollback_state = 'not_required')
  ),
  CHECK ((rollback_state = 'conflict' AND rollback_conflict_code IS NOT NULL)
    OR (rollback_state <> 'conflict' AND rollback_conflict_code IS NULL)),
  CHECK ((rollback_state = 'rolled_back' AND rolled_back_at IS NOT NULL)
    OR (rollback_state <> 'rolled_back' AND rolled_back_at IS NULL))
);
CREATE INDEX memory_import_operations_rollback_idx
  ON memory_import_operations(owner_id, channel_id, batch_id, rollback_state, domain);
