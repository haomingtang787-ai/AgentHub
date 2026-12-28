import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { newId, nowIso, sha256Buffer, safeJsonParse } from './ids.mjs';
import { PermissionError } from './permission-service.mjs';

/**
 * Parses standard unified diff text into per-file hunk objects.
 * Supports single-file and multi-file git/unified diffs cleanly without requiring git.
 */
export function parseUnifiedDiff(diffText) {
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  const files = [];
  let curFile = null;
  let curHunk = null;

  const stripPrefix = (raw) => {
    const clean = raw.split('\t')[0].trim();
    if (clean === '/dev/null') return null;
    return clean.replace(/^[ab]\//, '');
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('--- ')) {
      const oldPath = stripPrefix(line.slice(4));
      const nextLine = lines[i + 1] || '';
      if (nextLine.startsWith('+++ ')) {
        const newPath = stripPrefix(nextLine.slice(4));
        curFile = { oldPath, newPath, hunks: [] };
        files.push(curFile);
        curHunk = null;
        i += 1;
        continue;
      }
    }

    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (hunkMatch && curFile) {
      curHunk = {
        oldStart: Number(hunkMatch[1]),
        oldCount: hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]),
        newStart: Number(hunkMatch[3]),
        newCount: hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]),
        lines: [],
      };
      curFile.hunks.push(curHunk);
      continue;
    }

    if (curHunk) {
      if (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
        curHunk.lines.push({ op: line[0], text: line.slice(1) });
      } else if (line.startsWith('\\ No newline at end of file')) {
        // Metadata marker; ignore
      } else if (line === '' && i === lines.length - 1) {
        // Trailing newline at EOF
      }
    }
  }

  return files;
}

/**
 * Applies parsed hunks to original file content (pure JS, preserves CRLF/LF).
 * Performs exact context & deletion matching with small +/-5 line fuzz window.
 */
export function applyHunksToContent(originalText, hunks) {
  const usesCrlf = originalText.includes('\r\n');
  const hadTrailingNewline = originalText.endsWith('\n');
  const rawLines = originalText.replace(/\r\n/g, '\n').split('\n');
  if (hadTrailingNewline && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  let working = [...rawLines];
  let offset = 0;

  for (const hunk of hunks) {
    const expectedOld = hunk.lines.filter((l) => l.op === ' ' || l.op === '-').map((l) => l.text);
    const replacement = hunk.lines.filter((l) => l.op === ' ' || l.op === '+').map((l) => l.text);

    // Search at exact predicted index first, then +/- 5 lines tolerance
    const baseIdx = Math.max(0, hunk.oldStart - 1 + offset);
    let matchIdx = -1;
    const candidates = [baseIdx];
    for (let d = 1; d <= 5; d += 1) {
      if (baseIdx - d >= 0) candidates.push(baseIdx - d);
      candidates.push(baseIdx + d);
    }

    for (const idx of candidates) {
      if (idx + expectedOld.length > working.length) continue;
      let ok = true;
      for (let j = 0; j < expectedOld.length; j += 1) {
        if (working[idx + j] !== expectedOld[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchIdx = idx;
        break;
      }
    }

    if (matchIdx === -1) {
      throw new Error(`Hunk @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ context mismatch against current file`);
    }

    working.splice(matchIdx, expectedOld.length, ...replacement);
    offset += replacement.length - expectedOld.length;
  }

  const eol = usesCrlf ? '\r\n' : '\n';
  return working.join(eol) + (hadTrailingNewline ? eol : '');
}

export class PatchService {
  constructor({ db, config, artifactStore, permissionService, eventBus, roomService = null, logger }) {
    this.db = db;
    this.config = config;
    this.artifactStore = artifactStore;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.roomService = roomService;
    this.logger = logger;
    this.backupsRoot = path.win32.join(config.storage.data_dir, 'backups', 'patches');
    fs.mkdirSync(this.backupsRoot, { recursive: true });
  }

  hydrate(row) {
    if (!row) return null;
    return {
      ...row,
      target_files: safeJsonParse(row.target_files_json, []),
      base_hashes: safeJsonParse(row.base_hashes_json, {}),
      post_hashes: safeJsonParse(row.post_hashes_json, {}),
    };
  }

  getPatchApp(patchAppId) {
    return this.hydrate(
      this.db.prepare('SELECT * FROM patch_applications WHERE patch_app_id = ?').get(patchAppId)
    );
  }

  listPatchApps({ status = null, limit = 50 } = {}) {
    if (status) {
      return this.db.prepare('SELECT * FROM patch_applications WHERE status = ? ORDER BY created_at DESC LIMIT ?')
        .all(status, limit)
        .map((r) => this.hydrate(r));
    }
    return this.db.prepare('SELECT * FROM patch_applications ORDER BY created_at DESC LIMIT ?')
      .all(limit)
      .map((r) => this.hydrate(r));
  }

  /**
   * Validates target paths via PermissionService and dry-runs all hunks in memory.
   */
  dryRunPatch({ diffText, workspaceDir, actorId = 'user', traceId = null }) {
    const canonicalRoot = this.permissionService.checkPathAccess({
      actorId,
      traceId,
      rawPath: workspaceDir,
      mode: 'read',
      allowedPaths: [workspaceDir],
      deniedPaths: [],
      allowNonExistent: false,
    });

    const parsedFiles = parseUnifiedDiff(diffText);
    if (parsedFiles.length === 0) {
      throw new Error('PATCH_PARSE_EMPTY: artifact does not contain valid unified diff headers (--- / +++ / @@)');
    }

    const plan = [];
    const baseHashes = {};
    for (const fileEntry of parsedFiles) {
      const rel = (fileEntry.newPath || fileEntry.oldPath || '').replace(/\//g, '\\');
      if (!rel || path.win32.isAbsolute(rel) || rel.includes('..')) {
        throw new PermissionError('PATCH_PATH_INVALID', `Unsafe relative patch target path: ${rel}`);
      }
      const absTarget = path.win32.join(canonicalRoot, rel);
      const isNewFile = fileEntry.oldPath === null;

      const canonicalTarget = this.permissionService.checkPathAccess({
        actorId,
        traceId,
        rawPath: absTarget,
        mode: 'write',
        allowedPaths: [canonicalRoot],
        deniedPaths: [],
        allowNonExistent: isNewFile,
      });

      const originalBuf = isNewFile ? Buffer.alloc(0) : fs.readFileSync(canonicalTarget);
      const originalText = originalBuf.toString('utf8');
      const baseSha = isNewFile ? null : sha256Buffer(originalBuf);
      const patchedText = applyHunksToContent(originalText, fileEntry.hunks);

      baseHashes[rel] = baseSha;
      plan.push({
        rel_path: rel,
        abs_path: canonicalTarget,
        is_new_file: isNewFile,
        hunk_count: fileEntry.hunks.length,
        base_sha256: baseSha,
        patched_text: patchedText,
      });
    }

    return { canonicalRoot, plan, baseHashes };
  }

  /**
   * Creates an L2 approval request to apply a code_patch artifact to a workspace directory.
   */
  requestPatchApply({ artifactId, workspaceDir = null, roomId = null, requestedBy = 'user' }) {
    const art = this.artifactStore.readArtifact(artifactId, { actorId: 'user' });
    const targetWorkspace = workspaceDir || this.config.workspace_root;
    const dry = this.dryRunPatch({
      diffText: art.text,
      workspaceDir: targetWorkspace,
      actorId: requestedBy,
      traceId: art.metadata.trace_id,
    });

    const patchAppId = newId('pap');
    const ts = nowIso();
    const targetList = dry.plan.map((p) => ({
      rel_path: p.rel_path,
      is_new_file: p.is_new_file,
      hunk_count: p.hunk_count,
      base_sha256: p.base_sha256,
    }));

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO patch_applications (
          patch_app_id, artifact_id, room_id, workspace_dir, target_files_json,
          status, base_hashes_json, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending_approval', ?, ?)
      `).run(
        patchAppId,
        artifactId,
        roomId,
        dry.canonicalRoot,
        JSON.stringify(targetList),
        JSON.stringify(dry.baseHashes),
        ts
      );

      this.permissionService.audit({
        traceId: art.metadata.trace_id,
        taskId: art.metadata.task_id,
        actorId: requestedBy,
        action: 'patch.request_apply',
        resource: `${artifactId} -> ${targetList.map((t) => t.rel_path).join(', ')}`,
        decision: 'require_approval',
        reason: `L2 workspace write requires explicit human approval (${targetList.length} file(s), dry-run verified)`,
      });

      this.eventBus.emit({
        traceId: art.metadata.trace_id,
        taskId: art.metadata.task_id,
        eventType: 'patch.approval_requested',
        actorType: 'permission_service',
        actorId: 'patch_service',
        payload: { patch_app_id: patchAppId, artifact_id: artifactId, target_files: targetList },
      });
    });

    return this.getPatchApp(patchAppId);
  }

  /**
   * Human approves or rejects a pending patch application.
   * On approval: re-checks base SHA-256 (anti-overwrite!), backs up originals, atomically writes patched files.
   */
  decidePatchApply(patchAppId, { decision, reason = '', decidedBy = 'user' }) {
    if (decidedBy !== 'user' && !decidedBy.startsWith('human:')) {
      throw new PermissionError('SELF_APPROVAL_FORBIDDEN', 'Only a human user may approve workspace patch writes');
    }
    const rec = this.getPatchApp(patchAppId);
    if (!rec) throw new Error(`Patch application not found: ${patchAppId}`);
    if (rec.status !== 'pending_approval') {
      throw new Error(`Patch application ${patchAppId} is already ${rec.status}`);
    }

    const art = this.artifactStore.readArtifact(rec.artifact_id, { actorId: 'user' });
    const ts = nowIso();

    if (decision === 'rejected') {
      this.db.inTransaction(() => {
        this.db.prepare(`
          UPDATE patch_applications SET status = 'rejected', decided_by = ?, decision_reason = ? WHERE patch_app_id = ?
        `).run(decidedBy, reason || 'Rejected by user', patchAppId);

        this.permissionService.audit({
          traceId: art.metadata.trace_id,
          taskId: art.metadata.task_id,
          actorId: decidedBy,
          action: 'patch.apply',
          resource: patchAppId,
          decision: 'deny',
          reason: reason || 'Rejected by user',
        });

        this.eventBus.emit({
          traceId: art.metadata.trace_id,
          taskId: art.metadata.task_id,
          eventType: 'patch.rejected',
          actorType: 'user',
          actorId: decidedBy,
          payload: { patch_app_id: patchAppId, reason },
        });
      });
      return this.getPatchApp(patchAppId);
    }

    if (decision !== 'approved') {
      throw new Error('decision must be "approved" or "rejected"');
    }

    // Re-run dry-run & verify base SHA-256 hasn't drifted since approval was requested!
    const dry = this.dryRunPatch({
      diffText: art.text,
      workspaceDir: rec.workspace_dir,
      actorId: decidedBy,
      traceId: art.metadata.trace_id,
    });
    for (const item of dry.plan) {
      const expected = rec.base_hashes[item.rel_path] ?? null;
      if (item.base_sha256 !== expected) {
        throw new Error(`BASE_HASH_CONFLICT: ${item.rel_path} changed on disk since patch request (expected ${expected}, got ${item.base_sha256})`);
      }
    }

    // Back up originals before mutating any workspace file
    const backupDir = path.win32.join(this.backupsRoot, patchAppId);
    fs.mkdirSync(backupDir, { recursive: true });
    const postHashes = {};

    for (const item of dry.plan) {
      if (!item.is_new_file) {
        const bakFile = path.win32.join(backupDir, item.rel_path);
        fs.mkdirSync(path.win32.dirname(bakFile), { recursive: true });
        fs.copyFileSync(item.abs_path, bakFile);
      }

      // Atomic write via .tmp -> rename
      fs.mkdirSync(path.win32.dirname(item.abs_path), { recursive: true });
      const outBuf = Buffer.from(item.patched_text, 'utf8');
      const tmpPath = `${item.abs_path}.${crypto.randomBytes(5).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, outBuf);
      fs.renameSync(tmpPath, item.abs_path);
      postHashes[item.rel_path] = sha256Buffer(outBuf);
    }

    fs.writeFileSync(
      path.win32.join(backupDir, 'manifest.json'),
      JSON.stringify({ patch_app_id: patchAppId, workspace_dir: rec.workspace_dir, base_hashes: rec.base_hashes, post_hashes: postHashes, applied_at: ts }, null, 2),
      'utf8'
    );

    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE patch_applications
        SET status = 'applied', backup_dir = ?, post_hashes_json = ?, decided_by = ?, decision_reason = ?, applied_at = ?
        WHERE patch_app_id = ?
      `).run(backupDir, JSON.stringify(postHashes), decidedBy, reason || 'Approved & applied', ts, patchAppId);

      this.permissionService.audit({
        traceId: art.metadata.trace_id,
        taskId: art.metadata.task_id,
        actorId: decidedBy,
        action: 'patch.apply',
        resource: `${patchAppId} (${Object.keys(postHashes).join(', ')})`,
        decision: 'allow',
        reason: `Applied ${dry.plan.length} file(s) with backup at ${backupDir}`,
      });

      this.eventBus.emit({
        traceId: art.metadata.trace_id,
        taskId: art.metadata.task_id,
        eventType: 'patch.applied',
        actorType: 'user',
        actorId: decidedBy,
        payload: { patch_app_id: patchAppId, files: Object.keys(postHashes), backup_dir: backupDir },
      });
    });

    if (rec.room_id && this.roomService) {
      try {
        this.roomService.appendRoomMessage({
          roomId: rec.room_id,
          roundId: newId('rnd'),
          traceId: art.metadata.trace_id,
          senderType: 'system',
          senderId: 'patch_service',
          kind: 'artifact',
          content: `已批准并应用补丁 \`${patchAppId}\`（文件：${Object.keys(postHashes).join(', ')}）。原始备份已保存，随时可在“审批”页签一键回滚。`,
        });
      } catch { /* ignore */ }
    }

    return this.getPatchApp(patchAppId);
  }

  /**
   * Atomically rolls back an applied patch from its verified backup directory.
   */
  rollbackPatch(patchAppId, { actorId = 'user', force = false } = {}) {
    const rec = this.getPatchApp(patchAppId);
    if (!rec) throw new Error(`Patch application not found: ${patchAppId}`);
    if (rec.status !== 'applied') {
      throw new Error(`Only applied patches can be rolled back (current=${rec.status})`);
    }
    if (!rec.backup_dir || !fs.existsSync(rec.backup_dir)) {
      throw new Error(`Backup directory missing for ${patchAppId}: ${rec.backup_dir}`);
    }

    for (const tf of rec.target_files) {
      const absTarget = path.win32.join(rec.workspace_dir, tf.rel_path);
      if (!force && fs.existsSync(absTarget)) {
        const curHash = sha256Buffer(fs.readFileSync(absTarget));
        if (curHash !== rec.post_hashes[tf.rel_path]) {
          throw new Error(`ROLLBACK_CONFLICT: ${tf.rel_path} was modified after patch application`);
        }
      }
      if (tf.is_new_file) {
        if (fs.existsSync(absTarget)) fs.unlinkSync(absTarget);
      } else {
        const bakFile = path.win32.join(rec.backup_dir, tf.rel_path);
        const tmpPath = `${absTarget}.${crypto.randomBytes(5).toString('hex')}.tmp`;
        fs.copyFileSync(bakFile, tmpPath);
        fs.renameSync(tmpPath, absTarget);
      }
    }

    const ts = nowIso();
    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE patch_applications SET status = 'rolled_back', rolled_back_at = ? WHERE patch_app_id = ?
      `).run(ts, patchAppId);

      this.permissionService.audit({
        traceId: null,
        taskId: null,
        actorId,
        action: 'patch.rollback',
        resource: patchAppId,
        decision: 'allow',
        reason: `Rolled back ${rec.target_files.length} file(s) from ${rec.backup_dir}`,
      });

      this.eventBus.emit({
        traceId: 'trc_patch_rollback',
        taskId: null,
        eventType: 'patch.rolled_back',
        actorType: 'user',
        actorId,
        payload: { patch_app_id: patchAppId, files: rec.target_files.map((f) => f.rel_path) },
      });
    });

    return this.getPatchApp(patchAppId);
  }
}
