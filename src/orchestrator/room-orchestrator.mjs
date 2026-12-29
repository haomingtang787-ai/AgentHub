import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/ids.mjs';
import { parseHandoffDirectives, parseMentions } from '../core/room-service.mjs';
import { TaskError } from '../core/task-service.mjs';

/**
 * RoomOrchestrator:
 * Breaks the wall between local Windows CLI agents (Claude > Codex > Copilot)
 * by turning any group chat round into durable A2A Tasks with:
 *  - Priority default routing (Claude #1 -> Codex #2 -> Copilot #3)
 *  - @mention & @all fan-out
 *  - Real-time mutual calling via BOTH MCP `gateway.ask_agent` AND `<<CALL @agent>>` handoffs
 *  - Anti-ping-pong cycle & hop budget enforcement
 *  - Automatic priority failover when an agent fails/is unreachable
 *  - Optional Claude lead synthesis after delegated peers reply
 *  - Automatic extraction of fenced ```diff / ```patch code blocks into immutable Artifact Vault!
 */
export class RoomOrchestrator {
  constructor({
    db,
    config,
    roomService,
    projectService = null,
    registryService,
    taskService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    adapterManager,
    mcpToolHub,
    providerPricingService = null,
    logger,
  }) {
    this.db = db;
    this.config = config;
    this.roomService = roomService;
    this.projectService = projectService;
    this.registryService = registryService;
    this.taskService = taskService;
    this.artifactStore = artifactStore;
    this.contextService = contextService;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.adapterManager = adapterManager;
    this.mcpToolHub = mcpToolHub;
    this.providerPricingService = providerPricingService;
    this.logger = logger;

    // Active rounds: roundId -> { roomId, traceId, rootTaskId, hopsUsed, maxHops, canceled, activeTaskIds, usedMcpAsk }
    this.activeRounds = new Map();
    // Bounded memory of recently canceled round IDs so delayed MCP callbacks cannot resurrect a canceled round
    this.canceledRoundIds = new Set();
    // Active streaming turns for instant UI bubble display: taskId -> liveTurn
    this.liveTurns = new Map();

    // Wire MCP `gateway.ask_agent`, `gateway_set_team_roles`, `gateway_update_project_charter`, and `gateway_manage_milestones`
    this.mcpToolHub.setAskAgentHandler((req) => this.handleMcpAskAgent(req));
    this.mcpToolHub.setTeamRolesHandlerFn((req) => this.handleAgentSetTeamRoles(req));
    this.mcpToolHub.setUpdateProjectCharterHandlerFn((req) => this.handleAgentUpdateProjectCharter(req));
    this.mcpToolHub.setManageMilestonesHandlerFn((req) => this.handleAgentManageMilestones(req));
  }

  async handleAgentSetTeamRoles({ session, roles, summary = '' }) {
    const room = session.roomId ? this.roomService.getRoom(session.roomId) : this.roomService.ensureDefaultRoom();
    if (!room) throw new Error('Active room not found');

    let updatedProject = null;
    if (room.project_id && this.projectService) {
      updatedProject = this.projectService.updateProjectRoles(room.project_id, roles, {
        actorId: session.agentId,
        traceId: session.traceId,
      });
      if (summary) {
        updatedProject = this.projectService.updateProjectCharter(
          room.project_id,
          { charter: { append_decision: `[@${session.agentId} 确认分工] ${summary}` } },
          { actorId: session.agentId, traceId: session.traceId }
        );
      }
    } else {
      this.roomService.updateParticipantsRoles(
        room.room_id,
        roles.map((r) => ({
          agent_id: r.agent_id,
          role_hint: r.role_title || r.role_hint,
          priority_rank: r.priority_rank,
          enabled: r.enabled,
        }))
      );
    }

    const lines = roles.map((r) => {
      const own = r.ownership_paths ? ` · 目录: \`${r.ownership_paths}\`` : '';
      return `- **#${r.priority_rank || '-'} @${r.agent_id}** → 【${r.role_title || r.role_hint || '成员'}】${own}${r.responsibilities ? `（${r.responsibilities}）` : ''}`;
    });
    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: session.roundId || 'rnd_roles',
      traceId: session.traceId,
      taskId: session.taskId,
      senderType: 'system',
      senderId: 'project_hub',
      kind: 'chat',
      content: `📋 **@${session.agentId} 已正式确认并锁定${updatedProject ? `项目「${updatedProject.name}」` : '本群'}分工契约**${summary ? `：${summary}` : ''}：\n${lines.join('\n')}`,
    });

    return {
      ok: true,
      scope: updatedProject ? 'project' : 'room',
      project_id: updatedProject?.project_id || null,
      roles: updatedProject ? updatedProject.roles : this.roomService.getRoom(room.room_id)?.participants,
    };
  }

  async handleAgentUpdateProjectCharter({ session, patch = {} }) {
    const room = session.roomId ? this.roomService.getRoom(session.roomId) : this.roomService.ensureDefaultRoom();
    if (!room) throw new Error('Active room not found');
    if (!room.project_id || !this.projectService) {
      return {
        ok: false,
        message: '当前是独立对话（未归属项目），请引导用户先「新建项目」以启用跨对话项目章程持久化。',
      };
    }

    const updated = this.projectService.updateProjectCharter(
      room.project_id,
      { charter: patch },
      { actorId: session.agentId, traceId: session.traceId }
    );
    const summaryLines = [];
    if (patch.goal && String(patch.goal).trim()) summaryLines.push(`- **核心目标**：${updated.charter.goal}`);
    if (patch.stack && String(patch.stack).trim()) summaryLines.push(`- **技术栈**：${updated.charter.stack}`);
    if (patch.rules && String(patch.rules).trim()) summaryLines.push(`- **工程边界与规范**：${updated.charter.rules}`);
    if (patch.stage && String(patch.stage).trim()) summaryLines.push(`- **当前阶段**：${updated.charter.stage}`);
    if (patch.append_decision && String(patch.append_decision).trim()) summaryLines.push(`- **新增决策**：${String(patch.append_decision).trim()}`);
    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: session.roundId || 'rnd_charter',
      traceId: session.traceId,
      taskId: session.taskId,
      senderType: 'system',
      senderId: 'project_hub',
      kind: 'chat',
      content: `📌 **@${session.agentId} 已写入项目「${updated.name}」章程**（后续同项目新对话将永久自动继承）：${summaryLines.length ? `\n${summaryLines.join('\n')}` : ''}`,
    });

    return { ok: true, project_id: updated.project_id, charter: updated.charter };
  }

  async handleAgentManageMilestones({ session, action = 'plan', items = [], replace = false, summary = '' }) {
    const room = session.roomId ? this.roomService.getRoom(session.roomId) : this.roomService.ensureDefaultRoom();
    if (!room) throw new Error('Active room not found');
    if (!room.project_id || !this.projectService) {
      return {
        ok: false,
        message: '当前是独立对话（未归属项目），请引导用户先「新建项目」以启用项目里程碑任务板。',
      };
    }
    if (action === 'list' || !Array.isArray(items) || items.length === 0) {
      const p = this.projectService.getProject(room.project_id);
      return { ok: true, project_id: p.project_id, summary: p.milestone_summary, milestones: p.milestones };
    }
    const updated = this.projectService.upsertMilestones(room.project_id, items, {
      replace: Boolean(replace),
      actorId: session.agentId,
      traceId: session.traceId,
    });
    const statusLabel = { todo: '待做', in_progress: '进行中', in_review: '待验收', done: '已完成', blocked: '阻塞' };
    const previewLines = items.slice(0, 6).map((it) => {
      const st = statusLabel[String(it.status || 'todo').toLowerCase()] || it.status || '待做';
      const ph = it.phase ? `[${it.phase}] ` : '';
      const own = it.owner_agent_id || it.owner ? ` (@${String(it.owner_agent_id || it.owner).replace(/^@/, '')})` : '';
      return `- [${st}] ${ph}**${it.title || it.milestone_id || '任务'}**${own}${it.evidence ? ` — ${it.evidence}` : ''}`;
    });
    const msSum = updated.milestone_summary;
    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: session.roundId || 'rnd_milestones',
      traceId: session.traceId,
      taskId: session.taskId,
      senderType: 'system',
      senderId: 'project_hub',
      kind: 'chat',
      content: `☑ **@${session.agentId} 更新了项目「${updated.name}」里程碑任务板**（进度：**${msSum.done}/${msSum.total}**）${summary ? `：${summary}` : ''}：\n${previewLines.join('\n')}`,
    });
    return { ok: true, project_id: updated.project_id, summary: msSum, milestones: updated.milestones };
  }

  getLiveTurns(roomId = null) {
    const out = [];
    for (const t of this.liveTurns.values()) {
      if (!roomId || t.room_id === roomId) {
        out.push({
          task_id: t.task_id,
          room_id: t.room_id,
          round_id: t.round_id,
          agent_id: t.agent_id,
          caller_id: t.caller_id,
          is_synthesis: t.is_synthesis,
          status_text: t.status_text,
          partial_text: t.partial_text,
          steps: t.steps || [],
          provider_name: t.provider_name || null,
          actual_model: t.actual_model || null,
          ttft_ms: t.ttft_ms ?? null,
          live_tok_per_sec: t.live_tok_per_sec ?? null,
          started_at: t.started_at,
        });
      }
    }
    return out;
  }

  async stopRoom(roomId, reason = '用户截断了当前回复') {
    const matchingRounds = [...this.activeRounds.values()].filter((r) => r.roomId === roomId);
    if (matchingRounds.length === 0) {
      return { canceled: false, round_ids: [], task_ids: [], preserved_partial: false };
    }
    const roundIds = [];
    const taskIds = [];
    let preservedPartial = false;
    for (const r of matchingRounds) {
      const res = await this.cancelRound(r.roundId, reason);
      if (res.canceled) {
        roundIds.push(r.roundId);
        taskIds.push(...res.task_ids);
        if (res.preserved_partial) preservedPartial = true;
      }
    }
    return {
      canceled: roundIds.length > 0,
      round_ids: roundIds,
      task_ids: taskIds,
      preserved_partial: preservedPartial,
    };
  }

  isTaskActive(taskId) {
    for (const rs of this.activeRounds.values()) {
      if (rs.activeTaskIds.has(taskId)) return true;
    }
    return false;
  }

  async stop() {
    for (const roundId of [...this.activeRounds.keys()]) {
      await this.cancelRound(roundId, 'Gateway shutting down');
    }
  }

  /**
   * Entry point when user posts a message in a Collaboration Room.
   * Returns immediately after persisting user message & launching async round execution.
   */
  postUserMessage(roomId, { text, mode = null, maxHops = null, attachments = [] }) {
    const room = this.roomService.getRoom(roomId);
    if (!room) throw new TaskError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    const cleanText = String(text || '').trim();
    const safeAttachments = Array.isArray(attachments)
      ? attachments
          .filter((a) => a && a.path)
          .slice(0, 8)
          .map((a) => {
            const rawPath = String(a.path).trim();
            let detectedFolder = a.kind === 'folder';
            try {
              if (fs.existsSync(rawPath) && fs.statSync(rawPath).isDirectory()) detectedFolder = true;
            } catch { /* ignore */ }
            const kind = detectedFolder ? 'folder' : (a.kind === 'image' ? 'image' : 'file');
            return {
              attachment_id: a.attachment_id || null,
              name: String(a.name || path.win32.basename(rawPath) || rawPath).slice(0, 120),
              path: rawPath,
              kind,
              mime_type: kind === 'folder' ? 'inode/directory' : (a.mime_type || 'application/octet-stream'),
              byte_size: kind === 'folder' ? 0 : Number(a.byte_size || 0),
            };
          })
      : [];
    if (!cleanText && safeAttachments.length === 0) {
      throw new TaskError('EMPTY_MESSAGE', 'Message text is required', 400);
    }

    const deniedGlobals = (this.config.security?.denied_global_paths || []).map((p) => path.win32.resolve(p).toLowerCase());
    const extraDirs = [];
    const seenExtraDirs = new Set();
    const roomWsKey = path.win32.resolve(room.workspace_dir || this.config.workspace_root).toLowerCase();
    for (const a of safeAttachments) {
      try {
        if (!fs.existsSync(a.path)) continue;
        const resolved = path.win32.resolve(a.path);
        const dirCandidate = a.kind === 'folder' ? resolved : path.win32.dirname(resolved);
        const key = dirCandidate.toLowerCase();
        if (key === roomWsKey || seenExtraDirs.has(key)) continue;
        if (deniedGlobals.some((d) => key === d || key.startsWith(`${d}\\`))) continue;
        seenExtraDirs.add(key);
        extraDirs.push(dirCandidate);
      } catch { /* ignore */ }
    }

    const describeAttachmentForPrompt = (a) => {
      if (a.kind === 'folder') {
        let preview = '';
        try {
          if (fs.existsSync(a.path) && fs.statSync(a.path).isDirectory()) {
            const entries = fs.readdirSync(a.path, { withFileTypes: true });
            const sample = entries
              .slice(0, 15)
              .map((ent) => (ent.isDirectory() ? `${ent.name}/` : ent.name))
              .join(', ');
            preview = entries.length > 0
              ? `（共 ${entries.length} 项：${sample}${entries.length > 15 ? ' 等' : ''}）`
              : '（空文件夹）';
          }
        } catch { /* ignore */ }
        return `- [文件夹] ${a.name}: ${a.path}${preview}`;
      }
      return `- [${a.kind === 'image' ? '图片' : '文件'}] ${a.name}: ${a.path}`;
    };

    const effectiveMode = mode === 'direct' ? 'direct' : mode === 'collab' ? 'collab' : room.default_mode;
    const effectiveMaxHops = Math.min(12, Math.max(1, Number(maxHops) || room.max_hops_per_round));
    const roundId = newId('rnd');
    const traceId = newId('trc');

    const route = parseMentions(cleanText, room.participants);
    if (route.targets.length === 0) {
      throw new TaskError('NO_AGENTS_IN_ROOM', 'No enabled agents available in this room', 400);
    }

    const userMsg = this.roomService.appendRoomMessage({
      roomId,
      roundId,
      traceId,
      senderType: 'user',
      senderId: 'user',
      targetAgentId: route.mode === 'broadcast' ? 'all' : route.targets.join(','),
      kind: 'chat',
      content: cleanText || `发送了 ${safeAttachments.length} 个附件`,
      traceMeta: safeAttachments.length > 0 ? { attachments: safeAttachments } : null,
    });
    this.roomService.autoTitleIfDefault(roomId, cleanText);

    const promptWithAttachments = safeAttachments.length > 0
      ? [
          cleanText || '请查看并分析以下引用的本地文件、文件夹或截图：',
          '',
          '【用户本条消息引用的本地路径（已放行读取权限，请直接用读取/列目录工具查看）】：',
          ...safeAttachments.map(describeAttachmentForPrompt),
        ].join('\n')
      : cleanText;

    const roundState = {
      roundId,
      roomId,
      traceId,
      mode: effectiveMode,
      maxHops: effectiveMaxHops,
      hopsUsed: 0,
      canceled: false,
      activeTaskIds: new Set(),
      peerCallPairs: new Map(), // "a->b" -> count (anti ping-pong)
      delegatedPeers: new Set(),
      usedMcpAsk: false,
      rootTaskId: null,
      extraDirs,
    };
    this.activeRounds.set(roundId, roundState);

    // Run asynchronously so HTTP returns immediately while SSE streams live progress
    this.runRound({ room, roundState, userMsg, route, userText: promptWithAttachments })
      .catch((err) => {
        this.logger.error('Room round execution failed', { round_id: roundId, error: err.message });
        try {
          if (this.roomService.getRoom(roomId)) {
            this.roomService.appendRoomMessage({
              roomId,
              roundId,
              traceId,
              senderType: 'system',
              senderId: 'orchestrator',
              kind: 'error',
              content: `本轮协作异常中止：${err.message}`,
            });
          }
        } catch {
          // Room may have been deleted mid-round
        }
      })
      .finally(() => {
        this.activeRounds.delete(roundId);
      });

    return {
      room_id: roomId,
      round_id: roundId,
      trace_id: traceId,
      mode: effectiveMode,
      route,
      user_message: userMsg,
      live_turns: this.getLiveTurns(roomId),
    };
  }

  /**
   * On-demand manual synthesis triggered explicitly by the user when they want
   * the room's current #1 lead to summarize prior discussion.
   */
  triggerManualSynthesis(roomId, { note = '' } = {}) {
    const room = this.roomService.getRoom(roomId);
    if (!room) throw new TaskError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    const lead = room.participants.find((p) => p.enabled);
    if (!lead) throw new TaskError('NO_AGENTS_IN_ROOM', 'No enabled agents available in this room', 400);

    const roundId = newId('rnd');
    const traceId = newId('trc');
    const extra = String(note || '').trim();
    const userLabel = extra ? `请 @${lead.agent_id} 汇总以上讨论：${extra}` : `请 @${lead.agent_id} 汇总以上大家的讨论与核心结论。`;

    const userMsg = this.roomService.appendRoomMessage({
      roomId,
      roundId,
      traceId,
      senderType: 'user',
      senderId: 'user',
      targetAgentId: lead.agent_id,
      kind: 'chat',
      content: userLabel,
    });

    const roundState = {
      roundId,
      roomId,
      traceId,
      mode: 'direct',
      maxHops: 1,
      hopsUsed: 0,
      canceled: false,
      activeTaskIds: new Set(),
      peerCallPairs: new Map(),
      delegatedPeers: new Set(),
      usedMcpAsk: false,
      rootTaskId: null,
    };
    this.activeRounds.set(roundId, roundState);

    const project = room.project_id && this.projectService ? this.projectService.getProject(room.project_id) : null;
    const charterGaps = project ? this.projectService.getCharterGaps(project) : null;
    const activeIdsText = room.participants.filter((p) => p.enabled).map((p) => `@${p.agent_id}`).join('、');
    const charterTaskHint = project && charterGaps?.is_incomplete
      ? `\n\n【必须同步落盘项目章程与分工】当前项目「${project.name}」尚未填齐：${charterGaps.missing_fields.join('、')}。请你在本次汇总中直接调用 \`gateway_update_project_charter\` 与 \`gateway_set_team_roles\`（或在回复末尾附 \`<<UPDATE_CHARTER>>...<</UPDATE_CHARTER>>\` 与 \`<<SET_ROLES>>...<</SET_ROLES>>\`），一次性填齐核心目标(goal)、技术栈(stack)、工程边界与防撞规范(rules)、当前阶段(stage)，以及全部已启用成员（${activeIdsText}）的明确岗位(role_title)、互斥负责目录(ownership_paths)与职责边界(responsibilities)。`
      : '';

    this.executeAgentTurn({
      room,
      roundState,
      agentId: lead.agent_id,
      prompt: (extra
        ? `请作为本群 #${lead.priority_rank} 负责人（${lead.role_hint || '主控'}），结合上方群聊记录，按用户要求给出清晰汇总：${extra}`
        : `请作为本群 #${lead.priority_rank} 负责人（${lead.role_hint || '主控'}），综合上方各位成员的讨论，提炼共识、分歧与下一步可执行建议，无需再呼叫其他成员。`) + charterTaskHint,
      parentTaskId: null,
      callerId: 'user',
      replyToMsgId: userMsg.room_msg_id,
      allowHandoffs: false,
      allowFailover: room.auto_failover,
      isSynthesis: true,
    })
      .catch((err) => {
        this.logger.error('Manual synthesis failed', { round_id: roundId, error: err.message });
      })
      .finally(() => {
        this.activeRounds.delete(roundId);
      });

    return {
      room_id: roomId,
      round_id: roundId,
      trace_id: traceId,
      lead_agent_id: lead.agent_id,
      user_message: userMsg,
      live_turns: this.getLiveTurns(roomId),
    };
  }

  async cancelRound(roundId, reason = '用户截断了当前回复') {
    const rs = this.activeRounds.get(roundId);
    if (!rs) return { canceled: false, task_ids: [] };
    rs.canceled = true;
    this.canceledRoundIds.add(roundId);
    if (this.canceledRoundIds.size > 120) {
      const oldest = this.canceledRoundIds.values().next().value;
      this.canceledRoundIds.delete(oldest);
    }
    const ids = [...rs.activeTaskIds];

    // Preserve any already-streamed partial text as a truncated bubble before terminating processes
    let preservedAnyPartial = false;
    for (const taskId of ids) {
      const live = this.liveTurns.get(taskId);
      if (live && !live.truncatedSaved) {
        live.truncatedSaved = true;
        const partial = String(live.partial_text || '').replace(/<<CALL[\s\S]*$/i, '').trim();
        if (partial.length > 0) {
          preservedAnyPartial = true;
          this.roomService.appendRoomMessage({
            roomId: rs.roomId,
            roundId,
            traceId: rs.traceId,
            taskId,
            senderType: 'agent',
            senderId: live.agent_id,
            targetAgentId: live.caller_id === 'user' ? null : live.caller_id,
            kind: live.is_synthesis ? 'synthesis' : 'chat',
            content: `${partial}\n\n*(已截断)*`,
            traceMeta: {
              steps: (live.all_steps || live.steps || []).slice(0, 40),
              touched_files: [...(live.touched_files || [])],
              model_override: live.model_override || '',
              effort_level: live.effort_level || '',
              permission_mode: live.permission_mode || 'auto',
              truncated: true,
            },
            durationMs: Math.max(0, Date.now() - live.started_ms),
          });
        }
        this.liveTurns.delete(taskId);
        this.eventBus.emitEphemeral({
          traceId: rs.traceId,
          taskId,
          eventType: 'room.turn_ended',
          actorType: 'agent',
          actorId: live.agent_id,
          payload: { task_id: taskId, room_id: rs.roomId, round_id: roundId, agent_id: live.agent_id, canceled: true },
        });
      }
    }

    if (!preservedAnyPartial) {
      this.roomService.appendRoomMessage({
        roomId: rs.roomId,
        roundId,
        traceId: rs.traceId,
        senderType: 'system',
        senderId: 'orchestrator',
        kind: 'error',
        content: `已截断本轮生成（已立即停止 ${ids.length} 个后台进程）。`,
      });
    }

    for (const taskId of ids) {
      try {
        this.taskService.cancelTaskTree(taskId, { reason, actorId: 'user' });
        const t = this.taskService.getTask(taskId);
        const a = t ? this.registryService.getAgent(t.assigned_agent_id) : null;
        if (a) await this.adapterManager.cancelTask(taskId, a.adapter_type, reason);
      } catch {
        // Ignore already completed
      }
    }
    return { canceled: true, task_ids: ids, preserved_partial: preservedAnyPartial };
  }

  async runRound({ room, roundState, userMsg, route, userText }) {
    // Parallel fan-out whenever user selects 2+ agents simultaneously (e.g. "@claude @codex ...", "@codex @agy ...", or "@all ...")!
    if (route.targets.length > 1) {
      const results = await Promise.all(
        route.targets.map((agentId) =>
          this.executeAgentTurn({
            room,
            roundState,
            agentId,
            prompt: userText,
            parentTaskId: null,
            callerId: 'user',
            replyToMsgId: userMsg.room_msg_id,
            allowHandoffs: false, // Each mentioned agent pitches independently in parallel
            allowFailover: false,
            isParallelPitch: true,
          })
        )
      );

      // For explicit @all broadcast, run optional #1 Lead synthesis if auto_synthesize is enabled.
      // For explicit multi-@ (e.g. "@claude @codex ..."), let each member give their own independent方案 cleanly!
      const lead = room.participants.find((p) => p.enabled);
      const anySuccess = results.some((r) => r.ok);
      if (route.mode === 'broadcast' && room.auto_synthesize && anySuccess && lead && !roundState.canceled) {
        await this.executeAgentTurn({
          room,
          roundState,
          agentId: lead.agent_id,
          prompt: `请作为本群 #1 负责人（${lead.role_hint || '主控'}），综合上面各位成员（${route.targets.map((id) => `@${id}`).join('、')}）的观点，提炼共识、分歧与下一步建议。`,
          parentTaskId: roundState.rootTaskId,
          callerId: 'orchestrator',
          replyToMsgId: userMsg.room_msg_id,
          allowHandoffs: false,
          allowFailover: true,
          isSynthesis: true,
        });
      }
      return;
    }

    // Single-target entry (default: room #1 lead, or single explicit @mention)
    const primaryAgentId = route.targets[0];
    const firstRes = await this.executeAgentTurn({
      room,
      roundState,
      agentId: primaryAgentId,
      prompt: userText,
      parentTaskId: null,
      callerId: 'user',
      replyToMsgId: userMsg.room_msg_id,
      allowHandoffs: roundState.mode === 'collab',
      allowFailover: room.auto_failover,
    });

    // Auto-synthesis: if Lead (#1) delegated via <<CALL>> to peers (and didn't already synthesize inside MCP ask_agent),
    // let current room Lead wrap up with a concise final synthesis!
    const lead = room.participants.find((p) => p.enabled);
    if (
      room.auto_synthesize &&
      roundState.mode === 'collab' &&
      !roundState.canceled &&
      roundState.delegatedPeers.size > 0 &&
      !roundState.usedMcpAsk &&
      lead &&
      firstRes.finalSpeakerId !== lead.agent_id
    ) {
      await this.executeAgentTurn({
        room,
        roundState,
        agentId: lead.agent_id,
        prompt: `以上成员（${[...roundState.delegatedPeers].map((x) => `@${x}`).join('、')}）已经完成协答。请作为本群 #${lead.priority_rank} 负责人（${lead.role_hint || '主控'}）给出最终整合结论与明确交付建议，无需再次调用其他成员。`,
        parentTaskId: firstRes.taskId || roundState.rootTaskId,
        callerId: 'orchestrator',
        replyToMsgId: firstRes.roomMsgId || userMsg.room_msg_id,
        allowHandoffs: false,
        allowFailover: false,
        isSynthesis: true,
      });
    }
  }

  /**
   * Handles synchronous MCP tool call `gateway.ask_agent` invoked by an active agent (e.g. Claude calling Codex!).
   */
  async handleMcpAskAgent({ session, targetAgentId, prompt, reason }) {
    const room = session.roomId ? this.roomService.getRoom(session.roomId) : this.roomService.ensureDefaultRoom();
    const targetParticipant = this.roomService.resolveParticipantByAlias(room, targetAgentId);
    if (!targetParticipant) {
      throw new Error(`Target agent "${targetAgentId}" is not an enabled participant in room ${room.room_id}`);
    }
    if (targetParticipant.agent_id === session.agentId) {
      throw new Error(`SELF_CALL_FORBIDDEN: agent "${session.agentId}" cannot call itself`);
    }

    if (session.roundId && this.canceledRoundIds.has(session.roundId)) {
      throw new Error('ROUND_CANCELED: round was canceled by user');
    }
    let roundState = session.roundId ? this.activeRounds.get(session.roundId) : null;
    if (!roundState) {
      if (session.roundId) {
        throw new Error('ROUND_INACTIVE: parent round has already ended or been canceled');
      }
      roundState = {
        roundId: newId('rnd'),
        roomId: room.room_id,
        traceId: session.traceId,
        mode: 'collab',
        maxHops: room.max_hops_per_round,
        hopsUsed: 0,
        canceled: false,
        activeTaskIds: new Set(),
        peerCallPairs: new Map(),
        delegatedPeers: new Set(),
        usedMcpAsk: true,
        rootTaskId: session.taskId,
      };
    }

    roundState.usedMcpAsk = true;
    const guardErr = this.checkHopAndCycleGuard(roundState, session.agentId, targetParticipant.agent_id);
    if (guardErr) {
      throw new Error(guardErr);
    }

    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: roundState.roundId,
      traceId: session.traceId,
      taskId: session.taskId,
      senderType: 'agent',
      senderId: session.agentId,
      targetAgentId: targetParticipant.agent_id,
      kind: 'handoff',
      content: `${reason ? `[${reason}] ` : ''}${prompt}`,
    });

    roundState.delegatedPeers.add(targetParticipant.agent_id);

    // Extend the calling parent's timeout so parent never times out while waiting on delegated peer(s)
    this.adapterManager.extendTaskTimeout(session.taskId, 140000);

    const res = await this.executeAgentTurn({
      room,
      roundState,
      agentId: targetParticipant.agent_id,
      prompt,
      parentTaskId: session.taskId,
      callerId: session.agentId,
      replyToMsgId: null,
      allowHandoffs: false, // Return directly back to MCP caller cleanly
      allowFailover: room.auto_failover,
      overrideTimeoutMs: 110000,
    });

    // Give parent ample budget to synthesize after peer replies
    this.adapterManager.extendTaskTimeout(session.taskId, 120000);

    if (!res.ok) {
      throw new Error(`Delegated call to @${targetParticipant.agent_id} failed: ${res.error}`);
    }

    return {
      ok: true,
      responded_by: res.actualAgentId,
      task_id: res.taskId,
      reply: res.replyText,
      artifact_refs: res.artifactRefs,
      duration_ms: res.durationMs,
    };
  }

  checkHopAndCycleGuard(roundState, callerId, targetId) {
    if (roundState.canceled) return 'ROUND_CANCELED: round was canceled';
    if (callerId === targetId) return `SELF_CALL_FORBIDDEN: ${callerId} cannot call itself`;
    if (roundState.hopsUsed >= roundState.maxHops) {
      return `HOP_BUDGET_EXCEEDED: reached max_hops_per_round=${roundState.maxHops}`;
    }
    const pairKey = `${callerId}->${targetId}`;
    const pairCount = roundState.peerCallPairs.get(pairKey) || 0;
    if (pairCount >= 2) {
      return `PING_PONG_BLOCKED: ${pairKey} exceeded per-round limit (2)`;
    }
    roundState.peerCallPairs.set(pairKey, pairCount + 1);
    return null;
  }

  buildCollaborationPrompt({ room, roundState, agentCard, prompt, callerId, replyToMsgId = null, allowHandoffs, isSynthesis, isParallelPitch = false }) {
    const enabledParticipants = room.participants.filter((p) => p.enabled);
    const me = enabledParticipants.find((p) => p.agent_id === agentCard.agent_id);
    const myRank = me?.priority_rank ?? 1;
    const myRole = me?.role_hint || '群成员';

    const rosterNames = enabledParticipants
      .map((p) => `@${p.agent_id}(#${p.priority_rank} ${p.role_hint || '成员'})`)
      .join('、');

    // Exclude the triggering user message from prior transcript so we never send the user's latest prompt twice!
    const transcript = this.roomService.buildBoundedRoomTranscript(room.room_id, {
      maxMessages: 12,
      maxChars: 7500,
      excludeMsgId: callerId === 'user' ? replyToMsgId : null,
    });

    const otherPeers = enabledParticipants.filter((p) => p.agent_id !== agentCard.agent_id);
    const others = otherPeers
      .map((p) => `@${p.agent_id}(${p.role_hint || '成员'})`)
      .join('、');
    const examplePeerId = otherPeers[0]?.agent_id || 'codex';
    const enabledIdsList = enabledParticipants.map((p) => `@${p.agent_id}`).join('、');
    const exampleRolesJson = JSON.stringify({
      roles: enabledParticipants.map((p, idx) => ({
        agent_id: p.agent_id,
        priority_rank: idx + 1,
        role_title: '...',
        ownership_paths: '...',
        responsibilities: '...',
      })),
    });

    const remainingHops = Math.max(0, roundState.maxHops - roundState.hopsUsed);
    const protocol = agentCard.metadata?.cli_protocol;
    const supportsNativeMcp = ['claude-cli', 'codex-cli', 'copilot-cli', 'dsh-cli'].includes(protocol);
    let collabHint = '';

    if (isParallelPitch) {
      collabHint = `用户本轮同时 @ 了多位成员并行征求各自观点/方案。请直接从你的视角（${myRole}）独立给出清晰、凝练的思路和建议，不要等待或代其他成员回答，也不要再呼叫别人。`;
    } else if (callerId !== 'user' && callerId !== 'orchestrator') {
      collabHint = [
        `你当前是被 @${callerId} 实时呼叫参与本轮协作的，对方正在等待你的结论汇总给用户。`,
        `高效协作纪律：如果是方案讨论、分工建议或代码审查，请直接阅读必要文件后快速给出精炼、直击要害的结论——严禁创建临时测试脚本、严禁启动浏览器或本地服务、不要在工作区遗留任何 .tmp/.log/测试垃圾文件；只有明确派给你编写或修改正式项目代码时才动文件。`,
      ].join('\n');
    } else if (allowHandoffs && !isSynthesis && remainingHops > 0 && others) {
      if (supportsNativeMcp) {
        collabHint = [
          `同群可协作成员：${others}。`,
          `协作技巧：① 当你打算拉其他成员讨论分工、联合评审或分工干活时，先简短输出 1 句话告诉用户你的安排（如“收到，我先并行拉 @${examplePeerId} 等成员对一下技术栈和分工”），再调用工具，避免用户干等看不到进度；② 同时咨询多位成员时，优先调用一次 \`gateway_ask_agents\` 并行询问（单人则用 \`gateway_ask_agent\`），不要串行一个个等；③ 当团队就岗位分工、目录归属或项目目标/技术栈/里程碑达成一致时，直接调用 \`gateway_set_team_roles\` 和 \`gateway_update_project_charter\` 写入项目章程持久化，确保后续开启新对话也不会遗忘；④ 也可以在回复末尾用 \`<<CALL @${examplePeerId}>>具体问题<</CALL>>\` 交棒。不需要协作时直接回答即可（剩余步数：${remainingHops}）。`,
        ].join('\n');
      } else {
        collabHint = [
          `需要同群其他成员（${others}）补充或把关时，可在回复末尾附 \`<<CALL @${examplePeerId}>>具体问题<</CALL>>\` 交棒；不需要就直接回答（剩余步数：${remainingHops}）。`,
          `若需要正式锁定团队分工或更新项目章程，可在回复末尾附 \`<<SET_ROLES>>${exampleRolesJson}<</SET_ROLES>>\` 或 \`<<UPDATE_CHARTER>>{"goal":"...","stack":"...","stage":"..."}<</UPDATE_CHARTER>>\`。`,
        ].join('\n');
      }
    }

    const project = room.project_id && this.projectService ? this.projectService.getProject(room.project_id) : null;
    const charterBlock = project ? this.projectService.buildCharterPromptBlock(project) : '';
    const charterGaps = project ? this.projectService.getCharterGaps(project) : null;

    let charterCommitHint = '';
    if (project && charterGaps?.is_incomplete && !isParallelPitch && callerId === 'user') {
      const hasPriorChat = Boolean(transcript && transcript.trim().length > 0);
      const actionLine = supportsNativeMcp
        ? `落盘方式：优先直接调用 MCP 工具 \`gateway_update_project_charter\`（填 \`goal\`、\`stack\`、\`rules\`、\`stage\`）和 \`gateway_set_team_roles\`（为当前已启用成员 ${enabledIdsList} 填 \`agent_id\`、\`priority_rank\`、\`role_title\`、\`ownership_paths\`、\`responsibilities\`）；也可在回复最末尾附 \`<<UPDATE_CHARTER>>{"goal":"...","stack":"...","rules":"...","stage":"..."}<</UPDATE_CHARTER>>\` 与 \`<<SET_ROLES>>${exampleRolesJson}<</SET_ROLES>>\`（系统会自动剥离并落盘）。`
        : `落盘方式：直接在回复最末尾附 \`<<UPDATE_CHARTER>>{"goal":"...","stack":"...","rules":"...","stage":"..."}<</UPDATE_CHARTER>>\` 与 \`<<SET_ROLES>>${exampleRolesJson}<</SET_ROLES>>\`（系统会自动静默剥离标签并写入项目章程数据库）。`;
      charterCommitHint = [
        `【项目章程与自主分工自动落盘纪律（重要）】`,
        `当前项目「${project.name}」章程仍缺：${charterGaps.missing_fields.join('、')}。`,
        hasPriorChat
          ? `只要日常讨论已经形成清晰方向，或用户在消息中表达了认可/拍板/分工/开始推进/总结需求，你**必须在本轮立刻完成落盘**，把核心目标(goal)、技术栈(stack)、工程边界与防撞规范(rules)以及全部已启用成员（${enabledIdsList}，共 ${enabledParticipants.length} 人）的岗位与互斥负责目录(roles)写入项目章程——绝不要只口头答应“好的我记住了/等你点头我再写”而不实际调用工具或附落盘块。若双方仍在初步探索未定方案，先给出明确路线+边界+分工建议，并先将用户已明确的核心目标写入章程。`
          : `若用户在首轮消息里已经清晰给出了项目目标或技术偏好，请在回应方案与建议分工的同时，直接把已明确的核心目标(goal)及初版技术栈/边界/推荐分工写入章程（后续可随时随讨论修订）。`,
        actionLine,
      ].join('\n');
    } else if (project && charterGaps?.is_incomplete && isParallelPitch) {
      charterCommitHint = `【立项提示】本项目章程尚未填齐（${charterGaps.missing_fields.join('、')}）。请在你的方案建议末尾，顺带给出简短的「核心目标 / 推荐技术栈 / 边界约束 / 团队分工建议（覆盖 ${enabledIdsList}）」，方便用户确认或汇总后一键落盘。`;
    }

    let milestoneDisciplineHint = '';
    if (project && !isParallelPitch) {
      const msTool = supportsNativeMcp
        ? 'MCP 工具 `gateway_manage_milestones`（或回复末尾附 `<<MILESTONES>>{"action":"plan","items":[...]}<</MILESTONES>>`）'
        : '回复末尾附 `<<MILESTONES>>{"action":"plan","items":[{"phase":"M1","title":"...","owner_agent_id":"claude","acceptance_criteria":"...","status":"todo"}]}<</MILESTONES>>`';
      milestoneDisciplineHint = `【里程碑任务板闭环纪律】推进开发或拆解阶段计划时，用 ${msTool} 维护可验收任务清单；完成某项里程碑后务必填写验证证据（evidence），需要用户实机验收的标为 \`in_review\`，不要未经验证直接标 \`done\`。`;
    }

    const parts = [
      charterBlock,
      `你是本机多 Agent 群聊「${room.title}」中的 @${agentCard.agent_id}，当前在本群分配的角色与地位是：【${myRole}】（第 #${myRank} 顺位）。同群分工：${rosterNames}；关联工作区：${room.workspace_dir || this.config.workspace_root}。你原本的本机 Skills、插件和 MCP 工具全部正常保留。`,
      `对话风格：像平常在桌面端和用户直接聊天一样自然、真诚、高效，并紧扣你当前担任的【${myRole}】视角发言。打招呼或闲聊轻松回一两句即可（绝不机械报到“在线”或硬推项目菜单）；有具体需求或任务时，直奔主题、清晰可执行，写完文件后简要告知生成的文件和打开方式。`,
      collabHint,
      charterCommitHint,
      milestoneDisciplineHint,
    ].filter(Boolean);

    if (transcript) {
      parts.push(`--- 近期聊天记录 ---\n${transcript}`);
    }

    parts.push(
      callerId === 'user'
        ? `--- 用户最新消息 ---\n${prompt}`
        : `--- @${callerId} 呼叫你的内容 ---\n${prompt}`
    );

    return parts.join('\n\n');
  }

  /**
   * Extracts fenced ```diff / ```patch blocks from an agent's reply and stores them
   * as immutable SHA-256 artifacts in Artifact Vault.
   */
  extractPatchArtifacts({ replyText, taskId, traceId, producerAgentId }) {
    const refs = [];
    const patchRe = /```(?:diff|patch)\r?\n([\s\S]*?)```/gi;
    let match;
    let idx = 0;
    while ((match = patchRe.exec(replyText)) !== null) {
      const content = match[1].trim();
      if (content.length < 10) continue;
      idx += 1;
      const stored = this.artifactStore.putArtifact({
        taskId,
        traceId,
        name: `${producerAgentId}-patch-${idx}.diff`,
        kind: 'code_patch',
        mimeType: 'text/x-diff; charset=utf-8',
        content,
        sourceType: 'agent_output',
        producerAgentId,
        summary: `Unified diff patch proposed by @${producerAgentId}`,
      });
      refs.push({
        artifact_id: stored.artifact_id,
        role: 'code_patch',
        name: stored.name,
        sha256: stored.sha256,
        mime_type: stored.mime_type,
      });
    }
    return refs;
  }

  /**
   * Executes one durable A2A Task turn for an agent inside a Group Chat round,
   * with optional priority failover and recursive `<<CALL @agent>>` handoff execution.
   */
  async executeAgentTurn({
    room,
    roundState,
    agentId,
    prompt,
    parentTaskId = null,
    callerId = 'user',
    replyToMsgId = null,
    allowHandoffs = true,
    allowFailover = true,
    isSynthesis = false,
    isParallelPitch = false,
    failedAgents = [],
    overrideTimeoutMs = null,
  }) {
    if (roundState.canceled) {
      return { ok: false, error: 'Round canceled' };
    }

    // Re-read latest room configuration so mid-round permission/role/model updates apply immediately
    const liveRoom = this.roomService.getRoom(room.room_id) || room;

    const agent = this.registryService.getAgent(agentId);
    if (!agent || !agent.enabled) {
      return { ok: false, error: `Agent ${agentId} unavailable` };
    }
    const skillId = agent.card?.metadata?.default_chat_skill || agent.card.skills[0]?.skill_id;
    const skill = this.registryService.getSkill(agent, skillId);
    if (!skill) {
      return { ok: false, error: `Chat skill ${skillId} not found on ${agentId}` };
    }

    roundState.hopsUsed += 1;
    const renderedPrompt = this.buildCollaborationPrompt({
      room: liveRoom,
      roundState,
      agentCard: agent.card,
      prompt,
      callerId,
      replyToMsgId,
      allowHandoffs,
      isSynthesis,
      isParallelPitch,
    });

    // Create a genuine durable A2A task record in SQLite so DAG, trace, audit, and Web console stay unified!
    const parentTask = parentTaskId ? this.taskService.getTask(parentTaskId) : null;
    const taskId = newId('tsk');
    const rootTaskId = parentTask ? parentTask.root_task_id : taskId;
    if (!roundState.rootTaskId) roundState.rootTaskId = rootTaskId;

    const spanId = newId('spn');
    const ts = nowIso();
    const callDepth = parentTask ? parentTask.call_depth + 1 : 0;
    const chainLabel = isSynthesis ? `${agentId}:synthesis` : agentId;
    const callChain = parentTask ? [...parentTask.call_chain, chainLabel] : [chainLabel];
    const timeoutMs = overrideTimeoutMs
      ? Math.min(overrideTimeoutMs, agent.card.timeouts.default_task_timeout_ms)
      : agent.card.timeouts.default_task_timeout_ms;
    const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
    const reqPerms = {
      danger_level: skill.danger_level,
      read_paths: [],
      write_paths: [],
      allowed_mcp_tools: skill.allowed_mcp_tools || [],
      allow_network: false,
    };

    const participantCfg = liveRoom.participants.find((p) => p.agent_id === agentId);
    const permMode = liveRoom.permission_mode || 'auto';
    const modelOverride = participantCfg?.model_override || '';
    const effortLevel = participantCfg?.effort_level || '';

    const attemptId = newId('att');
    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO tasks (
          task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
          goal, acceptance_criteria_json, input_refs_json, input_payload_json,
          assigned_agent_id, skill_id, requester_agent_id, status, schedule_state,
          priority, retry_policy_json, attempt_count, deadline_at,
          required_permissions_json, current_step_json, output_artifact_refs_json,
          call_depth, call_chain_json, lease_owner, lease_expires_at, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 'working', 'active', 60, ?, 1, ?, ?, ?, '[]', ?, ?, ?, ?, 1, ?, ?)
      `).run(
        taskId,
        parentTaskId,
        rootTaskId,
        roundState.traceId,
        spanId,
        `${roundState.roundId}:${agentId}:${roundState.hopsUsed}`,
        prompt.slice(0, 500),
        JSON.stringify([{ criterion_id: 'chat_reply', description: 'Deliver grounded response', check_type: 'schema-valid', required: true, status: 'pending' }]),
        JSON.stringify({
          message: prompt,
          room_id: room.room_id,
          workspace_dir: room.workspace_dir || this.config.workspace_root,
          extra_dirs: Array.isArray(roundState.extraDirs) ? roundState.extraDirs : [],
          permission_mode: permMode,
          model_override: modelOverride,
          effort_level: effortLevel,
          rendered_prompt: renderedPrompt,
        }),
        agentId,
        skillId,
        callerId,
        JSON.stringify({ max_attempts: 1, backoff_strategy: 'fixed', initial_delay_ms: 1000, max_delay_ms: 5000, retryable_error_codes: [] }),
        deadlineAt,
        JSON.stringify(reqPerms),
        JSON.stringify({ step_index: 1, step_name: 'thinking', progress_pct: 15, detail: `@${agentId} is responding...`, updated_at: ts }),
        callDepth,
        JSON.stringify(callChain),
        `room_orch_${process.pid}`,
        new Date(Date.now() + 30000).toISOString(),
        ts,
        ts
      );

      this.db.prepare(`
        INSERT INTO task_attempts (attempt_id, task_id, attempt_no, agent_id, adapter_type, status, started_at)
        VALUES (?, ?, 1, ?, ?, 'running', ?)
      `).run(attemptId, taskId, agentId, agent.adapter_type, ts);

      this.eventBus.emit({
        traceId: roundState.traceId,
        taskId,
        eventType: 'task.started',
        actorType: 'orchestrator',
        actorId: 'room_orchestrator',
        payload: {
          room_id: room.room_id,
          round_id: roundState.roundId,
          assigned_agent_id: agentId,
          caller_id: callerId,
          is_synthesis: isSynthesis,
        },
      });
    });

    roundState.activeTaskIds.add(taskId);
    const provInfo = this.providerPricingService?.providers?.[agentId] || null;
    const actualModel = this.providerPricingService?.resolveActualModel(agentId, modelOverride) || modelOverride || '';
    const liveTurn = {
      task_id: taskId,
      room_id: liveRoom.room_id,
      round_id: roundState.roundId,
      agent_id: agentId,
      caller_id: callerId,
      is_synthesis: isSynthesis,
      status_text: '正在思考...',
      partial_text: '',
      steps: [],
      all_steps: [],
      touched_files: new Set(),
      model_override: modelOverride,
      effort_level: effortLevel,
      permission_mode: permMode,
      provider_name: provInfo?.provider_name || null,
      actual_model: actualModel,
      ttft_ms: null,
      live_tok_per_sec: null,
      started_at: ts,
      started_ms: Date.now(),
      truncatedSaved: false,
    };
    this.liveTurns.set(taskId, liveTurn);
    this.eventBus.emitEphemeral({
      traceId: roundState.traceId,
      taskId,
      eventType: 'room.turn_started',
      actorType: 'agent',
      actorId: agentId,
      payload: {
        task_id: liveTurn.task_id,
        room_id: liveTurn.room_id,
        round_id: liveTurn.round_id,
        agent_id: liveTurn.agent_id,
        caller_id: liveTurn.caller_id,
        is_synthesis: liveTurn.is_synthesis,
        status_text: liveTurn.status_text,
        partial_text: liveTurn.partial_text,
        steps: liveTurn.steps,
        provider_name: liveTurn.provider_name,
        actual_model: liveTurn.actual_model,
        ttft_ms: liveTurn.ttft_ms,
        live_tok_per_sec: liveTurn.live_tok_per_sec,
        started_at: liveTurn.started_at,
      },
    });

    const task = this.taskService.getTask(taskId);
    const mcpSession = this.mcpToolHub.mintTaskSession({
      task,
      agentCard: agent.card,
      skill,
      roomId: room.room_id,
      roundId: roundState.roundId,
      extraReadPaths: [
        ...(room.workspace_dir ? [room.workspace_dir] : []),
        ...(Array.isArray(roundState.extraDirs) ? roundState.extraDirs : []),
      ],
    });

    let result;
    try {
      const contextPack = this.contextService.buildContextPack({
        task,
        agentCard: agent.card,
        upstreamTasks: parentTask ? [parentTask] : [],
      });
      this.taskService.attachContextPack(taskId, contextPack.context_pack_id);

      const adapter = this.adapterManager.getAdapter(agent.adapter_type);
      result = await adapter.execute({
        task,
        agentCard: agent.card,
        skill,
        contextPack,
        mcpInfo: {
          http_url: `http://127.0.0.1:${this.config.bind.mcp_http_port}/mcp`,
          task_token: mcpSession.token,
          allowed_tools: [...mcpSession.allowedTools],
        },
        timeoutMs,
        onProcessStarted: ({ pid, creationTime }) => {
          this.taskService.attachAttemptProcess(attemptId, { pid, creationTime });
        },
        onProgress: ({ stepName, progressPct, detail }) => {
          this.taskService.renewLeaseAndProgress(taskId, {
            stepName,
            progressPct,
            detail,
            actorId: agentId,
          });
        },
        onStream: ({ delta, fullText, statusText, step, touchedFile, ttftMs, liveTokPerSec }) => {
          if (roundState.canceled || liveTurn.truncatedSaved) return;
          if (typeof delta === 'string' && delta.length > 0) {
            liveTurn.partial_text += delta;
          } else if (typeof fullText === 'string') {
            liveTurn.partial_text = fullText;
          }
          if (statusText) {
            liveTurn.status_text = statusText;
          }
          if (Number.isFinite(ttftMs)) liveTurn.ttft_ms = ttftMs;
          if (Number.isFinite(liveTokPerSec)) liveTurn.live_tok_per_sec = liveTokPerSec;
          if (step && liveTurn.steps[liveTurn.steps.length - 1] !== step) {
            liveTurn.steps.push(step);
            if (liveTurn.steps.length > 16) liveTurn.steps.shift();
            if (liveTurn.all_steps.length < 40) {
              liveTurn.all_steps.push({ text: step, at_ms: Math.max(0, Date.now() - liveTurn.started_ms) });
            }
          }
          if (touchedFile) {
            const wsRoot = liveRoom.workspace_dir || this.config.workspace_root;
            const resolved = path.win32.isAbsolute(touchedFile)
              ? path.win32.resolve(touchedFile)
              : path.win32.resolve(wsRoot, touchedFile);
            liveTurn.touched_files.add(resolved);
          }
          const visibleText = liveTurn.partial_text.replace(/<<CALL[\s\S]*$/i, '');
          this.eventBus.emitEphemeral({
            traceId: roundState.traceId,
            taskId,
            eventType: 'room.turn_delta',
            actorType: 'agent',
            actorId: agentId,
            payload: {
              task_id: taskId,
              room_id: room.room_id,
              round_id: roundState.roundId,
              agent_id: agentId,
              delta: delta || '',
              partial_text: visibleText,
              status_text: liveTurn.status_text,
              steps: liveTurn.steps,
              provider_name: liveTurn.provider_name,
              actual_model: liveTurn.actual_model,
              ttft_ms: liveTurn.ttft_ms,
              live_tok_per_sec: liveTurn.live_tok_per_sec,
            },
          });
        },
      });
    } finally {
      roundState.activeTaskIds.delete(taskId);
      if (this.liveTurns.has(taskId)) {
        this.liveTurns.delete(taskId);
        this.eventBus.emitEphemeral({
          traceId: roundState.traceId,
          taskId,
          eventType: 'room.turn_ended',
          actorType: 'agent',
          actorId: agentId,
          payload: {
            task_id: taskId,
            room_id: room.room_id,
            round_id: roundState.roundId,
            agent_id: agentId,
            canceled: Boolean(roundState.canceled),
          },
        });
      }
      this.mcpToolHub.revokeTaskSession(mcpSession.token);
    }

    if (roundState.canceled || result.outcome === 'canceled') {
      return { ok: false, error: 'Canceled', taskId, actualAgentId: agentId };
    }

    if (result.outcome !== 'completed') {
      this.taskService.failTask(taskId, attemptId, {
        errorCode: result.errorCode || 'CHAT_TURN_FAILED',
        category: result.category || 'transient',
        retryable: false,
        message: result.message || 'Agent turn failed',
        exitCode: result.exitCode,
        actorType: 'adapter',
        actorId: agentId,
      });

      // Automatic Priority Failover (Claude -> Codex -> Copilot)
      const nextFailed = [...failedAgents, agentId];
      if (allowFailover && room.auto_failover) {
        const fallback = this.roomService.findFailoverParticipant(room, [callerId, ...nextFailed]);
        if (fallback) {
          this.roomService.appendRoomMessage({
            roomId: room.room_id,
            roundId: roundState.roundId,
            traceId: roundState.traceId,
            taskId,
            senderType: 'system',
            senderId: 'orchestrator',
            targetAgentId: fallback.agent_id,
            kind: 'failover',
            content: `@${agentId} 本轮调用失败（${result.message?.slice(0, 180)}），已按优先级自动降级转交给 @${fallback.agent_id} (#${fallback.priority_rank}) 继续处理。`,
          });
          return this.executeAgentTurn({
            room,
            roundState,
            agentId: fallback.agent_id,
            prompt,
            parentTaskId,
            callerId,
            replyToMsgId,
            allowHandoffs,
            allowFailover: true,
            isSynthesis,
            failedAgents: nextFailed,
          });
        }
      }

      this.roomService.appendRoomMessage({
        roomId: room.room_id,
        roundId: roundState.roundId,
        traceId: roundState.traceId,
        taskId,
        senderType: 'agent',
        senderId: agentId,
        kind: 'error',
        content: `@${agentId} 执行失败：${result.message}`,
        durationMs: result.durationMs,
      });
      return { ok: false, error: result.message, taskId, actualAgentId: agentId };
    }

    // Parse any <<CALL @target>>, <<SET_ROLES>>, <<UPDATE_CHARTER>>, <<MILESTONES>> directives cleanly
    const rawReply = String(result.replyText || result.summary || '').trim();
    const { cleanText, calls, setRoles, updateCharter, milestonesOp } = parseHandoffDirectives(rawReply);

    if (setRoles?.roles?.length) {
      await this.handleAgentSetTeamRoles({
        session: { roomId: liveRoom.room_id, roundId: roundState.roundId, traceId: roundState.traceId, taskId, agentId },
        roles: setRoles.roles,
        summary: setRoles.summary || '',
      }).catch(() => {});
    }
    if (updateCharter) {
      await this.handleAgentUpdateProjectCharter({
        session: { roomId: liveRoom.room_id, roundId: roundState.roundId, traceId: roundState.traceId, taskId, agentId },
        patch: updateCharter,
      }).catch(() => {});
    }
    if (milestonesOp?.items?.length) {
      await this.handleAgentManageMilestones({
        session: { roomId: liveRoom.room_id, roundId: roundState.roundId, traceId: roundState.traceId, taskId, agentId },
        action: milestonesOp.action || 'plan',
        items: milestonesOp.items,
        replace: Boolean(milestonesOp.replace),
        summary: milestonesOp.summary || '',
      }).catch(() => {});
    }

    // Extract real fenced ```diff / ```patch blocks into Artifact Vault (no longer attaching fake *-reply-*.md noise)
    const artifactRefs = this.extractPatchArtifacts({
      replyText: cleanText || rawReply,
      taskId,
      traceId: roundState.traceId,
      producerAgentId: agentId,
    });

    // Attach clickable workspace file chips for real files created/edited during this turn
    const existingTouchedFiles = [];
    for (const fp of liveTurn.touched_files) {
      if (fs.existsSync(fp)) {
        existingTouchedFiles.push(fp);
        artifactRefs.push({
          artifact_id: null,
          role: 'workspace_file',
          name: path.win32.basename(fp),
          path: fp,
        });
      }
    }

    const enrichedUsage = this.providerPricingService
      ? this.providerPricingService.enrichTurnUsage({
          agentId,
          modelOverride,
          usage: result.usage || null,
          durationMs: result.durationMs ?? null,
          ttftMs: result.ttftMs ?? liveTurn.ttft_ms ?? null,
          timestamp: new Date(),
        })
      : (result.usage || null);

    const traceMeta = {
      steps: liveTurn.all_steps,
      touched_files: existingTouchedFiles,
      model_override: modelOverride,
      effort_level: effortLevel,
      permission_mode: permMode,
      provider_name: enrichedUsage?.provider_name || liveTurn.provider_name || null,
      actual_model: enrichedUsage?.actual_model || liveTurn.actual_model || null,
      pricing_source: enrichedUsage?.pricing_source || null,
      pricing_tier: enrichedUsage?.pricing_tier || null,
      tier_label: enrichedUsage?.tier_label || null,
      ttft_ms: enrichedUsage?.ttft_ms ?? null,
      tok_per_sec: enrichedUsage?.tok_per_sec ?? null,
      role_hint: participantCfg?.role_hint || '',
      caller_id: callerId,
      hop: roundState.hopsUsed,
      is_parallel: Boolean(isParallelPitch),
      truncated: false,
    };

    this.taskService.completeTask(taskId, attemptId, {
      outputArtifactRefs: artifactRefs,
      summary: `${agentId} completed turn in ${result.durationMs}ms`,
      actorId: 'room_orchestrator',
      exitCode: result.exitCode ?? 0,
    });

    const postedMsg = this.roomService.appendRoomMessage({
      roomId: liveRoom.room_id,
      roundId: roundState.roundId,
      traceId: roundState.traceId,
      taskId,
      senderType: 'agent',
      senderId: agentId,
      targetAgentId: callerId === 'user' ? null : callerId,
      replyToMsgId,
      kind: isSynthesis ? 'synthesis' : 'chat',
      content: cleanText || `(已向下一位成员发起协作调用)`,
      artifactRefs,
      traceMeta,
      usage: enrichedUsage,
      durationMs: result.durationMs ?? null,
    });

    let finalSpeakerId = agentId;

    // Execute any <<CALL @target>> handoff directives (respecting hop budget & cycle guard)
    if (allowHandoffs && !isSynthesis && calls.length > 0 && !roundState.canceled) {
      for (const call of calls.slice(0, 2)) {
        if (roundState.canceled) break;
        const target = this.roomService.resolveParticipantByAlias(room, call.targetAlias);
        if (!target) {
          this.roomService.appendRoomMessage({
            roomId: room.room_id,
            roundId: roundState.roundId,
            traceId: roundState.traceId,
            taskId,
            senderType: 'system',
            senderId: 'orchestrator',
            kind: 'error',
            content: `@${agentId} 尝试调用未加入群聊的成员 @${call.targetAlias}，已忽略。`,
          });
          continue;
        }
        const guardErr = this.checkHopAndCycleGuard(roundState, agentId, target.agent_id);
        if (guardErr) {
          this.roomService.appendRoomMessage({
            roomId: room.room_id,
            roundId: roundState.roundId,
            traceId: roundState.traceId,
            taskId,
            senderType: 'system',
            senderId: 'orchestrator',
            kind: 'error',
            content: `防死循环保护触发：拦截 @${agentId} → @${target.agent_id} (${guardErr})`,
          });
          break;
        }

        roundState.delegatedPeers.add(target.agent_id);
        this.roomService.appendRoomMessage({
          roomId: room.room_id,
          roundId: roundState.roundId,
          traceId: roundState.traceId,
          taskId,
          senderType: 'agent',
          senderId: agentId,
          targetAgentId: target.agent_id,
          replyToMsgId: postedMsg.room_msg_id,
          kind: 'handoff',
          content: call.prompt,
        });

        const childRes = await this.executeAgentTurn({
          room,
          roundState,
          agentId: target.agent_id,
          prompt: call.prompt,
          parentTaskId: taskId,
          callerId: agentId,
          replyToMsgId: postedMsg.room_msg_id,
          allowHandoffs: roundState.hopsUsed < roundState.maxHops,
          allowFailover: room.auto_failover,
        });
        if (childRes.finalSpeakerId) {
          finalSpeakerId = childRes.finalSpeakerId;
        }
      }
    }

    return {
      ok: true,
      actualAgentId: agentId,
      finalSpeakerId,
      taskId,
      roomMsgId: postedMsg.room_msg_id,
      replyText: cleanText || rawReply,
      artifactRefs,
      durationMs: result.durationMs,
    };
  }
}
