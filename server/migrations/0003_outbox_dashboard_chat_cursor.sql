CREATE INDEX outbox_events_session_chat_cursor_idx
  ON outbox_events (aggregate_id, created_at, id)
  WHERE aggregate_type = 'channel_session'
    AND event_type = 'twitch.chat.message.received';
