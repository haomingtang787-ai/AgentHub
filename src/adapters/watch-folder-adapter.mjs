import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeJsonParse, sha256Buffer } from '../core/ids.mjs';

/**
 * Windows Native Watch-Folder Adapter (`watch-folder`).
 * Integrates closed/GUI/legacy local Windows agents that only communicate through
 * inbox/outbox directories:
 *  - Atomic write `.tmp -> fs.renameSync` to inbox so target agent never reads partial JSON
 *  - Optional HMAC-SHA256 envelope signature verification
 *  - Dual `fs.watch` + polling fallback (resilient to Windows ReadDirectoryChangesW drops)
 *  - `.cancel` sentinel file support + safe restart recovery checking outbox first
 */
export class WatchFolderAdapter {
  constructor({ config, logger, permissionService }) {
    this.config = config;
    this.logger = logger;
    this.permissionService = permissionService;
    this.activeCancels = new Map(); // taskId -> cancelFn
  }

  ensureDirs(agentCard) {
    const wd = agentCard.location?.watch_dirs;
    if (!wd?.inbox_dir || !wd?.outbox_dir) {
      throw new Error(`Watch-folder agent ${agentCard.agent_id} missing watch_dirs.inbox_dir/outbox_dir`);
    }
    const dirs = {
      inbox: path.win32.resolve(wd.inbox_dir),
      outbox: path.win32.resolve(wd.outbox_dir),
      processing: wd.processing_dir ? path.win32.resolve(wd.processing_dir) : path.win32.join(path.win32.dirname(wd.inbox_dir), 'processing'),
      error: wd.error_dir ? path.win32.resolve(wd.error_dir) : path.win32.join(path.win32.dirname(wd.inbox_dir), 'error'),
    };
    for (const d of Object.values(dirs)) {
      fs.mkdirSync(d, { recursive: true });
    }
    return dirs;
  }

  computeHmac(agentCard, payloadStr) {
    if (agentCard.auth?.type !== 'hmac-local' || !agentCard.auth.credential_ref) return null;
    const secret = process.env[agentCard.auth.credential_ref] || '';
    if (!secret) return null;
    return crypto.createHmac('sha256', secret).update(payloadStr, 'utf8').digest('hex');
  }

  async healthCheck(agentCard) {
    const start = Date.now();
    try {
      const dirs = this.ensureDirs(agentCard);
      const probeFile = path.win32.join(dirs.inbox, `.lag-health-${crypto.randomBytes(4).toString('hex')}.tmp`);
      fs.writeFileSync(probeFile, 'ok', 'utf8');
      fs.unlinkSync(probeFile);
      return {
        status: 'healthy',
        detail: `OK (${Date.now() - start}ms): inbox/outbox writable (${dirs.inbox})`,
      };
    } catch (err) {
      return { status: 'unhealthy', detail: `Watch-folder probe failed: ${err.message}` };
    }
  }

  async execute({ task, agentCard, contextPack, timeoutMs, onProgress }) {
    const startTs = Date.now();
    const dirs = this.ensureDirs(agentCard);
    const outboxResultFile = path.win32.join(dirs.outbox, `${task.task_id}.result.json`);
    const progressFile = path.win32.join(dirs.processing, `${task.task_id}.progress.json`);
    const inboxTaskFile = path.win32.join(dirs.inbox, `${task.task_id}.task.json`);
    const cancelSentinel = path.win32.join(dirs.inbox, `${task.task_id}.cancel`);

    // Restart/idempotent shortcut: if external agent already produced outbox result, collect it!
    if (!fs.existsSync(outboxResultFile)) {
      const payload = {
        schema_version: '1.0.0',
        task_id: task.task_id,
        trace_id: task.trace_id,
        idempotency_key: task.idempotency_key,
        goal: task.goal,
        skill_id: task.skill_id,
        input_payload: task.input_payload,
        context_summary: contextPack.summary_text,
        included_refs: contextPack.included_refs,
      };
      const payloadJson = JSON.stringify(payload, null, 2);
      const sig = this.computeHmac(agentCard, payloadJson);
      const envelope = sig ? { payload, hmac_sha256: sig } : payload;

      // Atomic .tmp -> rename into inbox
      const tmpInbox = `${inboxTaskFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpInbox, JSON.stringify(envelope, null, 2), 'utf8');
      fs.renameSync(tmpInbox, inboxTaskFile);
    }

    return new Promise((resolve) => {
      let settled = false;
      let watcher = null;
      let pollTimer = null;
      let timeoutTimer = null;
      let lastProgressMtime = 0;

      const cleanup = () => {
        if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        this.activeCancels.delete(task.task_id);
      };

      const finish = (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const tryReadResult = () => {
        if (settled) return;

        // Check optional progress file
        if (fs.existsSync(progressFile) && onProgress) {
          try {
            const st = fs.statSync(progressFile);
            if (st.mtimeMs > lastProgressMtime) {
              lastProgressMtime = st.mtimeMs;
              const p = safeJsonParse(fs.readFileSync(progressFile, 'utf8'), null);
              if (p) {
                onProgress({
                  stepName: p.step_name || 'folder_processing',
                  progressPct: p.progress_pct ?? 50,
                  detail: p.detail || '',
                });
              }
            }
          } catch { /* file locked while external agent writes; retry next tick */ }
        }

        if (!fs.existsSync(outboxResultFile)) return;
        let raw;
        try {
          raw = fs.readFileSync(outboxResultFile, 'utf8');
        } catch {
          return; // Still locked by external agent on Windows
        }

        const parsed = safeJsonParse(raw, null);
        if (!parsed) return; // Partial write before atomic rename

        // Verify HMAC signature strictly when hmac-local auth is configured (constant-time compare)
        const body = parsed.payload && parsed.hmac_sha256 ? parsed.payload : parsed;
        if (agentCard.auth?.type === 'hmac-local' && agentCard.auth.credential_ref && process.env[agentCard.auth.credential_ref]) {
          const expectedSig = this.computeHmac(agentCard, JSON.stringify(body, null, 2));
          const gotBuf = Buffer.from(String(parsed.hmac_sha256 || ''), 'utf8');
          const expBuf = Buffer.from(String(expectedSig || ''), 'utf8');
          if (!parsed.hmac_sha256 || !expectedSig || gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
            return finish({
              outcome: 'failed',
              errorCode: 'HMAC_VERIFICATION_FAILED',
              category: 'policy',
              retryable: false,
              message: `Outbox result HMAC signature missing or mismatch for ${task.task_id}`,
              exitCode: 1,
              durationMs: Date.now() - startTs,
            });
          }
        }

        if (body.status === 'failed' || body.outcome === 'failed') {
          return finish({
            outcome: 'failed',
            errorCode: body.error_code || 'WATCH_FOLDER_AGENT_FAILED',
            category: body.category || 'permanent',
            retryable: Boolean(body.retryable),
            message: body.message || 'Watch-folder agent returned failure',
            exitCode: 1,
            durationMs: Date.now() - startTs,
          });
        }

        // Collect declared output files safely from outbox directory
        const artifacts = [];
        const outList = Array.isArray(body.output_files) ? body.output_files : [];
        for (const relName of outList) {
          try {
            const safeBase = path.win32.basename(String(relName));
            const absOut = path.win32.join(dirs.outbox, safeBase);
            if (!fs.existsSync(absOut) || !fs.statSync(absOut).isFile()) continue;
            const buf = fs.readFileSync(absOut);
            artifacts.push({
              name: safeBase,
              kind: 'file',
              role: 'deliverable',
              mime_type: 'text/plain; charset=utf-8',
              content: buf.toString('utf8'),
              summary: `Dropped by watch-folder agent (${buf.length}B, sha=${sha256Buffer(buf).slice(0, 10)})`,
            });
          } catch { /* skip locked or disappeared file */ }
        }

        finish({
          outcome: 'completed',
          summary: body.summary || `Watch-folder agent completed in ${Date.now() - startTs}ms`,
          replyText: body.reply || body.summary || JSON.stringify(body),
          data: body,
          artifacts,
          exitCode: 0,
          durationMs: Date.now() - startTs,
        });
      };

      this.activeCancels.set(task.task_id, async (reason) => {
        try { fs.writeFileSync(cancelSentinel, String(reason), 'utf8'); } catch { /* ignore */ }
        finish({ outcome: 'canceled', exitCode: null, durationMs: Date.now() - startTs });
      });

      try {
        watcher = fs.watch(dirs.outbox, () => tryReadResult());
        watcher.on('error', () => { /* keep pollTimer fallback alive */ });
      } catch {
        // Fallback purely to polling timer
      }
      pollTimer = setInterval(tryReadResult, 300);
      timeoutTimer = setTimeout(() => {
        try { fs.writeFileSync(cancelSentinel, `timeout_${timeoutMs}ms`, 'utf8'); } catch { /* ignore */ }
        finish({
          outcome: 'failed',
          errorCode: 'TIMEOUT',
          category: 'timeout',
          retryable: true,
          message: `Watch-folder task ${task.task_id} timed out after ${timeoutMs}ms`,
          exitCode: null,
          durationMs: Date.now() - startTs,
          attemptStatus: 'timed_out',
        });
      }, timeoutMs);

      tryReadResult();
    });
  }

  async cancelTask(taskId, reason = 'Canceled by user') {
    const fn = this.activeCancels.get(taskId);
    if (!fn) return false;
    await fn(reason);
    return true;
  }

  async reconcileOrphanAttempt() {
    return { wasAlive: false, killed: false };
  }
}
