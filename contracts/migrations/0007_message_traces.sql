-- =============================================================================
-- Migration 0007: Structured Execution Trace & Attachment Metadata on Messages
-- =============================================================================

ALTER TABLE room_messages
  ADD COLUMN trace_meta_json TEXT;

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0007_message_traces',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Persist structured execution trace (steps, touched files, model/effort, permission mode, attachments) per room message'
);
