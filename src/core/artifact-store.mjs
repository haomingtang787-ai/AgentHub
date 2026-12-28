import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { newId, nowIso, sha256Buffer, safeJsonParse } from './ids.mjs';
import { PermissionError } from './permission-service.mjs';

export class ArtifactStore {
  constructor({ db, config, permissionService, eventBus, logger }) {
    this.db = db;
    this.vaultDir = config.storage.artifact_vault_dir;
    this.objectsDir = path.win32.join(this.vaultDir, 'objects');
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.logger = logger;
    fs.mkdirSync(this.objectsDir, { recursive: true });
  }

  /**
   * Stores content immutably using content-addressed SHA-256 atomic write (.tmp -> rename).
   */
  putArtifact({
    taskId,
    traceId,
    name,
    kind = 'text',
    mimeType = 'text/plain; charset=utf-8',
    content,
    sourceType = 'agent_output',
    sourceUri = null,
    producerAgentId,
    permissionScope = null,
    summary = null,
    expiresAt = null,
  }) {
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    // Redact text-based artifacts before persisting to vault
    let finalBuf = rawBuf;
    let redactionCount = 0;
    const isTextLike = mimeType.startsWith('text/') || mimeType.includes('json') || kind === 'code_patch' || kind === 'command_log';
    if (isTextLike) {
      const redacted = this.permissionService.redactText({
        text: rawBuf.toString('utf8'),
        traceId,
        taskId,
        actorId: producerAgentId,
      });
      if (redacted.count > 0) {
        finalBuf = Buffer.from(redacted.text, 'utf8');
        redactionCount = redacted.count;
      }
    }

    const hash = sha256Buffer(finalBuf);
    const prefix = hash.slice(0, 2);
    const subDir = path.win32.join(this.objectsDir, prefix);
    fs.mkdirSync(subDir, { recursive: true });

    const relPath = path.win32.join('objects', prefix, `${hash}.blob`);
    const absPath = path.win32.join(this.vaultDir, relPath);

    // Content-addressed immutability: skip overwrite if identical hash blob already exists
    if (!fs.existsSync(absPath)) {
      const tmpPath = `${absPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, finalBuf);
      try {
        fs.renameSync(tmpPath, absPath);
      } catch (err) {
        // Handle concurrent identical-content write on Windows
        if (fs.existsSync(absPath)) {
          try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        } else {
          throw err;
        }
      }
    }

    const scope = {
      visibility: permissionScope?.visibility || 'task_tree',
      allowed_agent_ids: permissionScope?.allowed_agent_ids || [],
      classification: redactionCount > 0 ? 'sensitive_redacted' : (permissionScope?.classification || 'internal'),
      immutable: true,
    };

    const artifactId = newId('art');
    const createdAt = nowIso();
    const safeName = String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 200);

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO artifacts (
          artifact_id, task_id, trace_id, name, kind, mime_type, byte_size,
          sha256, storage_rel_path, source_type, source_uri, producer_agent_id,
          permission_scope_json, summary, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        artifactId,
        taskId,
        traceId,
        safeName,
        kind,
        mimeType,
        finalBuf.length,
        hash,
        relPath,
        sourceType,
        sourceUri,
        producerAgentId,
        JSON.stringify(scope),
        summary,
        createdAt,
        expiresAt
      );

      this.eventBus.emit({
        traceId,
        taskId,
        eventType: 'artifact.created',
        actorType: producerAgentId === 'orchestrator' ? 'orchestrator' : 'worker_agent',
        actorId: producerAgentId,
        payload: {
          artifact_id: artifactId,
          name: safeName,
          kind,
          byte_size: finalBuf.length,
          sha256: hash,
          redaction_count: redactionCount,
        },
      });
    });

    return this.getMetadata(artifactId);
  }

  getMetadata(artifactId) {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE artifact_id = ?').get(artifactId);
    if (!row) return null;
    return this.hydrate(row);
  }

  hydrate(row) {
    return {
      ...row,
      permission_scope: safeJsonParse(row.permission_scope_json, {
        visibility: 'owner_only',
        allowed_agent_ids: [],
        classification: 'internal',
        immutable: true,
      }),
    };
  }

  listByTask(taskId) {
    return this.db.prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId)
      .map((r) => this.hydrate(r));
  }

  listByTrace(traceId) {
    return this.db.prepare('SELECT * FROM artifacts WHERE trace_id = ? ORDER BY created_at ASC')
      .all(traceId)
      .map((r) => this.hydrate(r));
  }

  listRecent(limit = 50) {
    return this.db.prepare('SELECT * FROM artifacts ORDER BY created_at DESC LIMIT ?')
      .all(limit)
      .map((r) => this.hydrate(r));
  }

  canRead(artifact, { actorId, actorTraceId = null }) {
    if (!artifact) return false;
    if (actorId === 'user' || actorId === 'orchestrator' || actorId === artifact.producer_agent_id) {
      return true;
    }
    const scope = artifact.permission_scope;
    if (scope.visibility === 'owner_only') {
      return false;
    }
    if (scope.visibility === 'explicit_agents') {
      return Array.isArray(scope.allowed_agent_ids) && scope.allowed_agent_ids.includes(actorId);
    }
    if (scope.visibility === 'task_tree') {
      return actorTraceId !== null && actorTraceId === artifact.trace_id;
    }
    return false;
  }

  /**
   * Reads artifact bytes after enforcing permission scope & verifying SHA-256 integrity.
   */
  readArtifact(artifactId, { actorId = 'user', actorTraceId = null, taskId = null } = {}) {
    const meta = this.getMetadata(artifactId);
    if (!meta) {
      throw new PermissionError('ARTIFACT_NOT_FOUND', `Artifact not found: ${artifactId}`);
    }
    if (!this.canRead(meta, { actorId, actorTraceId })) {
      this.permissionService.audit({
        traceId: actorTraceId || meta.trace_id,
        taskId,
        actorId,
        action: 'artifact.read',
        resource: artifactId,
        decision: 'deny',
        reason: `Artifact scope (${meta.permission_scope.visibility}) denies actor ${actorId}`,
      });
      throw new PermissionError('ARTIFACT_ACCESS_DENIED', `Actor ${actorId} cannot read artifact ${artifactId}`);
    }

    const absPath = path.win32.join(this.vaultDir, meta.storage_rel_path);
    const buf = fs.readFileSync(absPath);
    const actualHash = sha256Buffer(buf);
    if (actualHash !== meta.sha256) {
      this.permissionService.audit({
        traceId: meta.trace_id,
        taskId,
        actorId,
        action: 'artifact.integrity',
        resource: artifactId,
        decision: 'deny',
        reason: `SHA-256 mismatch: expected ${meta.sha256}, got ${actualHash}`,
      });
      throw new Error(`ARTIFACT_INTEGRITY_FAILED: ${artifactId} hash mismatch`);
    }

    return { metadata: meta, buffer: buf, text: buf.toString('utf8') };
  }
}
