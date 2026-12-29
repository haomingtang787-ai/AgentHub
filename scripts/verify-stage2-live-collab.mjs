import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { startGateway } from '../src/main.mjs';

const TEST_PORT = 18990;
const TEST_MCP_PORT = 18991;
const TEST_DATA_DIR = path.win32.resolve('d:\\Desktop\\学习\\gemini\\data-verify-live');

process.env.GATEWAY_PORT = String(TEST_PORT);
process.env.GATEWAY_MCP_PORT = String(TEST_MCP_PORT);
process.env.GATEWAY_DATA_DIR = TEST_DATA_DIR;
process.env.NO_PROXY = '127.0.0.1,localhost,::1';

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
        timeout: 20000,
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

async function run() {
  // Uses the real active config/agents.local.json (strictly Claude #1, Codex #2, Agy #3)
  const gw = await startGateway({ mirrorStdout: false });

  try {
    const agentsRes = await httpJson('GET', '/api/agents?enabled=true');
    const agentIds = agentsRes.json.agents.map((a) => a.agent_id).sort();
    for (const coreId of ['agy', 'claude', 'codex']) {
      assert.ok(agentIds.includes(coreId), `Core agent ${coreId} must be discovered and enabled`);
    }

    const roomsRes = await httpJson('GET', '/api/rooms');
    const room = roomsRes.json.rooms[0];
    const enabledInRoom = room.participants.filter((p) => p.enabled).map((p) => `${p.priority_rank}:${p.agent_id}`);
    assert.deepEqual(
      enabledInRoom.slice(0, 3),
      ['1:claude', '2:codex', '3:agy'],
      'Default enabled room priority must start with 1:claude > 2:codex > 3:agy'
    );

    const extRes = await httpJson('GET', '/api/extensions');
    assert.equal(extRes.status, 200);
    assert.ok(extRes.json.extensions.claude.skills.length >= 1, 'Expected discovered native Claude skills');
    assert.ok(extRes.json.extensions.claude.plugins.length >= 1, 'Expected discovered native Claude plugins');
    assert.ok(extRes.json.extensions.codex.plugins.length >= 1, 'Expected discovered native Codex plugins');
    assert.ok(extRes.json.extensions.agy.skills.length >= 1, 'Expected discovered native Agy skills');
    assert.ok(extRes.json.extensions.agy.plugins.length >= 1, 'Expected discovered native Agy plugins');

    // Live cross-agent collaboration test: User asks in Group Chat -> Claude #1 leads -> calls Codex #2 -> synthesizes!
    const post = await httpJson('POST', `/api/rooms/${room.room_id}/messages`, {
      text: '请非常简短地用中文回答（每段不超过3行）：先指出 workers/sandbox-demo/sample-app.mjs 的 1 个核心风险，然后务必调用 @codex 请它补充 1 条校验建议，最后给出简短总结。',
      mode: 'collab',
      max_hops: 4,
    });
    assert.equal(post.status, 202);
    assert.deepEqual(post.json.route.targets, ['claude'], 'Default priority routing must pick claude first');

    const roundId = post.json.round_id;
    const start = Date.now();
    let finalRoom = null;
    while (Date.now() - start < 150000) {
      const rd = await httpJson('GET', `/api/rooms/${room.room_id}`);
      finalRoom = rd.json;
      if ((finalRoom.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 1000));
    }

    const roundMsgs = finalRoom.messages.filter((m) => m.round_id === roundId);
    const speakers = roundMsgs.filter((m) => m.sender_type === 'agent').map((m) => `${m.sender_id}(${m.kind})`);

    assert.ok(roundMsgs.some((m) => m.sender_id === 'claude'), 'Expected real Claude reply');
    assert.ok(roundMsgs.some((m) => m.sender_id === 'codex' && m.kind === 'chat'), 'Expected real Codex reply called by Claude');

    const traceTasks = (await httpJson('GET', `/api/tasks?trace_id=${post.json.trace_id}`)).json.tasks;
    const mcpCalls = gw.eventBus.listSince(0, { traceId: post.json.trace_id }).filter((e) => e.event_type === 'mcp.tool_called');

    // Round 2: Reverse direction! User asks @codex directly -> Codex invokes @claude (via MCP gateway_ask_agent or <<CALL @claude>>)
    const post2 = await httpJson('POST', `/api/rooms/${room.room_id}/messages`, {
      text: '@codex 请非常简短地用中文回答（2行内）：先给出 workers/sandbox-demo/sample-app.mjs 的 1 个修复要点，再务必调用 @claude 请它复核一句话。',
      mode: 'collab',
      max_hops: 3,
    });
    assert.equal(post2.status, 202);
    assert.deepEqual(post2.json.route.targets, ['codex'], 'Leading @codex must route directly to codex');
    const round2Id = post2.json.round_id;
    const start2 = Date.now();
    let finalRoom2 = null;
    while (Date.now() - start2 < 150000) {
      const rd = await httpJson('GET', `/api/rooms/${room.room_id}`);
      finalRoom2 = rd.json;
      if ((finalRoom2.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const round2Msgs = finalRoom2.messages.filter((m) => m.round_id === round2Id);
    const mcpCalls2 = gw.eventBus.listSince(0, { traceId: post2.json.trace_id }).filter((e) => e.event_type === 'mcp.tool_called');
    assert.ok(round2Msgs.some((m) => m.sender_id === 'codex' && m.kind === 'chat'), 'Expected real Codex reply in reverse round');
    assert.ok(round2Msgs.some((m) => m.sender_id === 'claude'), 'Expected real Claude reply invoked by Codex');

    // Round 3: Direct @agy turn verifying real Antigravity CLI works natively without failover!
    const post3 = await httpJson('POST', `/api/rooms/${room.room_id}/messages`, {
      text: '@agy 用一句话打个招呼，并说明你能和 @claude、@codex 一起协作。',
      mode: 'direct',
      max_hops: 2,
    });
    assert.equal(post3.status, 202);
    assert.deepEqual(post3.json.route.targets, ['agy'], 'Leading @agy must route directly to agy');
    const round3Id = post3.json.round_id;
    const start3 = Date.now();
    let finalRoom3 = null;
    while (Date.now() - start3 < 90000) {
      const rd = await httpJson('GET', `/api/rooms/${room.room_id}`);
      finalRoom3 = rd.json;
      if ((finalRoom3.active_rounds || []).length === 0) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const round3Msgs = finalRoom3.messages.filter((m) => m.round_id === round3Id);
    assert.ok(round3Msgs.some((m) => m.sender_id === 'agy' && m.kind === 'chat'), 'Expected real Agy reply without failover');
    assert.ok(!round3Msgs.some((m) => m.kind === 'failover'), 'Expected Agy to succeed directly without failover');

    const stats = (await httpJson('GET', '/api/stats')).json;

    console.log(JSON.stringify({
      ok: true,
      roster: room.participants.map((p) => ({
        rank: p.priority_rank,
        agent_id: p.agent_id,
        health: p.health_status,
        detail: p.last_health_detail,
      })),
      extensions_summary: {
        claude: { skills: extRes.json.extensions.claude.skills.length, plugins: extRes.json.extensions.claude.plugins.length, mcps: extRes.json.extensions.claude.mcp_servers.length },
        codex: { skills: extRes.json.extensions.codex.skills.length, plugins: extRes.json.extensions.codex.plugins.length, mcps: extRes.json.extensions.codex.mcp_servers.length },
        agy: { skills: extRes.json.extensions.agy.skills.length, plugins: extRes.json.extensions.agy.plugins.length, mcps: extRes.json.extensions.agy.mcp_servers.length },
      },
      round1_claude_to_codex: {
        round_id: roundId,
        trace_id: post.json.trace_id,
        elapsed_ms: Date.now() - start,
        speakers,
        mcp_tools_invoked: mcpCalls.map((e) => `${e.actor_id}:${e.payload.tool}`),
        tasks_recorded: traceTasks.map((t) => ({ agent: t.assigned_agent_id, status: t.status, call_chain: t.call_chain })),
      },
      round2_codex_to_claude: {
        round_id: round2Id,
        trace_id: post2.json.trace_id,
        elapsed_ms: Date.now() - start2,
        speakers: round2Msgs.filter((m) => m.sender_type === 'agent').map((m) => `${m.sender_id}(${m.kind})`),
        mcp_tools_invoked: mcpCalls2.map((e) => `${e.actor_id}:${e.payload.tool}`),
        messages_preview: round2Msgs.map((m) => ({
          sender: m.sender_id,
          target: m.target_agent_id,
          kind: m.kind,
          duration_ms: m.duration_ms,
          preview: m.content.slice(0, 220),
        })),
      },
      round3_agy_direct: {
        round_id: round3Id,
        trace_id: post3.json.trace_id,
        elapsed_ms: Date.now() - start3,
        speakers: round3Msgs.filter((m) => m.sender_type === 'agent').map((m) => `${m.sender_id}(${m.kind})`),
        reply_preview: round3Msgs.find((m) => m.sender_id === 'agy')?.content?.slice(0, 240) || '',
      },
      usage_totals: stats.usage_totals,
    }, null, 2));
  } finally {
    await gw.stop();
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error('LIVE_COLLAB_FAILED:', err.stack || err.message);
  process.exit(1);
});
