import fs from 'node:fs';
import crypto from 'node:crypto';
import { PermissionError } from '../core/permission-service.mjs';

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'gateway_list_agents',
    description: 'List registered local agents and their declared capabilities/skills (no credentials or private internals).',
    inputSchema: {
      type: 'object',
      properties: {
        capability: { type: 'string' },
        role: { type: 'string', enum: ['master', 'worker', 'hybrid'] },
      },
    },
  },
  {
    name: 'gateway_artifact_list',
    description: 'List artifacts visible within the current task trace.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'gateway_artifact_read',
    description: 'Read a verified artifact from the local Artifact Vault by artifact_id (enforces scope & SHA-256).',
    inputSchema: {
      type: 'object',
      required: ['artifact_id'],
      properties: {
        artifact_id: { type: 'string' },
        max_chars: { type: 'integer', minimum: 100, maximum: 65536 },
      },
    },
  },
  {
    name: 'gateway_workspace_read',
    description: 'Read a text file inside the allowed workspace paths (canonical Windows path checked).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        max_chars: { type: 'integer', minimum: 100, maximum: 65536 },
      },
    },
  },
  {
    name: 'gateway_task_status',
    description: 'Inspect status and artifact references of tasks inside the same trace.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
    },
  },
  {
    name: 'gateway_ask_agent',
    description: 'Call another local agent directly (e.g. "claude", "codex", "agy", "copilot", or "dsh") with a focused subtask/question and receive their verified reply. All calls are audited, depth-limited, and streamed to the group chat.',
    inputSchema: {
      type: 'object',
      required: ['target_agent_id', 'prompt'],
      properties: {
        target_agent_id: { type: 'string', description: 'Target agent id or alias (e.g. claude, codex, agy, copilot, dsh)' },
        prompt: { type: 'string', description: 'Focused question, code review request, or subtask for the target agent' },
        reason: { type: 'string', description: 'Brief reason for delegating to this agent' },
      },
    },
  },
  {
    name: 'gateway_ask_agents',
    description: 'Call 2 or more local agents IN PARALLEL (e.g. codex, agy, copilot, dsh at the same time) for discussion, division of labor, or parallel review. Strongly preferred over serial gateway_ask_agent calls when consulting multiple teammates.',
    inputSchema: {
      type: 'object',
      required: ['calls'],
      properties: {
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            required: ['target_agent_id', 'prompt'],
            properties: {
              target_agent_id: { type: 'string' },
              prompt: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'gateway_set_team_roles',
    description: 'Commit agreed team roles, lead priority rank, and directory/file ownership boundaries into the current Project (persists across all threads in this project so teammates never forget their division of labor or overwrite each other).',
    inputSchema: {
      type: 'object',
      required: ['roles'],
      properties: {
        roles: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            required: ['agent_id', 'role_title'],
            properties: {
              agent_id: { type: 'string', description: 'Agent id (claude, codex, agy, copilot, dsh)' },
              role_title: { type: 'string', description: 'Short role title (e.g. 架构师, 主力程序员, 产品经理)' },
              priority_rank: { type: 'integer', minimum: 1, maximum: 10 },
              ownership_paths: { type: 'string', description: 'Comma-separated owned folders/files (e.g. src/core, src/server)' },
              responsibilities: { type: 'string', description: 'Concise scope of responsibilities' },
              enabled: { type: 'boolean' },
            },
          },
        },
        summary: { type: 'string', description: 'One-sentence summary of the team division decision' },
      },
    },
  },
  {
    name: 'gateway_update_project_charter',
    description: 'Update the persistent Project Charter (goal, tech stack, engineering rules, current milestone stage, or append a key architectural/handoff decision) so all future conversations in this Project inherit it automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Project goal and scope' },
        stack: { type: 'string', description: 'Agreed tech stack' },
        rules: { type: 'string', description: 'Engineering conventions & file boundary rules' },
        stage: { type: 'string', description: 'Current project phase (e.g. 立项规划, 架构设计, 并行开发, 联调验收)' },
        append_decision: { type: 'string', description: 'Append a concise milestone/handoff decision without overwriting history' },
      },
    },
  },
  {
    name: 'gateway_manage_milestones',
    description: 'Create, update, or list the persistent Project Milestones / Verifiable Task Checklist so all agents stay strictly aligned across threads and handoffs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['plan', 'update', 'list'], description: 'plan=add/upsert checklist items, update=update status/evidence, list=read current board' },
        replace: { type: 'boolean', description: 'When action=plan, set true only to replace the entire checklist cleanly (default false merges safely)' },
        summary: { type: 'string', description: 'One-sentence summary of milestone plan or progress update' },
        items: {
          type: 'array',
          maxItems: 30,
          items: {
            type: 'object',
            properties: {
              milestone_id: { type: 'string', description: 'Existing milestone_id when updating' },
              seq_no: { type: 'integer', minimum: 1 },
              phase: { type: 'string', description: 'Milestone phase tag, e.g. M1 基础角色, M2 掩体射击' },
              title: { type: 'string', description: 'Concrete deliverable task title' },
              owner_agent_id: { type: 'string', description: 'Owner agent id (claude, codex, agy, copilot, dsh)' },
              acceptance_criteria: { type: 'string', description: 'Concrete verifiable acceptance criteria' },
              status: { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done', 'blocked'] },
              evidence: { type: 'string', description: 'Verification proof, test output, or files produced' },
            },
          },
        },
      },
    },
  },
  {
    name: 'gateway_browser_open',
    description: 'Open or navigate AgentHub built-in visible Chromium browser to any http/https URL (local dev server like http://localhost:5173 OR public web docs/sites). The user can watch live in the right workbench panel.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Target http:// or https:// URL (or localhost:port)' },
        new_tab: { type: 'boolean', description: 'Open in a new browser tab instead of current tab' },
        wait_ms: { type: 'integer', minimum: 100, maximum: 5000, description: 'Extra settle wait ms after load (default 350)' },
      },
    },
  },
  {
    name: 'gateway_browser_inspect',
    description: 'Inspect the active page inside AgentHub built-in browser: returns URL, title, viewport, canvas info, visible text excerpt, numbered interactive elements with CSS selectors, and recent Console errors.',
    inputSchema: {
      type: 'object',
      properties: {
        max_text_chars: { type: 'integer', minimum: 200, maximum: 16000 },
        max_elements: { type: 'integer', minimum: 5, maximum: 100 },
      },
    },
  },
  {
    name: 'gateway_browser_screenshot',
    description: 'Capture a real PNG screenshot (including WebGL/Three.js canvas frames) of AgentHub built-in browser, save it as a SHA-256 Artifact & local PNG file for visual verification or milestone evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Optional descriptive filename (e.g. m2-combat-check.png)' },
      },
    },
  },
  {
    name: 'gateway_browser_interact',
    description: 'Interact visibly with the active page inside AgentHub built-in browser: click (selector/text/x,y), type into inputs, press_key (Enter/Escape/Space/WASD), scroll, wait, or eval read-only JS expression.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'press_key', 'scroll', 'wait', 'eval'] },
        selector: { type: 'string', description: 'CSS selector for click/type' },
        text: { type: 'string', description: 'Visible text to click, or text to type' },
        x: { type: 'number', description: 'Viewport X coordinate for point click' },
        y: { type: 'number', description: 'Viewport Y coordinate for point click' },
        key: { type: 'string', description: 'Key name for press_key (e.g. Enter, Escape, Space, w)' },
        clear: { type: 'boolean', description: 'Clear existing input before typing' },
        submit: { type: 'boolean', description: 'Press Enter after typing' },
        delta_y: { type: 'number', description: 'Vertical scroll delta in pixels' },
        to: { type: 'string', enum: ['top', 'bottom'] },
        ms: { type: 'integer', minimum: 50, maximum: 10000, description: 'Milliseconds for wait action' },
        expression: { type: 'string', description: 'JavaScript expression to evaluate in page context for eval action' },
      },
    },
  },
  {
    name: 'gateway_browser_console',
    description: 'Read (and optionally clear) Console logs and JavaScript runtime errors captured from AgentHub built-in browser.',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['all', 'error', 'warn', 'log'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        clear: { type: 'boolean' },
      },
    },
  },
];

function normalizeToolName(name) {
  return String(name || '').replace(/\./g, '_');
}

export class McpToolHub {
  constructor({ registryService, taskService, artifactStore, permissionService, eventBus, browserBridgeService = null, logger }) {
    this.registryService = registryService;
    this.taskService = taskService;
    this.artifactStore = artifactStore;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.browserBridgeService = browserBridgeService;
    this.logger = logger;
    // Active per-task scoped tokens: token -> { taskId, agentId, traceId, roomId, roundId, allowedTools, allowedReadPaths, deniedPaths, symlinkPolicy }
    this.activeSessions = new Map();
    this.askAgentHandler = null;
    this.setTeamRolesHandler = null;
    this.updateProjectCharterHandler = null;
    this.manageMilestonesHandler = null;
  }

  setAskAgentHandler(fn) {
    this.askAgentHandler = fn;
  }

  setTeamRolesHandlerFn(fn) {
    this.setTeamRolesHandler = fn;
  }

  setUpdateProjectCharterHandlerFn(fn) {
    this.updateProjectCharterHandler = fn;
  }

  setManageMilestonesHandlerFn(fn) {
    this.manageMilestonesHandler = fn;
  }

  mintTaskSession({ task, agentCard, skill, roomId = null, roundId = null, extraReadPaths = [] }) {
    const token = crypto.randomBytes(24).toString('hex');
    const rawTools = [
      ...(skill?.allowed_mcp_tools || []),
      ...(task.required_permissions?.allowed_mcp_tools || []),
    ].filter((t) => typeof t === 'string' && t.trim().length > 0);
    // Store normalized underscore names (MCP spec compliant) while remaining compatible with dot notation
    const allowedTools = new Set(rawTools.map(normalizeToolName));
    if (allowedTools.has('gateway_ask_agent')) {
      allowedTools.add('gateway_ask_agents');
      allowedTools.add('gateway_set_team_roles');
      allowedTools.add('gateway_update_project_charter');
      allowedTools.add('gateway_manage_milestones');
      allowedTools.add('gateway_browser_open');
      allowedTools.add('gateway_browser_inspect');
      allowedTools.add('gateway_browser_screenshot');
      allowedTools.add('gateway_browser_interact');
      allowedTools.add('gateway_browser_console');
    }
    const session = {
      token,
      taskId: task.task_id,
      agentId: agentCard.agent_id,
      traceId: task.trace_id,
      roomId,
      roundId,
      allowedTools,
      allowedReadPaths: [
        ...(agentCard.path_policy?.allowed_read_paths || []),
        ...(task.required_permissions?.read_paths || []),
        ...extraReadPaths,
      ],
      deniedPaths: agentCard.path_policy?.denied_paths || [],
      symlinkPolicy: agentCard.path_policy?.symlink_policy || 'deny',
    };
    this.activeSessions.set(token, session);
    return session;
  }

  revokeTaskSession(token) {
    if (token) this.activeSessions.delete(token);
  }

  authenticate(token) {
    if (!token) return null;
    return this.activeSessions.get(token) || null;
  }

  listToolsForSession(session) {
    if (!session) return [];
    return MCP_TOOL_DEFINITIONS.filter((t) => session.allowedTools.has(t.name));
  }

  async invokeTool(session, toolName, args = {}) {
    if (!session) {
      throw new PermissionError('MCP_UNAUTHORIZED', 'Invalid or expired task MCP session token');
    }

    const normName = normalizeToolName(toolName);
    if (!session.allowedTools.has(normName)) {
      this.permissionService.audit({
        traceId: session.traceId,
        taskId: session.taskId,
        actorId: session.agentId,
        action: 'mcp.tools_call',
        resource: normName,
        decision: 'deny',
        reason: `Tool "${toolName}" is not permitted for task ${session.taskId}`,
      });
      throw new PermissionError('MCP_TOOL_FORBIDDEN', `Tool "${toolName}" is not permitted for this task`);
    }

    let resultObj;
    if (normName === 'gateway_list_agents') {
      const agents = this.registryService.listAgents({
        enabledOnly: true,
        capability: args.capability || null,
        role: args.role || null,
      });
      resultObj = {
        agents: agents.map((a) => ({
          agent_id: a.agent_id,
          name: a.name,
          role: a.role,
          adapter_type: a.adapter_type,
          health_status: a.health_status,
          danger_level: a.danger_level,
          capabilities: a.card.capabilities,
          skills: a.card.skills.map((s) => ({
            skill_id: s.skill_id,
            name: s.name,
            description: s.description,
            danger_level: s.danger_level,
            idempotent: s.idempotent,
          })),
        })),
      };
    } else if (normName === 'gateway_artifact_list') {
      const all = this.artifactStore.listByTrace(session.traceId);
      const visible = all.filter((art) =>
        this.artifactStore.canRead(art, { actorId: session.agentId, actorTraceId: session.traceId })
      );
      resultObj = {
        artifacts: visible.map((a) => ({
          artifact_id: a.artifact_id,
          task_id: a.task_id,
          name: a.name,
          kind: a.kind,
          mime_type: a.mime_type,
          byte_size: a.byte_size,
          sha256: a.sha256,
          producer_agent_id: a.producer_agent_id,
          summary: a.summary,
        })),
      };
    } else if (normName === 'gateway_artifact_read') {
      const maxChars = Math.min(65536, Math.max(100, Number(args.max_chars) || 16384));
      const art = this.artifactStore.readArtifact(args.artifact_id, {
        actorId: session.agentId,
        actorTraceId: session.traceId,
        taskId: session.taskId,
      });
      const truncated = art.text.length > maxChars;
      resultObj = {
        artifact_id: art.metadata.artifact_id,
        name: art.metadata.name,
        sha256: art.metadata.sha256,
        byte_size: art.metadata.byte_size,
        truncated,
        content: truncated ? `${art.text.slice(0, maxChars)}\n...[TRUNCATED]` : art.text,
      };
    } else if (normName === 'gateway_workspace_read') {
      const maxChars = Math.min(65536, Math.max(100, Number(args.max_chars) || 16384));
      const canonical = this.permissionService.checkPathAccess({
        actorId: session.agentId,
        traceId: session.traceId,
        taskId: session.taskId,
        rawPath: args.path,
        mode: 'read',
        allowedPaths: session.allowedReadPaths,
        deniedPaths: session.deniedPaths,
        symlinkPolicy: session.symlinkPolicy,
        allowNonExistent: false,
      });
      const raw = fs.readFileSync(canonical, 'utf8');
      const redacted = this.permissionService.redactText({
        text: raw,
        traceId: session.traceId,
        taskId: session.taskId,
        actorId: session.agentId,
      });
      const truncated = redacted.text.length > maxChars;
      resultObj = {
        path: canonical,
        byte_size: Buffer.byteLength(raw, 'utf8'),
        redacted_secrets: redacted.count,
        truncated,
        content: truncated ? `${redacted.text.slice(0, maxChars)}\n...[TRUNCATED]` : redacted.text,
      };
    } else if (normName === 'gateway_task_status') {
      if (args.task_id) {
        const t = this.taskService.getTask(args.task_id);
        if (!t || t.trace_id !== session.traceId) {
          throw new PermissionError('TASK_SCOPE_DENIED', `Task ${args.task_id} is not accessible from current trace`);
        }
        resultObj = {
          task_id: t.task_id,
          status: t.status,
          assigned_agent_id: t.assigned_agent_id,
          skill_id: t.skill_id,
          output_artifact_refs: t.output_artifact_refs,
          current_step: t.current_step,
        };
      } else {
        const tasks = this.taskService.listTasks({ traceId: session.traceId, limit: 50 });
        resultObj = {
          tasks: tasks.map((t) => ({
            task_id: t.task_id,
            parent_task_id: t.parent_task_id,
            status: t.status,
            assigned_agent_id: t.assigned_agent_id,
            skill_id: t.skill_id,
            output_artifact_refs: t.output_artifact_refs,
          })),
        };
      }
    } else if (normName === 'gateway_ask_agent') {
      if (!this.askAgentHandler) {
        throw new Error('Cross-agent ask_agent handler is not registered');
      }
      const target = String(args.target_agent_id || '').trim();
      const prompt = String(args.prompt || '').trim();
      if (!target || !prompt) {
        throw new Error('gateway_ask_agent requires non-empty target_agent_id and prompt');
      }
      resultObj = await this.askAgentHandler({
        session,
        targetAgentId: target,
        prompt,
        reason: String(args.reason || '').trim(),
      });
    } else if (normName === 'gateway_ask_agents') {
      if (!this.askAgentHandler) {
        throw new Error('Cross-agent ask_agent handler is not registered');
      }
      const calls = Array.isArray(args.calls) ? args.calls.slice(0, 5) : [];
      if (calls.length === 0) {
        throw new Error('gateway_ask_agents requires a non-empty calls array');
      }
      const settled = await Promise.allSettled(
        calls.map((c) => {
          const target = String(c?.target_agent_id || '').trim();
          const prompt = String(c?.prompt || '').trim();
          if (!target || !prompt) {
            return Promise.reject(new Error('Each call requires target_agent_id and prompt'));
          }
          return this.askAgentHandler({
            session,
            targetAgentId: target,
            prompt,
            reason: String(c?.reason || '').trim(),
          });
        })
      );
      resultObj = {
        ok: settled.some((s) => s.status === 'fulfilled'),
        results: settled.map((s, idx) =>
          s.status === 'fulfilled'
            ? s.value
            : { ok: false, target_agent_id: calls[idx]?.target_agent_id || 'unknown', error: s.reason?.message || 'Failed' }
        ),
      };
    } else if (normName === 'gateway_set_team_roles') {
      if (!this.setTeamRolesHandler) {
        throw new Error('Team roles management is not enabled in this gateway');
      }
      if (!Array.isArray(args.roles) || args.roles.length === 0) {
        throw new Error('roles array is required');
      }
      const normRoles = args.roles.map((r) => ({
        agent_id: r.agent_id || r.agent || r.id,
        role_title: r.role_title ?? r.role ?? r.title ?? r.role_hint,
        priority_rank: r.priority_rank ?? r.rank ?? r.priority,
        ownership_paths: Array.isArray(r.ownership_paths || r.paths || r.directories)
          ? (r.ownership_paths || r.paths || r.directories).join(', ')
          : (r.ownership_paths ?? r.paths ?? r.directories ?? r.owned_paths),
        responsibilities: r.responsibilities ?? r.responsibility ?? r.scope ?? r.duty,
        enabled: r.enabled,
      }));
      resultObj = await this.setTeamRolesHandler({
        session,
        roles: normRoles,
        summary: String(args.summary || '').trim(),
      });
    } else if (normName === 'gateway_update_project_charter') {
      if (!this.updateProjectCharterHandler) {
        throw new Error('Project charter updates are not enabled in this gateway');
      }
      const patch = {
        goal: args.goal ?? args.core_goal ?? args.objective,
        stack: args.stack ?? args.tech_stack ?? args.technology_stack,
        rules: args.rules ?? args.boundaries ?? args.constraints ?? args.engineering_rules,
        stage: args.stage ?? args.current_stage ?? args.phase,
        append_decision: args.append_decision ?? args.decision ?? args.handoff,
      };
      resultObj = await this.updateProjectCharterHandler({ session, patch });
      if (Array.isArray(args.roles) && args.roles.length > 0 && this.setTeamRolesHandler) {
        const normRoles = args.roles.map((r) => ({
          agent_id: r.agent_id || r.agent || r.id,
          role_title: r.role_title ?? r.role ?? r.title ?? r.role_hint,
          priority_rank: r.priority_rank ?? r.rank ?? r.priority,
          ownership_paths: Array.isArray(r.ownership_paths || r.paths || r.directories)
            ? (r.ownership_paths || r.paths || r.directories).join(', ')
            : (r.ownership_paths ?? r.paths ?? r.directories ?? r.owned_paths),
          responsibilities: r.responsibilities ?? r.responsibility ?? r.scope ?? r.duty,
          enabled: r.enabled,
        }));
        resultObj.roles_updated = await this.setTeamRolesHandler({
          session,
          roles: normRoles,
          summary: String(args.summary || '').trim(),
        });
      }
    } else if (normName === 'gateway_manage_milestones') {
      if (!this.manageMilestonesHandler) {
        throw new Error('Project milestones management is not enabled in this gateway');
      }
      resultObj = await this.manageMilestonesHandler({
        session,
        action: String(args.action || (Array.isArray(args.items) ? 'plan' : 'list')).toLowerCase(),
        items: Array.isArray(args.items) ? args.items : [],
        replace: Boolean(args.replace),
        summary: String(args.summary || '').trim(),
      });
    } else if (normName === 'gateway_browser_open') {
      if (!this.browserBridgeService) throw new Error('Built-in browser bridge is not configured');
      const targetUrl = String(args.url || '').trim();
      if (!targetUrl) throw new Error('gateway_browser_open requires non-empty url');
      if (/^(?:file|javascript|vbscript|data|chrome|devtools|electron|view-source):/i.test(targetUrl)) {
        throw new Error(`不允许通过 MCP 打开受限协议: ${targetUrl.split(':')[0]}`);
      }
      this.permissionService.audit({
        traceId: session.traceId,
        taskId: session.taskId,
        actorId: session.agentId,
        action: 'browser.open',
        resource: targetUrl.slice(0, 200),
        decision: 'allow',
        reason: 'Agent opened URL in visible built-in browser',
      });
      resultObj = await this.browserBridgeService.open({
        url: targetUrl,
        newTab: Boolean(args.new_tab),
        waitMs: args.wait_ms,
        agentId: session.agentId,
      });
    } else if (normName === 'gateway_browser_inspect') {
      if (!this.browserBridgeService) throw new Error('Built-in browser bridge is not configured');
      const raw = await this.browserBridgeService.inspect({
        maxTextChars: args.max_text_chars,
        maxElements: args.max_elements,
        agentId: session.agentId,
      });
      if (raw?.text_excerpt) {
        raw.text_excerpt = this.permissionService.redactText({
          text: raw.text_excerpt,
          traceId: session.traceId,
          taskId: session.taskId,
          actorId: session.agentId,
        }).text;
      }
      resultObj = raw;
    } else if (normName === 'gateway_browser_screenshot') {
      if (!this.browserBridgeService) throw new Error('Built-in browser bridge is not configured');
      resultObj = await this.browserBridgeService.screenshot({
        taskId: session.taskId,
        traceId: session.traceId,
        producerAgentId: session.agentId,
        name: args.name || '',
      });
    } else if (normName === 'gateway_browser_interact') {
      if (!this.browserBridgeService) throw new Error('Built-in browser bridge is not configured');
      const actionName = String(args.action || 'interact').toLowerCase().trim();
      if (actionName === 'eval' && session.permissionMode === 'review') {
        throw new PermissionError('BROWSER_EVAL_DENIED_IN_REVIEW', '当前为只读审查模式，已禁止 Agent 在内置浏览器中执行任意 JS (eval)');
      }
      const rawRes = actionName === 'eval' ? String(args.expression || '').slice(0, 120) : String(args.selector || args.text || args.key || 'page').slice(0, 160);
      const redactedRes = actionName === 'eval'
        ? this.permissionService.redactText({ text: rawRes, traceId: session.traceId, taskId: session.taskId, actorId: session.agentId }).text
        : rawRes;
      this.permissionService.audit({
        traceId: session.traceId,
        taskId: session.taskId,
        actorId: session.agentId,
        action: `browser.${actionName}`,
        resource: redactedRes,
        decision: 'allow',
        reason: 'Agent interacted with visible built-in browser',
      });
      resultObj = await this.browserBridgeService.interact({
        action: args.action,
        selector: args.selector,
        text: args.text,
        x: args.x,
        y: args.y,
        key: args.key,
        clear: Boolean(args.clear),
        submit: Boolean(args.submit),
        deltaY: args.delta_y,
        to: args.to,
        ms: args.ms,
        expression: args.expression,
        agent_id: session.agentId,
      });
    } else if (normName === 'gateway_browser_console') {
      if (!this.browserBridgeService) throw new Error('Built-in browser bridge is not configured');
      resultObj = await this.browserBridgeService.getConsole({
        level: args.level || 'all',
        limit: args.limit || 50,
        clear: Boolean(args.clear),
      });
    } else {
      throw new Error(`Unknown MCP tool: ${toolName}`);
    }

    this.eventBus.emit({
      traceId: session.traceId,
      taskId: session.taskId,
      eventType: 'mcp.tool_called',
      actorType: 'worker_agent',
      actorId: session.agentId,
      payload: { tool: normName },
    });

    return resultObj;
  }

  /**
   * Handles a standard JSON-RPC 2.0 MCP message (initialize, ping, tools/list, tools/call).
   */
  async handleJsonRpc(rpcMsg, token) {
    const id = rpcMsg?.id ?? null;
    const method = rpcMsg?.method;
    const params = rpcMsg?.params || {};

    if (!rpcMsg || rpcMsg.jsonrpc !== '2.0' || typeof method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'local-agent-gateway-mcp', version: '0.1.0' },
        },
      };
    }

    if (method === 'notifications/initialized') {
      return null; // Notification: no JSON-RPC response required
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    const session = this.authenticate(token);
    if (!session) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'MCP_UNAUTHORIZED: missing or invalid task session token' },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: this.listToolsForSession(session) },
      };
    }

    if (method === 'tools/call') {
      const toolName = params.name;
      const toolArgs = params.arguments || {};
      try {
        const data = await this.invokeTool(session, toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data) }],
            structuredContent: data,
            isError: false,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: err.code || 'TOOL_ERROR', message: err.message }) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}
