import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { safeJsonParse } from '../core/ids.mjs';

/**
 * Windows Native Local HTTP API Adapter (`http-api`).
 * Strictly enforces local loopback (127.0.0.1 / localhost), bypasses Windows system proxies,
 * supports Bearer-env and HMAC-SHA256 auth, SSE/polling progress, cancel, timeout, and restart recovery.
 */
export class HttpApiAdapter {
  constructor({ config, logger, permissionService }) {
    this.config = config;
    this.logger = logger;
    this.permissionService = permissionService;
    this.activeControllers = new Map(); // taskId -> { abortController, remoteTaskId, endpoint }
  }

  validateLoopbackUrl(rawUrl) {
    const u = new URL(rawUrl);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      throw new Error(`SECURITY_POLICY_VIOLATION: http-api endpoint must be local loopback (got ${u.hostname})`);
    }
    return u;
  }

  buildAuthHeaders(agentCard, bodyBuffer) {
    const headers = {};
    const auth = agentCard.auth || { type: 'none' };
    if (auth.type === 'bearer-env' && auth.credential_ref) {
      const secret = process.env[auth.credential_ref] || '';
      if (secret) {
        headers[auth.header_name || 'Authorization'] = `Bearer ${secret}`;
      }
    } else if (auth.type === 'hmac-local' && auth.credential_ref) {
      const secret = process.env[auth.credential_ref] || '';
      if (secret) {
        const ts = String(Date.now());
        const sig = crypto
          .createHmac('sha256', secret)
          .update(`${ts}.`)
          .update(bodyBuffer || Buffer.alloc(0))
          .digest('hex');
        headers['X-LAG-Timestamp'] = ts;
        headers['X-LAG-Signature'] = sig;
      }
    }
    return headers;
  }

  requestLoopback(urlObj, { method = 'GET', headers = {}, body = null, timeoutMs = 10000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      const lib = urlObj.protocol === 'https:' ? https : http;
      const bodyBuf = body !== null
        ? (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8'))
        : null;

      const req = lib.request(
        {
          hostname: '127.0.0.1',
          port: Number(urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80)),
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers: {
            ...(bodyBuf ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bodyBuf.length } : {}),
            ...headers,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: res.statusCode,
              text,
              json: safeJsonParse(text, null),
            });
          });
        }
      );

      const onAbort = () => req.destroy(Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' }));
      req.on('error', (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error(`HTTP timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' })));

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  async healthCheck(agentCard) {
    try {
      const base = this.validateLoopbackUrl(agentCard.location?.endpoint_url);
      const targetPath = agentCard.startup?.ready_check?.target || '/health';
      const probeUrl = new URL(targetPath, base);
      const expected = agentCard.startup?.ready_check?.expected_status || 200;
      const start = Date.now();
      const res = await this.requestLoopback(probeUrl, {
        method: 'GET',
        headers: this.buildAuthHeaders(agentCard, null),
        timeoutMs: agentCard.startup?.ready_check?.timeout_ms || 3000,
      });
      const ok = res.status === expected;
      return {
        status: ok ? 'healthy' : 'unhealthy',
        detail: ok
          ? `OK (${Date.now() - start}ms): HTTP ${res.status}`
          : `Unexpected HTTP ${res.status} from ${probeUrl.pathname}`,
      };
    } catch (err) {
      return { status: 'unhealthy', detail: `HTTP probe failed: ${err.message}` };
    }
  }

  async execute({ task, agentCard, contextPack, mcpInfo, timeoutMs, onProgress }) {
    const startTs = Date.now();
    const base = this.validateLoopbackUrl(agentCard.location?.endpoint_url);
    const submitPath = agentCard.metadata?.submit_path || '/tasks';
    const submitUrl = new URL(submitPath, base);

    const payload = {
      task_id: task.task_id,
      trace_id: task.trace_id,
      idempotency_key: task.idempotency_key,
      goal: task.goal,
      skill_id: task.skill_id,
      input_payload: task.input_payload,
      context_pack: contextPack,
      mcp: mcpInfo,
    };
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const authHeaders = this.buildAuthHeaders(agentCard, bodyBuf);

    const ac = new AbortController();
    this.activeControllers.set(task.task_id, { abortController: ac, base, remoteTaskId: task.task_id });

    try {
      const res = await this.requestLoopback(submitUrl, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Idempotency-Key': task.idempotency_key,
          'X-Trace-Id': task.trace_id,
        },
        body: bodyBuf,
        timeoutMs,
        signal: ac.signal,
      });

      if (res.status >= 500 || res.status === 429) {
        return {
          outcome: 'failed',
          errorCode: `HTTP_${res.status}`,
          category: 'transient',
          retryable: true,
          message: `HTTP agent returned ${res.status}: ${res.text.slice(0, 300)}`,
          exitCode: res.status,
          durationMs: Date.now() - startTs,
        };
      }

      if (res.status >= 400) {
        return {
          outcome: 'failed',
          errorCode: `HTTP_${res.status}`,
          category: 'permanent',
          retryable: false,
          message: `HTTP agent rejected task (${res.status}): ${res.text.slice(0, 300)}`,
          exitCode: res.status,
          durationMs: Date.now() - startTs,
        };
      }

      // Support both synchronous 200 completion AND async 202 polling
      let body = res.json || { raw_text: res.text };
      if (res.status === 202 && (body.status === 'submitted' || body.status === 'working' || body.poll_url)) {
        const remoteId = body.task_id || task.task_id;
        this.activeControllers.get(task.task_id).remoteTaskId = remoteId;
        this.activeControllers.get(task.task_id).agentCard = agentCard;
        const pollUrl = new URL(body.poll_url || `/tasks/${remoteId}`, base);
        const pollInterval = Math.min(agentCard.timeouts?.heartbeat_interval_ms ?? 2000, 3000);

        while (Date.now() - startTs < timeoutMs) {
          if (ac.signal.aborted) {
            return { outcome: 'canceled', exitCode: null, durationMs: Date.now() - startTs };
          }
          await new Promise((r) => setTimeout(r, Math.max(400, pollInterval)));
          const pollRes = await this.requestLoopback(pollUrl, {
            method: 'GET',
            headers: this.buildAuthHeaders(agentCard, null),
            timeoutMs: 5000,
            signal: ac.signal,
          });
          if (pollRes.status !== 200 || !pollRes.json) continue;
          body = pollRes.json;
          if (body.status === 'working' || body.status === 'submitted') {
            if (onProgress) {
              onProgress({
                stepName: body.current_step?.step_name || 'remote_working',
                progressPct: body.current_step?.progress_pct ?? 50,
                detail: body.current_step?.detail || 'Polling local HTTP agent',
              });
            }
            continue;
          }
          break;
        }
        if (body.status === 'working' || body.status === 'submitted') {
          return {
            outcome: 'failed',
            errorCode: 'TIMEOUT',
            category: 'timeout',
            retryable: true,
            message: `HTTP agent ${agentCard.agent_id} task ${remoteId} timed out after ${timeoutMs}ms`,
            exitCode: null,
            durationMs: Date.now() - startTs,
            attemptStatus: 'timed_out',
          };
        }
        if (body.status === 'canceled') {
          return { outcome: 'canceled', exitCode: null, durationMs: Date.now() - startTs };
        }
      }

      if (body.status === 'input-required' || body.outcome === 'input-required') {
        return {
          outcome: 'input-required',
          question: body.question || 'HTTP agent requested additional input',
          missingFields: body.missing_fields || [],
          checkpoint: body.checkpoint || null,
          exitCode: 0,
          durationMs: Date.now() - startTs,
        };
      }
      if (body.status === 'failed' || body.outcome === 'failed') {
        return {
          outcome: 'failed',
          errorCode: body.error_code || 'HTTP_AGENT_FAILED',
          category: body.category || 'permanent',
          retryable: Boolean(body.retryable),
          message: body.message || 'HTTP agent failed task',
          exitCode: 1,
          durationMs: Date.now() - startTs,
        };
      }

      const data = body.data ?? body.result ?? body;
      const replyText = typeof body.reply === 'string'
        ? body.reply
        : typeof data?.reply === 'string'
          ? data.reply
          : JSON.stringify(data);
      return {
        outcome: 'completed',
        summary: body.summary || `HTTP agent ${agentCard.agent_id} completed in ${Date.now() - startTs}ms`,
        replyText,
        usage: body.usage || null,
        data,
        artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
        exitCode: 0,
        durationMs: Date.now() - startTs,
      };
    } catch (err) {
      if (ac.signal.aborted || err.code === 'ABORT_ERR') {
        return { outcome: 'canceled', exitCode: null, durationMs: Date.now() - startTs };
      }
      const isTimeout = err.code === 'ETIMEDOUT';
      return {
        outcome: 'failed',
        errorCode: isTimeout ? 'TIMEOUT' : 'HTTP_NETWORK_ERROR',
        category: isTimeout ? 'timeout' : 'transient',
        retryable: true,
        message: err.message,
        exitCode: null,
        durationMs: Date.now() - startTs,
        attemptStatus: isTimeout ? 'timed_out' : 'failed',
      };
    } finally {
      this.activeControllers.delete(task.task_id);
    }
  }

  async cancelTask(taskId, reason = 'Canceled by user') {
    const entry = this.activeControllers.get(taskId);
    if (!entry) return false;
    entry.abortController.abort();
    try {
      const cancelUrl = new URL(`/tasks/${entry.remoteTaskId}/cancel`, entry.base);
      const cancelBody = { reason };
      const headers = entry.agentCard ? this.buildAuthHeaders(entry.agentCard, cancelBody) : {};
      await this.requestLoopback(cancelUrl, { method: 'POST', headers, body: cancelBody, timeoutMs: 2500 });
    } catch {
      // Best-effort remote cancel
    }
    return true;
  }

  async reconcileOrphanAttempt() {
    // External HTTP agent handles its own lifecycle; idempotent re-query or backoff handles recovery
    return { wasAlive: false, killed: false };
  }
}
