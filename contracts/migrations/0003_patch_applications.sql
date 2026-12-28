-- =============================================================================
-- Migration 0003: Approval-Gated Workspace Patch Applications & Rollback Ledger
-- =============================================================================

CREATE TABLE IF NOT EXISTS patch_applications (
  patch_app_id       TEXT PRIMARY KEY,
  artifact_id        TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  room_id            TEXT REFERENCES rooms(room_id) ON DELETE SET NULL,
  workspace_dir      TEXT NOT NULL,
  target_files_json  TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending_approval'
                     CHECK (status IN ('pending_approval', 'applied', 'rejected', 'failed', 'rolled_back')),
  backup_dir         TEXT,
  base_hashes_json   TEXT NOT NULL DEFAULT '{}',
  post_hashes_json   TEXT NOT NULL DEFAULT '{}',
  error_message      TEXT,
  decided_by         TEXT,
  decision_reason    TEXT,
  created_at         TEXT NOT NULL,
  applied_at         TEXT,
  rolled_back_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_patch_apps_status
  ON patch_applications (status, created_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES ('0003_patch_applications', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'Approval-gated workspace patch application and backup rollback ledger');
