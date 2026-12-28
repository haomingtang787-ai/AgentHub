-- =============================================================================
-- Migration 0002: Multi-Agent Group Chat Rooms, Participants & Room Messages
-- Additive migration preserving all 11 Stage 0/1 A2A/MCP tables intact.
-- =============================================================================

CREATE TABLE IF NOT EXISTS rooms (
  room_id               TEXT PRIMARY KEY,
  title                 TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  default_mode          TEXT NOT NULL DEFAULT 'collab' CHECK (default_mode IN ('collab', 'direct')),
  max_hops_per_round    INTEGER NOT NULL DEFAULT 5 CHECK (max_hops_per_round >= 1 AND max_hops_per_round <= 12),
  auto_failover         INTEGER NOT NULL DEFAULT 1 CHECK (auto_failover IN (0, 1)),
  auto_synthesize       INTEGER NOT NULL DEFAULT 1 CHECK (auto_synthesize IN (0, 1)),
  workspace_dir         TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_participants (
  room_id          TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
  agent_id         TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  priority_rank    INTEGER NOT NULL DEFAULT 10 CHECK (priority_rank >= 1 AND priority_rank <= 100),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  role_hint        TEXT NOT NULL DEFAULT '',
  added_at         TEXT NOT NULL,
  PRIMARY KEY (room_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_room_participants_rank
  ON room_participants (room_id, enabled, priority_rank ASC);

CREATE TABLE IF NOT EXISTS room_messages (
  room_msg_id        TEXT PRIMARY KEY,
  room_id            TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
  round_id           TEXT NOT NULL,
  trace_id           TEXT,
  task_id            TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
  sender_type        TEXT NOT NULL CHECK (sender_type IN ('user', 'agent', 'system')),
  sender_id          TEXT NOT NULL,
  target_agent_id    TEXT,
  reply_to_msg_id    TEXT,
  kind               TEXT NOT NULL CHECK (kind IN ('chat', 'handoff', 'tool_call', 'artifact', 'approval', 'error', 'failover', 'synthesis')),
  content            TEXT NOT NULL,
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  usage_json         TEXT,
  duration_ms        INTEGER,
  created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_room_messages_room_time
  ON room_messages (room_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_room_messages_round
  ON room_messages (room_id, round_id, created_at ASC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES ('0002_rooms_group_chat', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'Multi-Agent Group Chat rooms, priority participants, and message timeline');
