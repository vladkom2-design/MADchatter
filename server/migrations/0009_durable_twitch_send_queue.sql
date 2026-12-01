-- Stage 9.3e: shared durable FIFO arbitration for manual and AI Twitch chat sends.
-- An old in-flight HTTP handoff is ambiguous and must never be replayed.
UPDATE response_send_intents
   SET status = 'unknown',
       last_error_code = 'sender_architecture_upgrade',
       lease_owner = NULL,
       lease_until = NULL,
       updated_at = clock_timestamp()
 WHERE status = 'dispatching';

CREATE TABLE twitch_chat_send_lanes (
  bot_user_id TEXT PRIMARY KEY CHECK (length(btrim(bot_user_id)) BETWEEN 1 AND 64),
  last_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  active_message_id UUID,
  lease_owner TEXT,
  claim_token UUID,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (active_message_id IS NULL AND lease_owner IS NULL AND claim_token IS NULL AND lease_until IS NULL)
    OR
    (active_message_id IS NOT NULL AND lease_owner IS NOT NULL AND claim_token IS NOT NULL
      AND lease_until IS NOT NULL AND lease_epoch >= 1)
  )
);

CREATE TABLE twitch_chat_send_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_user_id TEXT NOT NULL CHECK (length(btrim(bot_user_id)) BETWEEN 1 AND 64),
  broadcaster_user_id TEXT NOT NULL CHECK (length(btrim(broadcaster_user_id)) BETWEEN 1 AND 64),
  channel_session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  sequence_number BIGINT NOT NULL CHECK (sequence_number >= 1),
  source_type TEXT NOT NULL CHECK (source_type IN ('manual', 'ai')),
  source_id UUID NOT NULL,
  response_send_intent_id UUID UNIQUE REFERENCES response_send_intents(id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  reply_parent_message_id TEXT CHECK (reply_parent_message_id IS NULL OR length(btrim(reply_parent_message_id)) BETWEEN 1 AND 256),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'dispatching', 'sent', 'dropped', 'unknown', 'cancelled')),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 1),
  lease_owner TEXT,
  claim_token UUID,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_until TIMESTAMPTZ,
  dispatch_started_at TIMESTAMPTZ,
  twitch_message_id TEXT,
  last_error_code TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bot_user_id, sequence_number),
  UNIQUE (bot_user_id, source_type, source_id),
  CHECK (
    (source_type = 'manual' AND response_send_intent_id IS NULL)
    OR
    (source_type = 'ai' AND response_send_intent_id IS NOT NULL AND source_id = response_send_intent_id)
  ),
  CHECK (
    (status = 'dispatching' AND lease_owner IS NOT NULL AND claim_token IS NOT NULL
      AND lease_until IS NOT NULL AND lease_epoch >= 1)
    OR
    (status <> 'dispatching' AND lease_owner IS NULL AND claim_token IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status = 'sent' AND sent_at IS NOT NULL AND twitch_message_id IS NOT NULL)
    OR
    (status <> 'sent' AND sent_at IS NULL AND twitch_message_id IS NULL)
  ),
  CHECK (status <> 'queued' OR dispatch_started_at IS NULL)
);

CREATE INDEX twitch_chat_send_queue_pending_idx
  ON twitch_chat_send_queue (bot_user_id, sequence_number)
  WHERE status = 'queued';
CREATE INDEX twitch_chat_send_queue_active_lease_idx
  ON twitch_chat_send_queue (bot_user_id, lease_until)
  WHERE status = 'dispatching';
CREATE INDEX twitch_chat_send_queue_session_idx
  ON twitch_chat_send_queue (channel_session_id, session_generation, sequence_number);

-- Backfill pending AI intents into the shared lanes in their original creation order.
WITH pending AS (
  SELECT account.twitch_user_id AS bot_user_id,
         row_number() OVER (PARTITION BY account.twitch_user_id ORDER BY intent.created_at, intent.id) AS sequence_number
    FROM response_send_intents AS intent
    JOIN channel_sessions AS session ON session.id = intent.channel_session_id
    JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
   WHERE intent.status = 'pending'
)
INSERT INTO twitch_chat_send_lanes (bot_user_id, last_sequence)
SELECT bot_user_id, MAX(sequence_number) FROM pending GROUP BY bot_user_id
ON CONFLICT (bot_user_id) DO NOTHING;

WITH pending AS (
  SELECT intent.id AS intent_id, intent.message, intent.channel_session_id,
         intent.session_generation, intent.created_at,
         account.twitch_user_id AS bot_user_id, channel.broadcaster_id AS broadcaster_user_id,
         row_number() OVER (PARTITION BY account.twitch_user_id ORDER BY intent.created_at, intent.id) AS sequence_number
    FROM response_send_intents AS intent
    JOIN channel_sessions AS session ON session.id = intent.channel_session_id
    JOIN twitch_accounts AS account ON account.id = session.twitch_account_id
    JOIN channels AS channel ON channel.id = session.channel_id
   WHERE intent.status = 'pending'
)
INSERT INTO twitch_chat_send_queue (
  bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
  sequence_number, source_type, source_id, response_send_intent_id, message, status, created_at, updated_at
)
SELECT bot_user_id, broadcaster_user_id, channel_session_id, session_generation,
       sequence_number, 'ai', intent_id, intent_id, message, 'queued', created_at, clock_timestamp()
  FROM pending
ON CONFLICT (bot_user_id, source_type, source_id) DO NOTHING;
