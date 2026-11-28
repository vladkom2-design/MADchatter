ALTER TABLE twitch_accounts
  ADD COLUMN auth_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN reauth_required_at TIMESTAMPTZ;

ALTER TABLE twitch_accounts
  ADD CONSTRAINT twitch_accounts_auth_status_check
  CHECK (auth_status IN ('active', 'reauth_required'));

CREATE INDEX twitch_accounts_auth_validation_idx
  ON twitch_accounts(auth_status, updated_at)
  WHERE revoked_at IS NULL AND auth_status = 'active';
