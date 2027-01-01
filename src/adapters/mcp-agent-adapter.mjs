import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { safeJsonParse } from '../core/ids.mjs';
import {
  buildSanitizedWindowsEnv,
  getWindowsProcessInfo,
  isSameWindowsProcessAlive,
  killWindowsProcessTree,
} from './windows-process.mjs';

/**
 * Windows Native MCP-Enabled Agent Adapter (`mcp-agent`).
 * Spawns a local MCP stdio server (`shell: false`, `windowsHide: true`), performs
 * JSON-RPC 2.0 `initialize` -> `tools/list` (health) or `tools/call` (execution),
 * handles `notifications/progress` & `notifications/cancelled`, and kills the
 * full Windows process tree on timeout/cancel/shutdown.
 */
export class McpAgentAdapter {
  constructor({ config, logger, permissionService }) {
    this.config = config;
    this.logger = logger;
    this.permissionService = permissionService;
    this.activeHandles = new Map(); // taskId -> { pid, cancel }
  }

  openStdioSession(agentCard) {
    const exe = agentCard.startup?.command || agentCard.location?.executable_path;
    const args = [...(agentCard.startup?.args || [])];
    if (!exe || !fs.existsSync(exe)) {
      throw new Error(`MCP server executable not found: ${exe || '(empty)'}`);
    }

    const env = buildSanitizedWindowsEnv({
      allowlist: agentCard.startup?.env_allowlist || this.config.windows?.default_env_allowlist,
      forceUtf8Env: this.config.windows?.force_utf8_env || {},
      agentOverrides: agentCard.startup?.env_overrides || {},
    });

    const child = spawn(exe, args, {
      cwd: agentCard.location?.working_dir || this.config.workspace_root,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map(); // id -> { resolve, reject, timer }
    const notificationHandlers = new Set();
    let seq = 1;
    let stderrText = '';

    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stderr.on('data', (c) => {
      if (stderrText.length < 64 * 1024) stderrText += c.toString('utf8');
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const msg = safeJsonParse(line.trim(), null);
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`MCP_RPC_ERROR(${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const h of notificationHandlers) h(msg);
      }
    });

    const rejectAll = (err) => {
      for (const [, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    child.on('error', rejectAll);
    child.on('close', (code) => {
      rejectAll(new Error(`MCP stdio server exited (code=${code}): ${stderrText.slice(0, 300)}`));
    });

    const sendRpc = (method, params = {}, timeoutMs = 15000) => {
      const id = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error(`MCP RPC "${method}" timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          if (child.stdin.destroyed) throw new Error('MCP stdin closed');
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    };

    const sendNotification = (method, params = {}) => {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8');
      } catch { /* ignore */ }
    };

    const close = async () => {
      try { rl.close(); } catch { /* ignore */ }
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.pid) {
        await killWindowsProcessTree(child.pid);
      }
    };

    return { child, pid: child.pid, sendRpc, sendNotification, onNotification: (fn) => notificationHandlers.add(fn), close };
  }

  async healthCheck(agentCard) {
    const start = Date.now();
    let sess = null;
    try {
      sess = this.openStdioSession(agentCard);
      const timeoutMs = agentCard.startup?.ready_check?.timeout_ms || 6000;
      await sess.sendRpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'local-agent-gateway', version: '0.1.0' },
      }, timeoutMs);
      sess.sendNotification('notifications/initialized', {});
      const listRes = await sess.sendRpc('tools/list', {}, timeoutMs);
      const count = Array.isArray(listRes?.tools) ? listRes.tools.length : 0;
      return {
        status: 'healthy',
        detail: `OK (${Date.now() - start}ms): MCP stdio ready (${count} tool(s))`,
      };
    } catch (err) {
      return { status: 'unhealthy', detail: `MCP probe failed: ${err.message}` };
    } finally {
      if (sess) await sess.close();
    }
  }

  async execute({ task, agentCard, contextPack, timeoutMs, onProcessStarted, onProgress }) {
    const startTs = Date.now();
    let sess = null;
    let canceled = false;

    try {
      sess = this.openStdioSession(agentCard);
      const pid = sess.pid;
      if (onProcessStarted && pid) {
        onProcessStarted({ pid, creationTime: null });
        getWindowsProcessInfo(pid).then((info) => {
          if (info?.creation && onProcessStarted) onProcessStarted({ pid, creationTime: info.creation });
        }).catch(() => {});
      }

      this.activeHandles.set(task.task_id, {
        pid,
        cancel: async (reason) => {
          canceled = true;
          sess.sendNotification('notifications/cancelled', { requestId: 2, reason });
          await sess.close();
        },
      });

      sess.onNotification((msg) => {
        if (msg.method === 'notifications/progress' && onProgress) {
          const pct = msg.params?.total
            ? Math.round((Number(msg.params.progress || 0) / Number(msg.params.total)) * 100)
            : 50;
          onProgress({
            stepName: msg.params?.message || 'mcp_progress',
            progressPct: pct,
            detail: msg.params?.message || '',
          });
        }
      });

      await sess.sendRpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'local-agent-gateway', version: '0.1.0' },
      }, 8000);
      sess.sendNotification('notifications/initialized', {});

      const toolName = agentCard.metadata?.skill_tool_map?.[task.skill_id] || task.skill_id;
      const callRes = await sess.sendRpc(
        'tools/call',
        {
          name: toolName,
          arguments: {
            task_id: task.task_id,
            trace_id: task.trace_id,
            goal: task.goal,
            context_summary: contextPack.summary_text,
            ...(task.input_payload || {}),
          },
        },
        timeoutMs
      );

      if (callRes?.isError) {
        const msg = callRes.content?.[0]?.text || 'MCP tool returned isError=true';
        return {
          outcome: 'failed',
          errorCode: 'MCP_TOOL_ERROR',
          category: 'permanent',
          retryable: false,
          message: msg,
          exitCode: 1,
          durationMs: Date.now() - startTs,
        };
      }

      const rawText = (callRes?.content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      const data = callRes?.structuredContent ?? safeJsonParse(rawText, { raw_text: rawText });

      return {
        outcome: 'completed',
        summary: `MCP tool "${toolName}" completed in ${Date.now() - startTs}ms`,
        replyText: typeof data?.reply === 'string' ? data.reply : rawText,
        data,
        artifacts: Array.isArray(data?.artifacts) ? data.artifacts : [],
        exitCode: 0,
        durationMs: Date.now() - startTs,
      };
    } catch (err) {
      if (canceled) {
        return { outcome: 'canceled', exitCode: null, durationMs: Date.now() - startTs };
      }
      const isTimeout = err.code === 'ETIMEDOUT';
      return {
        outcome: 'failed',
        errorCode: isTimeout ? 'TIMEOUT' : 'MCP_AGENT_ERROR',
        category: isTimeout ? 'timeout' : 'crash',
        retryable: true,
        message: err.message,
        exitCode: null,
        durationMs: Date.now() - startTs,
        attemptStatus: isTimeout ? 'timed_out' : 'failed',
      };
    } finally {
      this.activeHandles.delete(task.task_id);
      if (sess) await sess.close();
    }
  }

  async cancelTask(taskId, reason = 'Canceled by user') {
    const h = this.activeHandles.get(taskId);
    if (!h) return false;
    await h.cancel(reason);
    return true;
  }

  async reconcileOrphanAttempt(attempt) {
    if (!attempt?.worker_pid) return { wasAlive: false, killed: false };
    const alive = await isSameWindowsProcessAlive(attempt.worker_pid, attempt.worker_creation_time);
    if (!alive) return { wasAlive: false, killed: false };
    const res = await killWindowsProcessTree(attempt.worker_pid);
    return { wasAlive: true, killed: res.killed, detail: res.reason };
  }
}
