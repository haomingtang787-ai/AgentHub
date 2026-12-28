import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { startGateway } from '../src/main.mjs';
import { newId, nowIso } from '../src/core/ids.mjs';

const TEST_PORT = 18940;
const TEST_MCP_PORT = 18941;
const MOCK_HTTP_AGENT_PORT = 18945;
const TEST_DATA_DIR = path.win32.resolve('d:\\Desktop\\学习\\gemini\\data-verify-stage4');

process.env.GATEWAY_PORT = String(TEST_PORT);
process.env.GATEWAY_MCP_PORT = String(TEST_MCP_PORT);
process.env.GATEWAY_DATA_DIR = TEST_DATA_DIR;
process.env.NO_PROXY = '127.0.0.1,localhost,::1';
process.env.TEST_HTTP_HMAC_KEY = 'local-test-http-hmac-secret-01';
process.env.TEST_FOLDER_HMAC_KEY = 'local-test-folder-hmac-secret-02';

if (fs.existsSync(TEST_DATA_DIR)) {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
}

function httpJson(method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: urlPath,
        method,
        headers: payload ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length } : {},
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForTaskStatus(taskId, statuses, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await httpJson('GET', `/api/tasks/${taskId}`);
    if (statuses.includes(res.json?.task?.status)) return res.json;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timeout waiting for ${taskId} to reach [${statuses.join(',')}]`);
}

function startMockLocalHttpAgent() {
  const jobs = new Map();
  let hmacVerifiedCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/tasks') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        const ts = req.headers['x-lag-timestamp'] || '';
        const sig = req.headers['x-lag-signature'] || '';
        const expected = crypto
          .createHmac('sha256', process.env.TEST_HTTP_HMAC_KEY)
          .update(`${ts}.`)
          .update(rawBuf)
          .digest('hex');
        if (sig !== expected) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'INVALID_HMAC' }));
          return;
        }
        hmacVerifiedCount += 1;
        const body = JSON.parse(rawBuf.toString('utf8'));
        jobs.set(body.task_id, { polls: 0, goal: body.goal });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: body.task_id, status: 'working', poll_url: `/tasks/${body.task_id}` }));
      });
      return;
    }
    const m = req.url.match(/^\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && m) {
      const job = jobs.get(m[1]);
      if (!job) { res.writeHead(404); res.end(); return; }
      job.polls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (job.polls < 2) {
        res.end(JSON.stringify({ status: 'working', current_step: { step_name: 'processing_http', progress_pct: 60 } }));
      } else {
        res.end(JSON.stringify({
          status: 'completed',
          summary: 'HTTP API async task completed',
          data: { reply: `HTTP verified: ${job.goal}`, verdict: 'approved' },
        }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(MOCK_HTTP_AGENT_PORT, '127.0.0.1', () => {
      resolve({ server, getHmacCount: () => hmacVerifiedCount, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

async function run() {
  const mockHttp = await startMockLocalHttpAgent();
  const watchRoot = path.win32.join(TEST_DATA_DIR, 'watch-agent');
  const inboxDir = path.win32.join(watchRoot, 'inbox');
  const outboxDir = path.win32.join(watchRoot, 'outbox');
  const procDir = path.win32.join(watchRoot, 'processing');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.mkdirSync(procDir, { recursive: true });

  // Simulate external closed/legacy watch-folder agent polling inbox -> writing signed outbox result
  const folderSimTimer = setInterval(() => {
    try {
      const files = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.task.json'));
      for (const f of files) {
        const full = path.win32.join(inboxDir, f);
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        const payload = raw.payload || raw;
        fs.unlinkSync(full);

        const outTxtName = `${payload.task_id}-deliverable.txt`;
        fs.writeFileSync(path.win32.join(outboxDir, outTxtName), `Processed by folder agent: ${payload.goal}`, 'utf8');

        const resultBody = {
          status: 'completed',
          summary: `Folder agent processed ${payload.task_id}`,
          output_files: [outTxtName],
          verdict: 'completed',
        };
        const sig = crypto
          .createHmac('sha256', process.env.TEST_FOLDER_HMAC_KEY)
          .update(JSON.stringify(resultBody, null, 2), 'utf8')
          .digest('hex');
        const tmpOut = path.win32.join(outboxDir, `${payload.task_id}.result.json.tmp`);
        const finalOut = path.win32.join(outboxDir, `${payload.task_id}.result.json`);
        fs.writeFileSync(tmpOut, JSON.stringify({ payload: resultBody, hmac_sha256: sig }, null, 2), 'utf8');
        fs.renameSync(tmpOut, finalOut);
      }
    } catch { /* ignore transient lock */ }
  }, 150);

  const gw = await startGateway({
    agentsConfigPath: path.win32.resolve('d:\\Desktop\\学习\\gemini\\config\\agents.offline-test.json'),
    mirrorStdout: false,
  });

  try {
    // -------------------------------------------------------------------------
    // 1. Register & Test ALL 3 Additional Windows Adapters (http-api, mcp-agent, watch-folder)
    // -------------------------------------------------------------------------
    const baseCommon = {
      schema_version: '1.0.0',
      version: '1.0.0',
      role: 'worker',
      enabled: true,
      timeouts: { default_task_timeout_ms: 20000, max_task_timeout_ms: 60000, heartbeat_interval_ms: 1000, heartbeat_miss_limit: 3 },
      concurrency: { max_concurrent_tasks: 2, queue_policy: 'wait', rate_limit_per_min: 30 },
      path_policy: { allowed_read_paths: [TEST_DATA_DIR], allowed_write_paths: [TEST_DATA_DIR], denied_paths: ['C:\\Windows'], symlink_policy: 'deny' },
      danger_level: 'L0_READ_ONLY',
      approval_policy: { require_approval_from_level: 'L2_EXEC_LOCAL', auto_approve_skills: ['http.run', 'mcp.analyze', 'folder.process'] },
      context_budget: { max_input_tokens: 4000, max_input_bytes: 16384, max_artifact_count: 4, allow_raw_files: false },
    };

    gw.registryService.registerAgentCard({
      ...baseCommon,
      agent_id: 'test-http-agent',
      name: 'Test HTTP API Agent',
      adapter_type: 'http-api',
      location: { host: '127.0.0.1', working_dir: TEST_DATA_DIR, endpoint_url: `http://127.0.0.1:${MOCK_HTTP_AGENT_PORT}` },
      startup: { mode: 'external-managed', ready_check: { type: 'http-get', target: '/health', expected_status: 200, interval_ms: 5000, timeout_ms: 2000 }, startup_timeout_ms: 5000, shutdown_grace_ms: 2000 },
      capabilities: ['http-test'],
      skills: [{ skill_id: 'http.run', name: 'HTTP Run', description: 'Async HTTP test', input_schema: { type: 'object' }, output_schema: { type: 'object' }, idempotent: true, danger_level: 'L0_READ_ONLY' }],
      auth: { type: 'hmac-local', credential_ref: 'TEST_HTTP_HMAC_KEY' },
    });

    gw.registryService.registerAgentCard({
      ...baseCommon,
      agent_id: 'test-mcp-agent',
      name: 'Test MCP Stdio Agent',
      adapter_type: 'mcp-agent',
      location: { host: '127.0.0.1', working_dir: 'd:\\Desktop\\学习\\gemini', executable_path: process.execPath },
      startup: {
        mode: 'on-demand',
        command: process.execPath,
        args: ['d:\\Desktop\\学习\\gemini\\workers\\test-mcp-agent-server.mjs'],
        ready_check: { type: 'mcp-ping', target: 'tools/list', interval_ms: 5000, timeout_ms: 5000 },
        startup_timeout_ms: 5000,
        shutdown_grace_ms: 2000,
      },
      capabilities: ['mcp-test'],
      skills: [{ skill_id: 'mcp.analyze', name: 'MCP Analyze', description: 'Stdio MCP test', input_schema: { type: 'object' }, output_schema: { type: 'object' }, idempotent: true, danger_level: 'L0_READ_ONLY' }],
      auth: { type: 'none' },
    });

    gw.registryService.registerAgentCard({
      ...baseCommon,
      agent_id: 'test-folder-agent',
      name: 'Test Watch-Folder Agent',
      adapter_type: 'watch-folder',
      location: { host: '127.0.0.1', working_dir: watchRoot, watch_dirs: { inbox_dir: inboxDir, outbox_dir: outboxDir, processing_dir: procDir } },
      startup: { mode: 'external-managed', ready_check: { type: 'folder-writable', target: inboxDir, interval_ms: 5000, timeout_ms: 2000 }, startup_timeout_ms: 5000, shutdown_grace_ms: 2000 },
      capabilities: ['folder-test'],
      skills: [{ skill_id: 'folder.process', name: 'Folder Process', description: 'Watch folder test', input_schema: { type: 'object' }, output_schema: { type: 'object' }, idempotent: true, danger_level: 'L0_READ_ONLY' }],
      auth: { type: 'hmac-local', credential_ref: 'TEST_FOLDER_HMAC_KEY' },
    });

    await gw.orchestrator.runHealthChecks();
    for (const id of ['test-http-agent', 'test-mcp-agent', 'test-folder-agent']) {
      const a = gw.registryService.getAgent(id);
      assert.equal(a.health_status, 'healthy', `Adapter ${id} unhealthy: ${a.last_health_detail}`);
    }

    // Execute real tasks across all 3 adapters in parallel!
    const [tHttp, tMcp, tFolder] = await Promise.all([
      httpJson('POST', '/api/tasks', { goal: 'Verify HTTP async HMAC adapter', assigned_agent_id: 'test-http-agent', skill_id: 'http.run' }),
      httpJson('POST', '/api/tasks', { goal: 'Verify MCP stdio agent adapter', assigned_agent_id: 'test-mcp-agent', skill_id: 'mcp.analyze' }),
      httpJson('POST', '/api/tasks', { goal: 'Verify Watch-Folder HMAC adapter', assigned_agent_id: 'test-folder-agent', skill_id: 'folder.process' }),
    ]);

    const [doneHttp, doneMcp, doneFolder] = await Promise.all([
      waitForTaskStatus(tHttp.json.task.task_id, ['completed']),
      waitForTaskStatus(tMcp.json.task.task_id, ['completed']),
      waitForTaskStatus(tFolder.json.task.task_id, ['completed']),
    ]);
    assert.equal(mockHttp.getHmacCount(), 1, 'HTTP adapter must pass verified HMAC signature');
    assert.ok(doneFolder.artifacts.some((a) => a.name.endsWith('-deliverable.txt')), 'Watch-folder adapter must ingest output file artifact');

    // -------------------------------------------------------------------------
    // 2. Conditional DAG Branching (true branch runs, false branch skipped, merge completes!)
    // -------------------------------------------------------------------------
    const condParent = await httpJson('POST', '/api/tasks', {
      goal: 'Conditional branching root',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.accept',
    });
    const condRoot = await waitForTaskStatus(condParent.json.task.task_id, ['completed']);
    const children = gw.taskService.commitChildDag({
      parentTaskId: condRoot.task.task_id,
      requesterAgentId: 'orchestrator',
      planSteps: [
        { step_key: 'source', goal: 'Produce verdict=approved', assigned_agent_id: 'test-http-agent', skill_id: 'http.run', depends_on: [] },
        {
          step_key: 'branch_true',
          goal: 'Runs when verdict == approved',
          assigned_agent_id: 'test-mcp-agent',
          skill_id: 'mcp.analyze',
          depends_on: [{ step_key: 'source', condition: 'completed', when: { field: 'verdict', equals: 'approved' } }],
        },
        {
          step_key: 'branch_false',
          goal: 'Skipped when verdict == rejected',
          assigned_agent_id: 'test-mcp-agent',
          skill_id: 'mcp.analyze',
          depends_on: [{ step_key: 'source', condition: 'completed', when: { field: 'verdict', equals: 'rejected' } }],
        },
        {
          step_key: 'merge',
          goal: 'Merge after either branch reaches terminal',
          assigned_agent_id: 'test-folder-agent',
          skill_id: 'folder.process',
          depends_on: [
            { step_key: 'branch_true', condition: 'any-terminal' },
            { step_key: 'branch_false', condition: 'any-terminal' },
          ],
        },
      ],
    });
    const byKey = {
      source: children[0].task_id,
      branch_true: children[1].task_id,
      branch_false: children[2].task_id,
      merge: children[3].task_id,
    };
    const mergeDone = await waitForTaskStatus(byKey.merge, ['completed'], 15000);
    assert.equal((await httpJson('GET', `/api/tasks/${byKey.branch_true}`)).json.task.status, 'completed');
    assert.equal((await httpJson('GET', `/api/tasks/${byKey.branch_false}`)).json.task.status, 'canceled');
    assert.equal(mergeDone.task.status, 'completed');

    // -------------------------------------------------------------------------
    // 3. Content-Fingerprint Deduplication & Context Condensation
    // -------------------------------------------------------------------------
    const dup1 = await httpJson('POST', '/api/tasks', {
      goal: '  Check   dedup   fingerprint  ',
      assigned_agent_id: 'test-http-agent',
      skill_id: 'http.run',
      dedupe_window_ms: 15000,
    });
    const dup2 = await httpJson('POST', '/api/tasks', {
      goal: 'check dedup fingerprint',
      assigned_agent_id: 'test-http-agent',
      skill_id: 'http.run',
      dedupe_window_ms: 15000,
    });
    assert.equal(dup2.status, 200);
    assert.equal(dup2.json.deduplicated, true);
    assert.equal(dup2.json.dedupe_reason, 'content_fingerprint');
    assert.equal(dup2.json.task.task_id, dup1.json.task.task_id);

    const hugeGoal = `Goal Header\n${'filler prose line '.repeat(400)}\n- Important bullet item SHA: abcdef123456`;
    const pack = gw.contextService.buildContextPack({
      task: { ...doneHttp.task, goal: hugeGoal },
      agentCard: {
        ...gw.registryService.getAgent('test-http-agent').card,
        context_budget: { max_input_tokens: 500, max_input_bytes: 1500, max_artifact_count: 2 },
      },
      upstreamTasks: [],
    });
    assert.ok(pack.summary_text.includes('CONDENSED_BY_CONTEXT_BUDGET'), 'Context condensation marker expected');
    assert.ok(pack.byte_size <= 2200, 'Condensed context pack must respect tight budget');

    // -------------------------------------------------------------------------
    // 4. Watchdog Deadlock Detector (simulated runtime dependency cycle)
    // -------------------------------------------------------------------------
    const ts = nowIso();
    const d1 = newId('tsk');
    const d2 = newId('tsk');
    const trc = newId('trc');
    const ins = gw.db.prepare(`
      INSERT INTO tasks (
        task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
        goal, acceptance_criteria_json, assigned_agent_id, skill_id, requester_agent_id,
        status, schedule_state, retry_policy_json, attempt_count, deadline_at,
        required_permissions_json, current_step_json, version, created_at, updated_at
      ) VALUES (?, NULL, ?, ?, ?, ?, 'Deadlock node', '[]', 'test-http-agent', 'http.run', 'user',
        'submitted', 'waiting_deps', '{"max_attempts":1}', 0, ?, '{}', '{}', 1, ?, ?)
    `);
    ins.run(d1, d1, trc, newId('spn'), `dl1-${Date.now()}`, new Date(Date.now() + 60000).toISOString(), ts, ts);
    ins.run(d2, d2, trc, newId('spn'), `dl2-${Date.now()}`, new Date(Date.now() + 60000).toISOString(), ts, ts);
    gw.db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)').run(d1, d2);
    gw.db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)').run(d2, d1);

    const diagRes = await httpJson('GET', '/api/diagnostics/deadlocks');
    assert.equal(diagRes.status, 200);
    // Watchdog tick may have already caught & failed them, OR diagRes caught them — either way both MUST end failed(DEADLOCK_DETECTED)!
    const tD1 = (await httpJson('GET', `/api/tasks/${d1}`)).json.task;
    const tD2 = (await httpJson('GET', `/api/tasks/${d2}`)).json.task;
    assert.equal(tD1.status, 'failed');
    assert.equal(tD1.last_error.error_code, 'DEADLOCK_DETECTED');
    assert.equal(tD2.status, 'failed');
    assert.equal(tD2.last_error.error_code, 'DEADLOCK_DETECTED');

    // -------------------------------------------------------------------------
    // 5. Per-Room Participant Toggle & Room Delete API
    // -------------------------------------------------------------------------
    const tmpRoom = await httpJson('POST', '/api/rooms', { title: 'Temp Toggle Room' });
    assert.equal(tmpRoom.status, 201);
    const tid = tmpRoom.json.room.room_id;
    const toggled = await httpJson('PATCH', `/api/rooms/${tid}/participants/mvp-reviewer-cli`, { enabled: false });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.json.room.participants.find((p) => p.agent_id === 'mvp-reviewer-cli').enabled, false);
    const delRoom = await httpJson('DELETE', `/api/rooms/${tid}`);
    assert.equal(delRoom.status, 200);
    assert.equal(delRoom.json.deleted, true);

    console.log(JSON.stringify({
      ok: true,
      adapters_verified: {
        http_api: { status: doneHttp.task.status, hmac_verified: true },
        mcp_agent: { status: doneMcp.task.status, stdio_mcp_rpc: true },
        watch_folder: { status: doneFolder.task.status, artifacts: doneFolder.artifacts.map((a) => a.name) },
      },
      conditional_dag_branching: {
        true_branch: 'completed',
        false_branch: 'canceled (branch_skipped)',
        merge_node: 'completed',
      },
      content_fingerprint_dedup: true,
      context_condensation: { byte_size: pack.byte_size, condensed: true },
      deadlock_detector: { d1: tD1.last_error.error_code, d2: tD2.last_error.error_code },
      room_toggle_and_delete: true,
    }, null, 2));
  } finally {
    clearInterval(folderSimTimer);
    await gw.stop();
    await mockHttp.close();
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error('STAGE4_FAILED:', err.stack || err.message);
  process.exit(1);
});
