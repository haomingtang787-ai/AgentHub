import path from 'node:path';
import { addMsIso, newId, nowIso, safeJsonParse, sha256Text } from './ids.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';
import { PermissionError } from './permission-service.mjs';

function evaluateConditionExpr(expr, data) {
  if (!expr || typeof expr !== 'object') return true;
  const fieldPath = String(expr.field || '').split('.').filter(Boolean);
  let val = data;
  for (const seg of fieldPath) {
    if (val === null || val === undefined || typeof val !== 'object') {
      val = undefined;
      break;
    }
    val = val[seg];
  }
  if (Object.prototype.hasOwnProperty.call(expr, 'equals')) return val === expr.equals;
  if (Object.prototype.hasOwnProperty.call(expr, 'not_equals')) return val !== expr.not_equals;
  if (Array.isArray(expr.in)) return expr.in.includes(val);
  if (Object.prototype.hasOwnProperty.call(expr, 'exists')) return Boolean(val !== undefined && val !== null) === Boolean(expr.exists);
  return true;
}

export class TaskError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
    this.status = status;
  }
}

export class TaskService {
  constructor({ db, config, registryService, permissionService, eventBus, logger }) {
    this.db = db;
    this.config = config;
    this.registryService = registryService;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.logger = logger;
  }

  hydrateTask(row) {
    if (!row) return null;
    return {
      task_id: row.task_id,
      parent_task_id: row.parent_task_id,
      root_task_id: row.root_task_id,
      trace_id: row.trace_id,
      span_id: row.span_id,
      idempotency_key: row.idempotency_key,
      goal: row.goal,
      acceptance_criteria: safeJsonParse(row.acceptance_criteria_json, []),
      input_refs: safeJsonParse(row.input_refs_json, []),
      input_payload: safeJsonParse(row.input_payload_json, null),
      assigned_agent_id: row.assigned_agent_id,
      skill_id: row.skill_id,
      requester_agent_id: row.requester_agent_id,
      status: row.status,
      schedule_state: row.schedule_state,
      priority: row.priority,
      retry_policy: safeJsonParse(row.retry_policy_json, {}),
      attempt_count: row.attempt_count,
      next_retry_at: row.next_retry_at,
      deadline_at: row.deadline_at,
      required_permissions: safeJsonParse(row.required_permissions_json, {}),
      current_step: safeJsonParse(row.current_step_json, {}),
      output_artifact_refs: safeJsonParse(row.output_artifact_refs_json, []),
      context_pack_id: row.context_pack_id,
      checkpoint_json: safeJsonParse(row.checkpoint_json, null),
      call_depth: row.call_depth,
      call_chain: safeJsonParse(row.call_chain_json, []),
      last_error: safeJsonParse(row.last_error_json, null),
      last_error_retryable: row.last_error_retryable === 1,
      lease_owner: row.lease_owner,
      lease_expires_at: row.lease_expires_at,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
    };
  }

  getTask(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!row) return null;
    const task = this.hydrateTask(row);
    task.dependencies = this.db.prepare('SELECT * FROM task_dependencies WHERE task_id = ?').all(taskId).map((d) => ({
      depends_on_task_id: d.depends_on_task_id,
      condition: d.condition,
      artifact_roles: safeJsonParse(d.artifact_roles_json, []),
    }));
    return task;
  }

  listTasks({ rootTaskId = null, traceId = null, status = null, limit = 100 } = {}) {
    let sql = 'SELECT * FROM tasks';
    const conds = [];
    const params = [];
    if (rootTaskId) { conds.push('root_task_id = ?'); params.push(rootTaskId); }
    if (traceId) { conds.push('trace_id = ?'); params.push(traceId); }
    if (status) { conds.push('status = ?'); params.push(status); }
    if (conds.length > 0) sql += ` WHERE ${conds.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => {
      const t = this.hydrateTask(r);
      t.dependencies = this.db.prepare('SELECT depends_on_task_id, condition, artifact_roles_json FROM task_dependencies WHERE task_id = ?')
        .all(t.task_id)
        .map((d) => ({
          depends_on_task_id: d.depends_on_task_id,
          condition: d.condition,
          artifact_roles: safeJsonParse(d.artifact_roles_json, []),
        }));
      return t;
    });
  }

  getTaskGraph(rootTaskId) {
    const tasks = this.listTasks({ rootTaskId, limit: 200 });
    const edges = [];
    for (const t of tasks) {
      for (const dep of t.dependencies) {
        edges.push({ from: dep.depends_on_task_id, to: t.task_id, condition: dep.condition });
      }
      if (t.parent_task_id) {
        edges.push({ from: t.parent_task_id, to: t.task_id, condition: 'parent' });
      }
    }
    return { root_task_id: rootTaskId, tasks, edges };
  }

  appendMessage({
    taskId,
    traceId,
    direction,
    senderId,
    recipientId,
    kind,
    payload,
    artifactRefs = [],
    idempotencyKey = null,
  }) {
    const ts = nowIso();
    const messageId = newId('msg');
    return this.db.inTransaction(() => {
      const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq_no), 0) + 1 AS next_seq FROM messages WHERE task_id = ?').get(taskId);
      const seqNo = Number(seqRow.next_seq);
      this.db.prepare(`
        INSERT INTO messages (
          message_id, task_id, trace_id, seq_no, direction, sender_id, recipient_id,
          kind, idempotency_key, payload_json, artifact_refs_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        messageId,
        taskId,
        traceId,
        seqNo,
        direction,
        senderId,
        recipientId,
        kind,
        idempotencyKey,
        JSON.stringify(payload),
        JSON.stringify(artifactRefs),
        ts
      );

      this.eventBus.emit({
        traceId,
        taskId,
        eventType: `message.${kind}`,
        actorType: senderId === 'user' ? 'user' : senderId === 'orchestrator' ? 'orchestrator' : 'worker_agent',
        actorId: senderId,
        payload: { message_id: messageId, seq_no: seqNo, kind, recipient_id: recipientId },
      });

      return { message_id: messageId, seq_no: seqNo, created_at: ts };
    });
  }

  listMessages(taskId) {
    return this.db.prepare('SELECT * FROM messages WHERE task_id = ? ORDER BY seq_no ASC').all(taskId).map((r) => ({
      ...r,
      payload: safeJsonParse(r.payload_json, {}),
      artifact_refs: safeJsonParse(r.artifact_refs_json, []),
    }));
  }

  listAttempts(taskId) {
    return this.db.prepare('SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_no ASC').all(taskId);
  }

  listApprovals({ status = null, taskId = null } = {}) {
    let sql = 'SELECT * FROM approvals';
    const conds = [];
    const params = [];
    if (status) { conds.push('status = ?'); params.push(status); }
    if (taskId) { conds.push('task_id = ?'); params.push(taskId); }
    if (conds.length > 0) sql += ` WHERE ${conds.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT 100';
    return this.db.prepare(sql).all(...params).map((r) => ({
      ...r,
      requested_permissions: safeJsonParse(r.requested_permissions_json, {}),
    }));
  }

  /**
   * Creates a Root Task with idempotency deduplication and permission validation.
   */
  createRootTask({
    goal,
    assignedAgentId,
    skillId,
    acceptanceCriteria = null,
    inputPayload = null,
    inputRefs = [],
    priority = 50,
    idempotencyKey = null,
    deadlineMs = null,
    retryPolicy = null,
    requiredPermissions = null,
    requesterAgentId = 'user',
    dedupeWindowMs = 0,
  }) {
    if (!goal || typeof goal !== 'string' || goal.trim().length === 0) {
      throw new TaskError('INVALID_GOAL', 'Task goal is required');
    }

    const agent = this.registryService.getAgent(assignedAgentId);
    if (!agent || !agent.enabled) {
      throw new TaskError('AGENT_NOT_AVAILABLE', `Agent "${assignedAgentId}" is not registered or disabled`, 404);
    }
    const skill = this.registryService.getSkill(agent, skillId);
    if (!skill) {
      throw new TaskError('SKILL_NOT_FOUND', `Skill "${skillId}" not found on agent "${assignedAgentId}"`, 404);
    }

    if (inputPayload !== null && skill.input_schema) {
      const valid = validateAgainstSchema(skill.input_schema, inputPayload, 'input_payload');
      if (!valid.valid) {
        throw new TaskError('INPUT_SCHEMA_INVALID', valid.errors.join('; '));
      }
    }

    const idemKey = idempotencyKey || newId('idem');
    // 1. Exact idempotency_key deduplication
    const existingRoot = this.db.prepare(
      'SELECT task_id FROM tasks WHERE parent_task_id IS NULL AND idempotency_key = ?'
    ).get(idemKey);
    if (existingRoot) {
      return { task: this.getTask(existingRoot.task_id), deduplicated: true, dedupe_reason: 'idempotency_key' };
    }

    // 2. Content-fingerprint deduplication within dedupeWindowMs (prevents accidental duplicate submissions)
    const contentFingerprint = sha256Text(JSON.stringify({
      agent: assignedAgentId,
      skill: skillId,
      goal: goal.trim().toLowerCase().replace(/\s+/g, ' '),
      input: inputPayload ?? null,
    }));
    if (dedupeWindowMs > 0) {
      const cutoff = new Date(Date.now() - dedupeWindowMs).toISOString();
      const dupByContent = this.db.prepare(`
        SELECT task_id FROM tasks
        WHERE parent_task_id IS NULL
          AND content_fingerprint = ?
          AND created_at >= ?
          AND status NOT IN ('failed', 'canceled')
        ORDER BY created_at DESC LIMIT 1
      `).get(contentFingerprint, cutoff);
      if (dupByContent) {
        return { task: this.getTask(dupByContent.task_id), deduplicated: true, dedupe_reason: 'content_fingerprint' };
      }
    }

    const taskId = newId('tsk');
    const traceId = newId('trc');
    const spanId = newId('spn');
    const ts = nowIso();
    const timeoutMs = Math.min(
      deadlineMs || agent.card.timeouts.default_task_timeout_ms,
      agent.card.timeouts.max_task_timeout_ms
    );
    const deadlineAt = addMsIso(timeoutMs);

    const perms = {
      danger_level: requiredPermissions?.danger_level || skill.danger_level,
      read_paths: requiredPermissions?.read_paths || [],
      write_paths: requiredPermissions?.write_paths || [],
      allowed_mcp_tools: requiredPermissions?.allowed_mcp_tools || skill.allowed_mcp_tools || [],
      allow_network: Boolean(requiredPermissions?.allow_network),
    };

    const stagingDir = path.win32.join(this.config.storage.staging_dir, taskId);
    const policyEval = this.permissionService.evaluateTaskPolicy({
      traceId,
      taskId,
      agentCard: agent.card,
      skill,
      requestedPermissions: perms,
      parentPermissions: null,
      taskStagingDir: stagingDir,
    });

    const criteria = Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0
      ? acceptanceCriteria
      : [{
          criterion_id: 'crit_default_output',
          description: 'Deliver structured result and verified artifacts matching goal',
          check_type: 'schema-valid',
          required: true,
          status: 'pending',
        }];

    const retry = {
      max_attempts: Math.min(5, Math.max(1, retryPolicy?.max_attempts ?? (skill.idempotent ? 2 : 1))),
      backoff_strategy: retryPolicy?.backoff_strategy || 'exponential',
      initial_delay_ms: retryPolicy?.initial_delay_ms ?? 1500,
      max_delay_ms: retryPolicy?.max_delay_ms ?? 30000,
      retryable_error_codes: retryPolicy?.retryable_error_codes || ['TRANSIENT_ERROR', 'TIMEOUT', 'PROCESS_CRASHED', 'LEASE_EXPIRED'],
    };

    const initialStep = {
      step_index: 0,
      step_name: 'submitted',
      progress_pct: 0,
      detail: 'Queued in SQLite durable store',
      updated_at: ts,
    };

    const initialStatus = 'submitted';
    const scheduleState = 'ready';

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO tasks (
          task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
          goal, acceptance_criteria_json, input_refs_json, input_payload_json,
          assigned_agent_id, skill_id, requester_agent_id, status, schedule_state,
          priority, retry_policy_json, attempt_count, deadline_at,
          required_permissions_json, current_step_json, output_artifact_refs_json,
          call_depth, call_chain_json, content_fingerprint, version, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '[]', 0, ?, ?, 1, ?, ?)
      `).run(
        taskId,
        taskId,
        traceId,
        spanId,
        idemKey,
        goal.trim(),
        JSON.stringify(criteria),
        JSON.stringify(inputRefs),
        inputPayload === null ? null : JSON.stringify(inputPayload),
        assignedAgentId,
        skillId,
        requesterAgentId,
        initialStatus,
        scheduleState,
        priority,
        JSON.stringify(retry),
        deadlineAt,
        JSON.stringify(perms),
        JSON.stringify(initialStep),
        JSON.stringify([assignedAgentId]),
        contentFingerprint,
        ts,
        ts
      );

      this.eventBus.emit({
        traceId,
        taskId,
        eventType: 'task.created',
        actorType: requesterAgentId === 'user' ? 'user' : 'orchestrator',
        actorId: requesterAgentId,
        payload: {
          root_task_id: taskId,
          assigned_agent_id: assignedAgentId,
          skill_id: skillId,
          danger_level: perms.danger_level,
          requires_approval: policyEval.requiresApproval,
        },
      });

      if (policyEval.requiresApproval) {
        this._createApprovalTicketTx({
          taskId,
          traceId,
          requestedByAgentId: requesterAgentId,
          dangerLevel: perms.danger_level,
          actionSummary: `Pre-execution approval for ${assignedAgentId}:${skillId} — ${goal.slice(0, 200)}`,
          requestedPermissions: perms,
        });
      }
    });

    return { task: this.getTask(taskId), deduplicated: false };
  }

  /**
   * Validates and atomically commits a child DAG produced by Master Agent.
   * Performs Kahn topological cycle detection, call_depth/max_tasks limits,
   * call_chain cycle guard, schema checks, and permission subset checks.
   */
  commitChildDag({ parentTaskId, requesterAgentId, planSteps }) {
    const parent = this.getTask(parentTaskId);
    if (!parent) {
      throw new TaskError('PARENT_NOT_FOUND', `Parent task not found: ${parentTaskId}`, 404);
    }
    if (!Array.isArray(planSteps) || planSteps.length === 0) {
      throw new TaskError('EMPTY_DAG', 'planSteps must be a non-empty array');
    }

    const maxDepth = this.config.orchestrator?.max_call_depth ?? 4;
    if (parent.call_depth + 1 > maxDepth) {
      throw new TaskError('MAX_CALL_DEPTH_EXCEEDED', `Delegation depth ${parent.call_depth + 1} exceeds max_call_depth=${maxDepth}`);
    }

    const existingCount = Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE root_task_id = ?').get(parent.root_task_id).cnt
    );
    const maxTasks = this.config.orchestrator?.max_tasks_per_root ?? 20;
    if (existingCount + planSteps.length > maxTasks) {
      throw new TaskError('MAX_TASKS_EXCEEDED', `Total tasks (${existingCount + planSteps.length}) exceeds max_tasks_per_root=${maxTasks}`);
    }

    // 1. Validate step_key uniqueness & Kahn topological sort (cycle detection!)
    const stepKeySet = new Set();
    for (const s of planSteps) {
      if (!s.step_key || typeof s.step_key !== 'string') {
        throw new TaskError('INVALID_PLAN_STEP', 'Every DAG step requires a string step_key');
      }
      if (stepKeySet.has(s.step_key)) {
        throw new TaskError('DUPLICATE_STEP_KEY', `Duplicate step_key in DAG: ${s.step_key}`);
      }
      stepKeySet.add(s.step_key);
    }

    const inDegree = new Map();
    const adj = new Map();
    for (const s of planSteps) {
      inDegree.set(s.step_key, 0);
      adj.set(s.step_key, []);
    }
    for (const s of planSteps) {
      for (const rawDep of s.depends_on || []) {
        const depKey = typeof rawDep === 'string' ? rawDep : rawDep.step_key;
        if (depKey === s.step_key) {
          throw new TaskError('DAG_CYCLE_DETECTED', `Self-dependency detected on step "${s.step_key}"`);
        }
        if (!stepKeySet.has(depKey)) {
          throw new TaskError('UNKNOWN_DEPENDENCY', `Step "${s.step_key}" depends on unknown step "${depKey}"`);
        }
        adj.get(depKey).push(s.step_key);
        inDegree.set(s.step_key, inDegree.get(s.step_key) + 1);
      }
    }

    const queue = [];
    for (const [k, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(k);
    }
    let visited = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      visited += 1;
      for (const nxt of adj.get(cur)) {
        const nextDeg = inDegree.get(nxt) - 1;
        inDegree.set(nxt, nextDeg);
        if (nextDeg === 0) queue.push(nxt);
      }
    }
    if (visited !== planSteps.length) {
      throw new TaskError('DAG_CYCLE_DETECTED', 'Cycle detected in delegated task DAG (Kahn topological check failed)');
    }

    // 2. Validate every step's agent, skill, call_chain防环, schema, and permission subset
    const keyToTaskId = new Map();
    const preparedSteps = [];
    const ts = nowIso();

    for (const s of planSteps) {
      const agent = this.registryService.getAgent(s.assigned_agent_id);
      if (!agent || !agent.enabled) {
        throw new TaskError('AGENT_NOT_AVAILABLE', `Step "${s.step_key}": agent "${s.assigned_agent_id}" not available`);
      }
      const skill = this.registryService.getSkill(agent, s.skill_id);
      if (!skill) {
        throw new TaskError('SKILL_NOT_FOUND', `Step "${s.step_key}": skill "${s.skill_id}" not found on ${s.assigned_agent_id}`);
      }

      // Call-chain cycle check: workers cannot re-delegate into an agent already in call_chain
      // (Explicit master acceptance step at end of DAG is permitted once when is_acceptance=true)
      const isAllowedAcceptance = Boolean(s.is_acceptance) && agent.role === 'master' && parent.call_depth === 0;
      if (!isAllowedAcceptance && parent.call_chain.includes(s.assigned_agent_id)) {
        throw new TaskError(
          'CALL_CHAIN_CYCLE_DETECTED',
          `Agent "${s.assigned_agent_id}" already appears in call_chain [${parent.call_chain.join(' -> ')}]`
        );
      }

      if (s.input_payload !== undefined && s.input_payload !== null && skill.input_schema) {
        const check = validateAgainstSchema(skill.input_schema, s.input_payload, `step(${s.step_key}).input_payload`);
        if (!check.valid) {
          throw new TaskError('INPUT_SCHEMA_INVALID', check.errors.join('; '));
        }
      }

      const taskId = newId('tsk');
      keyToTaskId.set(s.step_key, taskId);

      const perms = {
        danger_level: s.required_permissions?.danger_level || skill.danger_level,
        read_paths: s.required_permissions?.read_paths || [],
        write_paths: s.required_permissions?.write_paths || [],
        allowed_mcp_tools: s.required_permissions?.allowed_mcp_tools || skill.allowed_mcp_tools || [],
        allow_network: Boolean(s.required_permissions?.allow_network),
      };

      // Note: allow parent L0 master to delegate L1/L2 skills to specialized workers while still enforcing agent/skill ceilings and approval gates!
      const effectiveParentCeiling = parent.requester_agent_id === 'user'
        ? null
        : parent.required_permissions;

      const stagingDir = path.win32.join(this.config.storage.staging_dir, taskId);
      const policyEval = this.permissionService.evaluateTaskPolicy({
        traceId: parent.trace_id,
        taskId,
        agentCard: agent.card,
        skill,
        requestedPermissions: perms,
        parentPermissions: effectiveParentCeiling,
        taskStagingDir: stagingDir,
      });

      const timeoutMs = Math.min(
        s.timeout_ms || agent.card.timeouts.default_task_timeout_ms,
        agent.card.timeouts.max_task_timeout_ms
      );

      preparedSteps.push({
        raw: s,
        taskId,
        agent,
        skill,
        perms,
        policyEval,
        deadlineAt: addMsIso(timeoutMs),
        idempotencyKey: s.idempotency_key || `${parent.task_id}:${s.step_key}`,
      });
    }

    // 3. Commit all child tasks + dependencies + events in ONE atomic transaction
    const createdIds = [];
    this.db.inTransaction(() => {
      for (const item of preparedSteps) {
        const s = item.raw;
        const deps = s.depends_on || [];
        const hasDeps = deps.length > 0;
        const retry = {
          max_attempts: Math.min(5, Math.max(1, s.retry_policy?.max_attempts ?? (item.skill.idempotent ? 2 : 1))),
          backoff_strategy: s.retry_policy?.backoff_strategy || 'exponential',
          initial_delay_ms: s.retry_policy?.initial_delay_ms ?? 1500,
          max_delay_ms: s.retry_policy?.max_delay_ms ?? 30000,
          retryable_error_codes: s.retry_policy?.retryable_error_codes || ['TRANSIENT_ERROR', 'TIMEOUT', 'PROCESS_CRASHED', 'LEASE_EXPIRED'],
        };

        const criteria = Array.isArray(s.acceptance_criteria) && s.acceptance_criteria.length > 0
          ? s.acceptance_criteria
          : [{
              criterion_id: `crit_${s.step_key}`,
              description: `Complete ${s.step_key} cleanly`,
              check_type: 'schema-valid',
              required: true,
              status: 'pending',
            }];

        const stepState = {
          step_index: 0,
          step_name: hasDeps ? 'waiting_dependencies' : 'queued',
          progress_pct: 0,
          detail: hasDeps ? `Waiting on ${deps.join(', ')}` : 'Ready for dispatch',
          updated_at: ts,
        };

        this.db.prepare(`
          INSERT INTO tasks (
            task_id, parent_task_id, root_task_id, trace_id, span_id, idempotency_key,
            goal, acceptance_criteria_json, input_refs_json, input_payload_json,
            assigned_agent_id, skill_id, requester_agent_id, status, schedule_state,
            priority, retry_policy_json, attempt_count, deadline_at,
            required_permissions_json, current_step_json, output_artifact_refs_json,
            call_depth, call_chain_json, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?, 0, ?, ?, ?, '[]', ?, ?, 1, ?, ?)
        `).run(
          item.taskId,
          parent.task_id,
          parent.root_task_id,
          parent.trace_id,
          newId('spn'),
          item.idempotencyKey,
          s.goal,
          JSON.stringify(criteria),
          JSON.stringify(s.input_refs || []),
          s.input_payload === undefined ? null : JSON.stringify(s.input_payload),
          s.assigned_agent_id,
          s.skill_id,
          requesterAgentId,
          hasDeps ? 'waiting_deps' : 'ready',
          s.priority ?? parent.priority,
          JSON.stringify(retry),
          item.deadlineAt,
          JSON.stringify(item.perms),
          JSON.stringify(stepState),
          parent.call_depth + 1,
          JSON.stringify([...parent.call_chain, s.assigned_agent_id]),
          ts,
          ts
        );

        createdIds.push(item.taskId);
      }

      for (const item of preparedSteps) {
        for (const rawDep of item.raw.depends_on || []) {
          const depKey = typeof rawDep === 'string' ? rawDep : rawDep.step_key;
          const condition = typeof rawDep === 'object' && rawDep.condition ? rawDep.condition : 'completed';
          const exprJson = typeof rawDep === 'object' && rawDep.when ? JSON.stringify(rawDep.when) : null;
          this.db.prepare(`
            INSERT INTO task_dependencies (task_id, depends_on_task_id, condition, artifact_roles_json, condition_expr_json)
            VALUES (?, ?, ?, '[]', ?)
          `).run(item.taskId, keyToTaskId.get(depKey), condition, exprJson);
        }
      }

      this.eventBus.emit({
        traceId: parent.trace_id,
        taskId: parent.task_id,
        eventType: 'dag.committed',
        actorType: 'orchestrator',
        actorId: 'orchestrator',
        payload: {
          parent_task_id: parent.task_id,
          child_count: createdIds.length,
          steps: preparedSteps.map((p) => ({
            step_key: p.raw.step_key,
            task_id: p.taskId,
            agent_id: p.raw.assigned_agent_id,
            skill_id: p.raw.skill_id,
            depends_on: (p.raw.depends_on || []).map((d) => keyToTaskId.get(typeof d === 'string' ? d : d.step_key)),
          })),
        },
      });
    });

    return createdIds.map((id) => this.getTask(id));
  }

  /**
   * Unlocks any `waiting_deps` tasks whose dependencies are all satisfied,
   * or fails them if an upstream dependency ended in failed/canceled.
   */
  reconcileDependencies() {
    const waitingRows = this.db.prepare(`
      SELECT * FROM tasks WHERE status = 'submitted' AND schedule_state = 'waiting_deps'
    `).all();

    const unlocked = [];
    for (const row of waitingRows) {
      const deps = this.db.prepare(`
        SELECT d.depends_on_task_id, d.condition, d.condition_expr_json, t.status
        FROM task_dependencies d
        JOIN tasks t ON t.task_id = d.depends_on_task_id
        WHERE d.task_id = ?
      `).all(row.task_id);

      let anyFailed = false;
      let anyConditionSkipped = false;
      let skipReason = '';
      let allSatisfied = true;

      for (const dep of deps) {
        if (dep.condition === 'completed') {
          if (dep.status === 'failed' || dep.status === 'canceled') {
            anyFailed = true;
          } else if (dep.status !== 'completed') {
            allSatisfied = false;
          } else if (dep.condition_expr_json) {
            const expr = safeJsonParse(dep.condition_expr_json, null);
            const lastJsonMsg = this.db.prepare(`
              SELECT payload_json FROM messages
              WHERE task_id = ? AND kind = 'structured_json'
              ORDER BY seq_no DESC LIMIT 1
            `).get(dep.depends_on_task_id);
            const upstreamData = safeJsonParse(lastJsonMsg?.payload_json, {})?.data ?? {};
            if (!evaluateConditionExpr(expr, upstreamData)) {
              anyConditionSkipped = true;
              skipReason = `Conditional branch not met (${JSON.stringify(expr)}) on upstream ${dep.depends_on_task_id}`;
            }
          }
        } else if (dep.condition === 'any-terminal') {
          if (!['completed', 'failed', 'canceled'].includes(dep.status)) {
            allSatisfied = false;
          }
        }
      }

      const ts = nowIso();
      if (anyConditionSkipped) {
        this.db.inTransaction(() => {
          const step = {
            step_index: 0,
            step_name: 'branch_skipped',
            progress_pct: 100,
            detail: skipReason,
            updated_at: ts,
          };
          this.db.prepare(`
            UPDATE tasks
            SET status = 'canceled', schedule_state = 'terminal', current_step_json = ?,
                version = version + 1, updated_at = ?, completed_at = ?
            WHERE task_id = ? AND status = 'submitted' AND version = ?
          `).run(JSON.stringify(step), ts, ts, row.task_id, row.version);

          this.eventBus.emit({
            traceId: row.trace_id,
            taskId: row.task_id,
            eventType: 'task.branch_skipped',
            actorType: 'orchestrator',
            actorId: 'scheduler',
            payload: { reason: skipReason },
          });
        });
      } else if (anyFailed) {
        this.db.inTransaction(() => {
          const errObj = {
            error_code: 'UPSTREAM_DEPENDENCY_FAILED',
            category: 'permanent',
            retryable: false,
            message: 'One or more upstream dependencies failed or were canceled',
          };
          this.db.prepare(`
            UPDATE tasks
            SET status = 'failed', schedule_state = 'terminal', last_error_json = ?,
                last_error_retryable = 0, version = version + 1, updated_at = ?, completed_at = ?
            WHERE task_id = ? AND status = 'submitted' AND version = ?
          `).run(JSON.stringify(errObj), ts, ts, row.task_id, row.version);

          this.eventBus.emit({
            traceId: row.trace_id,
            taskId: row.task_id,
            eventType: 'task.failed',
            actorType: 'orchestrator',
            actorId: 'scheduler',
            payload: errObj,
          });
        });
      } else if (allSatisfied) {
        this.db.inTransaction(() => {
          const step = {
            step_index: 0,
            step_name: 'ready',
            progress_pct: 5,
            detail: 'All dependencies satisfied',
            updated_at: ts,
          };
          const res = this.db.prepare(`
            UPDATE tasks
            SET schedule_state = 'ready', current_step_json = ?, version = version + 1, updated_at = ?
            WHERE task_id = ? AND status = 'submitted' AND schedule_state = 'waiting_deps' AND version = ?
          `).run(JSON.stringify(step), ts, row.task_id, row.version);
          if (res.changes === 1) {
            unlocked.push(row.task_id);
            this.eventBus.emit({
              traceId: row.trace_id,
              taskId: row.task_id,
              eventType: 'task.dependencies_satisfied',
              actorType: 'orchestrator',
              actorId: 'scheduler',
              payload: { task_id: row.task_id },
            });
          }
        });
      }
    }
    return unlocked;
  }

  /**
   * Atomically claims the next eligible ready task via optimistic CAS while respecting
   * agent max_concurrent limits and pre-execution approval gates.
   */
  claimNextReadyTask(leaseOwner) {
    const now = nowIso();
    const leaseExpires = addMsIso(this.config.orchestrator?.lease_ttl_ms ?? 30000);

    return this.db.inTransaction(() => {
      const candidates = this.db.prepare(`
        SELECT t.*
        FROM tasks t
        JOIN agents a ON a.agent_id = t.assigned_agent_id
        WHERE t.status = 'submitted'
          AND t.schedule_state IN ('ready', 'backoff')
          AND (t.next_retry_at IS NULL OR t.next_retry_at <= ?)
          AND a.enabled = 1
        ORDER BY t.priority DESC, t.created_at ASC
        LIMIT 20
      `).all(now);

      for (const row of candidates) {
        // Check deadline before dispatching
        if (row.deadline_at <= now) {
          const errObj = {
            error_code: 'DEADLINE_EXCEEDED_IN_QUEUE',
            category: 'timeout',
            retryable: false,
            message: `Task missed deadline (${row.deadline_at}) before dispatch`,
          };
          this.db.prepare(`
            UPDATE tasks
            SET status = 'failed', schedule_state = 'terminal', last_error_json = ?,
                last_error_retryable = 0, version = version + 1, updated_at = ?, completed_at = ?
            WHERE task_id = ? AND status = 'submitted' AND version = ?
          `).run(JSON.stringify(errObj), now, now, row.task_id, row.version);

          this.eventBus.emit({
            traceId: row.trace_id,
            taskId: row.task_id,
            eventType: 'task.failed',
            actorType: 'watchdog',
            actorId: 'scheduler',
            payload: errObj,
          });
          continue;
        }

        // Check agent concurrency slot inside transaction
        const agent = this.registryService.getAgent(row.assigned_agent_id);
        const activeCnt = Number(
          this.db.prepare(`
            SELECT COUNT(*) AS cnt FROM tasks WHERE assigned_agent_id = ? AND status = 'working'
          `).get(row.assigned_agent_id).cnt
        );
        if (activeCnt >= agent.max_concurrent) {
          continue;
        }

        // Check whether pre-execution approval is needed (and not already approved)
        const skill = this.registryService.getSkill(agent, row.skill_id);
        const reqPerms = safeJsonParse(row.required_permissions_json, {});
        const alreadyApproved = this.db.prepare(`
          SELECT approval_id FROM approvals WHERE task_id = ? AND status = 'approved' LIMIT 1
        `).get(row.task_id);

        if (!alreadyApproved) {
          const stagingDir = path.win32.join(this.config.storage.staging_dir, row.task_id);
          const policyEval = this.permissionService.evaluateTaskPolicy({
            traceId: row.trace_id,
            taskId: row.task_id,
            agentCard: agent.card,
            skill,
            requestedPermissions: reqPerms,
            parentPermissions: null,
            taskStagingDir: stagingDir,
          });
          if (policyEval.requiresApproval) {
            this._createApprovalTicketTx({
              taskId: row.task_id,
              traceId: row.trace_id,
              requestedByAgentId: row.requester_agent_id,
              dangerLevel: policyEval.effectiveDangerLevel,
              actionSummary: `Execute ${row.assigned_agent_id}:${row.skill_id} — ${row.goal.slice(0, 200)}`,
              requestedPermissions: reqPerms,
            });
            continue;
          }
        }

        const nextAttempt = row.attempt_count + 1;
        const step = {
          step_index: 1,
          step_name: 'dispatched',
          progress_pct: 10,
          detail: `Claimed by ${leaseOwner} (attempt #${nextAttempt})`,
          updated_at: now,
        };

        const upd = this.db.prepare(`
          UPDATE tasks
          SET status = 'working',
              schedule_state = 'active',
              attempt_count = ?,
              next_retry_at = NULL,
              lease_owner = ?,
              lease_expires_at = ?,
              current_step_json = ?,
              version = version + 1,
              updated_at = ?
          WHERE task_id = ? AND status = 'submitted' AND version = ?
        `).run(nextAttempt, leaseOwner, leaseExpires, JSON.stringify(step), now, row.task_id, row.version);

        if (upd.changes !== 1) continue;

        const attemptId = newId('att');
        this.db.prepare(`
          INSERT INTO task_attempts (
            attempt_id, task_id, attempt_no, agent_id, adapter_type, status, started_at
          ) VALUES (?, ?, ?, ?, ?, 'running', ?)
        `).run(attemptId, row.task_id, nextAttempt, agent.agent_id, agent.adapter_type, now);

        this.eventBus.emit({
          traceId: row.trace_id,
          taskId: row.task_id,
          eventType: 'task.started',
          actorType: 'orchestrator',
          actorId: leaseOwner,
          payload: {
            attempt_id: attemptId,
            attempt_no: nextAttempt,
            assigned_agent_id: agent.agent_id,
            skill_id: row.skill_id,
          },
        });

        return {
          task: this.getTask(row.task_id),
          agent,
          skill,
          attemptId,
          attemptNo: nextAttempt,
        };
      }
      return null;
    });
  }

  attachAttemptProcess(attemptId, { pid, creationTime = null, jobObjectName = null }) {
    this.db.prepare(`
      UPDATE task_attempts
      SET worker_pid = ?, worker_creation_time = ?, job_object_name = ?
      WHERE attempt_id = ?
    `).run(pid ?? null, creationTime, jobObjectName, attemptId);
  }

  attachContextPack(taskId, contextPackId) {
    this.db.prepare('UPDATE tasks SET context_pack_id = ?, updated_at = ? WHERE task_id = ?')
      .run(contextPackId, nowIso(), taskId);
  }

  renewLeaseAndProgress(taskId, { stepName, progressPct, detail = null, actorId = 'adapter' }) {
    const now = nowIso();
    const leaseExpires = addMsIso(this.config.orchestrator?.lease_ttl_ms ?? 30000);
    const task = this.getTask(taskId);
    if (!task || task.status !== 'working') return false;

    const nextStep = {
      step_index: (task.current_step?.step_index ?? 1) + 1,
      step_name: stepName,
      progress_pct: Math.min(99, Math.max(0, Number(progressPct) || 0)),
      detail,
      updated_at: now,
    };

    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE tasks
        SET lease_expires_at = ?, current_step_json = ?, updated_at = ?
        WHERE task_id = ? AND status = 'working'
      `).run(leaseExpires, JSON.stringify(nextStep), now, taskId);

      this.appendMessage({
        taskId,
        traceId: task.trace_id,
        direction: 'agent->orchestrator',
        senderId: actorId,
        recipientId: 'orchestrator',
        kind: 'progress',
        payload: {
          step_name: stepName,
          progress_pct: nextStep.progress_pct,
          detail: detail || '',
          heartbeat_at: now,
        },
      });
    });
    return true;
  }

  completeTask(taskId, attemptId, { outputArtifactRefs = [], summary = 'Completed', actorId = 'orchestrator', exitCode = 0 }) {
    const now = nowIso();
    return this.db.inTransaction(() => {
      const task = this.getTask(taskId);
      if (!task || task.status !== 'working') {
        throw new TaskError('INVALID_STATE', `Cannot complete task ${taskId} in status ${task?.status}`);
      }

      const mergedRefs = [...task.output_artifact_refs, ...outputArtifactRefs];
      const step = {
        step_index: (task.current_step?.step_index ?? 1) + 1,
        step_name: 'completed',
        progress_pct: 100,
        detail: summary,
        updated_at: now,
      };
      const updatedCriteria = task.acceptance_criteria.map((c) => ({ ...c, status: 'passed' }));

      this.db.prepare(`
        UPDATE tasks
        SET status = 'completed',
            schedule_state = 'terminal',
            output_artifact_refs_json = ?,
            acceptance_criteria_json = ?,
            current_step_json = ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            version = version + 1,
            updated_at = ?,
            completed_at = ?
        WHERE task_id = ? AND status = 'working' AND version = ?
      `).run(
        JSON.stringify(mergedRefs),
        JSON.stringify(updatedCriteria),
        JSON.stringify(step),
        now,
        now,
        taskId,
        task.version
      );

      if (attemptId) {
        this.db.prepare(`
          UPDATE task_attempts SET status = 'succeeded', exit_code = ?, ended_at = ? WHERE attempt_id = ?
        `).run(exitCode, now, attemptId);
      }

      this.eventBus.emit({
        traceId: task.trace_id,
        taskId,
        eventType: 'task.completed',
        actorType: 'orchestrator',
        actorId,
        payload: {
          summary,
          output_artifact_refs: mergedRefs,
        },
      });

      return this.getTask(taskId);
    });
  }

  failTask(taskId, attemptId, {
    errorCode,
    category = 'permanent',
    retryable = false,
    message,
    exitCode = null,
    attemptStatus = 'failed',
    actorType = 'adapter',
    actorId = 'orchestrator',
  }) {
    const now = nowIso();
    return this.db.inTransaction(() => {
      const task = this.getTask(taskId);
      if (!task || ['completed', 'canceled'].includes(task.status)) return task;

      const retryPolicy = task.retry_policy || { max_attempts: 1, initial_delay_ms: 1500, max_delay_ms: 30000 };
      const retryableCodes = new Set(retryPolicy.retryable_error_codes || []);
      const canAutoRetry =
        retryable === true &&
        (retryableCodes.size === 0 || retryableCodes.has(errorCode)) &&
        task.attempt_count < (retryPolicy.max_attempts ?? 1);

      const errObj = { error_code: errorCode, category, retryable: Boolean(retryable), message };

      if (attemptId) {
        this.db.prepare(`
          UPDATE task_attempts
          SET status = ?, exit_code = ?, error_code = ?, error_message = ?, ended_at = ?
          WHERE attempt_id = ? AND ended_at IS NULL
        `).run(attemptStatus, exitCode, errorCode, message, now, attemptId);
      }

      this.appendMessage({
        taskId,
        traceId: task.trace_id,
        direction: 'agent->orchestrator',
        senderId: actorId,
        recipientId: 'orchestrator',
        kind: 'error',
        payload: errObj,
      });

      if (canAutoRetry) {
        const expDelay = Math.min(
          retryPolicy.max_delay_ms ?? 30000,
          (retryPolicy.initial_delay_ms ?? 1500) * Math.pow(2, Math.max(0, task.attempt_count - 1))
        );
        const jitter = Math.floor(Math.random() * 250);
        const delayMs = expDelay + jitter;
        const nextRetryAt = addMsIso(delayMs);

        const step = {
          step_index: (task.current_step?.step_index ?? 1) + 1,
          step_name: 'retry_backoff',
          progress_pct: task.current_step?.progress_pct ?? 0,
          detail: `Retry scheduled in ${delayMs}ms (${errorCode})`,
          updated_at: now,
        };

        // Transition working -> submitted (retry backoff)
        this.db.prepare(`
          UPDATE tasks
          SET status = 'submitted',
              schedule_state = 'backoff',
              next_retry_at = ?,
              last_error_json = ?,
              last_error_retryable = 1,
              current_step_json = ?,
              lease_owner = NULL,
              lease_expires_at = NULL,
              version = version + 1,
              updated_at = ?
          WHERE task_id = ? AND version = ?
        `).run(nextRetryAt, JSON.stringify(errObj), JSON.stringify(step), now, taskId, task.version);

        this.eventBus.emit({
          traceId: task.trace_id,
          taskId,
          eventType: 'task.retry_scheduled',
          actorType: 'orchestrator',
          actorId: 'scheduler',
          payload: {
            attempt_count: task.attempt_count,
            max_attempts: retryPolicy.max_attempts,
            delay_ms: delayMs,
            next_retry_at: nextRetryAt,
            error_code: errorCode,
          },
        });
      } else {
        const step = {
          step_index: (task.current_step?.step_index ?? 1) + 1,
          step_name: 'failed',
          progress_pct: task.current_step?.progress_pct ?? 0,
          detail: `${errorCode}: ${message}`,
          updated_at: now,
        };

        this.db.prepare(`
          UPDATE tasks
          SET status = 'failed',
              schedule_state = 'terminal',
              last_error_json = ?,
              last_error_retryable = ?,
              current_step_json = ?,
              lease_owner = NULL,
              lease_expires_at = NULL,
              version = version + 1,
              updated_at = ?,
              completed_at = ?
          WHERE task_id = ? AND version = ?
        `).run(
          JSON.stringify(errObj),
          retryable ? 1 : 0,
          JSON.stringify(step),
          now,
          now,
          taskId,
          task.version
        );

        this.eventBus.emit({
          traceId: task.trace_id,
          taskId,
          eventType: 'task.failed',
          actorType,
          actorId,
          payload: errObj,
        });
      }

      return this.getTask(taskId);
    });
  }

  /**
   * Pauses a working task because the agent needs additional user/master input.
   * Immediately releases the worker concurrency lease so other tasks aren't starved.
   */
  pauseForInput(taskId, attemptId, { question, missingFields = [], checkpoint = null, actorId }) {
    const now = nowIso();
    return this.db.inTransaction(() => {
      const task = this.getTask(taskId);
      if (!task || task.status !== 'working') {
        throw new TaskError('INVALID_STATE', `Task ${taskId} is not working`);
      }

      const step = {
        step_index: (task.current_step?.step_index ?? 1) + 1,
        step_name: 'input-required',
        progress_pct: task.current_step?.progress_pct ?? 25,
        detail: question,
        updated_at: now,
      };

      const cp = {
        ...(checkpoint || {}),
        question,
        missing_fields: missingFields,
        paused_at: now,
        expires_at: addMsIso(this.config.orchestrator?.default_input_wait_timeout_ms ?? 900000),
      };

      this.db.prepare(`
        UPDATE tasks
        SET status = 'input-required',
            schedule_state = 'paused',
            checkpoint_json = ?,
            current_step_json = ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            version = version + 1,
            updated_at = ?
        WHERE task_id = ? AND status = 'working' AND version = ?
      `).run(JSON.stringify(cp), JSON.stringify(step), now, taskId, task.version);

      if (attemptId) {
        this.db.prepare(`
          UPDATE task_attempts SET status = 'succeeded', ended_at = ?, error_code = 'INPUT_REQUIRED' WHERE attempt_id = ? AND ended_at IS NULL
        `).run(now, attemptId);
      }

      this.appendMessage({
        taskId,
        traceId: task.trace_id,
        direction: 'agent->orchestrator',
        senderId: actorId,
        recipientId: 'user',
        kind: 'text',
        payload: {
          text: `[INPUT REQUIRED] ${question} (missing: ${missingFields.join(', ')})`,
          format: 'plain',
          truncated: false,
        },
      });

      this.eventBus.emit({
        traceId: task.trace_id,
        taskId,
        eventType: 'task.input_required',
        actorType: 'worker_agent',
        actorId,
        payload: { question, missing_fields: missingFields },
      });

      return this.getTask(taskId);
    });
  }

  /**
   * Supplies missing input and re-queues the paused task (`input-required -> submitted`).
   */
  supplyInput(taskId, { responsePayload, note = '', actorId = 'user' }) {
    const now = nowIso();
    return this.db.inTransaction(() => {
      const task = this.getTask(taskId);
      if (!task || task.status !== 'input-required') {
        throw new TaskError('INVALID_STATE', `Task ${taskId} is not in input-required state`, 409);
      }

      const mergedPayload = {
        ...(task.input_payload || {}),
        ...(responsePayload || {}),
        _resumed_input_note: note,
      };
      const mergedCheckpoint = {
        ...(task.checkpoint_json || {}),
        resumed_at: now,
        resumed_by: actorId,
      };
      const step = {
        step_index: (task.current_step?.step_index ?? 1) + 1,
        step_name: 'input_supplied_requeued',
        progress_pct: task.current_step?.progress_pct ?? 30,
        detail: `Input supplied by ${actorId}; re-queued`,
        updated_at: now,
      };

      this.db.prepare(`
        UPDATE tasks
        SET status = 'submitted',
            schedule_state = 'ready',
            input_payload_json = ?,
            checkpoint_json = ?,
            current_step_json = ?,
            version = version + 1,
            updated_at = ?
        WHERE task_id = ? AND status = 'input-required' AND version = ?
      `).run(JSON.stringify(mergedPayload), JSON.stringify(mergedCheckpoint), JSON.stringify(step), now, taskId, task.version);

      this.appendMessage({
        taskId,
        traceId: task.trace_id,
        direction: 'user->orchestrator',
        senderId: actorId,
        recipientId: task.assigned_agent_id,
        kind: 'structured_json',
        payload: {
          schema_ref: 'input_response',
          data: { responsePayload, note },
          validated: true,
        },
      });

      this.eventBus.emit({
        traceId: task.trace_id,
        taskId,
        eventType: 'task.input_supplied',
        actorType: actorId === 'user' ? 'user' : 'master_agent',
        actorId,
        payload: { note },
      });

      return this.getTask(taskId);
    });
  }

  _createApprovalTicketTx({
    taskId,
    traceId,
    requestedByAgentId,
    dangerLevel,
    actionSummary,
    requestedPermissions,
    previewArtifactId = null,
    attemptId = null,
  }) {
    const now = nowIso();
    const approvalId = newId('apr');
    const expiresAt = addMsIso(this.config.orchestrator?.default_approval_timeout_ms ?? 600000);
    const task = this.getTask(taskId);

    const step = {
      step_index: (task.current_step?.step_index ?? 0) + 1,
      step_name: 'waiting-approval',
      progress_pct: task.current_step?.progress_pct ?? 10,
      detail: `Awaiting human approval (${approvalId}): ${actionSummary}`,
      updated_at: now,
    };

    this.db.prepare(`
      INSERT INTO approvals (
        approval_id, task_id, trace_id, requested_by_agent_id, danger_level,
        action_summary, requested_permissions_json, preview_artifact_id,
        status, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      approvalId,
      taskId,
      traceId,
      requestedByAgentId,
      dangerLevel === 'L0_READ_ONLY' ? 'L1_WORKSPACE_WRITE' : dangerLevel,
      actionSummary,
      JSON.stringify(requestedPermissions),
      previewArtifactId,
      now,
      expiresAt
    );

    this.db.prepare(`
      UPDATE tasks
      SET status = 'waiting-approval',
          schedule_state = 'paused',
          current_step_json = ?,
          lease_owner = NULL,
          lease_expires_at = NULL,
          version = version + 1,
          updated_at = ?
      WHERE task_id = ? AND version = ?
    `).run(JSON.stringify(step), now, taskId, task.version);

    if (attemptId) {
      this.db.prepare(`
        UPDATE task_attempts SET status = 'succeeded', ended_at = ?, error_code = 'WAITING_APPROVAL' WHERE attempt_id = ? AND ended_at IS NULL
      `).run(now, attemptId);
    }

    this.appendMessage({
      taskId,
      traceId,
      direction: 'orchestrator->user',
      senderId: 'permission_service',
      recipientId: 'user',
      kind: 'approval_request',
      payload: {
        approval_id: approvalId,
        action_summary: actionSummary,
        danger_level: dangerLevel === 'L0_READ_ONLY' ? 'L1_WORKSPACE_WRITE' : dangerLevel,
        requested_permissions: requestedPermissions,
        preview_artifact_id: previewArtifactId,
        expires_at: expiresAt,
        fallback_on_timeout: 'deny',
      },
    });

    this.eventBus.emit({
      traceId,
      taskId,
      eventType: 'approval.requested',
      actorType: 'permission_service',
      actorId: 'permission_service',
      payload: { approval_id: approvalId, danger_level: dangerLevel, action_summary: actionSummary, expires_at: expiresAt },
    });

    return approvalId;
  }

  requestRuntimeApproval(taskId, attemptId, { requestedByAgentId, dangerLevel, actionSummary, requestedPermissions, previewArtifactId = null }) {
    return this.db.inTransaction(() => {
      const task = this.getTask(taskId);
      if (!task || task.status !== 'working') {
        throw new TaskError('INVALID_STATE', `Task ${taskId} must be working to request approval`, 409);
      }
      const approvalId = this._createApprovalTicketTx({
        taskId,
        traceId: task.trace_id,
        requestedByAgentId,
        dangerLevel,
        actionSummary,
        requestedPermissions,
        previewArtifactId,
        attemptId,
      });
      return { approval_id: approvalId, task: this.getTask(taskId) };
    });
  }

  /**
   * Human decision on an approval ticket. Agents are strictly prohibited from calling this.
   * Rejecting ends the task as non-retryable failed (`APPROVAL_REJECTED`).
   */
  decideApproval(approvalId, { decision, reason = '', decidedBy = 'user' }) {
    if (decidedBy !== 'user' && !decidedBy.startsWith('human:')) {
      throw new PermissionError('SELF_APPROVAL_FORBIDDEN', 'Only a human user may decide approval tickets');
    }
    if (!['approved', 'rejected'].includes(decision)) {
      throw new TaskError('INVALID_DECISION', 'Decision must be "approved" or "rejected"');
    }

    const now = nowIso();
    return this.db.inTransaction(() => {
      const ticket = this.db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId);
      if (!ticket) {
        throw new TaskError('APPROVAL_NOT_FOUND', `Approval ticket not found: ${approvalId}`, 404);
      }
      if (ticket.status !== 'pending') {
        throw new TaskError('APPROVAL_ALREADY_DECIDED', `Approval ${approvalId} is already ${ticket.status}`, 409);
      }

      const task = this.getTask(ticket.task_id);
      if (!task || task.status !== 'waiting-approval') {
        throw new TaskError('INVALID_STATE', `Task ${ticket.task_id} is not waiting-approval`, 409);
      }

      const isExpired = ticket.expires_at <= now;
      const finalDecision = isExpired ? 'expired' : decision;

      this.db.prepare(`
        UPDATE approvals SET status = ?, decided_by = ?, decision_reason = ?, decided_at = ?
        WHERE approval_id = ? AND status = 'pending'
      `).run(finalDecision, decidedBy, isExpired ? 'Approval expired (fail-closed)' : reason, now, approvalId);

      if (finalDecision === 'approved') {
        const step = {
          step_index: (task.current_step?.step_index ?? 1) + 1,
          step_name: 'approved_requeued',
          progress_pct: task.current_step?.progress_pct ?? 15,
          detail: `Approved by ${decidedBy}: ${reason || 'ok'}`,
          updated_at: now,
        };
        const mergedPayload = {
          ...(task.input_payload || {}),
          _approval_granted: { approval_id: approvalId, decided_by: decidedBy, decided_at: now },
        };
        this.db.prepare(`
          UPDATE tasks
          SET status = 'submitted',
              schedule_state = 'ready',
              input_payload_json = ?,
              current_step_json = ?,
              version = version + 1,
              updated_at = ?
          WHERE task_id = ? AND status = 'waiting-approval' AND version = ?
        `).run(JSON.stringify(mergedPayload), JSON.stringify(step), now, task.task_id, task.version);

        this.permissionService.audit({
          traceId: task.trace_id,
          taskId: task.task_id,
          actorId: decidedBy,
          action: 'approval.decide',
          resource: approvalId,
          decision: 'allow',
          reason: reason || 'Approved by user',
        });

        this.eventBus.emit({
          traceId: task.trace_id,
          taskId: task.task_id,
          eventType: 'approval.approved',
          actorType: 'user',
          actorId: decidedBy,
          payload: { approval_id: approvalId, reason },
        });
      } else {
        const errorCode = finalDecision === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_REJECTED';
        const errObj = {
          error_code: errorCode,
          category: 'policy',
          retryable: false,
          message: reason || (finalDecision === 'expired' ? 'Approval expired (default deny)' : 'Approval rejected by user'),
        };
        const step = {
          step_index: (task.current_step?.step_index ?? 1) + 1,
          step_name: 'failed',
          progress_pct: task.current_step?.progress_pct ?? 0,
          detail: `${errorCode}: ${errObj.message}`,
          updated_at: now,
        };
        this.db.prepare(`
          UPDATE tasks
          SET status = 'failed',
              schedule_state = 'terminal',
              last_error_json = ?,
              last_error_retryable = 0,
              current_step_json = ?,
              version = version + 1,
              updated_at = ?,
              completed_at = ?
          WHERE task_id = ? AND status = 'waiting-approval' AND version = ?
        `).run(JSON.stringify(errObj), JSON.stringify(step), now, now, task.task_id, task.version);

        this.permissionService.audit({
          traceId: task.trace_id,
          taskId: task.task_id,
          actorId: decidedBy,
          action: 'approval.decide',
          resource: approvalId,
          decision: 'deny',
          reason: errObj.message,
        });

        this.eventBus.emit({
          traceId: task.trace_id,
          taskId: task.task_id,
          eventType: finalDecision === 'expired' ? 'approval.expired' : 'approval.rejected',
          actorType: 'user',
          actorId: decidedBy,
          payload: { approval_id: approvalId, error_code: errorCode, reason: errObj.message },
        });
      }

      return {
        approval: this.db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId),
        task: this.getTask(task.task_id),
      };
    });
  }

  /**
   * Cancels a task and all non-terminal descendants inside its root task tree.
   * Returns list of canceled task_ids so the Orchestrator can kill running process trees.
   */
  cancelTaskTree(taskId, { reason = 'Canceled by user', actorId = 'user' } = {}) {
    const now = nowIso();
    return this.db.inTransaction(() => {
      const target = this.getTask(taskId);
      if (!target) {
        throw new TaskError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
      }

      // Collect target + all descendants via BFS
      const toCancel = [target];
      const visited = new Set([target.task_id]);
      let idx = 0;
      while (idx < toCancel.length) {
        const cur = toCancel[idx++];
        const children = this.db.prepare('SELECT * FROM tasks WHERE parent_task_id = ?').all(cur.task_id);
        for (const ch of children) {
          if (!visited.has(ch.task_id)) {
            visited.add(ch.task_id);
            toCancel.push(this.hydrateTask(ch));
          }
        }
      }

      const canceledIds = [];
      for (const t of toCancel) {
        if (['completed', 'canceled'].includes(t.status)) continue;
        const step = {
          step_index: (t.current_step?.step_index ?? 0) + 1,
          step_name: 'canceled',
          progress_pct: t.current_step?.progress_pct ?? 0,
          detail: reason,
          updated_at: now,
        };
        this.db.prepare(`
          UPDATE tasks
          SET status = 'canceled',
              schedule_state = 'terminal',
              current_step_json = ?,
              lease_owner = NULL,
              lease_expires_at = NULL,
              version = version + 1,
              updated_at = ?,
              completed_at = ?
          WHERE task_id = ? AND status NOT IN ('completed', 'canceled')
        `).run(JSON.stringify(step), now, now, t.task_id);

        this.db.prepare(`
          UPDATE approvals SET status = 'canceled', decided_by = ?, decision_reason = ?, decided_at = ?
          WHERE task_id = ? AND status = 'pending'
        `).run(actorId, reason, now, t.task_id);

        this.db.prepare(`
          UPDATE task_attempts SET status = 'canceled', ended_at = ?, error_code = 'CANCELED', error_message = ?
          WHERE task_id = ? AND status = 'running'
        `).run(now, reason, t.task_id);

        this.eventBus.emit({
          traceId: t.trace_id,
          taskId: t.task_id,
          eventType: 'task.canceled',
          actorType: actorId === 'user' ? 'user' : 'orchestrator',
          actorId,
          payload: { reason },
        });
        canceledIds.push(t.task_id);
      }

      return canceledIds;
    });
  }
}
