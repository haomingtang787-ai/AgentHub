import { nowIso } from '../core/ids.mjs';
import { validateAgainstSchema } from '../core/schema-validator.mjs';

/**
 * Central Orchestrator:
 * - Crash recovery & orphan Windows process cleanup on startup
 * - Dependency unlocking + optimistic-lock task dispatching
 * - Master DAG decomposition + child monitoring + final acceptance
 * - Watchdog for expired leases, input waits, and fail-closed approval timeouts
 */
export class Orchestrator {
  constructor({
    db,
    config,
    registryService,
    taskService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    adapterManager,
    mcpToolHub,
    logger,
  }) {
    this.db = db;
    this.config = config;
    this.registryService = registryService;
    this.taskService = taskService;
    this.artifactStore = artifactStore;
    this.contextService = contextService;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.adapterManager = adapterManager;
    this.mcpToolHub = mcpToolHub;
    this.logger = logger;

    this.running = false;
    this.tickTimer = null;
    this.healthTimer = null;
    this.tickInFlight = false;
    this.pendingWake = false;
    this.currentIntervalMs = 250;
    this.totalTicks = 0;
    this.inFlightTasks = new Set();
    this.inFlightPromises = new Set();
    this.orchestratingParents = new Map(); // parentTaskId -> { attemptId }
    this.leaseOwner = `orch_${process.pid}`;
    this.externalTaskActiveCheck = null;
    this._unsubscribeEvents = null;
  }

  setExternalTaskActiveCheck(fn) {
    this.externalTaskActiveCheck = fn;
  }

  getSchedulerState() {
    return {
      mode: this.currentIntervalMs <= 500 ? 'active' : 'idle',
      interval_ms: this.currentIntervalMs,
      total_ticks: this.totalTicks,
      in_flight_tasks: this.inFlightTasks.size,
      orchestrating_parents: this.orchestratingParents.size,
    };
  }

  /**
   * Event-driven immediate wakeup: triggers next scheduler tick within ~10ms
   * whenever a task is submitted, approved, resumed, or finished.
   */
  notifyWork() {
    if (!this.running) return;
    this.currentIntervalMs = 250;
    if (this.tickInFlight) {
      this.pendingWake = true;
      return;
    }
    this.scheduleNextTick(10);
  }

  scheduleNextTick(delayMs) {
    if (!this.running) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.runScheduledTick();
    }, delayMs);
    this.tickTimer.unref?.();
  }

  async runScheduledTick() {
    if (!this.running || this.tickInFlight) return;
    this.tickInFlight = true;
    this.pendingWake = false;
    try {
      await this.tick();
    } catch (err) {
      this.logger.error('Orchestrator tick error', { error: err.message });
    } finally {
      this.tickInFlight = false;
      if (this.running) {
        if (this.pendingWake) {
          this.scheduleNextTick(15);
        } else {
          const hasWork = this.hasActiveOrPendingWork();
          this.currentIntervalMs = hasWork ? 250 : Math.min(3000, Math.round(this.currentIntervalMs * 1.6));
          this.scheduleNextTick(this.currentIntervalMs);
        }
      }
    }
  }

  hasActiveOrPendingWork() {
    if (this.inFlightTasks.size > 0 || this.orchestratingParents.size > 0) return true;
    const activeRow = this.db.prepare(`
      SELECT 1 AS x FROM tasks WHERE status IN ('submitted', 'working', 'input-required', 'waiting-approval') LIMIT 1
    `).get();
    if (activeRow) return true;
    const pendingApr = this.db.prepare("SELECT 1 AS x FROM approvals WHERE status = 'pending' LIMIT 1").get();
    return Boolean(pendingApr);
  }

  async start({ initialDiscoverySnapshot = null } = {}) {
    this.running = true;
    await this.recoverOnStartup();

    // Reuse fresh startup discovery probes when available to avoid redundant cold CLI spawns
    if (initialDiscoverySnapshot?.agents) {
      await this.runHealthChecks({ discoveryAgents: initialDiscoverySnapshot.agents });
    } else {
      await this.runHealthChecks();
    }

    this._unsubscribeEvents = this.eventBus.subscribe((ev) => {
      if (ev.ephemeral) return;
      if (
        ev.event_type === 'task.created' ||
        ev.event_type === 'task.completed' ||
        ev.event_type === 'task.failed' ||
        ev.event_type === 'task.canceled' ||
        ev.event_type === 'approval.approved' ||
        ev.event_type === 'approval.rejected' ||
        ev.event_type === 'task.input_received'
      ) {
        this.notifyWork();
      }
    });

    this.healthTimer = setInterval(() => {
      this.runHealthChecks().catch((err) => this.logger.error('Health check error', { error: err.message }));
    }, 60000);
    this.healthTimer.unref?.();

    // Kick immediate first tick and begin adaptive scheduling loop
    await this.runScheduledTick();
  }

  async stop() {
    this.running = false;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this._unsubscribeEvents) {
      this._unsubscribeEvents();
      this._unsubscribeEvents = null;
    }

    // Cancel any active child processes cleanly and wait for in-flight handlers to drain before DB close
    for (const taskId of [...this.inFlightTasks]) {
      const task = this.taskService.getTask(taskId);
      const agent = task ? this.registryService.getAgent(task.assigned_agent_id) : null;
      if (agent) {
        await this.adapterManager.cancelTask(taskId, agent.adapter_type, 'Gateway shutting down');
      }
    }
    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightPromises]),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
  }

  async runHealthChecks({ discoveryAgents = null } = {}) {
    const agents = this.registryService.listAgents({ enabledOnly: false });
    const tasks = agents.map(async (a) => {
      if (!a.enabled) {
        this.registryService.updateHealth(a.agent_id, { status: 'offline', detail: 'Disabled in configuration' });
        return null;
      }
      const discovered = discoveryAgents?.[a.agent_id];
      if (discovered && discovered.installed) {
        const res = {
          status: discovered.available ? 'healthy' : 'unhealthy',
          detail: discovered.probe_detail || 'discovered',
        };
        this.registryService.updateHealth(a.agent_id, res);
        return { agent_id: a.agent_id, ...res };
      }
      const res = await this.adapterManager.healthCheckAgent(a.card);
      this.registryService.updateHealth(a.agent_id, res);
      return { agent_id: a.agent_id, ...res };
    });
    const settled = await Promise.allSettled(tasks);
    return settled.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  }

  /**
   * Startup Crash Recovery:
   * Inspects tasks stuck in `working` from a prior crashed gateway process.
   * - If a parent task already committed children, resumes parent monitoring without duplicating DAG.
   * - Otherwise verifies & kills any surviving Windows process tree, then retries idempotent skills or fails non-idempotent ones.
   */
  async recoverOnStartup() {
    const stuckWorking = this.taskService.listTasks({ status: 'working', limit: 200 });
    if (stuckWorking.length === 0) return { recovered: 0, orphansKilled: 0 };

    let recovered = 0;
    let orphansKilled = 0;

    for (const task of stuckWorking) {
      const childCount = Number(
        this.db.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE parent_task_id = ?').get(task.task_id).cnt
      );
      const runningAttempt = this.db.prepare(`
        SELECT * FROM task_attempts WHERE task_id = ? AND status = 'running' ORDER BY attempt_no DESC LIMIT 1
      `).get(task.task_id);

      if (childCount > 0) {
        // Parent orchestration task already committed its child DAG; resume tracking children
        this.orchestratingParents.set(task.task_id, { attemptId: runningAttempt?.attempt_id || null });
        this.logger.info(`Crash recovery: resumed parent orchestration monitor for ${task.task_id}`);
        recovered += 1;
        continue;
      }

      if (runningAttempt) {
        const orphan = await this.adapterManager.reconcileOrphanAttempt(runningAttempt);
        if (orphan.wasAlive && orphan.killed) {
          orphansKilled += 1;
          this.permissionService.audit({
            traceId: task.trace_id,
            taskId: task.task_id,
            actorId: 'crash_recovery',
            action: 'process.kill_orphan',
            resource: `pid:${runningAttempt.worker_pid}`,
            decision: 'killed',
            reason: `Terminated orphaned Windows process tree after gateway restart (${orphan.detail})`,
          });
        }
      }

      const agent = this.registryService.getAgent(task.assigned_agent_id);
      const skill = this.registryService.getSkill(agent, task.skill_id);
      const idempotent = Boolean(skill?.idempotent);

      this.taskService.failTask(task.task_id, runningAttempt?.attempt_id || null, {
        errorCode: idempotent ? 'PROCESS_CRASHED' : 'CRASH_NON_IDEMPOTENT',
        category: 'crash',
        retryable: idempotent,
        message: idempotent
          ? 'Recovered from gateway crash; idempotent task scheduled for backoff retry'
          : 'Gateway crashed mid-execution on non-idempotent skill; halted for manual review',
        attemptStatus: 'crashed',
        actorType: 'watchdog',
        actorId: 'crash_recovery',
      });
      recovered += 1;
    }

    this.logger.warn(`Startup crash recovery completed`, { recovered, orphansKilled });
    return { recovered, orphansKilled };
  }

  /**
   * Main scheduler & watchdog cycle.
   */
  async tick() {
    if (!this.running) return;
    this.totalTicks += 1;

    // 1. Unlock ready downstream tasks or cascade upstream failure
    this.taskService.reconcileDependencies();

    // 2. Watchdog: expire stale pending approvals (fail-closed)
    this.expireStaleApprovals();

    // 3. Watchdog: expire stale input-required waits
    this.expireStaleInputWaits();

    // 4. Watchdog: recover working tasks whose lease expired (excluding actively tracked tasks)
    await this.reconcileExpiredLeases();

    // 4b. Watchdog: detect runtime dependency deadlocks or permanently blocked tasks
    this.detectDeadlocksAndStalls();

    // 5. Reconcile parent orchestration tasks monitoring child DAGs
    this.reconcileOrchestratingParents();

    // 6. Claim and launch ready tasks
    for (let i = 0; i < 4; i += 1) {
      const claimed = this.taskService.claimNextReadyTask(this.leaseOwner);
      if (!claimed) break;
      this.inFlightTasks.add(claimed.task.task_id);
      const p = this.executeClaimedTask(claimed).finally(() => {
        this.inFlightTasks.delete(claimed.task.task_id);
        this.inFlightPromises.delete(p);
      });
      this.inFlightPromises.add(p);
    }
  }

  expireStaleApprovals() {
    const now = nowIso();
    const expired = this.db.prepare(`
      SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at <= ?
    `).all(now);

    for (const row of expired) {
      try {
        this.taskService.decideApproval(row.approval_id, {
          decision: 'rejected',
          reason: 'Approval ticket timed out (fail-closed policy)',
          decidedBy: 'human:timeout_policy',
        });
      } catch {
        // Ignore race
      }
    }
  }

  expireStaleInputWaits() {
    const now = nowIso();
    const paused = this.taskService.listTasks({ status: 'input-required', limit: 50 });
    for (const t of paused) {
      const exp = t.checkpoint_json?.expires_at;
      if (exp && exp <= now) {
        this.taskService.failTask(t.task_id, null, {
          errorCode: 'INPUT_TIMEOUT',
          category: 'timeout',
          retryable: false,
          message: `Timed out waiting for required input (expired at ${exp})`,
          actorType: 'watchdog',
          actorId: 'watchdog',
        });
      }
    }
  }

  async reconcileExpiredLeases() {
    const now = nowIso();
    const expiredRows = this.db.prepare(`
      SELECT task_id FROM tasks WHERE status = 'working' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
    `).all(now);

    for (const row of expiredRows) {
      if (this.orchestratingParents.has(row.task_id)) {
        // Parent task monitoring active children: renew its lease while children are alive
        this.db.prepare(`
          UPDATE tasks SET lease_expires_at = ?, updated_at = ? WHERE task_id = ? AND status = 'working'
        `).run(new Date(Date.now() + (this.config.orchestrator?.lease_ttl_ms ?? 30000)).toISOString(), now, row.task_id);
        continue;
      }
      if (this.inFlightTasks.has(row.task_id)) continue;
      if (this.externalTaskActiveCheck && this.externalTaskActiveCheck(row.task_id)) continue;

      const task = this.taskService.getTask(row.task_id);
      if (!task || task.status !== 'working') continue;
      const attempt = this.db.prepare(`
        SELECT * FROM task_attempts WHERE task_id = ? AND status = 'running' ORDER BY attempt_no DESC LIMIT 1
      `).get(task.task_id);

      if (attempt) {
        await this.adapterManager.reconcileOrphanAttempt(attempt);
      }

      const agent = this.registryService.getAgent(task.assigned_agent_id);
      const skill = this.registryService.getSkill(agent, task.skill_id);
      this.taskService.failTask(task.task_id, attempt?.attempt_id || null, {
        errorCode: 'LEASE_EXPIRED',
        category: 'timeout',
        retryable: Boolean(skill?.idempotent),
        message: 'Task lease expired without heartbeat',
        attemptStatus: 'timed_out',
        actorType: 'watchdog',
        actorId: 'watchdog',
      });
    }
  }

  /**
   * Runtime Deadlock & Stall Detector:
   * - Runs DFS cycle detection across live `waiting_deps` tasks (breaks any cyclic deadlock cleanly)
   * - Flags tasks assigned to disabled/offline agents as stalled diagnostics
   */
  detectDeadlocksAndStalls() {
    const waiting = this.db.prepare(`
      SELECT task_id, trace_id, assigned_agent_id, version FROM tasks
      WHERE status = 'submitted' AND schedule_state = 'waiting_deps'
    `).all();
    const deadlockedIds = [];
    const stalled = [];

    if (waiting.length > 0) {
      const waitingSet = new Set(waiting.map((w) => w.task_id));
      const edges = new Map();
      for (const w of waiting) {
        const deps = this.db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?')
          .all(w.task_id)
          .map((d) => d.depends_on_task_id)
          .filter((id) => waitingSet.has(id));
        edges.set(w.task_id, deps);
      }

      // 3-color DFS (0=unvisited, 1=visiting, 2=done)
      const color = new Map();
      const inCycle = new Set();
      const stack = [];
      const dfs = (u) => {
        color.set(u, 1);
        stack.push(u);
        for (const v of edges.get(u) || []) {
          if (color.get(v) === 1) {
            const idx = stack.indexOf(v);
            for (let i = idx; i < stack.length; i += 1) inCycle.add(stack[i]);
          } else if (!color.get(v)) {
            dfs(v);
          }
        }
        stack.pop();
        color.set(u, 2);
      };

      for (const w of waiting) {
        if (!color.get(w.task_id)) dfs(w.task_id);
      }

      for (const taskId of inCycle) {
        deadlockedIds.push(taskId);
        const w = waiting.find((x) => x.task_id === taskId);
        this.taskService.failTask(taskId, null, {
          errorCode: 'DEADLOCK_DETECTED',
          category: 'permanent',
          retryable: false,
          message: `Watchdog detected circular dependency deadlock involving [${[...inCycle].join(', ')}]`,
          actorType: 'watchdog',
          actorId: 'deadlock_detector',
        });
        this.eventBus.emit({
          traceId: w.trace_id,
          taskId,
          eventType: 'watchdog.deadlock_detected',
          actorType: 'watchdog',
          actorId: 'deadlock_detector',
          payload: { cycle_task_ids: [...inCycle] },
        });
      }
    }

    // Check ready tasks assigned to disabled agents
    const blockedReady = this.db.prepare(`
      SELECT t.task_id, t.assigned_agent_id, a.enabled, a.health_status
      FROM tasks t
      JOIN agents a ON a.agent_id = t.assigned_agent_id
      WHERE t.status = 'submitted' AND t.schedule_state = 'ready' AND a.enabled = 0
    `).all();
    for (const b of blockedReady) {
      stalled.push({ task_id: b.task_id, agent_id: b.assigned_agent_id, reason: 'assigned_agent_disabled' });
    }

    return { deadlocked_task_ids: deadlockedIds, stalled };
  }

  /**
   * Monitors parent tasks whose child DAGs are executing; completes or fails the
   * parent root task once all child tasks reach terminal states.
   */
  reconcileOrchestratingParents() {
    for (const [parentId, meta] of [...this.orchestratingParents.entries()]) {
      const parent = this.taskService.getTask(parentId);
      if (!parent || parent.status !== 'working') {
        this.orchestratingParents.delete(parentId);
        continue;
      }

      const children = this.db.prepare('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC')
        .all(parentId)
        .map((r) => this.taskService.hydrateTask(r));

      if (children.length === 0) continue;

      const allTerminal = children.every((c) => ['completed', 'failed', 'canceled'].includes(c.status));
      if (!allTerminal) {
        // Renew parent lease & report aggregate progress
        const doneCount = children.filter((c) => c.status === 'completed').length;
        const pct = Math.min(95, 15 + Math.round((doneCount / children.length) * 80));
        this.db.prepare(`
          UPDATE tasks
          SET lease_expires_at = ?,
              current_step_json = ?,
              updated_at = ?
          WHERE task_id = ? AND status = 'working'
        `).run(
          new Date(Date.now() + (this.config.orchestrator?.lease_ttl_ms ?? 30000)).toISOString(),
          JSON.stringify({
            step_index: 2,
            step_name: 'orchestrating_children',
            progress_pct: pct,
            detail: `Children completed: ${doneCount}/${children.length}`,
            updated_at: nowIso(),
          }),
          nowIso(),
          parentId
        );
        continue;
      }

      this.orchestratingParents.delete(parentId);
      const anyCanceled = children.some((c) => c.status === 'canceled');
      const failedChildren = children.filter((c) => c.status === 'failed');

      if (anyCanceled && failedChildren.length === 0) {
        this.taskService.cancelTaskTree(parentId, { reason: 'Child task canceled', actorId: 'orchestrator' });
      } else if (failedChildren.length > 0) {
        this.taskService.failTask(parentId, meta.attemptId, {
          errorCode: 'CHILD_TASK_FAILED',
          category: 'permanent',
          retryable: false,
          message: `Child task(s) failed: ${failedChildren.map((c) => `${c.task_id}(${c.last_error?.error_code || 'FAILED'})`).join(', ')}`,
          actorType: 'orchestrator',
          actorId: 'orchestrator',
        });
      } else {
        // All children completed: aggregate final deliverables from the acceptance/last child
        const finalChild = children[children.length - 1];
        const allArtifacts = [];
        const seen = new Set();
        for (const ch of children) {
          for (const ref of ch.output_artifact_refs || []) {
            if (!seen.has(ref.artifact_id)) {
              seen.add(ref.artifact_id);
              allArtifacts.push(ref);
            }
          }
        }
        this.taskService.completeTask(parentId, meta.attemptId, {
          outputArtifactRefs: allArtifacts,
          summary: `DAG completed (${children.length}/${children.length} steps passed; final step ${finalChild.task_id} accepted)`,
          actorId: 'orchestrator',
        });
      }
    }
  }

  /**
   * Executes one claimed task end-to-end: builds Context Pack, mints scoped MCP token,
   * invokes Adapter, verifies outputs/artifacts, and updates Task State Machine.
   */
  async executeClaimedTask({ task, agent, skill, attemptId }) {
    const adapter = this.adapterManager.getAdapter(agent.adapter_type);
    const mcpSession = this.mcpToolHub.mintTaskSession({ task, agentCard: agent.card, skill });

    try {
      // Load completed upstream tasks referenced by task_dependencies
      const upstreamTasks = (task.dependencies || [])
        .map((d) => this.taskService.getTask(d.depends_on_task_id))
        .filter(Boolean);

      const contextPack = this.contextService.buildContextPack({
        task,
        agentCard: agent.card,
        upstreamTasks,
      });
      this.taskService.attachContextPack(task.task_id, contextPack.context_pack_id);

      const remainingDeadlineMs = Math.max(2000, Date.parse(task.deadline_at) - Date.now());
      const timeoutMs = Math.min(remainingDeadlineMs, agent.card.timeouts.default_task_timeout_ms);

      const result = await adapter.execute({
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
          this.taskService.renewLeaseAndProgress(task.task_id, {
            stepName,
            progressPct,
            detail,
            actorId: agent.agent_id,
          });
        },
      });

      // Re-read task in case it was canceled concurrently
      const fresh = this.taskService.getTask(task.task_id);
      if (!fresh || fresh.status !== 'working') return;

      if (result.outcome === 'canceled') {
        return;
      }

      if (result.outcome === 'input-required') {
        this.taskService.pauseForInput(task.task_id, attemptId, {
          question: result.question,
          missingFields: result.missingFields,
          checkpoint: result.checkpoint,
          actorId: agent.agent_id,
        });
        return;
      }

      if (result.outcome === 'approval-required') {
        let previewArtId = null;
        if (result.previewContent) {
          const previewArt = this.artifactStore.putArtifact({
            taskId: task.task_id,
            traceId: task.trace_id,
            name: 'approval-preview.txt',
            kind: 'text',
            mimeType: 'text/plain; charset=utf-8',
            content: result.previewContent,
            sourceType: 'agent_output',
            producerAgentId: agent.agent_id,
            summary: result.actionSummary,
          });
          previewArtId = previewArt.artifact_id;
        }
        this.taskService.requestRuntimeApproval(task.task_id, attemptId, {
          requestedByAgentId: agent.agent_id,
          dangerLevel: result.dangerLevel,
          actionSummary: result.actionSummary,
          requestedPermissions: result.requestedPermissions,
          previewArtifactId: previewArtId,
        });
        return;
      }

      if (result.outcome === 'failed') {
        // Persist stderr/stdout failure log artifact for diagnosis
        if (result.stderrText || result.stdoutText) {
          this.artifactStore.putArtifact({
            taskId: task.task_id,
            traceId: task.trace_id,
            name: `attempt-${task.attempt_count}-failure.log`,
            kind: 'command_log',
            mimeType: 'text/plain; charset=utf-8',
            content: `=== STDERR ===\n${result.stderrText || ''}\n=== STDOUT ===\n${result.stdoutText || ''}`,
            sourceType: 'command_log',
            producerAgentId: agent.agent_id,
            summary: `Failure logs (${result.errorCode})`,
          });
        }
        this.taskService.failTask(task.task_id, attemptId, {
          errorCode: result.errorCode,
          category: result.category,
          retryable: result.retryable,
          message: result.message,
          exitCode: result.exitCode,
          attemptStatus: result.attemptStatus || 'failed',
          actorType: 'adapter',
          actorId: agent.agent_id,
        });
        return;
      }

      // Outcome === 'completed': Validate output_schema before accepting
      if (skill.output_schema && result.data) {
        const schemaCheck = validateAgainstSchema(skill.output_schema, result.data, 'output');
        if (!schemaCheck.valid) {
          this.taskService.failTask(task.task_id, attemptId, {
            errorCode: 'OUTPUT_SCHEMA_INVALID',
            category: 'schema',
            retryable: false,
            message: `Output failed skill schema validation: ${schemaCheck.errors.join('; ')}`,
            exitCode: result.exitCode,
            actorType: 'orchestrator',
            actorId: 'orchestrator',
          });
          return;
        }
      }

      // Persist declared artifacts to content-addressed Artifact Vault
      const outputArtifactRefs = [];
      for (const artDef of result.artifacts || []) {
        const stored = this.artifactStore.putArtifact({
          taskId: task.task_id,
          traceId: task.trace_id,
          name: artDef.name || 'output.txt',
          kind: artDef.kind || 'text',
          mimeType: artDef.mime_type || 'text/plain; charset=utf-8',
          content: artDef.content ?? '',
          sourceType: 'agent_output',
          producerAgentId: agent.agent_id,
          permissionScope: artDef.permission_scope || { visibility: 'task_tree', allowed_agent_ids: [] },
          summary: artDef.summary || null,
        });
        outputArtifactRefs.push({
          artifact_id: stored.artifact_id,
          role: artDef.role || artDef.kind || 'deliverable',
          sha256: stored.sha256,
          mime_type: stored.mime_type,
        });

        // Record typed message (code_patch or file)
        if (artDef.kind === 'code_patch' && Array.isArray(artDef.target_files)) {
          this.taskService.appendMessage({
            taskId: task.task_id,
            traceId: task.trace_id,
            direction: 'agent->orchestrator',
            senderId: agent.agent_id,
            recipientId: 'orchestrator',
            kind: 'code_patch',
            artifactRefs: [stored.artifact_id],
            payload: {
              patch_artifact_id: stored.artifact_id,
              format: 'unified-diff',
              target_files: artDef.target_files,
              apply_mode: 'proposed-only',
            },
          });
        } else {
          this.taskService.appendMessage({
            taskId: task.task_id,
            traceId: task.trace_id,
            direction: 'agent->orchestrator',
            senderId: agent.agent_id,
            recipientId: 'orchestrator',
            kind: 'file',
            artifactRefs: [stored.artifact_id],
            payload: {
              artifact_id: stored.artifact_id,
              logical_path: stored.name,
              sha256: stored.sha256,
              byte_size: stored.byte_size,
              mime_type: stored.mime_type,
            },
          });
        }
      }

      // Record structured JSON result message
      this.taskService.appendMessage({
        taskId: task.task_id,
        traceId: task.trace_id,
        direction: 'agent->orchestrator',
        senderId: agent.agent_id,
        recipientId: 'orchestrator',
        kind: 'structured_json',
        artifactRefs: outputArtifactRefs.map((r) => r.artifact_id),
        payload: {
          schema_ref: `${agent.agent_id}/${skill.skill_id}/output`,
          data: result.data,
          validated: true,
        },
      });

      // If Master Agent returned a DAG decomposition plan, commit children and monitor them!
      if (Array.isArray(result.planSteps) && result.planSteps.length > 0 && agent.role === 'master') {
        try {
          this.taskService.commitChildDag({
            parentTaskId: task.task_id,
            requesterAgentId: agent.agent_id,
            planSteps: result.planSteps,
          });
          // Store any plan artifacts on parent while keeping parent in `working` until children finish
          if (outputArtifactRefs.length > 0) {
            this.db.prepare(`
              UPDATE tasks SET output_artifact_refs_json = ?, updated_at = ? WHERE task_id = ?
            `).run(JSON.stringify(outputArtifactRefs), nowIso(), task.task_id);
          }
          this.orchestratingParents.set(task.task_id, { attemptId });
          this.reconcileOrchestratingParents();
          return;
        } catch (dagErr) {
          this.taskService.failTask(task.task_id, attemptId, {
            errorCode: dagErr.code || 'DAG_VALIDATION_FAILED',
            category: 'policy',
            retryable: false,
            message: dagErr.message,
            actorType: 'orchestrator',
            actorId: 'orchestrator',
          });
          return;
        }
      }

      // Standard leaf task completion
      this.taskService.completeTask(task.task_id, attemptId, {
        outputArtifactRefs,
        summary: result.summary,
        actorId: 'orchestrator',
        exitCode: result.exitCode,
      });
    } catch (err) {
      this.logger.error('Unhandled error executing task', { task_id: task.task_id, error: err.message });
      this.taskService.failTask(task.task_id, attemptId, {
        errorCode: err.code || 'ORCHESTRATOR_EXCEPTION',
        category: 'crash',
        retryable: false,
        message: err.message,
        actorType: 'orchestrator',
        actorId: 'orchestrator',
      });
    } finally {
      this.mcpToolHub.revokeTaskSession(mcpSession.token);
    }
  }

  async cancelTask(taskId, { reason = 'Canceled by user', actorId = 'user' } = {}) {
    const canceledIds = this.taskService.cancelTaskTree(taskId, { reason, actorId });
    for (const cid of canceledIds) {
      this.orchestratingParents.delete(cid);
      const t = this.taskService.getTask(cid);
      const a = t ? this.registryService.getAgent(t.assigned_agent_id) : null;
      if (a) {
        await this.adapterManager.cancelTask(cid, a.adapter_type, reason);
      }
    }
    return canceledIds;
  }
}
