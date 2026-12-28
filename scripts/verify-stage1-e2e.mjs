import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { startGateway } from '../src/main.mjs';
import { isSameWindowsProcessAlive, getWindowsProcessInfo } from '../src/adapters/windows-process.mjs';
import { newId, nowIso } from '../src/core/ids.mjs';

const TEST_PORT = 18890;
const TEST_MCP_PORT = 18891;
const TEST_DATA_DIR = path.win32.resolve('d:\\Desktop\\学习\\gemini\\data-verify-stage1');

process.env.GATEWAY_PORT = String(TEST_PORT);
process.env.GATEWAY_MCP_PORT = String(TEST_MCP_PORT);
process.env.GATEWAY_DATA_DIR = TEST_DATA_DIR;
process.env.NO_PROXY = '127.0.0.1,localhost,::1';

if (fs.existsSync(TEST_DATA_DIR)) {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
}

function httpJson(method, urlPath, body = null, { port = TEST_PORT, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length } : {}),
          ...headers,
        },
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout on ${method} ${urlPath}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForTaskStatus(taskId, expectedStatuses, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await httpJson('GET', `/api/tasks/${taskId}`);
    assert.equal(res.status, 200);
    if (expectedStatuses.includes(res.json.task.status)) {
      return res.json;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const last = await httpJson('GET', `/api/tasks/${taskId}`);
  throw new Error(`Timed out waiting for ${taskId} to reach [${expectedStatuses.join(',')}]; current=${last.json?.task?.status}`);
}

function collectSseEvents(urlPath) {
  const received = [];
  let req;
  const start = () => new Promise((resolve) => {
    req = http.get({ hostname: '127.0.0.1', port: TEST_PORT, path: urlPath }, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            try { received.push(JSON.parse(dataLine.slice(6))); } catch { /* ignore */ }
          }
        }
      });
      resolve();
    });
    req.on('error', () => {});
  });
  const stop = () => { try { req?.destroy(); } catch { /* ignore */ } };
  return { start, stop, received };
}

async function run() {
  const report = {};
  const gw = await startGateway({
    agentsConfigPath: path.win32.resolve('d:\\Desktop\\学习\\gemini\\config\\agents.offline-test.json'),
    mirrorStdout: false,
  });

  try {
    // -------------------------------------------------------------------------
    // 1. Verify Web Dashboard static HTML & Health API & Offline Agent Probes
    // -------------------------------------------------------------------------
    const htmlRes = await httpJson('GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('AgentHub'), 'Web dashboard HTML missing AgentHub title');

    const healthRes = await httpJson('GET', '/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);

    const agentsRes = await httpJson('GET', '/api/agents');
    const agents = agentsRes.json.agents;
    const byId = Object.fromEntries(agents.map((a) => [a.agent_id, a]));
    for (const id of ['mvp-master-cli', 'mvp-planner-cli', 'mvp-reviewer-cli']) {
      assert.ok(byId[id], `Missing registered agent: ${id}`);
      assert.equal(byId[id].health_status, 'healthy', `Agent ${id} probe failed: ${byId[id].last_health_detail}`);
    }
    report.cli_health_probes = Object.fromEntries(
      agents.map((a) => [a.agent_id, `${a.health_status} (${a.last_health_detail})`])
    );

    // -------------------------------------------------------------------------
    // 1b. Verify Group Chat Room: MCP gateway.ask_agent + <<CALL>> Handoff + @all Broadcast
    // -------------------------------------------------------------------------
    const roomsRes = await httpJson('GET', '/api/rooms');
    assert.equal(roomsRes.status, 200);
    const defaultRoomId = roomsRes.json.rooms[0].room_id;
    assert.equal(roomsRes.json.rooms[0].auto_synthesize, false, 'Default room must disable automatic synthesis until user requests it');

    // Test MCP synchronous cross-agent call (Master calls Planner via gateway.ask_agent!)
    const mcpPost = await httpJson('POST', `/api/rooms/${defaultRoomId}/messages`, {
      text: '[TEST_MCP_ASK] 请主控通过 MCP 调用 planner 协助审查',
    });
    assert.equal(mcpPost.status, 202);
    for (let i = 0; i < 60; i += 1) {
      const rd = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
      if ((rd.json.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const afterMcpRoom = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
    const mcpRoundMsgs = afterMcpRoom.json.messages.filter((m) => m.round_id === mcpPost.json.round_id);
    assert.ok(mcpRoundMsgs.some((m) => m.kind === 'handoff' && m.sender_id === 'mvp-master-cli' && m.target_agent_id === 'mvp-planner-cli'), 'Expected MCP handoff message');
    assert.ok(mcpRoundMsgs.some((m) => m.kind === 'chat' && m.sender_id === 'mvp-planner-cli'), 'Expected planner reply');
    assert.ok(mcpRoundMsgs.some((m) => m.kind === 'chat' && m.sender_id === 'mvp-master-cli' && m.content.includes('MCP')), 'Expected master final reply incorporating planner output');

    // Test @all broadcast WITHOUT unwanted automatic synthesis (default behavior)
    const allPost = await httpJson('POST', `/api/rooms/${defaultRoomId}/messages`, {
      text: '@all 请各位分别发表一句简短意见',
    });
    assert.equal(allPost.status, 202);
    for (let i = 0; i < 60; i += 1) {
      const rd = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
      if ((rd.json.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const afterAllRoom = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
    const allMsgs = afterAllRoom.json.messages.filter((m) => m.round_id === allPost.json.round_id);
    assert.ok(allMsgs.some((m) => m.sender_id === 'mvp-planner-cli'), 'Expected planner in @all');
    assert.ok(allMsgs.some((m) => m.sender_id === 'mvp-reviewer-cli'), 'Expected reviewer in @all');
    assert.ok(!allMsgs.some((m) => m.kind === 'synthesis'), 'Must NOT auto-synthesize when auto_synthesize is false');

    // Test on-demand manual synthesis (`POST /api/rooms/:id/synthesize`)
    const synthPost = await httpJson('POST', `/api/rooms/${defaultRoomId}/synthesize`, { note: '提炼要点' });
    assert.equal(synthPost.status, 202);
    for (let i = 0; i < 60; i += 1) {
      const rd = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
      if ((rd.json.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const afterSynthRoom = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
    const synthMsgs = afterSynthRoom.json.messages.filter((m) => m.round_id === synthPost.json.round_id);
    assert.ok(synthMsgs.some((m) => m.kind === 'synthesis' && m.sender_id === 'mvp-master-cli'), 'Expected on-demand manual synthesis');

    // Test <<CALL @planner>> handoff + patch artifact extraction (with optional auto_synthesize toggled on explicitly)
    await httpJson('PATCH', `/api/rooms/${defaultRoomId}`, { auto_synthesize: true });
    const handoffPost = await httpJson('POST', `/api/rooms/${defaultRoomId}/messages`, {
      text: '[TEST_HANDOFF] 请主控拆解后交棒给 planner 并自动汇总',
    });
    assert.equal(handoffPost.status, 202);
    for (let i = 0; i < 60; i += 1) {
      const rd = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
      if ((rd.json.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const afterHandoffRoom = await httpJson('GET', `/api/rooms/${defaultRoomId}`);
    const handoffMsgs = afterHandoffRoom.json.messages.filter((m) => m.round_id === handoffPost.json.round_id);
    assert.ok(handoffMsgs.some((m) => m.kind === 'handoff' && m.target_agent_id === 'mvp-planner-cli'), 'Expected <<CALL>> handoff');
    assert.ok(handoffMsgs.some((m) => m.sender_id === 'mvp-planner-cli' && (m.artifact_refs || []).length >= 1), 'Expected diff artifact extracted');
    assert.ok(handoffMsgs.some((m) => m.kind === 'synthesis' && m.sender_id === 'mvp-master-cli'), 'Expected opt-in auto-synthesis');
    await httpJson('PATCH', `/api/rooms/${defaultRoomId}`, { auto_synthesize: false });

    report.group_chat_offline = {
      mcp_ask_agent_passed: true,
      call_directive_handoff_and_patch_artifact: true,
      broadcast_all_and_synthesis: true,
    };

    // -------------------------------------------------------------------------
    // 1c. Verify Stage 3: Approval-Gated Patch Apply & Rollback + Stats + Export + Workspace Validation
    // -------------------------------------------------------------------------
    const patchSandboxDir = path.win32.join(TEST_DATA_DIR, 'patch-sandbox');
    fs.mkdirSync(patchSandboxDir, { recursive: true });
    const targetDemoFile = path.win32.join(patchSandboxDir, 'calc.mjs');
    const origContent = 'export function add(a, b) {\r\n  return a + b;\r\n}\r\n';
    fs.writeFileSync(targetDemoFile, origContent, 'utf8');

    const diffText = [
      '--- a/calc.mjs',
      '+++ b/calc.mjs',
      '@@ -1,3 +1,6 @@',
      ' export function add(a, b) {',
      '+  if (typeof a !== "number" || typeof b !== "number") {',
      '+    throw new TypeError("numbers required");',
      '+  }',
      '   return a + b;',
      ' }',
    ].join('\n');

    // Create a dummy task + code_patch artifact
    const patchTaskRes = await httpJson('POST', '/api/tasks', {
      goal: 'Patch sandbox test',
      assigned_agent_id: 'mvp-planner-cli',
      skill_id: 'design.propose',
      input_payload: { target_file: 'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs' },
    });
    const patchArt = gw.artifactStore.putArtifact({
      taskId: patchTaskRes.json.task.task_id,
      traceId: patchTaskRes.json.task.trace_id,
      name: 'calc.patch',
      kind: 'code_patch',
      mimeType: 'text/x-diff; charset=utf-8',
      content: diffText,
      producerAgentId: 'mvp-reviewer-cli',
    });

    // Request L2 patch apply (dry-run checked, file NOT yet modified)
    const reqPatch = await httpJson('POST', '/api/patches/request', {
      artifact_id: patchArt.artifact_id,
      workspace_dir: patchSandboxDir,
      room_id: defaultRoomId,
    });
    assert.equal(reqPatch.status, 201);
    assert.equal(reqPatch.json.patch.status, 'pending_approval');
    assert.equal(fs.readFileSync(targetDemoFile, 'utf8'), origContent, 'File must remain untouched before approval');

    // Approve & apply patch -> file updated preserving CRLF!
    const applyRes = await httpJson('POST', `/api/patches/${reqPatch.json.patch.patch_app_id}/decide`, {
      decision: 'approved',
      reason: 'Verified dry-run in Stage 3 test',
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.patch.status, 'applied');
    const afterApply = fs.readFileSync(targetDemoFile, 'utf8');
    assert.ok(afterApply.includes('throw new TypeError("numbers required")'), 'Patch hunk must be applied');
    assert.ok(afterApply.includes('\r\n'), 'Original Windows CRLF line endings must be preserved');

    // 1-click Rollback -> restores exact original bytes!
    const rbRes = await httpJson('POST', `/api/patches/${reqPatch.json.patch.patch_app_id}/rollback`, {});
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.json.patch.status, 'rolled_back');
    assert.equal(fs.readFileSync(targetDemoFile, 'utf8'), origContent, 'Rollback must restore exact original file');

    // Room custom workspace security rejection (C:\Windows must be denied!)
    const badRoom = await httpJson('POST', '/api/rooms', {
      title: 'Malicious Room',
      workspace_dir: 'C:\\Windows',
    });
    assert.equal(badRoom.status, 403, 'Room targeting C:\\Windows must be denied');

    // Export room Markdown & query /api/stats
    const exportRes = await httpJson('GET', `/api/rooms/${defaultRoomId}/export`);
    assert.equal(exportRes.status, 200);
    assert.ok(exportRes.text.includes('# 多 Agent 协作群聊'), 'Room Markdown export missing heading');

    const statsRes = await httpJson('GET', '/api/stats');
    assert.equal(statsRes.status, 200);
    assert.ok(statsRes.json.total_handoffs >= 2, 'Stats should record cross-agent handoffs');

    report.stage3_offline = {
      patch_approval_apply_and_crlf_preserved: true,
      patch_rollback_exact_restore: true,
      room_malicious_workspace_blocked: true,
      room_export_bytes: exportRes.text.length,
      stats_handoffs: statsRes.json.total_handoffs,
    };

    // -------------------------------------------------------------------------
    // 2. Full MVP E2E Flow + Idempotency Dedup + SSE Stream + MCP Tool Calls
    // -------------------------------------------------------------------------
    const sse = collectSseEvents('/api/events?last_event_id=0');
    await sse.start();

    const idemKey = `e2e-normal-${Date.now()}`;
    const create1 = await httpJson('POST', '/api/tasks', {
      goal: '为本地 sample-app.mjs 增加参数校验并生成补丁审查验收',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      idempotency_key: idemKey,
      input_payload: {
        goal: '为本地 sample-app.mjs 增加参数校验并生成补丁审查验收',
        target_file: 'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs',
        simulate_mode: 'normal',
      },
    });
    assert.equal(create1.status, 201);
    assert.equal(create1.json.deduplicated, false);

    // Duplicate call with same idempotency_key MUST deduplicate
    const create2 = await httpJson('POST', '/api/tasks', {
      goal: '重复请求',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      idempotency_key: idemKey,
    });
    assert.equal(create2.status, 200);
    assert.equal(create2.json.deduplicated, true);
    assert.equal(create2.json.task.task_id, create1.json.task.task_id);

    const rootId = create1.json.task.task_id;
    const completedRoot = await waitForTaskStatus(rootId, ['completed'], 25000);
    assert.equal(completedRoot.task.status, 'completed');

    const graphRes = await httpJson('GET', `/api/tasks/${rootId}/graph`);
    assert.equal(graphRes.json.tasks.length, 4, 'Expected 4 tasks in DAG (root + plan + review + accept)');
    for (const t of graphRes.json.tasks) {
      assert.equal(t.status, 'completed', `Child task ${t.task_id} not completed: ${t.status}`);
    }

    // Verify all 5 deliverables exist in Artifact Vault & pass SHA-256 verification
    const artsRes = await httpJson('GET', `/api/artifacts?trace_id=${completedRoot.task.trace_id}`);
    const artNames = artsRes.json.artifacts.map((a) => a.name).sort();
    for (const expectedName of [
      'agent-a-proposal.md',
      'agent-b-review-report.md',
      'final-acceptance-report.md',
      'master-decomposition-plan.json',
      'sample-app.validation.patch',
    ]) {
      assert.ok(artNames.includes(expectedName), `Missing expected artifact: ${expectedName}`);
    }
    for (const art of artsRes.json.artifacts) {
      const readArt = await httpJson('GET', `/api/artifacts/${art.artifact_id}`);
      assert.equal(readArt.status, 200);
      assert.equal(readArt.json.metadata.sha256, art.sha256);
    }

    // Wait briefly for SSE flush and verify event sequence
    await new Promise((r) => setTimeout(r, 300));
    sse.stop();
    const traceEvents = sse.received.filter((e) => e.trace_id === completedRoot.task.trace_id);
    const evTypes = traceEvents.map((e) => e.event_type);
    for (const expectedEv of ['task.created', 'task.started', 'mcp.tool_called', 'dag.committed', 'artifact.created', 'task.completed']) {
      assert.ok(evTypes.includes(expectedEv), `SSE missing expected event type: ${expectedEv}`);
    }
    report.e2e_normal = {
      root_task_id: rootId,
      trace_id: completedRoot.task.trace_id,
      dag_nodes: graphRes.json.tasks.length,
      artifacts: artNames,
      sse_events_captured: traceEvents.length,
      idempotency_dedup: 'passed',
    };

    // -------------------------------------------------------------------------
    // 3. Input-Required Pause & Resume
    // -------------------------------------------------------------------------
    const inpRoot = await httpJson('POST', '/api/tasks', {
      goal: '验证 input-required 暂停与人工补参续跑',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      input_payload: { simulate_mode: 'input-required' },
    });
    const inpRootId = inpRoot.json.task.task_id;

    // Wait for Agent B child to reach input-required
    let pausedChild = null;
    for (let i = 0; i < 60; i += 1) {
      const g = await httpJson('GET', `/api/tasks/${inpRootId}/graph`);
      pausedChild = g.json.tasks.find((t) => t.status === 'input-required');
      if (pausedChild) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(pausedChild, 'Expected Agent B child to enter input-required state');
    assert.equal(pausedChild.lease_owner, null, 'Lease must be released while input-required');

    const supRes = await httpJson('POST', `/api/tasks/${pausedChild.task_id}/input`, {
      response_payload: { user_clarification: '严格校验并抛出 RangeError' },
      note: 'User confirmed strict RangeError policy',
    });
    assert.equal(supRes.status, 200);
    assert.equal(supRes.json.task.status, 'submitted');

    const inpDone = await waitForTaskStatus(inpRootId, ['completed'], 25000);
    assert.equal(inpDone.task.status, 'completed');
    report.input_required_resume = { root_task_id: inpRootId, paused_child: pausedChild.task_id, final_status: 'completed' };

    // -------------------------------------------------------------------------
    // 4. Waiting-Approval Gate (Reject -> Non-Retryable Failed; Approve -> Completed)
    // -------------------------------------------------------------------------
    const aprRejRoot = await httpJson('POST', '/api/tasks', {
      goal: '验证审批拒绝后不可重试终止',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      input_payload: { simulate_mode: 'approval' },
    });
    let pendingApr1 = null;
    for (let i = 0; i < 60; i += 1) {
      const a = await httpJson('GET', '/api/approvals?status=pending');
      pendingApr1 = a.json.approvals.find((x) => x.trace_id === aprRejRoot.json.task.trace_id);
      if (pendingApr1) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(pendingApr1, 'Expected pending approval ticket for L2 skill');

    // Verify self-approval by agent is strictly forbidden
    assert.throws(
      () => gw.taskService.decideApproval(pendingApr1.approval_id, { decision: 'approved', decidedBy: 'mvp-reviewer-cli' }),
      /Only a human user may decide approval tickets/
    );

    const rejDec = await httpJson('POST', `/api/approvals/${pendingApr1.approval_id}/decide`, {
      decision: 'rejected',
      reason: 'Deny L2 execution in reject test',
    });
    assert.equal(rejDec.status, 200);
    assert.equal(rejDec.json.task.status, 'failed');
    assert.equal(rejDec.json.task.last_error.error_code, 'APPROVAL_REJECTED');
    assert.equal(rejDec.json.task.last_error_retryable, false);

    const rejRootFinal = await waitForTaskStatus(aprRejRoot.json.task.task_id, ['failed'], 15000);
    assert.equal(rejRootFinal.task.status, 'failed');

    // Now test Approval -> Approved path
    const aprOkRoot = await httpJson('POST', '/api/tasks', {
      goal: '验证审批通过后继续完成全链路',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      input_payload: { simulate_mode: 'approval' },
    });
    let pendingApr2 = null;
    for (let i = 0; i < 60; i += 1) {
      const a = await httpJson('GET', '/api/approvals?status=pending');
      pendingApr2 = a.json.approvals.find((x) => x.trace_id === aprOkRoot.json.task.trace_id);
      if (pendingApr2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(pendingApr2, 'Expected second pending approval ticket');

    const okDec = await httpJson('POST', `/api/approvals/${pendingApr2.approval_id}/decide`, {
      decision: 'approved',
      reason: 'Human approved L2 verification',
    });
    assert.equal(okDec.status, 200);
    assert.equal(okDec.json.task.status, 'submitted');

    const okRootFinal = await waitForTaskStatus(aprOkRoot.json.task.task_id, ['completed'], 25000);
    assert.equal(okRootFinal.task.status, 'completed');
    report.approval_gate = {
      self_approval_blocked: true,
      reject_ended_non_retryable: true,
      approve_completed_dag: true,
    };

    // -------------------------------------------------------------------------
    // 5. Exponential-Backoff Automatic Retry
    // -------------------------------------------------------------------------
    const retryRoot = await httpJson('POST', '/api/tasks', {
      goal: '验证瞬时故障自动指数退避重试',
      assigned_agent_id: 'mvp-master-cli',
      skill_id: 'plan.orchestrate',
      input_payload: { simulate_mode: 'retry' },
    });
    const retryDone = await waitForTaskStatus(retryRoot.json.task.task_id, ['completed'], 25000);
    const retryGraph = await httpJson('GET', `/api/tasks/${retryRoot.json.task.task_id}/graph`);
    const reviewStep = retryGraph.json.tasks.find((t) => t.assigned_agent_id === 'mvp-reviewer-cli');
    assert.equal(reviewStep.attempt_count, 2, 'Expected exactly 2 attempts for transient error auto-retry');
    assert.equal(retryDone.task.status, 'completed');
    report.auto_retry = { task_id: reviewStep.task_id, attempt_count: reviewStep.attempt_count, final_status: 'completed' };

    // -------------------------------------------------------------------------
    // 6. Timeout & Real Windows Process Tree Kill (`taskkill /PID /T /F`)
    // -------------------------------------------------------------------------
    const hangTaskRes = await httpJson('POST', '/api/tasks', {
      goal: '验证超时自动强杀 Windows 进程树',
      assigned_agent_id: 'mvp-reviewer-cli',
      skill_id: 'code.review_and_patch',
      deadline_ms: 2500,
      retry_policy: { max_attempts: 1 },
      input_payload: { simulate_mode: 'timeout-hang' },
    });
    const hangFinal = await waitForTaskStatus(hangTaskRes.json.task.task_id, ['failed'], 15000);
    assert.equal(hangFinal.task.last_error.error_code, 'TIMEOUT');
    const killedPid = hangFinal.attempts[0]?.worker_pid;
    assert.ok(killedPid > 0, 'Expected recorded Windows worker PID');
    const stillAlive = await isSameWindowsProcessAlive(killedPid, hangFinal.attempts[0]?.worker_creation_time);
    assert.equal(stillAlive, false, `Timed out Windows PID ${killedPid} must be terminated`);
    report.timeout_tree_kill = { task_id: hangFinal.task.task_id, killed_pid: killedPid, process_alive: stillAlive };

    // -------------------------------------------------------------------------
    // 7. Security & Invariants (DAG Cycle, Call-Chain Cycle, Path Traversal, Secret Redaction, MCP Auth)
    // -------------------------------------------------------------------------
    // 7a. Static DAG cycle rejection
    assert.throws(
      () => gw.taskService.commitChildDag({
        parentTaskId: rootId,
        requesterAgentId: 'mvp-master-cli',
        planSteps: [
          { step_key: 'a', goal: 'A', assigned_agent_id: 'mvp-planner-cli', skill_id: 'design.propose', depends_on: ['b'] },
          { step_key: 'b', goal: 'B', assigned_agent_id: 'mvp-reviewer-cli', skill_id: 'code.review_and_patch', depends_on: ['a'] },
        ],
      }),
      /DAG_CYCLE_DETECTED|Cycle detected/
    );

    // 7b. Call-chain cycle rejection (delegating back to mvp-master-cli without is_acceptance)
    assert.throws(
      () => gw.taskService.commitChildDag({
        parentTaskId: rootId,
        requesterAgentId: 'mvp-master-cli',
        planSteps: [
          { step_key: 'loop', goal: 'Loop back to master', assigned_agent_id: 'mvp-master-cli', skill_id: 'plan.orchestrate', depends_on: [] },
        ],
      }),
      /already appears in call_chain/
    );

    // 7c. Windows path security checks (denied path, traversal, UNC, ADS, reserved name)
    const allowed = ['d:\\Desktop\\学习\\gemini\\workers\\sandbox-demo'];
    for (const badPath of [
      'C:\\Windows\\System32\\cmd.exe',
      'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\..\\..\\config\\gateway.local.json',
      '\\\\127.0.0.1\\C$\\Windows\\win.ini',
      'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs:secretstream',
      'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\CON',
    ]) {
      assert.throws(
        () => gw.permissionService.checkPathAccess({ actorId: 'test', rawPath: badPath, allowedPaths: allowed }),
        (err) => err.name === 'PermissionError'
      );
    }

    // 7d. Secret redaction (constructed dynamically to avoid false-positive static scanner alerts)
    const fakeOpenAi = `sk-${'test1234567890123456789012345'}`;
    const fakeGh = `ghp_${'abcdefghijklmnopqrstuvwxyz012345'}`;
    const red = gw.permissionService.redactText({ text: `key=${fakeOpenAi} and ${fakeGh}` });
    assert.equal(red.count, 2);
    assert.ok(!red.text.includes(fakeOpenAi));
    assert.ok(!red.text.includes(fakeGh));

    // 7e. MCP unauthorized request rejection on 127.0.0.1:18891
    const unauthMcp = await httpJson(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { port: TEST_MCP_PORT, headers: { 'X-LAG-Task-Token': 'invalid-token' } }
    );
    assert.equal(unauthMcp.status, 200);
    assert.equal(unauthMcp.json.error.code, -32001);

    report.security_invariants = {
      dag_cycle_blocked: true,
      call_chain_cycle_blocked: true,
      windows_path_guards_5_of_5: true,
      secret_redaction_count: red.count,
      mcp_unauth_rejected: true,
    };

    // -------------------------------------------------------------------------
    // 8. Crash Recovery Orphan Process Cleanup (simulated gateway restart)
    // -------------------------------------------------------------------------
    // Pause live tick loop to faithfully simulate cold startup recovery before scheduler begins
    gw.orchestrator.running = false;
    if (gw.orchestrator.tickTimer) clearInterval(gw.orchestrator.tickTimer);

    const orphanChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const orphanPid = orphanChild.pid;
    const orphanInfo = await getWindowsProcessInfo(orphanPid);
    const crashTaskId = newId('tsk');
    const crashAttemptId = newId('att');
    const ts = nowIso();
    gw.db.prepare(`
      INSERT INTO tasks (
        task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
        goal, acceptance_criteria_json, assigned_agent_id, skill_id, requester_agent_id,
        status, schedule_state, retry_policy_json, attempt_count, deadline_at,
        required_permissions_json, current_step_json, lease_owner, lease_expires_at,
        version, created_at, updated_at
      ) VALUES (?, NULL, ?, ?, ?, ?, 'Simulate crash orphan', '[]', 'mvp-planner-cli', 'design.propose', 'user',
        'working', 'active', '{"max_attempts":2,"initial_delay_ms":500,"max_delay_ms":5000,"retryable_error_codes":["PROCESS_CRASHED","LEASE_EXPIRED"]}',
        1, ?, '{}', '{}', 'dead_orch', ?, 1, ?, ?)
    `).run(crashTaskId, crashTaskId, newId('trc'), newId('spn'), `crash-${Date.now()}`, new Date(Date.now() + 60000).toISOString(), ts, ts, ts);

    gw.db.prepare(`
      INSERT INTO task_attempts (attempt_id, task_id, attempt_no, agent_id, adapter_type, worker_pid, worker_creation_time, status, started_at)
      VALUES (?, ?, 1, 'mvp-planner-cli', 'win-cli', ?, ?, 'running', ?)
    `).run(crashAttemptId, crashTaskId, orphanPid, orphanInfo?.creation || null, ts);

    const recov = await gw.orchestrator.recoverOnStartup();
    assert.equal(recov.orphansKilled, 1, 'Expected crash recovery to kill 1 orphan Windows process');
    const orphanAliveAfter = await isSameWindowsProcessAlive(orphanPid, orphanInfo?.creation || null);
    assert.equal(orphanAliveAfter, false, 'Orphan process must be terminated after crash recovery');
    const recoveredTask = gw.taskService.getTask(crashTaskId);
    assert.equal(recoveredTask.status, 'submitted', 'Idempotent crashed task should transition to submitted (backoff)');
    assert.equal(recoveredTask.schedule_state, 'backoff');
    assert.equal(recoveredTask.last_error?.error_code, 'PROCESS_CRASHED');

    report.crash_recovery = {
      orphan_pid_killed: orphanPid,
      orphan_alive_after: orphanAliveAfter,
      recovered_task_status: recoveredTask.status,
      recovered_schedule_state: recoveredTask.schedule_state,
    };

    console.log(JSON.stringify({ ok: true, report }, null, 2));
  } finally {
    await gw.stop();
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error('STAGE1_E2E_FAILED:', err.stack || err.message);
  process.exit(1);
});
