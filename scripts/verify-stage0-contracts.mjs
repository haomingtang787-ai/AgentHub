import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const root = process.argv[2];
if (!root) {
  throw new Error('Usage: node verify-stage0-contracts.mjs <workspace-root>');
}

const readJson = (relPath) =>
  JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'));

const agentCardSchema = readJson('contracts/agent-card.schema.json');
const taskSchema = readJson('contracts/task.schema.json');
const msgArtifactSchema = readJson('contracts/message-artifact.schema.json');
const gatewayCfg = readJson('config/gateway.example.json');
const agentsTpl = readJson('config/agents.example.json');
const ddl = fs.readFileSync(path.join(root, 'contracts/sqlite-schema.sql'), 'utf8');

// 1. Verify schema contract completeness
assert.equal(agentCardSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
assert.equal(taskSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
assert.equal(msgArtifactSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
assert.equal(gatewayCfg.bind.host, '127.0.0.1');
assert.equal(gatewayCfg.bind.allow_non_loopback, false);

// 2. Verify every template Agent Card satisfies top-level required fields & adapter coverage
const requiredCardKeys = agentCardSchema.required;
const seenAdapters = new Set();
for (const card of agentsTpl.agents) {
  for (const key of requiredCardKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(card, key), `Card ${card.agent_id} missing required key: ${key}`);
  }
  assert.equal(card.enabled, false, `Template card ${card.agent_id} must default to enabled:false`);
  assert.equal(card.location.host, '127.0.0.1', `Card ${card.agent_id} must bind to 127.0.0.1`);
  seenAdapters.add(card.adapter_type);
}
for (const expectedAdapter of ['win-cli', 'http-api', 'mcp-agent', 'watch-folder']) {
  assert.ok(seenAdapters.has(expectedAdapter), `Missing template adapter type: ${expectedAdapter}`);
}

// 3. Verify all 8 message kinds exist in message-artifact.schema.json
const messageKinds = msgArtifactSchema.$defs.MessageEnvelope.properties.kind.enum;
assert.deepEqual(
  [...messageKinds].sort(),
  ['approval_request', 'code_patch', 'command_result', 'error', 'file', 'progress', 'structured_json', 'text']
);

// 4. Verify all 7 canonical task statuses exist in task.schema.json
const taskStatuses = taskSchema.properties.status.enum;
assert.deepEqual(
  taskStatuses,
  ['submitted', 'working', 'input-required', 'waiting-approval', 'completed', 'failed', 'canceled']
);

// 5. Execute SQLite DDL in memory & test constraints + state-machine trigger
const db = new DatabaseSync(':memory:');
db.exec(ddl);

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((r) => r.name);

const expectedTables = [
  'agents',
  'approvals',
  'artifacts',
  'audit_logs',
  'context_packs',
  'events',
  'messages',
  'schema_migrations',
  'task_attempts',
  'task_dependencies',
  'tasks',
];
assert.deepEqual(tables, expectedTables, 'SQLite table list mismatch');

const now = new Date().toISOString();
db.prepare(`
  INSERT INTO agents (
    agent_id, name, version, role, adapter_type, danger_level,
    max_concurrent, card_json, card_sha256, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run('agent-test', 'Test Agent', '1.0.0', 'worker', 'win-cli', 'L0_READ_ONLY', 1, '{}', '0'.repeat(64), now, now);

const insertTask = db.prepare(`
  INSERT INTO tasks (
    task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
    goal, acceptance_criteria_json, assigned_agent_id, skill_id, requester_agent_id,
    retry_policy_json, deadline_at, required_permissions_json, current_step_json,
    created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

insertTask.run(
  'tsk_root00000001', null, 'tsk_root00000001', 'trc_000000000001', 'spn_00000001', 'idem-root-0001',
  'Verify state machine', '[]', 'agent-test', 'test.skill', 'user',
  '{"max_attempts":2}', now, '{}', '{}', now, now
);

// 5a. Duplicate idempotency_key within same root_task_id must fail
assert.throws(
  () => insertTask.run(
    'tsk_root00000002', null, 'tsk_root00000001', 'trc_000000000001', 'spn_00000002', 'idem-root-0001',
    'Duplicate task', '[]', 'agent-test', 'test.skill', 'user',
    '{"max_attempts":2}', now, '{}', '{}', now, now
  ),
  /UNIQUE constraint failed/
);

// 5b. Self dependency must fail
assert.throws(
  () => db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)').run(
    'tsk_root00000001', 'tsk_root00000001'
  ),
  /CHECK constraint failed/
);

// 5c. Illegal transition: submitted -> completed must fail
assert.throws(
  () => db.prepare("UPDATE tasks SET status = 'completed' WHERE task_id = 'tsk_root00000001'").run(),
  /ILLEGAL_STATE_TRANSITION/
);

// 5d. Legal path: submitted -> working -> input-required -> submitted -> working -> waiting-approval -> failed -> submitted -> working -> completed
for (const nextStatus of [
  'working',
  'input-required',
  'submitted',
  'working',
  'waiting-approval',
  'failed',
  'submitted',
  'working',
  'completed',
]) {
  db.prepare('UPDATE tasks SET status = ? WHERE task_id = ?').run(nextStatus, 'tsk_root00000001');
}

// 5e. Terminal transition: completed -> working must fail
assert.throws(
  () => db.prepare("UPDATE tasks SET status = 'working' WHERE task_id = 'tsk_root00000001'").run(),
  /ILLEGAL_STATE_TRANSITION/
);

// 5f. Terminal transition: canceled -> submitted must fail
insertTask.run(
  'tsk_cancel000001', 'tsk_root00000001', 'tsk_root00000001', 'trc_000000000001', 'spn_00000003', 'idem-cancel-0001',
  'Verify cancel terminal guard', '[]', 'agent-test', 'test.skill', 'orchestrator',
  '{"max_attempts":1}', now, '{}', '{}', now, now
);
db.prepare("UPDATE tasks SET status = 'canceled' WHERE task_id = 'tsk_cancel000001'").run();
assert.throws(
  () => db.prepare("UPDATE tasks SET status = 'submitted' WHERE task_id = 'tsk_cancel000001'").run(),
  /ILLEGAL_STATE_TRANSITION/
);

console.log(JSON.stringify({
  sqlite_version: db.prepare('SELECT sqlite_version() AS v').get().v,
  tables_verified: tables.length,
  adapter_templates_verified: seenAdapters.size,
  message_kinds_verified: messageKinds.length,
  task_statuses_verified: taskStatuses.length,
  state_machine_checks: 'passed'
}));
