import { newId, nowIso } from './ids.mjs';

const ROLE_PRESETS = {
  std: [
    { agent_id: 'claude', priority_rank: 1, role_title: '架构师 / 主控', ownership_paths: 'src/core, src/server', responsibilities: '架构设计、接口契约、核心主流程与集成验收' },
    { agent_id: 'codex', priority_rank: 2, role_title: '主力程序员', ownership_paths: 'src/ui, tests, scripts', responsibilities: '模块编码实现、边界缺陷修复与自动化测试审查' },
    { agent_id: 'agy', priority_rank: 3, role_title: '产品经理 / 验收', ownership_paths: 'docs', responsibilities: '需求拆解、交互体验规划、里程碑推进与全局验收' },
  ],
  'pm-agy': [
    { agent_id: 'agy', priority_rank: 1, role_title: '产品经理 / 总验收', ownership_paths: 'docs', responsibilities: '把控项目目标、拆解需求里程碑、全局审查验收' },
    { agent_id: 'codex', priority_rank: 2, role_title: '主力程序员', ownership_paths: 'src', responsibilities: '核心功能实现、单元测试与 Bug 修复' },
    { agent_id: 'claude', priority_rank: 3, role_title: '架构审查', ownership_paths: 'contracts, config', responsibilities: '架构评审、安全边界与代码质量把关' },
  ],
  'dev-codex': [
    { agent_id: 'codex', priority_rank: 1, role_title: '主程负责人', ownership_paths: 'src', responsibilities: '统筹开发实现、代码重构与测试落地' },
    { agent_id: 'claude', priority_rank: 2, role_title: '架构师', ownership_paths: 'contracts, src/core', responsibilities: '底层架构设计与接口契约定义' },
    { agent_id: 'agy', priority_rank: 3, role_title: '测试与体验审查', ownership_paths: 'docs, tests', responsibilities: '端到端体验验证、文档整理与发布前审查' },
  ],
  'full-5': [
    { agent_id: 'claude', priority_rank: 1, role_title: '总架构师 / 主控', enabled: true, ownership_paths: 'src/core, contracts', responsibilities: '系统架构设计、契约定义与最终验收' },
    { agent_id: 'codex', priority_rank: 2, role_title: '核心后端主程', enabled: true, ownership_paths: 'src/server, src/adapters', responsibilities: '核心后端逻辑、数据库与边界修复' },
    { agent_id: 'agy', priority_rank: 3, role_title: '产品与验收审查', enabled: true, ownership_paths: 'docs', responsibilities: '需求拆解、体验审查与里程碑闭环验证' },
    { agent_id: 'copilot', priority_rank: 4, role_title: '前端与工具链开发', enabled: true, ownership_paths: 'src/ui, desktop', responsibilities: '前端界面交互、样式细节与工程脚本' },
    { agent_id: 'dsh', priority_rank: 5, role_title: '算法与测试审计', enabled: true, ownership_paths: 'tests, scripts', responsibilities: '自动化测试、性能压测与安全审计' },
  ],
  blank: [],
};

/**
 * ProjectService:
 * Manages Project workspaces that sit above Rooms (conversation threads):
 *  - Each Project binds a Windows workspace directory, a persistent Project Charter
 *    (goal, tech stack, engineering rules, current stage, key decisions/handoffs),
 *    and a persistent Team Role & File Ownership contract across Claude / Codex / Agy.
 *  - Multiple clean conversation threads (`rooms`) can live inside one Project.
 *    When a thread grows long, start a fresh Relay Thread inside the same Project:
 *    0 token bloat while 100% inheriting the Project Charter & Team Ownership!
 */
export class ProjectService {
  constructor({ db, config, registryService, roomService, eventBus, logger }) {
    this.db = db;
    this.config = config;
    this.registryService = registryService;
    this.roomService = roomService;
    this.eventBus = eventBus;
    this.logger = logger;
  }

  hydrateProject(row, prefetchedRoles = null, roomCount = null, prefetchedMilestones = null) {
    if (!row) return null;
    const roleRows = prefetchedRoles ?? this.db.prepare(`
      SELECT pr.*, a.name, a.health_status, a.role
      FROM project_roles pr
      JOIN agents a ON a.agent_id = pr.agent_id
      WHERE pr.project_id = ?
      ORDER BY pr.priority_rank ASC, pr.agent_id ASC
    `).all(row.project_id);

    const cnt = roomCount !== null
      ? roomCount
      : Number(this.db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE project_id = ?').get(row.project_id)?.cnt || 0);

    const msRows = prefetchedMilestones ?? this.listMilestones(row.project_id);
    const msSummary = { total: msRows.length, done: 0, in_progress: 0, in_review: 0, todo: 0, blocked: 0 };
    for (const m of msRows) {
      if (msSummary[m.status] !== undefined) msSummary[m.status] += 1;
    }

    return {
      project_id: row.project_id,
      name: row.name,
      description: row.description || '',
      workspace_dir: row.workspace_dir,
      charter: {
        goal: row.charter_goal || '',
        stack: row.charter_stack || '',
        rules: row.charter_rules || '',
        stage: row.charter_stage || '立项与规划',
        decisions: row.charter_decisions || '',
      },
      roles: roleRows.map((r) => ({
        agent_id: r.agent_id,
        name: r.name,
        health_status: r.health_status,
        priority_rank: r.priority_rank,
        enabled: r.enabled === 1,
        role_title: r.role_title || '',
        ownership_paths: r.ownership_paths || '',
        responsibilities: r.responsibilities || '',
        updated_at: r.updated_at,
      })),
      milestones: msRows,
      milestone_summary: msSummary,
      room_count: cnt,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listMilestones(projectId) {
    if (!projectId) return [];
    try {
      return this.db.prepare(`
        SELECT * FROM project_milestones
        WHERE project_id = ?
        ORDER BY seq_no ASC, created_at ASC
      `).all(projectId);
    } catch {
      return [];
    }
  }

  listProjects() {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all();
    if (rows.length === 0) return [];

    const allRoles = this.db.prepare(`
      SELECT pr.*, a.name, a.health_status, a.role
      FROM project_roles pr
      JOIN agents a ON a.agent_id = pr.agent_id
      ORDER BY pr.project_id ASC, pr.priority_rank ASC, pr.agent_id ASC
    `).all();
    const rolesByProj = new Map();
    for (const r of allRoles) {
      let arr = rolesByProj.get(r.project_id);
      if (!arr) { arr = []; rolesByProj.set(r.project_id, arr); }
      arr.push(r);
    }

    const cntRows = this.db.prepare(`
      SELECT project_id, COUNT(*) AS cnt FROM rooms WHERE project_id IS NOT NULL GROUP BY project_id
    `).all();
    const cntByProj = new Map(cntRows.map((r) => [r.project_id, Number(r.cnt || 0)]));

    const msByProj = new Map();
    try {
      const allMs = this.db.prepare(`
        SELECT * FROM project_milestones ORDER BY project_id ASC, seq_no ASC, created_at ASC
      `).all();
      for (const m of allMs) {
        let arr = msByProj.get(m.project_id);
        if (!arr) { arr = []; msByProj.set(m.project_id, arr); }
        arr.push(m);
      }
    } catch { /* table pending migration */ }

    return rows.map((p) =>
      this.hydrateProject(
        p,
        rolesByProj.get(p.project_id) || [],
        cntByProj.get(p.project_id) || 0,
        msByProj.get(p.project_id) || []
      )
    );
  }

  getProject(projectId) {
    if (!projectId) return null;
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
    if (!row) return null;
    return this.hydrateProject(row);
  }

  buildInitialRoles(enabledAgents, { preset = 'blank', roles = null } = {}) {
    const presetList = Array.isArray(roles) && roles.length > 0
      ? roles
      : (ROLE_PRESETS[preset] || []);
    const byId = new Map(presetList.map((r) => [String(r.agent_id || '').toLowerCase(), r]));

    return enabledAgents.map((a, idx) => {
      const hit = byId.get(a.agent_id.toLowerCase());
      const defaultRank = a.card?.metadata?.priority_rank ?? (idx + 1);
      const defaultEnabled = a.card?.metadata?.default_room_enabled !== false;
      return {
        agent_id: a.agent_id,
        priority_rank: Number(hit?.priority_rank) || defaultRank,
        enabled: hit?.enabled !== undefined ? Boolean(hit.enabled) : defaultEnabled,
        role_title: hit?.role_title !== undefined
          ? String(hit.role_title).trim().slice(0, 60)
          : (!defaultEnabled ? '可选辅助' : (preset === 'blank' ? '待协商分工' : (a.card?.metadata?.group_role_hint || a.role))),
        ownership_paths: String(hit?.ownership_paths || '').trim().slice(0, 240),
        responsibilities: String(hit?.responsibilities || '').trim().slice(0, 300),
      };
    }).sort((a, b) => a.priority_rank - b.priority_rank);
  }

  createProject({
    name,
    description = '',
    workspaceDir = null,
    charter = {},
    preset = 'blank',
    roles = null,
    createInitialRoom = true,
    initialRoomTitle = '立项与方案对齐',
  }) {
    const cleanName = String(name || '').trim().slice(0, 100);
    if (!cleanName) {
      throw Object.assign(new Error('项目名称不能为空'), { status: 400 });
    }
    const projectId = newId('prj');
    const ts = nowIso();
    const effectiveWs = String(workspaceDir || this.roomService?.getDefaultWorkspace?.() || process.env.GATEWAY_DEFAULT_WORKSPACE || this.config.workspace_root).trim();
    const enabledAgents = this.registryService.listAgents({ enabledOnly: true });
    const initialRoles = this.buildInitialRoles(enabledAgents, { preset, roles });

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO projects (
          project_id, name, description, workspace_dir,
          charter_goal, charter_stack, charter_rules, charter_stage, charter_decisions,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        projectId,
        cleanName,
        String(description || '').trim().slice(0, 400),
        effectiveWs,
        String(charter?.goal || '').trim().slice(0, 1500),
        String(charter?.stack || '').trim().slice(0, 1000),
        String(charter?.rules || '').trim().slice(0, 2500),
        String(charter?.stage || '立项与规划').trim().slice(0, 80),
        String(charter?.decisions || '').trim().slice(0, 2500),
        ts,
        ts
      );

      for (const r of initialRoles) {
        this.db.prepare(`
          INSERT INTO project_roles (
            project_id, agent_id, priority_rank, enabled, role_title, ownership_paths, responsibilities, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          projectId,
          r.agent_id,
          r.priority_rank,
          r.enabled ? 1 : 0,
          r.role_title,
          r.ownership_paths,
          r.responsibilities,
          ts
        );
      }
    });

    let initialRoom = null;
    if (createInitialRoom && this.roomService) {
      initialRoom = this.roomService.createRoom({
        title: String(initialRoomTitle || '立项与方案对齐').trim().slice(0, 100),
        workspaceDir: effectiveWs,
        projectId,
        defaultMode: 'collab',
        autoSynthesize: false,
      });
    }

    const project = this.getProject(projectId);
    this.eventBus?.emit({
      traceId: projectId,
      taskId: null,
      eventType: 'project.created',
      actorType: 'user',
      actorId: 'user',
      payload: { project_id: projectId, name: cleanName },
    });
    return { project, initial_room: initialRoom };
  }

  updateProjectCharter(projectId, patch = {}, { actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    const ts = nowIso();
    const ch = patch.charter || patch;

    const nextName = patch.name !== undefined && String(patch.name).trim()
      ? String(patch.name).trim().slice(0, 100)
      : cur.name;
    const nextDesc = patch.description !== undefined
      ? String(patch.description).trim().slice(0, 400)
      : cur.description;
    const nextWs = patch.workspace_dir !== undefined && String(patch.workspace_dir).trim()
      ? String(patch.workspace_dir).trim()
      : cur.workspace_dir;
    const nextGoal = ch.goal !== undefined ? String(ch.goal).trim().slice(0, 1500) : cur.charter.goal;
    const nextStack = ch.stack !== undefined ? String(ch.stack).trim().slice(0, 1000) : cur.charter.stack;
    const nextRules = ch.rules !== undefined ? String(ch.rules).trim().slice(0, 2500) : cur.charter.rules;
    const nextStage = ch.stage !== undefined && String(ch.stage).trim()
      ? String(ch.stage).trim().slice(0, 80)
      : cur.charter.stage;

    let nextDecisions = ch.decisions !== undefined
      ? String(ch.decisions).trim().slice(0, 2500)
      : cur.charter.decisions;
    if (ch.append_decision && String(ch.append_decision).trim()) {
      const stamp = new Date().toISOString().slice(0, 10);
      const entry = `[${stamp}] ${String(ch.append_decision).trim().slice(0, 500)}`;
      nextDecisions = nextDecisions ? `${nextDecisions}\n${entry}` : entry;
      if (nextDecisions.length > 2500) {
        nextDecisions = nextDecisions.slice(-2500);
      }
    }

    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE projects
        SET name = ?, description = ?, workspace_dir = ?,
            charter_goal = ?, charter_stack = ?, charter_rules = ?, charter_stage = ?, charter_decisions = ?,
            updated_at = ?
        WHERE project_id = ?
      `).run(nextName, nextDesc, nextWs, nextGoal, nextStack, nextRules, nextStage, nextDecisions, ts, projectId);

      // Keep child rooms' workspace_dir aligned if project workspace changed
      if (nextWs !== cur.workspace_dir) {
        this.db.prepare('UPDATE rooms SET workspace_dir = ?, updated_at = ? WHERE project_id = ?')
          .run(nextWs, ts, projectId);
      }
    });

    const updated = this.getProject(projectId);
    this.eventBus?.emit({
      traceId: traceId || projectId,
      taskId: null,
      eventType: 'project.updated',
      actorType: actorId === 'user' ? 'user' : 'worker_agent',
      actorId,
      payload: { project_id: projectId, name: updated.name, stage: updated.charter.stage },
    });
    return updated;
  }

  updateProjectRoles(projectId, roles = [], { actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    if (!Array.isArray(roles) || roles.length === 0) return cur;

    const ts = nowIso();
    const curById = new Map(cur.roles.map((r) => [r.agent_id, r]));
    const regAgents = new Set(this.registryService.listAgents({ enabledOnly: false }).map((a) => a.agent_id));

    this.db.inTransaction(() => {
      for (const it of roles) {
        const aid = String(it?.agent_id || '').trim().toLowerCase();
        if (!aid || !regAgents.has(aid)) continue;
        const prev = curById.get(aid);
        const nextRank = it.priority_rank !== undefined
          ? Math.min(99, Math.max(1, Number(it.priority_rank) || (prev?.priority_rank ?? 50)))
          : (prev?.priority_rank ?? 50);
        const nextEnabled = it.enabled !== undefined ? (it.enabled ? 1 : 0) : (prev ? (prev.enabled ? 1 : 0) : 1);
        const rawTitle = it.role_title !== undefined ? it.role_title : it.role_hint;
        const nextTitle = rawTitle !== undefined ? String(rawTitle).trim().slice(0, 60) : (prev?.role_title || '');
        const nextOwn = it.ownership_paths !== undefined
          ? String(it.ownership_paths).trim().slice(0, 240)
          : (prev?.ownership_paths || '');
        const nextResp = it.responsibilities !== undefined
          ? String(it.responsibilities).trim().slice(0, 300)
          : (prev?.responsibilities || '');

        this.db.prepare(`
          INSERT INTO project_roles (
            project_id, agent_id, priority_rank, enabled, role_title, ownership_paths, responsibilities, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, agent_id) DO UPDATE SET
            priority_rank = excluded.priority_rank,
            enabled = excluded.enabled,
            role_title = excluded.role_title,
            ownership_paths = excluded.ownership_paths,
            responsibilities = excluded.responsibilities,
            updated_at = excluded.updated_at
        `).run(projectId, aid, nextRank, nextEnabled, nextTitle, nextOwn, nextResp, ts);

        // Sync every child thread's room_participants in this project so roles & @mentions match immediately!
        const childRooms = this.db.prepare('SELECT room_id FROM rooms WHERE project_id = ?').all(projectId);
        for (const cr of childRooms) {
          this.db.prepare(`
            UPDATE room_participants
            SET priority_rank = ?, enabled = ?, role_hint = ?
            WHERE room_id = ? AND agent_id = ?
          `).run(nextRank, nextEnabled, nextTitle || prev?.role_title || '', cr.room_id, aid);
        }
      }
      this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(ts, projectId);
    });

    const updated = this.getProject(projectId);
    this.eventBus?.emit({
      traceId: traceId || projectId,
      taskId: null,
      eventType: 'project.roles_updated',
      actorType: actorId === 'user' ? 'user' : 'worker_agent',
      actorId,
      payload: { project_id: projectId, roles: updated.roles },
    });
    return updated;
  }

  /**
   * Starts a fresh child conversation thread inside a Project (solving context overflow!).
   * Automatically inherits Project workspace, Charter, and Team Roles; optionally distills
   * a handoff note from the previous thread into Project Charter decisions.
   */
  createProjectThread(projectId, { title = '', sourceRoomId = null, handoffSummary = '', defaultMode = 'collab', directAgentId = null } = {}) {
    const proj = this.getProject(projectId);
    if (!proj) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    const cleanDirect = directAgentId ? String(directAgentId).trim().toLowerCase() : null;

    let distilled = String(handoffSummary || '').trim();
    let prevTitle = '';
    if (sourceRoomId && this.roomService) {
      const prevRoom = this.roomService.getRoom(sourceRoomId);
      if (prevRoom) {
        prevTitle = prevRoom.title;
        if (!distilled) {
          const recent = this.roomService.listRoomMessages(sourceRoomId, { limit: 6 })
            .filter((m) => m.kind === 'chat' || m.kind === 'synthesis');
          if (recent.length > 0) {
            const last = recent[recent.length - 1];
            const snip = String(last.content || '').replace(/\s+/g, ' ').slice(0, 220);
            distilled = `从「${prevTitle}」接力：@${last.sender_id} 最后结论 — ${snip}`;
          }
        }
      }
    }

    if (distilled) {
      this.updateProjectCharter(projectId, { charter: { append_decision: distilled } }, { actorId: 'user' });
    }

    const nextIdx = (proj.room_count || 0) + 1;
    const defaultTitle = cleanDirect
      ? `私聊 @${cleanDirect} · ${proj.charter.stage || `#${nextIdx}`}`
      : (prevTitle ? `接力 #${nextIdx} · ${proj.charter.stage || '继续推进'}` : `对话 #${nextIdx}`);
    const threadTitle = String(title || defaultTitle).trim().slice(0, 100);
    const room = this.roomService.createRoom({
      title: threadTitle,
      workspaceDir: proj.workspace_dir,
      projectId,
      defaultMode,
      directAgentId: cleanDirect,
      autoSynthesize: false,
    });

    const refreshedProj = this.getProject(projectId);
    const roleSummary = refreshedProj.roles
      .filter((r) => r.enabled)
      .map((r) => `#${r.priority_rank} @${r.agent_id}（${r.role_title || '待分工'}${r.ownership_paths ? ` · 目录: ${r.ownership_paths}` : ''}）`)
      .join(' / ');
    const activeMs = (refreshedProj.milestones || [])
      .filter((m) => m.status !== 'done')
      .slice(0, 3)
      .map((m) => `[${m.phase || `#${m.seq_no}`}] ${m.title}${m.owner_agent_id ? ` (@${m.owner_agent_id})` : ''}`)
      .join('；');

    const headerLine = cleanDirect
      ? `已开启项目「**${refreshedProj.name}**」下与 **@${cleanDirect}** 的一对一私聊（直接发消息默认仅由 @${cleanDirect} 响应，自动继承项目章程与分工；需要时 @${cleanDirect} 依然可以后台呼叫其他成员协作并向你传话）：`
      : `已开启项目「**${refreshedProj.name}**」下的全新干净对话（上下文已重置，自动继承项目章程、固定分工与未完成里程碑）：`;

    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: 'rnd_project_init',
      senderType: 'system',
      senderId: 'project_hub',
      kind: 'chat',
      content: [
        headerLine,
        refreshedProj.charter.stage ? `- **当前阶段**：${refreshedProj.charter.stage}` : '',
        refreshedProj.charter.goal ? `- **项目目标**：${refreshedProj.charter.goal}` : '',
        roleSummary ? `- **固定分工**：${roleSummary}` : '',
        activeMs ? `- **当前待推进里程碑**：${activeMs}` : '',
        distilled ? `- **已沉淀交接摘要**：${distilled}` : '',
      ].filter(Boolean).join('\n'),
    });

    return { room: this.roomService.getRoom(room.room_id), project: refreshedProj };
  }

  upsertMilestones(projectId, items = [], { replace = false, actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    const list = Array.isArray(items) ? items.filter((x) => x && typeof x === 'object') : [];
    const allowedStatuses = new Set(['todo', 'in_progress', 'in_review', 'done', 'blocked']);
    const ts = nowIso();

    this.db.inTransaction(() => {
      if (replace) {
        this.db.prepare('DELETE FROM project_milestones WHERE project_id = ?').run(projectId);
      }
      const existing = this.listMilestones(projectId);
      const byId = new Map(existing.map((m) => [m.milestone_id, m]));
      const byTitle = new Map(existing.map((m) => [m.title.trim().toLowerCase(), m]));
      let maxSeq = existing.reduce((acc, m) => Math.max(acc, Number(m.seq_no) || 0), 0);

      for (const raw of list.slice(0, 40)) {
        const rawId = String(raw.milestone_id || raw.id || '').trim();
        const rawTitle = String(raw.title || raw.name || '').trim().slice(0, 140);
        const matched = (rawId && byId.get(rawId)) || (rawTitle && byTitle.get(rawTitle.toLowerCase())) || null;

        const cleanStatus = allowedStatuses.has(String(raw.status || '').trim().toLowerCase())
          ? String(raw.status).trim().toLowerCase()
          : (matched?.status || 'todo');
        const cleanOwner = raw.owner_agent_id !== undefined || raw.owner !== undefined
          ? String(raw.owner_agent_id ?? raw.owner ?? '').replace(/^@/, '').trim().toLowerCase().slice(0, 40)
          : (matched?.owner_agent_id || '');
        const cleanPhase = raw.phase !== undefined || raw.stage !== undefined
          ? String(raw.phase ?? raw.stage ?? '').trim().slice(0, 60)
          : (matched?.phase || '');
        const cleanAcc = raw.acceptance_criteria !== undefined || raw.acceptance !== undefined
          ? String(raw.acceptance_criteria ?? raw.acceptance ?? '').trim().slice(0, 400)
          : (matched?.acceptance_criteria || '');
        const cleanEv = raw.evidence !== undefined || raw.result !== undefined
          ? String(raw.evidence ?? raw.result ?? '').trim().slice(0, 500)
          : (matched?.evidence || '');

        if (matched) {
          const nextTitle = rawTitle || matched.title;
          const nextSeq = raw.seq_no !== undefined ? Math.max(1, Number(raw.seq_no) || matched.seq_no) : matched.seq_no;
          this.db.prepare(`
            UPDATE project_milestones
            SET seq_no = ?, phase = ?, title = ?, owner_agent_id = ?, acceptance_criteria = ?,
                status = ?, evidence = ?, updated_by = ?, updated_at = ?
            WHERE milestone_id = ? AND project_id = ?
          `).run(nextSeq, cleanPhase, nextTitle, cleanOwner, cleanAcc, cleanStatus, cleanEv, actorId, ts, matched.milestone_id, projectId);
        } else if (rawTitle) {
          maxSeq += 1;
          const mid = newId('ms');
          const seqNo = raw.seq_no !== undefined ? Math.max(1, Number(raw.seq_no) || maxSeq) : maxSeq;
          this.db.prepare(`
            INSERT INTO project_milestones (
              milestone_id, project_id, seq_no, phase, title, owner_agent_id,
              acceptance_criteria, status, evidence, updated_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(mid, projectId, seqNo, cleanPhase, rawTitle, cleanOwner, cleanAcc, cleanStatus, cleanEv, actorId, ts, ts);
          const createdRow = { milestone_id: mid, seq_no: seqNo, title: rawTitle, status: cleanStatus };
          byId.set(mid, createdRow);
          byTitle.set(rawTitle.toLowerCase(), createdRow);
        }
      }
      this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(ts, projectId);
    });

    const updated = this.getProject(projectId);
    this.eventBus?.emit({
      traceId: traceId || projectId,
      taskId: null,
      eventType: 'project.milestones_updated',
      actorType: actorId === 'user' ? 'user' : 'worker_agent',
      actorId,
      payload: { project_id: projectId, summary: updated.milestone_summary },
    });
    return updated;
  }

  updateMilestone(projectId, milestoneId, patch = {}, { actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    const existing = this.db.prepare('SELECT * FROM project_milestones WHERE milestone_id = ? AND project_id = ?').get(milestoneId, projectId);
    if (!existing) throw Object.assign(new Error(`Milestone not found: ${milestoneId}`), { status: 404 });
    return this.upsertMilestones(projectId, [{ ...patch, milestone_id: milestoneId }], { replace: false, actorId, traceId });
  }

  deleteMilestone(projectId, milestoneId, { actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    const ts = nowIso();
    this.db.inTransaction(() => {
      this.db.prepare('DELETE FROM project_milestones WHERE milestone_id = ? AND project_id = ?').run(milestoneId, projectId);
      this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(ts, projectId);
    });
    const updated = this.getProject(projectId);
    this.eventBus?.emit({
      traceId: traceId || projectId,
      taskId: null,
      eventType: 'project.milestones_updated',
      actorType: actorId === 'user' ? 'user' : 'worker_agent',
      actorId,
      payload: { project_id: projectId, summary: updated.milestone_summary },
    });
    return updated;
  }

  deleteProject(projectId, { deleteRooms = false, actorId = 'user', traceId = null } = {}) {
    const cur = this.getProject(projectId);
    if (!cur) throw Object.assign(new Error(`Project not found: ${projectId}`), { status: 404 });
    let deletedRooms = 0;
    this.db.inTransaction(() => {
      if (deleteRooms) {
        const res = this.db.prepare("DELETE FROM rooms WHERE project_id = ? AND room_id != 'room_default'").run(projectId);
        deletedRooms = Number(res?.changes || 0);
      } else {
        this.db.prepare('UPDATE rooms SET project_id = NULL WHERE project_id = ?').run(projectId);
      }
      this.db.prepare('DELETE FROM projects WHERE project_id = ?').run(projectId);
    });
    this.eventBus?.emit({
      traceId: traceId || projectId,
      taskId: null,
      eventType: 'project.deleted',
      actorType: actorId === 'user' ? 'user' : 'worker_agent',
      actorId,
      payload: { project_id: projectId, delete_rooms: Boolean(deleteRooms), deleted_rooms: deletedRooms },
    });
    return { deleted: true, project_id: projectId, deleted_rooms: deletedRooms };
  }

  /**
   * Checks which core charter pillars (goal / stack / rules / assigned team roles & boundaries)
   * are still blank so the orchestrator can proactively prompt agents to fill and commit them.
   */
  getCharterGaps(project) {
    if (!project) return { missing_fields: [], unassigned_agents: [], is_incomplete: false };
    const ch = project.charter || {};
    const missing = [];
    if (!String(ch.goal || '').trim()) missing.push('核心目标(goal)');
    if (!String(ch.stack || '').trim()) missing.push('技术栈(stack)');
    if (!String(ch.rules || '').trim()) missing.push('工程规范与边界(rules)');

    const activeRoles = (project.roles || []).filter((r) => r.enabled);
    const unassigned = activeRoles
      .filter((r) => {
        const title = String(r.role_title || '').trim();
        const own = String(r.ownership_paths || '').trim();
        const resp = String(r.responsibilities || '').trim();
        return !title || /待协商|待分工|未分配/.test(title) || (!own && !resp);
      })
      .map((r) => `@${r.agent_id}`);
    if (unassigned.length > 0) missing.push(`团队岗位与目录边界(roles: ${unassigned.join('、')})`);

    return {
      missing_fields: missing,
      unassigned_agents: unassigned,
      is_incomplete: missing.length > 0,
    };
  }

  /**
   * Builds a compact, always-pinned Project Charter & Ownership block injected into EVERY agent turn
   * inside any thread of this Project — prevents context drift across 50+ turns or new threads!
   */
  buildCharterPromptBlock(project) {
    if (!project) return '';
    const ch = project.charter || {};
    const activeRoles = (project.roles || []).filter((r) => r.enabled);
    const lines = [
      `【项目章程与固定分工契约 · 项目「${project.name}」（跨对话永久生效，严禁越权互踩他人负责的文件）】`,
      `- 当前阶段：${ch.stage || '立项与规划'}｜工作区：${project.workspace_dir}`,
      `- 核心目标：${ch.goal || '【尚未填写】'}`,
      `- 技术栈：${ch.stack || '【尚未填写】'}`,
      `- 工程边界与规范：${ch.rules || '【尚未填写】'}`,
    ];
    if (activeRoles.length > 0) {
      lines.push('- 团队分工与目录所有权：');
      for (const r of activeRoles) {
        const title = r.role_title && !/待协商/.test(r.role_title) ? r.role_title : '待协商分工';
        const own = r.ownership_paths ? `｜负责目录: ${r.ownership_paths}` : '｜负责目录: 待定';
        const resp = r.responsibilities ? `｜职责: ${r.responsibilities}` : '';
        lines.push(`  · #${r.priority_rank} @${r.agent_id}【${title}】${own}${resp}`);
      }
    }
    if (ch.decisions) {
      const tail = ch.decisions.length > 900 ? `…\n${ch.decisions.slice(-900)}` : ch.decisions;
      lines.push(`- 关键决策与历史交接：\n${tail}`);
    }
    const msList = Array.isArray(project.milestones) ? project.milestones : [];
    if (msList.length > 0) {
      const doneItems = msList.filter((m) => m.status === 'done');
      const activeItems = msList.filter((m) => m.status !== 'done');
      const statusLabel = { todo: '待做', in_progress: '进行中', in_review: '待用户验收', blocked: '阻塞', done: '已完成' };
      lines.push(`- 里程碑任务板（已完成 ${doneItems.length}/${msList.length} 项；当前优先推进未完成项，未验证不可直接标 done，需用户实机确认时标 in_review）：`);
      for (const m of activeItems.slice(0, 8)) {
        const ph = m.phase ? `[${m.phase}] ` : `#${m.seq_no} `;
        const own = m.owner_agent_id ? `｜负责人: @${m.owner_agent_id}` : '';
        const acc = m.acceptance_criteria ? `｜验收: ${m.acceptance_criteria}` : '';
        const ev = m.evidence ? `｜进展: ${m.evidence}` : '';
        lines.push(`  · (${statusLabel[m.status] || m.status}) ${ph}${m.title}${own}${acc}${ev} [id:${m.milestone_id}]`);
      }
      if (doneItems.length > 0) {
        const doneNames = doneItems.slice(-6).map((m) => `${m.phase ? `[${m.phase}]` : ''}${m.title}`).join('、');
        lines.push(`  · 已验收完成：${doneNames}${doneItems.length > 6 ? ` 等共 ${doneItems.length} 项` : ''}`);
      }
    } else {
      lines.push('- 里程碑任务板：【尚未拆解，确定方案后请拆出可验收的里程碑清单】');
    }
    return lines.join('\n');
  }
}
