CREATE TABLE app_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  twitch_user_id TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE twitch_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  twitch_user_id TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  access_token_ciphertext BYTEA NOT NULL,
  refresh_token_ciphertext BYTEA NOT NULL,
  token_expires_at TIMESTAMPTZ,
  encryption_key_version TEXT NOT NULL,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX twitch_accounts_owner_id_idx ON twitch_accounts(owner_id);

CREATE TABLE web_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  token_hash BYTEA NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  user_agent_hash BYTEA
);
CREATE INDEX web_sessions_owner_expires_idx ON web_sessions(owner_id, expires_at);

CREATE TABLE channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  broadcaster_id TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  profile_image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX channels_login_lower_uq ON channels(lower(login));

CREATE TABLE channel_settings (
  channel_id UUID PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'ru',
  persona_config JSONB NOT NULL DEFAULT '{}'::JSONB,
  participation_config JSONB NOT NULL DEFAULT '{}'::JSONB,
  media_config JSONB NOT NULL DEFAULT '{}'::JSONB,
  ai_config JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE channel_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,
  twitch_account_id UUID NOT NULL REFERENCES twitch_accounts(id) ON DELETE RESTRICT,
  desired_state TEXT NOT NULL DEFAULT 'stopped' CHECK (desired_state IN ('running', 'stopped')),
  runtime_status TEXT NOT NULL DEFAULT 'stopped',
  chat_status TEXT NOT NULL DEFAULT 'disconnected',
  media_status TEXT NOT NULL DEFAULT 'offline',
  decision_status TEXT NOT NULL DEFAULT 'idle',
  response_status TEXT NOT NULL DEFAULT 'idle',
  generation BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,
  last_error_code TEXT,
  last_error_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX channel_sessions_desired_lease_idx ON channel_sessions(desired_state, lease_until);
CREATE INDEX channel_sessions_channel_created_idx ON channel_sessions(channel_id, created_at);
CREATE UNIQUE INDEX channel_sessions_one_running_per_channel_uq
  ON channel_sessions(channel_id) WHERE desired_state = 'running';

CREATE TABLE session_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('debug', 'info', 'warn', 'error')),
  code TEXT NOT NULL,
  safe_message TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX session_events_session_created_idx ON session_events(channel_session_id, created_at DESC);

CREATE TABLE outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type TEXT NOT NULL,
  aggregate_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)
);
CREATE INDEX outbox_events_pending_idx ON outbox_events(created_at) WHERE published_at IS NULL;

CREATE TABLE runtime_inbox (
  event_id TEXT PRIMARY KEY,
  consumer TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  result_code TEXT NOT NULL
);
