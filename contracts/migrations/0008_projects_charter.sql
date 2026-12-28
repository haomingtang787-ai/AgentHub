-- =============================================================================
-- Migration 0008: Project Workspaces, Persistent Project Charter & Team Ownership
-- =============================================================================

CREATE TABLE IF NOT EXISTS projects (
  project_id          TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  workspace_dir       TEXT NOT NULL,
  charter_goal        TEXT NOT NULL DEFAULT '',
  charter_stack       TEXT NOT NULL DEFAULT '',
  charter_rules       TEXT NOT NULL DEFAULT '',
  charter_stage       TEXT NOT NULL DEFAULT '立项与规划',
  charter_decisions   TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_roles (
  project_id          TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  priority_rank       INTEGER NOT NULL DEFAULT 50,
  enabled             INTEGER NOT NULL DEFAULT 1,
  role_title          TEXT NOT NULL DEFAULT '',
  ownership_paths     TEXT NOT NULL DEFAULT '',
  responsibilities    TEXT NOT NULL DEFAULT '',
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, agent_id),
  FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE,
  FOREIGN KEY (agent_id) REFERENCES agents(agent_id) ON DELETE CASCADE
);

ALTER TABLE rooms
  ADD COLUMN project_id TEXT REFERENCES projects(project_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_rooms_project_updated
  ON rooms(project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_projects_updated
  ON projects(updated_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0008_projects_charter',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Add Project workspaces with persistent Project Charter, Team Role & File Ownership contract, and multi-thread rooms per project'
);
