-- Migration 0010: Dedicated 1-on-1 Private Chat target (`direct_agent_id`) on Rooms
-- Allows a Project (or standalone workspace) to host both multi-agent Group Chats (direct_agent_id IS NULL)
-- and dedicated 1-on-1 Private Chats (direct_agent_id = 'codex', etc.) that still keep all teammates
-- callable behind the scenes via MCP `gateway_ask_agent` / `<<CALL>>` while inheriting the Project Charter.

ALTER TABLE rooms ADD COLUMN direct_agent_id TEXT DEFAULT NULL;

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0010_room_direct_target',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Add direct_agent_id to rooms for dedicated 1-on-1 private threads with cross-agent relay'
);
