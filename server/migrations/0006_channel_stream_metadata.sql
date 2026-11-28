CREATE TABLE channel_stream_snapshots (
  channel_id UUID PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES channel_sessions(id) ON DELETE CASCADE,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 1),
  broadcaster_id TEXT NOT NULL,
  stream_status TEXT NOT NULL CHECK (stream_status IN ('live', 'offline')),
  stream_id TEXT,
  stream_type TEXT,
  stream_title TEXT,
  stream_category_id TEXT,
  stream_category_name TEXT,
  stream_language TEXT,
  stream_started_at TIMESTAMPTZ,
  viewer_count INTEGER CHECK (viewer_count IS NULL OR viewer_count >= 0),
  stream_tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  channel_title TEXT,
  channel_category_id TEXT,
  channel_category_name TEXT,
  broadcaster_language TEXT,
  channel_tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  content_classification_labels TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  observed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (stream_status = 'live' AND stream_id IS NOT NULL AND stream_type = 'live')
    OR
    (stream_status = 'offline' AND stream_id IS NULL AND stream_type IS NULL
      AND stream_title IS NULL AND stream_category_id IS NULL AND stream_category_name IS NULL
      AND stream_language IS NULL AND stream_started_at IS NULL AND viewer_count IS NULL
      AND cardinality(stream_tags) = 0)
  )
);

CREATE INDEX channel_stream_snapshots_observed_idx
  ON channel_stream_snapshots(observed_at DESC);