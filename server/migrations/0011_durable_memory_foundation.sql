-- Stage 12.1: durable, owner/channel-scoped memory foundation.
-- Browser IndexedDB remains intact; this migration only creates server-owned storage.

CREATE TABLE durable_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'long_term'
    CHECK (kind IN ('long_term', 'golden')),
  memory_type TEXT NOT NULL DEFAULT 'fact'
    CHECK (memory_type IN ('fact', 'trait', 'story', 'event', 'preference', 'opinion', 'milestone')),
  subject TEXT NOT NULL DEFAULT 'chat_general'
    CHECK (subject IN ('streamer', 'chatter', 'chat_general', 'bot_self')),
  subject_user_id TEXT,
  subject_login TEXT,
  content TEXT NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 4000),
  context TEXT NOT NULL DEFAULT '' CHECK (length(context) <= 4000),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  strength NUMERIC(4,3) NOT NULL DEFAULT 0.500 CHECK (strength BETWEEN 0 AND 1),
  confidence NUMERIC(4,3) NOT NULL DEFAULT 0.500 CHECK (confidence BETWEEN 0 AND 1),
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  source_type TEXT NOT NULL DEFAULT 'chat'
    CHECK (source_type IN ('manual', 'chat', 'audio', 'visual', 'inferred', 'director', 'transcript', 'episode', 'import', 'system')),
  source_id TEXT,
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  reference_count INTEGER NOT NULL DEFAULT 0 CHECK (reference_count >= 0),
  last_referenced_at TIMESTAMPTZ,
  last_decayed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  imported_from_id TEXT,
  import_batch_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, channel_id, imported_from_id),
  UNIQUE (id, owner_id, channel_id)
);
CREATE INDEX durable_memories_scope_active_idx
  ON durable_memories(owner_id, channel_id, status, updated_at DESC);
CREATE INDEX durable_memories_subject_idx
  ON durable_memories(owner_id, channel_id, subject_user_id)
  WHERE subject_user_id IS NOT NULL;
CREATE INDEX durable_memories_tags_idx ON durable_memories USING GIN(tags);
CREATE INDEX durable_memories_expiry_idx
  ON durable_memories(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE durable_user_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  twitch_user_id TEXT NOT NULL CHECK (length(btrim(twitch_user_id)) BETWEEN 1 AND 64),
  username TEXT NOT NULL CHECK (length(btrim(username)) BETWEEN 1 AND 100),
  display_name TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 100),
  first_seen_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  total_messages INTEGER NOT NULL DEFAULT 0 CHECK (total_messages >= 0),
  messages_this_session INTEGER NOT NULL DEFAULT 0 CHECK (messages_this_session >= 0),
  relationship TEXT NOT NULL DEFAULT 'stranger'
    CHECK (relationship IN ('stranger', 'acquaintance', 'regular', 'friend', 'inner_circle')),
  traits TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  interests TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  known_facts TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  shared_jokes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  interaction_history JSONB NOT NULL DEFAULT '[]'::JSONB,
  notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  is_vip BOOLEAN NOT NULL DEFAULT FALSE,
  rapport_score NUMERIC(5,2) NOT NULL DEFAULT 50 CHECK (rapport_score BETWEEN 0 AND 100),
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  last_observed_at TIMESTAMPTZ,
  imported_from_id TEXT,
  import_batch_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, channel_id, twitch_user_id),
  UNIQUE (owner_id, channel_id, imported_from_id)
);
CREATE INDEX durable_user_profiles_scope_idx
  ON durable_user_profiles(owner_id, channel_id, username);

CREATE TABLE durable_inside_jokes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT '' CHECK (length(origin) <= 500),
  origin_timestamp TIMESTAMPTZ,
  punchline TEXT NOT NULL CHECK (length(btrim(punchline)) BETWEEN 1 AND 1000),
  context TEXT NOT NULL DEFAULT '' CHECK (length(context) <= 2000),
  participants TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  variations JSONB NOT NULL DEFAULT '[]'::JSONB,
  strength NUMERIC(4,3) NOT NULL DEFAULT 0.500 CHECK (strength BETWEEN 0 AND 1),
  usage_count INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fading', 'retired')),
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  last_used_at TIMESTAMPTZ,
  last_decayed_at TIMESTAMPTZ,
  imported_from_id TEXT,
  import_batch_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, channel_id, imported_from_id)
);
CREATE INDEX durable_inside_jokes_scope_idx
  ON durable_inside_jokes(owner_id, channel_id, status, strength DESC);

CREATE TABLE durable_personality_states (
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  state JSONB NOT NULL DEFAULT '{}'::JSONB,
  state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version >= 1),
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, channel_id)
);

CREATE TABLE durable_episodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  session_key TEXT,
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  summary TEXT NOT NULL CHECK (length(btrim(summary)) BETWEEN 1 AND 4000),
  topics TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  participants JSONB NOT NULL DEFAULT '[]'::JSONB,
  kind TEXT NOT NULL DEFAULT 'other'
    CHECK (kind IN ('conversation', 'shared_joke', 'milestone', 'conflict', 'achievement', 'callback', 'stream_event', 'relationship', 'agent_interaction', 'other')),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  significance NUMERIC(4,3) NOT NULL DEFAULT 0.500 CHECK (significance BETWEEN 0 AND 1),
  confidence NUMERIC(4,3) NOT NULL DEFAULT 0.500 CHECK (confidence BETWEEN 0 AND 1),
  human_evidence BOOLEAN NOT NULL DEFAULT TRUE,
  streamer_involved BOOLEAN NOT NULL DEFAULT FALSE,
  agent_role JSONB,
  evidence_moment_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  evidence_lines TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  related_episode_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  event_data JSONB,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  retention TEXT NOT NULL DEFAULT 'persistent' CHECK (retention IN ('persistent', 'session')),
  state TEXT NOT NULL DEFAULT 'retained' CHECK (state IN ('open', 'retained', 'compacted', 'archived')),
  source_session_id UUID REFERENCES channel_sessions(id) ON DELETE SET NULL,
  provenance JSONB NOT NULL DEFAULT '{}'::JSONB,
  recall_count INTEGER NOT NULL DEFAULT 0 CHECK (recall_count >= 0),
  last_recalled_at TIMESTAMPTZ,
  imported_from_id TEXT,
  import_batch_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ended_at >= started_at),
  UNIQUE (owner_id, channel_id, imported_from_id)
);
CREATE INDEX durable_episodes_scope_idx
  ON durable_episodes(owner_id, channel_id, state, ended_at DESC);
CREATE INDEX durable_episodes_topics_idx ON durable_episodes USING GIN(topics);

CREATE TABLE durable_memory_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  source_memory_id UUID NOT NULL,
  target_memory_id UUID NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('related', 'supports', 'contradicts', 'callback')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (source_memory_id <> target_memory_id),
  FOREIGN KEY (source_memory_id, owner_id, channel_id)
    REFERENCES durable_memories(id, owner_id, channel_id) ON DELETE CASCADE,
  FOREIGN KEY (target_memory_id, owner_id, channel_id)
    REFERENCES durable_memories(id, owner_id, channel_id) ON DELETE CASCADE,
  UNIQUE (owner_id, channel_id, source_memory_id, target_memory_id, relation)
);
CREATE INDEX durable_memory_links_target_idx
  ON durable_memory_links(owner_id, channel_id, target_memory_id);

CREATE TABLE memory_extraction_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  source_ids JSONB NOT NULL DEFAULT '[]'::JSONB,
  result_counts JSONB NOT NULL DEFAULT '{}'::JSONB,
  provider_name TEXT,
  model_name TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  safe_error_code TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, channel_id, idempotency_key),
  CHECK (input_tokens IS NULL OR input_tokens >= 0),
  CHECK (output_tokens IS NULL OR output_tokens >= 0),
  CHECK (safe_error_code IS NULL OR safe_error_code ~ '^[a-z0-9_]{1,80}$')
);
CREATE INDEX memory_extraction_runs_scope_idx
  ON memory_extraction_runs(owner_id, channel_id, created_at DESC);

CREATE TABLE memory_import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (domain IN ('memories', 'profiles', 'jokes', 'personality', 'episodes')),
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  source_database TEXT NOT NULL DEFAULT 'madchatter-memory',
  source_version INTEGER NOT NULL DEFAULT 2 CHECK (source_version >= 1),
  manifest_checksum TEXT NOT NULL CHECK (manifest_checksum ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'uploading', 'uploaded', 'previewed', 'applying', 'verifying', 'completed', 'paused', 'failed', 'rolled_back')),
  source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0),
  accepted_count INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  cursor JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, channel_id, idempotency_key)
);
CREATE INDEX memory_import_batches_scope_idx
  ON memory_import_batches(owner_id, channel_id, created_at DESC);
