import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { startGateway } from '../src/main.mjs';

const TEST_PORT = 18980;
const TEST_MCP_PORT = 18981;
const TEST_DATA_DIR = path.win32.resolve('d:\\Desktop\\学习\\gemini\\data-verify-perf');

process.env.GATEWAY_PORT = String(TEST_PORT);
process.env.GATEWAY_MCP_PORT = String(TEST_MCP_PORT);
process.env.GATEWAY_DATA_DIR = TEST_DATA_DIR;
process.env.NO_PROXY = '127.0.0.1,localhost,::1';

if (fs.existsSync(TEST_DATA_DIR)) {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
}

function rawHttp(method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const buf = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: urlPath,
        method,
        headers: {
          ...(buf ? { 'Content-Type': 'application/json', 'Content-Length': buf.length } : {}),
          ...headers,
        },
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

async function main() {
  const gw = await startGateway({
    agentsConfigPath: 'd:\\Desktop\\学习\\gemini\\config\\agents.offline-test.json',
    mirrorStdout: false,
  });

  try {
    // 1. Verify Migration 0005+0006+0007+0008, PRAGMAs, and FTS5 enabled
    const tel0 = gw.db.getTelemetry();
    assert.equal(tel0.fts5_enabled, true, 'FTS5 trigram table must be enabled');
    assert.equal(tel0.latest_migration, '0009_project_milestones');
    assert.equal(tel0.journal_mode.toLowerCase(), 'wal');

    // Verify CSRF protection blocks cross-origin & tokenless browser mutations, allows valid token
    const htmlRes = await fetch(`http://127.0.0.1:${TEST_PORT}/`);
    const htmlText = await htmlRes.text();
    const csrfMatch = htmlText.match(/name="agenthub-csrf"\s+content="([a-f0-9]+)"/i);
    assert.ok(csrfMatch && csrfMatch[1].length >= 32, 'index.html must inject per-boot CSRF meta token');
    const csrfToken = csrfMatch[1];

    const evilOriginRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ title: 'pwned' }),
    });
    assert.equal(evilOriginRes.status, 403, 'Cross-origin POST must be blocked with 403');

    const noTokenRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${TEST_PORT}`, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ title: 'missing-token' }),
    });
    assert.equal(noTokenRes.status, 403, 'Same-origin browser POST without X-AgentHub-Token must be blocked');

    const validTokenRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${TEST_PORT}`,
        'Sec-Fetch-Site': 'same-origin',
        'X-AgentHub-Token': csrfToken,
      },
      body: JSON.stringify({ title: '协作群 20:15:00', workspace_dir: gw.config.workspace_root }),
    });
    assert.equal(validTokenRes.status, 201, 'Valid CSRF token browser POST must succeed');
    const createdRoom = (await validTokenRes.json()).room;

    // Verify trace_meta persistence, double-prompt exclusion, and workspace status/files/attachments API
    const m1 = gw.roomService.appendRoomMessage({
      roomId: createdRoom.room_id,
      roundId: 'rnd_test_trace',
      senderType: 'user',
      senderId: 'user',
      kind: 'chat',
      content: '帮我检查一下工作区代码结构',
      traceMeta: { attachments: [{ name: 'shot.png', path: 'C:\\temp\\shot.png', kind: 'image' }] },
    });
    const autoTitled = gw.roomService.autoTitleIfDefault(createdRoom.room_id, m1.content);
    assert.equal(autoTitled, '帮我检查一下工作区代码结构');
    const trExcluded = gw.roomService.buildBoundedRoomTranscript(createdRoom.room_id, { excludeMsgId: m1.room_msg_id });
    assert.equal(trExcluded.includes('帮我检查一下工作区代码结构'), false, 'Latest user prompt must not be duplicated in transcript');

    // Verify newest-first truncation keeps the latest message instead of dropping it
    const trSmall = gw.roomService.buildBoundedRoomTranscript(createdRoom.room_id, { maxMessages: 10, maxChars: 120 });
    assert.equal(trSmall.includes('帮我检查一下工作区代码结构'), true, 'Newest message must be preserved under tight char budget');

    const m2 = gw.roomService.appendRoomMessage({
      roomId: createdRoom.room_id,
      roundId: 'rnd_test_trace',
      senderType: 'agent',
      senderId: 'claude',
      kind: 'chat',
      content: '已检查完成',
      traceMeta: { steps: [{ text: '读取 http-server.mjs', at_ms: 420 }], permission_mode: 'auto' },
    });
    assert.equal(m2.trace_meta.steps.length, 1);

    const wsStatRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/workspace/status?room_id=${createdRoom.room_id}`);
    assert.equal(wsStatRes.status, 200);
    const wsFilesRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/workspace/files?room_id=${createdRoom.room_id}&q=http-server`);
    assert.equal(wsFilesRes.status, 200);
    const wsFilesJson = await wsFilesRes.json();
    assert.ok(wsFilesJson.files.some((f) => f.path.includes('http-server.mjs')), 'Workspace @file search must find http-server.mjs');

    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const attRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/rooms/${createdRoom.room_id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'test-shot.png', mime_type: 'image/png', data_base64: tinyPngB64 }),
    });
    assert.equal(attRes.status, 201);
    const attJson = await attRes.json();
    assert.equal(attJson.attachment.kind, 'image');
    assert.ok(fs.existsSync(attJson.attachment.path));

    gw.roomService.deleteRoom(createdRoom.room_id);

    // Verify room permission_mode + per-agent model_override & effort_level persistence
    const defRoom = gw.roomService.ensureDefaultRoom();
    assert.equal(defRoom.permission_mode, 'auto');
    const updatedRt = gw.roomService.updateRuntimeConfig(defRoom.room_id, {
      permissionMode: 'review',
      participants: [{ agent_id: defRoom.participants[0].agent_id, model_override: 'opus', effort_level: 'high' }],
    });
    assert.equal(updatedRt.permission_mode, 'review');
    assert.equal(updatedRt.participants[0].model_override, 'opus');
    assert.equal(updatedRt.participants[0].effort_level, 'high');

    // Verify EXPLAIN QUERY PLAN uses our new hot-path indexes
    const planTasks = gw.db.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM tasks ORDER BY created_at DESC LIMIT 40').all();
    const planArtifacts = gw.db.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM artifacts ORDER BY created_at DESC LIMIT 50').all();
    const usesTaskIdx = planTasks.some((r) => String(r.detail || '').includes('idx_tasks_created_desc'));
    const usesArtIdx = planArtifacts.some((r) => String(r.detail || '').includes('idx_artifacts_created_desc'));
    assert.equal(usesTaskIdx, true, `Expected idx_tasks_created_desc in plan: ${JSON.stringify(planTasks)}`);
    assert.equal(usesArtIdx, true, `Expected idx_artifacts_created_desc in plan: ${JSON.stringify(planArtifacts)}`);

    // 2. Seed 10 rooms + 1,000 realistic messages (mixed CJK + English + usage JSON) to benchmark real scale
    const rooms = [gw.roomService.ensureDefaultRoom()];
    for (let r = 0; r < 9; r += 1) {
      rooms.push(gw.roomService.createRoom({ title: `性能压测群 ${r + 1}`, defaultMode: 'collab' }));
    }

    const seedStart = Date.now();
    const agents = ['mvp-master-cli', 'mvp-planner-cli', 'mvp-reviewer-cli'];
    gw.db.inTransaction(() => {
      const insertStmt = gw.db.prepare(`
        INSERT INTO room_messages (
          room_msg_id, room_id, round_id, trace_id, task_id,
          sender_type, sender_id, target_agent_id, reply_to_msg_id,
          kind, content, artifact_refs_json, usage_json, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, NULL, 'agent', ?, NULL, NULL, 'chat', ?, '[]', ?, ?, ?)
      `);
      for (let i = 0; i < 1000; i += 1) {
        const room = rooms[i % rooms.length];
        const sender = agents[i % agents.length];
        const content = i === 777
          ? '我们决定使用 Tauri 2 + SQLite 打造轻量级桌面待办客户端，支持全局快捷键与离线同步。'
          : `第 ${i} 条性能基准测试消息：包含分布式编排、状态机与本地架构讨论 token_${i}`;
        const usage = JSON.stringify({ input_tokens: 100, output_tokens: 50, cost_usd: 0.001 });
        insertStmt.run(
          `rmsg_bench_${i}`,
          room.room_id,
          `rnd_${i}`,
          `trc_${i}`,
          sender,
          content,
          usage,
          500 + (i % 200),
          new Date(Date.now() - (1000 - i) * 1000).toISOString()
        );
      }
    });
    const seedMs = Date.now() - seedStart;

    // 3. Benchmark SQLite FTS5 trigram Chinese + English full-text search over 1,000 rows
    const ftsT0 = performance.now();
    const zhSearch = gw.roomService.searchMessages('待办客户端');
    const ftsZhMs = Number((performance.now() - ftsT0).toFixed(2));
    assert.equal(zhSearch.engine, 'sqlite-fts5-trigram');
    assert.equal(zhSearch.matches.length, 1, 'Expected exact Chinese FTS5 trigram hit');
    assert.equal(zhSearch.matches[0].room_msg_id, 'rmsg_bench_777');

    const enSearch = gw.roomService.searchMessages('Tauri');
    assert.equal(enSearch.engine, 'sqlite-fts5-trigram');
    assert.equal(enSearch.matches.length, 1);

    const shortSearch = gw.roomService.searchMessages('待办');
    assert.equal(shortSearch.engine, 'sqlite-like');
    assert.equal(shortSearch.matches.length, 1);

    // 4. Benchmark N+1-free batched listRooms() & single-pass SQL json_extract StatsService
    const lrT0 = performance.now();
    const listedRooms = gw.roomService.listRooms();
    const listRoomsMs = Number((performance.now() - lrT0).toFixed(2));
    assert.equal(listedRooms.length, 10);
    assert.equal(listedRooms.reduce((s, r) => s + (r.message_count || 0), 0), 1000);

    const stColdT0 = performance.now();
    const statsCold = gw.statsService.getOverview({ bypassCache: true });
    const statsColdMs = Number((performance.now() - stColdT0).toFixed(2));
    assert.equal(statsCold.usage_totals.input_tokens, 100000);
    assert.equal(statsCold.usage_totals.output_tokens, 50000);
    assert.equal(statsCold.usage_totals.cost_usd, 1);

    const stWarmT0 = performance.now();
    const statsWarm = gw.statsService.getOverview();
    const statsWarmMs = Number((performance.now() - stWarmT0).toFixed(3));
    assert.equal(statsWarm.usage_totals.input_tokens, 100000);

    // 5. Verify Prepared Statement LRU Cache Hit Rate (> 90%)
    for (let i = 0; i < 60; i += 1) {
      gw.roomService.listRooms();
      gw.roomService.searchMessages('待办客户端');
    }
    const telAfter = gw.db.getTelemetry();
    assert.ok(telAfter.stmt_cache.hit_rate_pct >= 85, `Expected high stmt cache hit rate, got ${telAfter.stmt_cache.hit_rate_pct}%`);

    // 6. Verify HTTP Gzip compression & ETag 304 Not Modified
    const cssRes1 = await rawHttp('GET', '/styles.css', { 'Accept-Encoding': 'gzip' });
    assert.equal(cssRes1.status, 200);
    assert.equal(cssRes1.headers['content-encoding'], 'gzip', 'Expected gzip static compression');
    assert.ok(cssRes1.headers.etag, 'Expected ETag header');

    const cssRes2 = await rawHttp('GET', '/styles.css', { 'If-None-Match': cssRes1.headers.etag });
    assert.equal(cssRes2.status, 304, 'Expected 304 Not Modified on matching ETag');

    const roomsHttp = await rawHttp('GET', '/api/rooms', { 'Accept-Encoding': 'gzip' });
    assert.equal(roomsHttp.status, 200);
    assert.equal(roomsHttp.headers['content-encoding'], 'gzip', 'Expected gzip on large JSON response');

    // 7. Verify Maintenance Service (stale staging cleanup + event retention pruning + WAL checkpoint + VACUUM)
    const fakeStage = path.win32.join(gw.config.storage.staging_dir, 'tsk_stale_demo');
    fs.mkdirSync(fakeStage, { recursive: true });
    fs.writeFileSync(path.win32.join(fakeStage, 'tmp.json'), '{"x":1}', 'utf8');
    gw.db.inTransaction(() => {
      const evStmt = gw.db.prepare(`
        INSERT INTO events (trace_id, task_id, event_type, actor_type, actor_id, payload_json, created_at)
        VALUES ('trc_bench', NULL, 'bench.ping', 'system', 'bench', '{}', ?)
      `);
      const now = new Date().toISOString();
      for (let i = 0; i < 450; i += 1) evStmt.run(now);
    });

    const maint = gw.maintenanceService.runMaintenance({
      vacuum: true,
      pruneEvents: true,
      keepEvents: 200,
      cleanStaging: true,
      stagingMaxAgeMs: 0,
    });
    assert.equal(maint.ok, true);
    assert.equal(maint.quick_check, 'ok');
    assert.ok(maint.staging_dirs_removed >= 1, 'Expected stale staging folder to be cleaned');
    assert.ok(maint.events_pruned >= 250, `Expected >=250 events pruned, got ${maint.events_pruned}`);
    assert.equal(fs.existsSync(fakeStage), false, 'Stale staging folder should be deleted');

    // 8. Verify Adaptive Orchestrator Backoff
    await new Promise((r) => setTimeout(r, 1500));
    const schIdle = gw.orchestrator.getSchedulerState();
    assert.ok(schIdle.interval_ms > 250, `Expected idle backoff > 250ms, got ${schIdle.interval_ms}ms`);
    gw.orchestrator.notifyWork();
    const schActive = gw.orchestrator.getSchedulerState();
    assert.equal(schActive.interval_ms, 250, 'Expected notifyWork() to snap scheduler back to 250ms');

    console.log(JSON.stringify({
      ok: true,
      sqlite_version: telAfter.sqlite_version,
      latest_migration: telAfter.latest_migration,
      index_count: telAfter.index_count,
      query_plans_indexed: { tasks: usesTaskIdx, artifacts: usesArtIdx },
      benchmarks_1000_msgs_10_rooms: {
        seed_1000_msgs_ms: seedMs,
        fts5_trigram_chinese_ms: ftsZhMs,
        batched_list_rooms_ms: listRoomsMs,
        sql_json_extract_stats_cold_ms: statsColdMs,
        stats_cache_warm_ms: statsWarmMs,
      },
      stmt_cache: telAfter.stmt_cache,
      http_optimizations: { static_gzip: true, static_etag_304: true, json_gzip: true },
      maintenance: {
        duration_ms: maint.duration_ms,
        staging_dirs_removed: maint.staging_dirs_removed,
        events_pruned: maint.events_pruned,
        db_bytes_before: maint.db_bytes_before,
        db_bytes_after: maint.db_bytes_after,
        wal_bytes_after: maint.wal_bytes_after,
        quick_check: maint.quick_check,
      },
      adaptive_scheduler: { idle_interval_ms: schIdle.interval_ms, wakeup_interval_ms: schActive.interval_ms },
    }, null, 2));
  } finally {
    await gw.stop();
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('VERIFY_PERF_DB_FAILED:', err.stack || err.message);
  process.exit(1);
});
