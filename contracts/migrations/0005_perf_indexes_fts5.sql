-- =============================================================================
-- Migration 0005: Performance Composite Indexes + SQLite FTS5 Trigram Search
-- Additive migration; preserves all existing tables, triggers, and data.
-- =============================================================================

-- Hot-path indexes eliminating full table scans on stats, artifacts, tasks, and events
CREATE INDEX IF NOT EXISTS idx_room_messages_kind_sender
  ON room_messages (kind, sender_type, sender_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_trace_created
  ON artifacts (trace_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_artifacts_created_desc
  ON artifacts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_created_desc
  ON tasks (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_type_id
  ON events (event_type, event_id DESC);

-- Full-Text Search (FTS5 trigram tokenizer supports CJK Chinese + English substring queries natively)
CREATE VIRTUAL TABLE IF NOT EXISTS room_messages_fts USING fts5(
  content,
  sender_id,
  content='room_messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_room_messages_fts_ai
AFTER INSERT ON room_messages
BEGIN
  INSERT INTO room_messages_fts(rowid, content, sender_id)
  VALUES (new.rowid, new.content, new.sender_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_room_messages_fts_ad
AFTER DELETE ON room_messages
BEGIN
  INSERT INTO room_messages_fts(room_messages_fts, rowid, content, sender_id)
  VALUES ('delete', old.rowid, old.content, old.sender_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_room_messages_fts_au
AFTER UPDATE OF content, sender_id ON room_messages
BEGIN
  INSERT INTO room_messages_fts(room_messages_fts, rowid, content, sender_id)
  VALUES ('delete', old.rowid, old.content, old.sender_id);
  INSERT INTO room_messages_fts(rowid, content, sender_id)
  VALUES (new.rowid, new.content, new.sender_id);
END;

-- Backfill existing chat history into the FTS5 index atomically
INSERT INTO room_messages_fts(room_messages_fts) VALUES ('rebuild');

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0005_perf_indexes_fts5',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Composite hot-path indexes and SQLite FTS5 trigram full-text search for group chat messages'
);
