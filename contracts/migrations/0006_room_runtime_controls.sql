-- =============================================================================
-- Migration 0006: Room Local Permission Mode + Per-Agent Model & Effort Controls
-- =============================================================================

ALTER TABLE rooms
  ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (permission_mode IN ('review', 'auto', 'turbo'));

ALTER TABLE room_participants
  ADD COLUMN model_override TEXT NOT NULL DEFAULT '';

ALTER TABLE room_participants
  ADD COLUMN effort_level TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0006_room_runtime_controls',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Per-room local permission mode (review/auto/turbo) and per-agent model & reasoning effort overrides'
);
