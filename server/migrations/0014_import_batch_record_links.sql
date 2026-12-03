-- Stage 12.5 follow-up: attach imported rows to a durable batch for safe rollback.
ALTER TABLE durable_memories
  ADD CONSTRAINT durable_memories_import_batch_fk FOREIGN KEY (import_batch_id) REFERENCES memory_import_batches(id) ON DELETE SET NULL;
ALTER TABLE durable_user_profiles
  ADD CONSTRAINT durable_user_profiles_import_batch_fk FOREIGN KEY (import_batch_id) REFERENCES memory_import_batches(id) ON DELETE SET NULL;
ALTER TABLE durable_inside_jokes
  ADD CONSTRAINT durable_inside_jokes_import_batch_fk FOREIGN KEY (import_batch_id) REFERENCES memory_import_batches(id) ON DELETE SET NULL;
ALTER TABLE durable_episodes
  ADD CONSTRAINT durable_episodes_import_batch_fk FOREIGN KEY (import_batch_id) REFERENCES memory_import_batches(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS durable_memories_import_batch_idx
  ON durable_memories(owner_id, channel_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;
CREATE INDEX durable_user_profiles_import_batch_idx
  ON durable_user_profiles(owner_id, channel_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;
CREATE INDEX durable_inside_jokes_import_batch_idx
  ON durable_inside_jokes(owner_id, channel_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;
CREATE INDEX durable_episodes_import_batch_idx
  ON durable_episodes(owner_id, channel_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;
