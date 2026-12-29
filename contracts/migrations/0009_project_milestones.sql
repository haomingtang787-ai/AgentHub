-- Migration 0009: Project Milestones / Verifiable Task Checklist
-- Keeps multi-agent projects strictly aligned across dozens of turns and relay threads
-- by maintaining a compact, verifiable Source of Truth on milestone progress & acceptance.

CREATE TABLE IF NOT EXISTS project_milestones (
  milestone_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  seq_no INTEGER NOT NULL DEFAULT 1,
  phase TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  owner_agent_id TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','in_review','done','blocked')),
  evidence TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_project_milestones_project
  ON project_milestones(project_id, seq_no, created_at);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES (
  '0009_project_milestones',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'Add persistent Project Milestones / Verifiable Task Checklist table'
);
