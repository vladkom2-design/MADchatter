-- Stage 11: owner-scoped paid generation provider configuration.
-- API keys are encrypted with a dedicated AI_PROVIDER_ENCRYPTION_KEY before insertion.
CREATE TABLE owner_generation_provider_configs (
  owner_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL
    CHECK (provider IN ('openai', 'openai-compatible', 'gemini', 'anthropic')),
  model TEXT NOT NULL
    CHECK (length(btrim(model)) BETWEEN 1 AND 200),
  base_url TEXT,
  api_key_ciphertext BYTEA NOT NULL
    CHECK (octet_length(api_key_ciphertext) BETWEEN 29 AND 4200),
  encryption_key_version TEXT NOT NULL
    CHECK (length(btrim(encryption_key_version)) BETWEEN 1 AND 64),
  vision_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  timeout_ms INTEGER NOT NULL DEFAULT 45000
    CHECK (timeout_ms BETWEEN 1000 AND 180000),
  health_state TEXT NOT NULL DEFAULT 'not_checked'
    CHECK (health_state IN ('not_checked', 'ready', 'unavailable')),
  health_checked_at TIMESTAMPTZ,
  last_safe_error_code TEXT
    CHECK (last_safe_error_code IS NULL OR last_safe_error_code ~ '^[a-zA-Z0-9_]{1,80}
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (provider = 'openai-compatible' AND base_url IS NOT NULL AND length(btrim(base_url)) BETWEEN 1 AND 2048)
    OR
    (provider <> 'openai-compatible' AND base_url IS NULL)
  )
);

CREATE INDEX owner_generation_provider_configs_updated_idx
  ON owner_generation_provider_configs(updated_at DESC);
),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (provider = 'openai-compatible' AND base_url IS NOT NULL AND length(btrim(base_url)) BETWEEN 1 AND 2048)
    OR
    (provider <> 'openai-compatible' AND base_url IS NULL)
  )
);

CREATE INDEX owner_generation_provider_configs_updated_idx
  ON owner_generation_provider_configs(updated_at DESC);
