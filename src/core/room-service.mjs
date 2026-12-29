import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newId, nowIso, safeJsonParse } from './ids.mjs';
import { redactSecretsInText } from './logger.mjs';

/**
 * Parses leading `@mentions` at the start of a user message so mid-sentence
 * references like "先给方案再调用 @codex" still route to #1 lead (Claude) first!
 * Examples:
 *  - "@codex 检查一下代码"         -> explicit ['codex']
 *  - "@claude @codex 一起看下"     -> explicit ['claude', 'codex']
 *  - "@all 各自评估下方案"         -> broadcast ['claude', 'codex', 'copilot']
 *  - "帮我看下并调用 @codex 审查"   -> priority_default ['claude']
 */
export function parseMentions(text, participants, { preferredTarget = null } = {}) {
  const raw = String(text || '');
  // Supports multi-@ with spaces, commas, Chinese `、` / `，`, or `和`/`与`/`&`:
  // e.g. "@claude @codex 各自给个方案", "@codex、@agy 对比一下", "@产品经理 @程序员 讨论下"
  const leadingMatch = raw.match(/^\s*((?:@[a-zA-Z0-9_\u4e00-\u9fa5-]+\s*(?:[,，、&]\s*|(?:和|与)\s*)?)+)/);
  const orderedTokens = [];
  const mentions = new Set();
  if (leadingMatch) {
    const re = /@([a-zA-Z0-9_\u4e00-\u9fa5-]+)/g;
    let m;
    while ((m = re.exec(leadingMatch[1])) !== null) {
      const tok = m[1].toLowerCase();
      if (!mentions.has(tok)) {
        mentions.add(tok);
        orderedTokens.push(tok);
      }
    }
  }

  const enabled = participants
    .filter((p) => p.enabled)
    .sort((a, b) => a.priority_rank - b.priority_rank);

  if (mentions.has('all') || mentions.has('everyone') || mentions.has('全员')) {
    return { mode: 'broadcast', targets: enabled.map((p) => p.agent_id) };
  }

  const matched = [];
  const matchedSet = new Set();
  for (const tok of orderedTokens) {
    for (const p of enabled) {
      if (matchedSet.has(p.agent_id)) continue;
      const idLower = p.agent_id.toLowerCase();
      const shortRole = String(p.role_hint || '').trim().toLowerCase();
      const aliases = [
        idLower,
        ...(p.aliases || []).map((a) => a.toLowerCase()),
        ...(shortRole && shortRole.length <= 16 && !/\s/.test(shortRole) ? [shortRole] : []),
      ];
      if (aliases.includes(tok)) {
        matched.push(p.agent_id);
        matchedSet.add(p.agent_id);
        break;
      }
    }
  }

  if (matched.length > 0) {
    return { mode: 'explicit', targets: matched };
  }

  // Focus-mode / 1-on-1 private chat target (when user didn't type an explicit leading @)
  if (preferredTarget) {
    const cleanPref = String(preferredTarget).replace(/^@/, '').trim().toLowerCase();
    const prefParticipant = enabled.find((p) => p.agent_id.toLowerCase() === cleanPref);
    if (prefParticipant) {
      return { mode: 'direct_focus', targets: [prefParticipant.agent_id] };
    }
  }

  // Default: highest-priority enabled agent (dynamic #1 lead in this room)
  return {
    mode: 'priority_default',
    targets: enabled.length > 0 ? [enabled[0].agent_id] : [],
  };
}

/**
 * Parses cross-agent handoff directives embedded in an agent's reply:
 *   <<CALL @codex>>
 *   prompt for codex...
 *   <</CALL>>
 * Returns { cleanText, calls: [{ targetAlias, prompt }] }.
 */
export function parseHandoffDirectives(text) {
  const raw = String(text || '');
  const calls = [];
  const blockRe = /<<CALL\s+@([a-zA-Z0-9_-]+)\s*>>([\s\S]*?)<<\/CALL>>/gi;
  let match;
  while ((match = blockRe.exec(raw)) !== null) {
    const targetAlias = match[1].toLowerCase();
    const prompt = match[2].trim();
    if (prompt.length > 0) {
      calls.push({ targetAlias, prompt });
    }
  }

  const stripJsonFence = (s) => String(s || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const normRoleList = (arr) => arr
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      agent_id: String(r.agent_id || r.agent || r.id || '').replace(/^@/, '').trim().toLowerCase(),
      role_title: r.role_title ?? r.role ?? r.title ?? r.role_hint,
      priority_rank: r.priority_rank ?? r.rank ?? r.priority,
      ownership_paths: Array.isArray(r.ownership_paths || r.paths || r.directories)
        ? (r.ownership_paths || r.paths || r.directories).join(', ')
        : (r.ownership_paths ?? r.paths ?? r.directories ?? r.owned_paths),
      responsibilities: r.responsibilities ?? r.responsibility ?? r.scope ?? r.duty,
      enabled: r.enabled,
    }))
    .filter((r) => r.agent_id);

  let setRoles = null;
  const rolesRe = /<<SET_ROLES>>([\s\S]*?)<<\/SET_ROLES>>/gi;
  const rm = rolesRe.exec(raw);
  if (rm) {
    const parsed = safeJsonParse(stripJsonFence(rm[1]), null);
    if (Array.isArray(parsed)) setRoles = { roles: normRoleList(parsed) };
    else if (parsed && Array.isArray(parsed.roles)) setRoles = { roles: normRoleList(parsed.roles), summary: parsed.summary || '' };
  }

  let updateCharter = null;
  const charterRe = /<<UPDATE_CHARTER>>([\s\S]*?)<<\/UPDATE_CHARTER>>/gi;
  const cm = charterRe.exec(raw);
  if (cm) {
    const parsed = safeJsonParse(stripJsonFence(cm[1]), null);
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.roles) && parsed.roles.length > 0 && !setRoles) {
        setRoles = { roles: normRoleList(parsed.roles), summary: parsed.summary || '' };
      }
      updateCharter = {
        goal: parsed.goal ?? parsed.core_goal ?? parsed.objective,
        stack: parsed.stack ?? parsed.tech_stack ?? parsed.technology_stack,
        rules: parsed.rules ?? parsed.boundaries ?? parsed.constraints ?? parsed.engineering_rules,
        stage: parsed.stage ?? parsed.current_stage ?? parsed.phase,
        append_decision: parsed.append_decision ?? parsed.decision ?? parsed.handoff,
      };
    }
  }

  let milestonesOp = null;
  const msRe = /<<MILESTONES>>([\s\S]*?)<<\/MILESTONES>>/gi;
  const mm = msRe.exec(raw);
  if (mm) {
    const parsed = safeJsonParse(stripJsonFence(mm[1]), null);
    if (Array.isArray(parsed)) milestonesOp = { action: 'plan', items: parsed };
    else if (parsed && typeof parsed === 'object') milestonesOp = parsed;
  }

  const cleanText = raw
    .replace(blockRe, '')
    .replace(rolesRe, '')
    .replace(charterRe, '')
    .replace(msRe, '')
    .replace(/<<FINAL>>/gi, '')
    .trim();
  return { cleanText, calls, setRoles, updateCharter, milestonesOp };
}

export class RoomService {
  constructor({ db, config, registryService, eventBus, logger }) {
    this.db = db;
    this.config = config;
    this.registryService = registryService;
    this.eventBus = eventBus;
    this.logger = logger;
  }

  getDefaultWorkspace() {
    const fallback = path.win32.join(os.homedir(), 'AgentHubProjects');
    try {
      const setPath = path.win32.join(this.config.storage.data_dir, 'app-settings.json');
      if (fs.existsSync(setPath)) {
        const saved = JSON.parse(fs.readFileSync(setPath, 'utf8'));
        const candidate = String(saved.default_workspace || saved.projects_root || '').trim();
        if (candidate) {
          const resolved = path.win32.resolve(candidate);
          if (fs.existsSync(resolved)) return resolved;
        }
      }
    } catch { /* ignore */ }
    if (process.env.GATEWAY_DEFAULT_WORKSPACE) {
      const envResolved = path.win32.resolve(process.env.GATEWAY_DEFAULT_WORKSPACE);
      if (fs.existsSync(envResolved)) return envResolved;
    }
    try { fs.mkdirSync(fallback, { recursive: true }); } catch { /* ignore */ }
    return fallback;
  }

  /**
   * Ensures a default Multi-Agent Collaboration Room exists containing all enabled
   * agents ordered by declared priority_rank (Claude #1 -> Codex #2 -> Copilot #3).
   */
  ensureDefaultRoom() {
    const existing = this.db.prepare('SELECT room_id FROM rooms ORDER BY created_at ASC LIMIT 1').get();
    const agents = this.registryService.listAgents({ enabledOnly: true });
    const sorted = [...agents].sort(
      (a, b) => (a.card?.metadata?.priority_rank ?? 50) - (b.card?.metadata?.priority_rank ?? 50)
    );

    if (existing) {
      // Sync newly registered/removed enabled agents into all existing rooms cleanly
      const allRooms = this.db.prepare('SELECT room_id FROM rooms').all();
      for (const r of allRooms) {
        this.syncRoomParticipants(r.room_id, sorted);
      }
      return this.getRoom(existing.room_id);
    }

    const roomId = 'room_default';
    const ts = nowIso();
    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO rooms (
          room_id, title, description, default_mode, max_hops_per_round,
          auto_failover, auto_synthesize, workspace_dir, created_at, updated_at
        ) VALUES (?, ?, ?, 'collab', 5, 1, 0, ?, ?, ?)
      `).run(
        roomId,
        '多 Agent 协作群聊',
        '保留各自原生 Skill、插件与 MCP，把本机多个 Agent 拉进同一个群聊里自由沟通、分工与实时互调。',
        this.getDefaultWorkspace(),
        ts,
        ts
      );

      for (const a of sorted) {
        const defaultEn = a.card?.metadata?.default_room_enabled === false ? 0 : 1;
        this.db.prepare(`
          INSERT OR REPLACE INTO room_participants (room_id, agent_id, priority_rank, enabled, role_hint, added_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          roomId,
          a.agent_id,
          a.card?.metadata?.priority_rank ?? 50,
          defaultEn,
          a.card?.metadata?.group_role_hint || a.role,
          ts
        );
      }
    });

    return this.getRoom(roomId);
  }

  syncRoomParticipants(roomId, enabledAgents) {
    const ts = nowIso();
    const activeSet = new Set(enabledAgents.map((a) => a.agent_id));
    this.db.inTransaction(() => {
      for (const a of enabledAgents) {
        const exists = this.db.prepare('SELECT 1 FROM room_participants WHERE room_id = ? AND agent_id = ?').get(roomId, a.agent_id);
        if (!exists) {
          const defaultEn = a.card?.metadata?.default_room_enabled === false ? 0 : 1;
          this.db.prepare(`
            INSERT INTO room_participants (room_id, agent_id, priority_rank, enabled, role_hint, added_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(
            roomId,
            a.agent_id,
            a.card?.metadata?.priority_rank ?? 50,
            defaultEn,
            a.card?.metadata?.group_role_hint || a.role,
            ts
          );
        }
        // Preserve user-customized priority_rank & role_hint on existing participants!
      }
      // Ensure existing default room refreshes its title/description if upgrading from Copilot -> Agy
      const row = this.db.prepare('SELECT title FROM rooms WHERE room_id = ?').get(roomId);
      if (row && row.title.includes('Copilot') && activeSet.has('agy') && !activeSet.has('copilot')) {
        this.db.prepare(`
          UPDATE rooms SET title = ?, description = ?, updated_at = ? WHERE room_id = ?
        `).run(
          '多 Agent 协作群聊',
          '保留各自原生 Skill、插件与 MCP，把本机多个 Agent 拉进同一个群聊里自由沟通、分工与实时互调。',
          ts,
          roomId
        );
      }
      // Disable participants no longer enabled in registry
      const current = this.db.prepare('SELECT agent_id FROM room_participants WHERE room_id = ?').all(roomId);
      for (const row of current) {
        if (!activeSet.has(row.agent_id)) {
          this.db.prepare('DELETE FROM room_participants WHERE room_id = ? AND agent_id = ?').run(roomId, row.agent_id);
        }
      }
    });
  }

  createRoom({ title, description = '', defaultMode = 'collab', maxHops = 5, autoFailover = true, autoSynthesize = false, workspaceDir = null, projectId = null, directAgentId = null, participantIds = null }) {
    const roomId = newId('room');
    const ts = nowIso();
    const enabledAgents = this.registryService.listAgents({ enabledOnly: true });
    const chosen = Array.isArray(participantIds) && participantIds.length > 0
      ? enabledAgents.filter((a) => participantIds.includes(a.agent_id))
      : enabledAgents;

    const rawDirect = directAgentId ? String(directAgentId).replace(/^@/, '').trim().toLowerCase() : null;
    const cleanDirect = rawDirect && chosen.some((a) => a.agent_id.toLowerCase() === rawDirect)
      ? chosen.find((a) => a.agent_id.toLowerCase() === rawDirect).agent_id
      : null;

    // Inherit workspace & fixed team roles when creating a thread inside a Project!
    let projRow = null;
    const projRolesById = new Map();
    if (projectId) {
      projRow = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
      if (!projRow) throw new Error(`Project not found: ${projectId}`);
      for (const pr of this.db.prepare('SELECT * FROM project_roles WHERE project_id = ?').all(projectId)) {
        projRolesById.set(pr.agent_id, pr);
      }
    }

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO rooms (
          room_id, title, description, default_mode, max_hops_per_round,
          auto_failover, auto_synthesize, workspace_dir, project_id, direct_agent_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        roomId,
        String(title || (cleanDirect ? `私聊 @${cleanDirect}` : '新建协作群聊')).trim().slice(0, 120),
        String(description || '').slice(0, 500),
        defaultMode === 'direct' ? 'direct' : 'collab',
        Math.min(12, Math.max(1, Number(maxHops) || 5)),
        autoFailover ? 1 : 0,
        autoSynthesize ? 1 : 0,
        workspaceDir || projRow?.workspace_dir || this.getDefaultWorkspace(),
        projRow ? projRow.project_id : null,
        cleanDirect,
        ts,
        ts
      );

      for (const a of chosen) {
        const pr = projRolesById.get(a.agent_id);
        const defaultEn = a.card?.metadata?.default_room_enabled === false ? 0 : 1;
        // Always ensure the 1-on-1 private target itself is enabled while keeping teammates enabled for cross-agent calling & relay!
        const en = cleanDirect === a.agent_id ? 1 : (pr ? pr.enabled : defaultEn);
        this.db.prepare(`
          INSERT INTO room_participants (room_id, agent_id, priority_rank, enabled, role_hint, added_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          roomId,
          a.agent_id,
          pr ? pr.priority_rank : (a.card?.metadata?.priority_rank ?? 50),
          en,
          pr ? (pr.role_title || a.card?.metadata?.group_role_hint || a.role) : (a.card?.metadata?.group_role_hint || a.role),
          ts
        );
      }

      if (projRow) {
        this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(ts, projRow.project_id);
      }
    });

    return this.getRoom(roomId);
  }

  listRooms() {
    const rows = this.db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC').all();
    if (rows.length === 0) return [];

    // Batched queries eliminate the N+1 participant query pattern across rooms
    const allParticipants = this.db.prepare(`
      SELECT rp.*, a.name, a.health_status, a.last_health_detail, a.role, a.adapter_type, a.danger_level, a.card_json
      FROM room_participants rp
      JOIN agents a ON a.agent_id = rp.agent_id
      ORDER BY rp.room_id ASC, rp.priority_rank ASC, rp.agent_id ASC
    `).all();
    const byRoom = new Map();
    for (const p of allParticipants) {
      let arr = byRoom.get(p.room_id);
      if (!arr) {
        arr = [];
        byRoom.set(p.room_id, arr);
      }
      arr.push(p);
    }

    const msgCounts = new Map();
    for (const r of this.db.prepare(`
      SELECT room_id, COUNT(*) AS cnt, MAX(created_at) AS last_at FROM room_messages GROUP BY room_id
    `).all()) {
      msgCounts.set(r.room_id, { count: Number(r.cnt || 0), last_at: r.last_at || null });
    }

    return rows.map((r) => this.hydrateRoom(r, byRoom.get(r.room_id) || [], msgCounts.get(r.room_id)));
  }

  getRoom(roomId) {
    const row = this.db.prepare('SELECT * FROM rooms WHERE room_id = ?').get(roomId);
    if (!row) return null;
    return this.hydrateRoom(row);
  }

  hydrateRoom(row, prefetchedParticipants = null, msgMeta = null) {
    const pRows = prefetchedParticipants ?? this.db.prepare(`
      SELECT rp.*, a.name, a.health_status, a.last_health_detail, a.role, a.adapter_type, a.danger_level, a.card_json
      FROM room_participants rp
      JOIN agents a ON a.agent_id = rp.agent_id
      WHERE rp.room_id = ?
      ORDER BY rp.priority_rank ASC, rp.agent_id ASC
    `).all(row.room_id);

    const participants = pRows.map((p) => {
      const card = safeJsonParse(p.card_json, {});
      return {
        agent_id: p.agent_id,
        name: p.name,
        priority_rank: p.priority_rank,
        enabled: p.enabled === 1,
        role: p.role,
        role_hint: p.role_hint,
        model_override: p.model_override || '',
        effort_level: p.effort_level || '',
        health_status: p.health_status,
        last_health_detail: p.last_health_detail,
        adapter_type: p.adapter_type,
        danger_level: p.danger_level,
        aliases: card.metadata?.aliases || [p.agent_id],
        capabilities: card.capabilities || [],
        default_chat_skill: card.metadata?.default_chat_skill || card.skills?.[0]?.skill_id || null,
      };
    });

    let projectName = null;
    if (row.project_id) {
      projectName = this.db.prepare('SELECT name FROM projects WHERE project_id = ?').get(row.project_id)?.name || null;
    }

    return {
      room_id: row.room_id,
      project_id: row.project_id || null,
      project_name: projectName,
      direct_agent_id: row.direct_agent_id || null,
      title: row.title,
      description: row.description,
      default_mode: row.default_mode,
      permission_mode: row.permission_mode || 'auto',
      max_hops_per_round: row.max_hops_per_round,
      auto_failover: row.auto_failover === 1,
      auto_synthesize: row.auto_synthesize === 1,
      workspace_dir: row.workspace_dir,
      created_at: row.created_at,
      updated_at: row.updated_at,
      message_count: msgMeta?.count ?? undefined,
      last_message_at: msgMeta?.last_at ?? undefined,
      participants,
    };
  }

  updateRoomSettings(roomId, { title, defaultMode, permissionMode, maxHops, autoFailover, autoSynthesize, workspaceDir, directAgentId }) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const ts = nowIso();
    const validPerm = ['review', 'auto', 'turbo'].includes(permissionMode)
      ? permissionMode
      : (room.permission_mode || 'auto');
    let nextDirect = room.direct_agent_id || null;
    if (directAgentId !== undefined) {
      const cleaned = directAgentId ? String(directAgentId).replace(/^@/, '').trim().toLowerCase() : '';
      if (!cleaned) {
        nextDirect = null;
      } else {
        const hit = room.participants.find((p) => p.agent_id.toLowerCase() === cleaned);
        nextDirect = hit ? hit.agent_id : null;
      }
    }
    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE rooms
        SET title = ?, default_mode = ?, permission_mode = ?, max_hops_per_round = ?, auto_failover = ?, auto_synthesize = ?, workspace_dir = ?, direct_agent_id = ?, updated_at = ?
        WHERE room_id = ?
      `).run(
        title !== undefined ? String(title).trim().slice(0, 120) : room.title,
        defaultMode === 'direct' ? 'direct' : defaultMode === 'collab' ? 'collab' : room.default_mode,
        validPerm,
        maxHops !== undefined ? Math.min(12, Math.max(1, Number(maxHops) || 5)) : room.max_hops_per_round,
        autoFailover !== undefined ? (autoFailover ? 1 : 0) : (room.auto_failover ? 1 : 0),
        autoSynthesize !== undefined ? (autoSynthesize ? 1 : 0) : (room.auto_synthesize ? 1 : 0),
        workspaceDir !== undefined && String(workspaceDir).trim() ? String(workspaceDir).trim() : room.workspace_dir,
        nextDirect,
        ts,
        roomId
      );
      if (nextDirect) {
        this.db.prepare('UPDATE room_participants SET enabled = 1 WHERE room_id = ? AND agent_id = ?').run(roomId, nextDirect);
      }
    });
    return this.getRoom(roomId);
  }

  updateRuntimeConfig(roomId, { permissionMode, participants } = {}) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const ts = nowIso();
    this.db.inTransaction(() => {
      if (permissionMode && ['review', 'auto', 'turbo'].includes(permissionMode)) {
        this.db.prepare('UPDATE rooms SET permission_mode = ?, updated_at = ? WHERE room_id = ?')
          .run(permissionMode, ts, roomId);
      }
      if (Array.isArray(participants)) {
        const validEfforts = new Set(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
        for (const it of participants) {
          const cur = room.participants.find((p) => p.agent_id === it?.agent_id);
          if (!cur) continue;
          const nextModel = it.model_override !== undefined
            ? String(it.model_override || '').trim().slice(0, 80)
            : (cur.model_override || '');
          const rawEffort = it.effort_level !== undefined ? String(it.effort_level || '').trim().toLowerCase() : (cur.effort_level || '');
          // Agy model IDs already encode thinking tier; clear effort_level when an explicit Agy model is chosen
          const nextEffort = (cur.agent_id === 'agy' && nextModel)
            ? ''
            : (validEfforts.has(rawEffort) ? rawEffort : '');
          this.db.prepare(`
            UPDATE room_participants SET model_override = ?, effort_level = ? WHERE room_id = ? AND agent_id = ?
          `).run(nextModel, nextEffort, roomId, cur.agent_id);
        }
        this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(ts, roomId);
      }
    });
    return this.getRoom(roomId);
  }

  setParticipantEnabled(roomId, agentId, enabled) {
    return this.updateParticipant(roomId, agentId, { enabled });
  }

  updateParticipant(roomId, agentId, { enabled, roleHint, priorityRank } = {}) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const cur = room.participants.find((p) => p.agent_id === agentId);
    if (!cur) throw new Error(`Participant ${agentId} not found in room ${roomId}`);
    const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : (cur.enabled ? 1 : 0);
    const nextRole = roleHint !== undefined ? String(roleHint).trim().slice(0, 80) : cur.role_hint;
    const nextRank = priorityRank !== undefined ? Math.min(99, Math.max(1, Number(priorityRank) || cur.priority_rank)) : cur.priority_rank;
    this.db.prepare(`
      UPDATE room_participants
      SET enabled = ?, role_hint = ?, priority_rank = ?
      WHERE room_id = ? AND agent_id = ?
    `).run(nextEnabled, nextRole, nextRank, roomId, agentId);
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(nowIso(), roomId);
    return this.getRoom(roomId);
  }

  updateParticipantsRoles(roomId, items = []) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    if (!Array.isArray(items) || items.length === 0) return room;
    const ts = nowIso();
    this.db.inTransaction(() => {
      for (const it of items) {
        const cur = room.participants.find((p) => p.agent_id === it?.agent_id);
        if (!cur) continue;
        const nextEnabled = it.enabled !== undefined ? (it.enabled ? 1 : 0) : (cur.enabled ? 1 : 0);
        const nextRole = it.role_hint !== undefined ? String(it.role_hint).trim().slice(0, 80) : cur.role_hint;
        const nextRank = it.priority_rank !== undefined
          ? Math.min(99, Math.max(1, Number(it.priority_rank) || cur.priority_rank))
          : cur.priority_rank;
        this.db.prepare(`
          UPDATE room_participants
          SET enabled = ?, role_hint = ?, priority_rank = ?
          WHERE room_id = ? AND agent_id = ?
        `).run(nextEnabled, nextRole, nextRank, roomId, cur.agent_id);

        // Keep parent Project roles aligned when editing roles inside a Project thread
        if (room.project_id) {
          this.db.prepare(`
            UPDATE project_roles
            SET enabled = ?, role_title = ?, priority_rank = ?, updated_at = ?
            WHERE project_id = ? AND agent_id = ?
          `).run(nextEnabled, nextRole, nextRank, ts, room.project_id, cur.agent_id);
        }
      }
      this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(ts, roomId);
    });
    return this.getRoom(roomId);
  }

  deleteRoom(roomId) {
    if (roomId === 'room_default') {
      throw new Error('Default collaboration room cannot be deleted');
    }
    const res = this.db.prepare('DELETE FROM rooms WHERE room_id = ?').run(roomId);
    return { deleted: res.changes > 0, room_id: roomId };
  }

  /**
   * Exports a Room's conversation timeline, cross-agent handoffs, artifact SHA-256 refs,
   * and token/cost summary as a clean Markdown document.
   */
  exportRoomMarkdown(roomId) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const msgs = this.listRoomMessages(roomId, { limit: 5000 });
    const lines = [
      `# ${room.title}`,
      '',
      `- **Room ID**: \`${room.room_id}\``,
      `- **Workspace**: \`${room.workspace_dir}\``,
      `- **Participants (by priority)**: ${room.participants.filter((p) => p.enabled).map((p) => `#${p.priority_rank} @${p.agent_id}`).join(' → ')}`,
      `- **Exported At**: ${nowIso()}`,
      '',
      '---',
      '',
    ];

    for (const m of msgs) {
      const time = m.created_at.slice(0, 19).replace('T', ' ');
      const toPart = m.target_agent_id ? ` → @${m.target_agent_id}` : '';
      const durPart = m.duration_ms ? ` (${(m.duration_ms / 1000).toFixed(1)}s)` : '';
      lines.push(`### [${time}] ${m.sender_id}${toPart} · \`${m.kind}\`${durPart}`);
      lines.push('');
      lines.push(m.content);
      if ((m.artifact_refs || []).length > 0) {
        lines.push('');
        lines.push('**Artifacts**:');
        for (const a of m.artifact_refs) {
          lines.push(`- \`${a.artifact_id}\` ${a.name || ''} (SHA-256: \`${a.sha256 || ''}\`)`);
        }
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  resolveParticipantByAlias(room, aliasOrId) {
    const key = String(aliasOrId || '').toLowerCase().trim();
    return room.participants.find((p) => {
      if (!p.enabled) return false;
      if (p.agent_id.toLowerCase() === key) return true;
      return (p.aliases || []).some((al) => al.toLowerCase() === key);
    }) || null;
  }

  /**
   * Finds the next available fallback participant with lower priority (higher rank number)
   * or any other healthy participant when a primary agent fails.
   */
  findFailoverParticipant(room, failedAgentIds = []) {
    const failedSet = new Set(failedAgentIds);
    const candidates = room.participants
      .filter((p) => p.enabled && !failedSet.has(p.agent_id))
      .sort((a, b) => a.priority_rank - b.priority_rank);

    const healthyFirst = candidates.find((c) => c.health_status === 'healthy');
    return healthyFirst || candidates[0] || null;
  }

  appendRoomMessage({
    roomId,
    roundId,
    traceId = null,
    taskId = null,
    senderType,
    senderId,
    targetAgentId = null,
    replyToMsgId = null,
    kind = 'chat',
    content,
    artifactRefs = [],
    traceMeta = null,
    usage = null,
    durationMs = null,
  }) {
    const msgId = newId('rmsg');
    const ts = nowIso();
    const redacted = redactSecretsInText(String(content ?? ''));

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO room_messages (
          room_msg_id, room_id, round_id, trace_id, task_id,
          sender_type, sender_id, target_agent_id, reply_to_msg_id,
          kind, content, artifact_refs_json, trace_meta_json, usage_json, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        msgId,
        roomId,
        roundId,
        traceId,
        taskId,
        senderType,
        senderId,
        targetAgentId,
        replyToMsgId,
        kind,
        redacted.text,
        JSON.stringify(artifactRefs),
        traceMeta ? JSON.stringify(traceMeta) : null,
        usage ? JSON.stringify(usage) : null,
        durationMs ?? null,
        ts
      );

      this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(ts, roomId);

      this.eventBus.emit({
        traceId: traceId || `trc_${roomId}`,
        taskId,
        eventType: 'room.message',
        actorType: senderType === 'user' ? 'user' : senderType === 'system' ? 'orchestrator' : 'worker_agent',
        actorId: senderId,
        payload: {
          room_msg_id: msgId,
          room_id: roomId,
          round_id: roundId,
          sender_type: senderType,
          sender_id: senderId,
          target_agent_id: targetAgentId,
          kind,
          content: redacted.text,
          artifact_refs: artifactRefs,
          trace_meta: traceMeta,
          usage,
          duration_ms: durationMs,
          created_at: ts,
        },
      });
    });

    return this.getRoomMessage(msgId);
  }

  autoTitleIfDefault(roomId, userText) {
    const row = this.db.prepare('SELECT title FROM rooms WHERE room_id = ?').get(roomId);
    if (!row) return null;
    if (roomId === 'room_default') return null;
    const isAutoName = /^(?:协作群\s+\d{1,2}:\d{2}|新建协作|新会话)/.test(String(row.title || '').trim());
    if (!isAutoName) return null;
    const msgCount = Number(
      this.db.prepare("SELECT COUNT(*) AS c FROM room_messages WHERE room_id = ? AND sender_type = 'user'").get(roomId)?.c || 0
    );
    if (msgCount > 1) return null;
    const stripped = String(userText || '')
      .replace(/^\s*(?:@[a-zA-Z0-9_\u4e00-\u9fa5-]+\s*)+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) return null;
    const nextTitle = stripped.length > 26 ? `${stripped.slice(0, 26)}…` : stripped;
    this.db.prepare('UPDATE rooms SET title = ?, updated_at = ? WHERE room_id = ?').run(nextTitle, nowIso(), roomId);
    return nextTitle;
  }

  getRoomMessage(msgId) {
    const row = this.db.prepare('SELECT * FROM room_messages WHERE room_msg_id = ?').get(msgId);
    if (!row) return null;
    return this.hydrateMessage(row);
  }

  hydrateMessage(row) {
    return {
      room_msg_id: row.room_msg_id,
      room_id: row.room_id,
      round_id: row.round_id,
      trace_id: row.trace_id,
      task_id: row.task_id,
      sender_type: row.sender_type,
      sender_id: row.sender_id,
      target_agent_id: row.target_agent_id,
      reply_to_msg_id: row.reply_to_msg_id,
      kind: row.kind,
      content: row.content,
      artifact_refs: safeJsonParse(row.artifact_refs_json, []),
      trace_meta: safeJsonParse(row.trace_meta_json, null),
      usage: safeJsonParse(row.usage_json, null),
      duration_ms: row.duration_ms,
      created_at: row.created_at,
    };
  }

  clearRoomMessages(roomId) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`ROOM_NOT_FOUND: ${roomId}`);
    const ts = nowIso();
    let deletedCount = 0;
    this.db.inTransaction(() => {
      const res = this.db.prepare('DELETE FROM room_messages WHERE room_id = ?').run(roomId);
      deletedCount = Number(res.changes || 0);
      this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(ts, roomId);
    });
    return { cleared: true, room_id: roomId, deleted_messages: deletedCount };
  }

  listRoomMessages(roomId, { limit = 100, beforeCreatedAt = null } = {}) {
    const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 100));
    const rows = beforeCreatedAt
      ? this.db.prepare(`
          SELECT * FROM room_messages WHERE room_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?
        `).all(roomId, beforeCreatedAt, safeLimit)
      : this.db.prepare(`
          SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
        `).all(roomId, safeLimit);
    return rows.reverse().map((r) => this.hydrateMessage(r));
  }

  countRoomMessages(roomId) {
    return Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM room_messages WHERE room_id = ?').get(roomId)?.cnt || 0
    );
  }

  /**
   * Millisecond Full-Text Search across group chat messages using SQLite FTS5 trigram index
   * (supports Chinese & English substrings >= 3 chars; cleanly falls back to LIKE for 1-2 chars).
   */
  searchMessages(query, { roomId = null, limit = 30 } = {}) {
    const q = String(query || '').trim();
    if (!q) return { query: '', engine: 'none', matches: [] };
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));

    const hasFts = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_messages_fts'").get()
    );

    if (hasFts && [...q].length >= 3) {
      // Phrase-escape query for trigram FTS5 so punctuation (@, ., :, -) never throws syntax error
      const ftsExpr = `"${q.replace(/"/g, '""')}"`;
      try {
        const sql = roomId
          ? `
            SELECT m.*, r.title AS room_title
            FROM room_messages_fts f
            JOIN room_messages m ON m.rowid = f.rowid
            JOIN rooms r ON r.room_id = m.room_id
            WHERE room_messages_fts MATCH ? AND m.room_id = ?
            ORDER BY m.created_at DESC LIMIT ?
          `
          : `
            SELECT m.*, r.title AS room_title
            FROM room_messages_fts f
            JOIN room_messages m ON m.rowid = f.rowid
            JOIN rooms r ON r.room_id = m.room_id
            WHERE room_messages_fts MATCH ?
            ORDER BY m.created_at DESC LIMIT ?
          `;
        const rows = roomId
          ? this.db.prepare(sql).all(ftsExpr, roomId, safeLimit)
          : this.db.prepare(sql).all(ftsExpr, safeLimit);
        return {
          query: q,
          engine: 'sqlite-fts5-trigram',
          matches: rows.map((r) => ({ ...this.hydrateMessage(r), room_title: r.room_title })),
        };
      } catch {
        // Fallback cleanly to LIKE if query cannot match FTS5 expression
      }
    }

    const likePattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const sql = roomId
      ? `
        SELECT m.*, r.title AS room_title
        FROM room_messages m
        JOIN rooms r ON r.room_id = m.room_id
        WHERE m.room_id = ? AND m.content LIKE ? ESCAPE '\\'
        ORDER BY m.created_at DESC LIMIT ?
      `
      : `
        SELECT m.*, r.title AS room_title
        FROM room_messages m
        JOIN rooms r ON r.room_id = m.room_id
        WHERE m.content LIKE ? ESCAPE '\\'
        ORDER BY m.created_at DESC LIMIT ?
      `;
    const rows = roomId
      ? this.db.prepare(sql).all(roomId, likePattern, safeLimit)
      : this.db.prepare(sql).all(likePattern, safeLimit);
    return {
      query: q,
      engine: 'sqlite-like',
      matches: rows.map((r) => ({ ...this.hydrateMessage(r), room_title: r.room_title })),
    };
  }

  /**
   * Builds a strictly bounded, summarized transcript of recent room messages
   * so agents share relevant group context without context explosion.
   */
  /**
   * Builds a compact, bounded transcript prioritizing the NEWEST messages first
   * so agents always see the latest turns while staying strictly within token budget.
   */
  buildBoundedRoomTranscript(roomId, { maxMessages = 12, maxChars = 8000, excludeMsgId = null } = {}) {
    const msgs = this.listRoomMessages(roomId, { limit: maxMessages + (excludeMsgId ? 2 : 0) });
    const filtered = msgs.filter((m) => m.kind !== 'tool_call' && !(excludeMsgId && m.room_msg_id === excludeMsgId));
    const selectedRev = [];
    let total = 0;

    // Walk newest -> oldest so recent turns are NEVER dropped in favor of stale older messages!
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      const m = filtered[i];
      const snippet = m.content.length > 1200 ? `${m.content.slice(0, 1200)}...[truncated]` : m.content;
      const toPart = m.target_agent_id ? ` -> @${m.target_agent_id}` : '';
      const line = `[${m.created_at.slice(11, 19)}] ${m.sender_id}${toPart} (${m.kind}): ${snippet}`;
      if (selectedRev.length > 0 && total + line.length + 1 > maxChars) break;
      const clipped = selectedRev.length === 0 && line.length > maxChars
        ? `${line.slice(0, Math.max(200, maxChars - 16))}...[truncated]`
        : line;
      selectedRev.push(clipped);
      total += clipped.length + 1;
      if (selectedRev.length >= maxMessages) break;
    }

    return selectedRev.reverse().join('\n');
  }
}
