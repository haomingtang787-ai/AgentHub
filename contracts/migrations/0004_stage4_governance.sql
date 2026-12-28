-- =============================================================================
-- Migration 0004: Conditional DAG Branching & Content-Fingerprint Deduplication
-- Note: SQLite requires guarding ALTER TABLE idempotently via schema_migrations;
-- db.mjs checks schema_migrations before running versioned migration scripts.
-- =============================================================================

ALTER TABLE task_dependencies ADD COLUMN condition_expr_json TEXT;
ALTER TABLE tasks ADD COLUMN content_fingerprint TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_fingerprint
  ON tasks (content_fingerprint, created_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES ('0004_stage4_governance', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'Conditional DAG branching expressions and content-fingerprint task deduplication');
