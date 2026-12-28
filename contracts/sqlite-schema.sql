-- =============================================================================
-- Local Multi-Agent Collaboration Gateway (Windows Native)
-- SQLite Schema DDL (Target: Node.js v26 built-in node:sqlite / SQLite 3.54+)
-- Schema Version: 0001_initial_contracts
-- =============================================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

-- 1. Schema migration ledger
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       TEXT PRIMARY KEY,
  applied_at    TEXT NOT NULL,
  description   TEXT NOT NULL
);

-- 2. Registered local agents (Agent Cards + runtime health)
CREATE TABLE IF NOT EXISTS agents (
  agent_id            TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  version             TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('master', 'worker', 'hybrid')),
  adapter_type        TEXT NOT NULL CHECK (adapter_type IN ('win-cli', 'http-api', 'mcp-agent', 'watch-folder')),
  danger_level        TEXT NOT NULL CHECK (danger_level IN ('L0_READ_ONLY', 'L1_WORKSPACE_WRITE', 'L2_EXEC_LOCAL', 'L3_SYSTEM_OR_NETWORK')),
  max_concurrent      INTEGER NOT NULL CHECK (max_concurrent >= 1 AND max_concurrent <= 32),
  enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  health_status       TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unhealthy', 'offline')),
  last_health_at      TEXT,
  last_health_detail  TEXT,
  card_json           TEXT NOT NULL,
  card_sha256         TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_adapter_enabled
  ON agents (adapter_type, enabled, health_status);

-- 3. Context Ledger (bounded, filtered, redacted context packs passed to tasks)
CREATE TABLE IF NOT EXISTS context_packs (
  context_pack_id   TEXT PRIMARY KEY,
  trace_id          TEXT NOT NULL,
  target_task_id    TEXT,
  target_agent_id   TEXT NOT NULL REFERENCES agents(agent_id),
  summary_text      TEXT NOT NULL,
  included_refs_json TEXT NOT NULL,
  redaction_count   INTEGER NOT NULL DEFAULT 0 CHECK (redaction_count >= 0),
  byte_size         INTEGER NOT NULL CHECK (byte_size >= 0),
  estimated_tokens  INTEGER NOT NULL CHECK (estimated_tokens >= 0),
  content_sha256    TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_context_packs_trace
  ON context_packs (trace_id, created_at);

-- 4. Durable Task table (A2A state machine + optimistic locking + lease)
CREATE TABLE IF NOT EXISTS tasks (
  task_id                   TEXT PRIMARY KEY,
  parent_task_id            TEXT REFERENCES tasks(task_id) ON DELETE RESTRICT,
  root_task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
  trace_id                  TEXT NOT NULL,
  span_id                   TEXT NOT NULL,
  idempotency_key           TEXT NOT NULL,
  goal                      TEXT NOT NULL,
  acceptance_criteria_json  TEXT NOT NULL,
  input_refs_json           TEXT NOT NULL DEFAULT '[]',
  input_payload_json        TEXT,
  assigned_agent_id         TEXT NOT NULL REFERENCES agents(agent_id),
  skill_id                  TEXT NOT NULL,
  requester_agent_id        TEXT NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'submitted'
                            CHECK (status IN (
                              'submitted',
                              'working',
                              'input-required',
                              'waiting-approval',
                              'completed',
                              'failed',
                              'canceled'
                            )),
  schedule_state            TEXT NOT NULL DEFAULT 'ready'
                            CHECK (schedule_state IN (
                              'waiting_deps',
                              'ready',
                              'backoff',
                              'active',
                              'paused',
                              'terminal'
                            )),
  priority                  INTEGER NOT NULL DEFAULT 50 CHECK (priority >= 0 AND priority <= 100),
  retry_policy_json         TEXT NOT NULL,
  attempt_count             INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at             TEXT,
  deadline_at               TEXT NOT NULL,
  required_permissions_json TEXT NOT NULL,
  current_step_json         TEXT NOT NULL,
  output_artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  context_pack_id           TEXT REFERENCES context_packs(context_pack_id),
  checkpoint_json           TEXT,
  call_depth                INTEGER NOT NULL DEFAULT 0 CHECK (call_depth >= 0 AND call_depth <= 8),
  call_chain_json           TEXT NOT NULL DEFAULT '[]',
  last_error_json           TEXT,
  last_error_retryable      INTEGER NOT NULL DEFAULT 0 CHECK (last_error_retryable IN (0, 1)),
  lease_owner               TEXT,
  lease_expires_at          TEXT,
  version                   INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  completed_at              TEXT,
  UNIQUE (root_task_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_tasks_dispatch
  ON tasks (status, schedule_state, priority DESC, next_retry_at, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_trace
  ON tasks (trace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_parent
  ON tasks (parent_task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_agent_active
  ON tasks (assigned_agent_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_lease_watchdog
  ON tasks (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_deadline
  ON tasks (status, deadline_at);

-- Defense-in-depth SQLite trigger enforcing the canonical Task State Machine
CREATE TRIGGER IF NOT EXISTS trg_tasks_status_transition
BEFORE UPDATE OF status ON tasks
WHEN OLD.status <> NEW.status
BEGIN
  SELECT CASE
    -- Terminal states cannot transition out
    WHEN OLD.status IN ('completed', 'canceled') THEN
      RAISE(ABORT, 'ILLEGAL_STATE_TRANSITION: terminal task status cannot change')

    -- Legal transitions from submitted
    WHEN OLD.status = 'submitted'
     AND NEW.status IN ('working', 'waiting-approval', 'failed', 'canceled') THEN NULL

    -- Legal transitions from working
    WHEN OLD.status = 'working'
     AND NEW.status IN ('submitted', 'input-required', 'waiting-approval', 'completed', 'failed', 'canceled') THEN NULL

    -- Legal transitions from input-required
    WHEN OLD.status = 'input-required'
     AND NEW.status IN ('submitted', 'working', 'failed', 'canceled') THEN NULL

    -- Legal transitions from waiting-approval
    WHEN OLD.status = 'waiting-approval'
     AND NEW.status IN ('submitted', 'working', 'failed', 'canceled') THEN NULL

    -- Legal transitions from failed (controlled retry -> submitted only)
    WHEN OLD.status = 'failed'
     AND NEW.status = 'submitted' THEN NULL

    ELSE
      RAISE(ABORT, 'ILLEGAL_STATE_TRANSITION: disallowed task status change')
  END;
END;

-- 5. Task DAG dependency edges
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id             TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  depends_on_task_id  TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
  condition           TEXT NOT NULL DEFAULT 'completed' CHECK (condition IN ('completed', 'any-terminal')),
  artifact_roles_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_deps_upstream
  ON task_dependencies (depends_on_task_id);

-- 6. Per-attempt execution ledger (tracks Windows PID + CreationTime for orphan cleanup)
CREATE TABLE IF NOT EXISTS task_attempts (
  attempt_id            TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  attempt_no            INTEGER NOT NULL CHECK (attempt_no >= 1),
  agent_id              TEXT NOT NULL REFERENCES agents(agent_id),
  adapter_type          TEXT NOT NULL,
  worker_pid            INTEGER,
  worker_creation_time  TEXT,
  job_object_name       TEXT,
  status                TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'timed_out', 'canceled', 'crashed')),
  exit_code             INTEGER,
  error_code            TEXT,
  error_message         TEXT,
  started_at            TEXT NOT NULL,
  ended_at              TEXT,
  UNIQUE (task_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS idx_attempts_running
  ON task_attempts (status, started_at);

-- 7. Unified Task Messages (8 canonical payload kinds)
CREATE TABLE IF NOT EXISTS messages (
  message_id       TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  trace_id         TEXT NOT NULL,
  seq_no           INTEGER NOT NULL CHECK (seq_no >= 1),
  direction        TEXT NOT NULL CHECK (direction IN ('orchestrator->agent', 'agent->orchestrator', 'user->orchestrator', 'orchestrator->user')),
  sender_id        TEXT NOT NULL,
  recipient_id     TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN (
                     'text', 'file', 'code_patch', 'command_result',
                     'structured_json', 'error', 'progress', 'approval_request'
                   )),
  idempotency_key  TEXT,
  payload_json     TEXT NOT NULL,
  artifact_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL,
  UNIQUE (task_id, seq_no)
);

CREATE INDEX IF NOT EXISTS idx_messages_trace
  ON messages (trace_id, created_at);

-- 8. Content-addressed Local Artifact Vault metadata
CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id           TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
  trace_id              TEXT NOT NULL,
  name                  TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('text', 'file', 'code_patch', 'command_log', 'structured_json', 'report', 'context_pack')),
  mime_type             TEXT NOT NULL,
  byte_size             INTEGER NOT NULL CHECK (byte_size >= 0),
  sha256                TEXT NOT NULL CHECK (length(sha256) = 64),
  storage_rel_path      TEXT NOT NULL,
  source_type           TEXT NOT NULL CHECK (source_type IN ('agent_output', 'user_upload', 'workspace_snapshot', 'mcp_tool', 'command_log', 'orchestrator')),
  source_uri            TEXT,
  producer_agent_id     TEXT NOT NULL,
  permission_scope_json TEXT NOT NULL,
  summary               TEXT,
  created_at            TEXT NOT NULL,
  expires_at            TEXT
);

CREATE INDEX IF NOT EXISTS idx_artifacts_task
  ON artifacts (task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_sha256
  ON artifacts (sha256);

-- 9. Approval Tickets (High-danger action human gate)
CREATE TABLE IF NOT EXISTS approvals (
  approval_id                TEXT PRIMARY KEY,
  task_id                    TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  trace_id                   TEXT NOT NULL,
  requested_by_agent_id      TEXT NOT NULL,
  danger_level               TEXT NOT NULL CHECK (danger_level IN ('L1_WORKSPACE_WRITE', 'L2_EXEC_LOCAL', 'L3_SYSTEM_OR_NETWORK')),
  action_summary             TEXT NOT NULL,
  requested_permissions_json TEXT NOT NULL,
  preview_artifact_id        TEXT REFERENCES artifacts(artifact_id),
  status                     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'canceled')),
  decided_by                 TEXT,
  decision_reason            TEXT,
  created_at                 TEXT NOT NULL,
  expires_at                 TEXT NOT NULL,
  decided_at                 TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_pending
  ON approvals (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_approvals_task
  ON approvals (task_id, created_at);

-- 10. Append-only Event Bus / Transactional Outbox (backs SSE Last-Event-ID replay)
CREATE TABLE IF NOT EXISTS events (
  event_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id      TEXT NOT NULL,
  task_id       TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
  event_type    TEXT NOT NULL,
  actor_type    TEXT NOT NULL CHECK (actor_type IN (
                  'user', 'master_agent', 'orchestrator', 'adapter',
                  'worker_agent', 'permission_service', 'watchdog', 'system'
                )),
  actor_id      TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_trace
  ON events (trace_id, event_id);
CREATE INDEX IF NOT EXISTS idx_events_task
  ON events (task_id, event_id);

-- 11. Immutable Security & Permission Audit Log
CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id      TEXT,
  task_id       TEXT,
  actor_id      TEXT NOT NULL,
  action        TEXT NOT NULL,
  resource      TEXT NOT NULL,
  decision      TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'require_approval', 'redacted', 'killed')),
  reason        TEXT NOT NULL,
  detail_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_audit_decision
  ON audit_logs (decision, created_at);

INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
VALUES ('0001_initial_contracts', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'Initial Stage 0 multi-agent gateway contracts and state machine');
