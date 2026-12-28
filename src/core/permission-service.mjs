import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './ids.mjs';
import { redactSecretsInText } from './logger.mjs';

export const DANGER_RANK = {
  L0_READ_ONLY: 0,
  L1_WORKSPACE_WRITE: 1,
  L2_EXEC_LOCAL: 2,
  L3_SYSTEM_OR_NETWORK: 3,
};

const RESERVED_WIN_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

export class PermissionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PermissionError';
    this.code = code;
    this.details = details;
  }
}

export class PermissionService {
  constructor({ db, config, logger }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.deniedGlobalPaths = (config.security?.denied_global_paths || []).map((p) =>
      this.normalizePrefix(p)
    );
  }

  normalizePrefix(rawPath) {
    const resolved = path.win32.resolve(rawPath);
    return resolved.replace(/[\\]+$/, '').toLowerCase();
  }

  /**
   * Validates and canonicalizes a Windows file path, rejecting UNC, ADS,
   * reserved device names, traversal escapes, and symlinks/junctions when denied.
   */
  validateWindowsPath(rawPath, { allowNonExistent = false, symlinkPolicy = 'deny' } = {}) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new PermissionError('INVALID_PATH', 'Path must be a non-empty string');
    }
    if (rawPath.includes('\0')) {
      throw new PermissionError('INVALID_PATH', 'Null byte in path is forbidden');
    }
    if (/^(\\\\|\/\/)/.test(rawPath)) {
      throw new PermissionError('UNC_PATH_DENIED', `UNC/network path is denied: ${rawPath}`);
    }
    if (!/^[A-Za-z]:\\/.test(rawPath)) {
      throw new PermissionError('RELATIVE_PATH_DENIED', `Absolute Windows drive path required: ${rawPath}`);
    }
    // Reject NTFS Alternate Data Streams (any colon after drive letter colon)
    if (rawPath.slice(2).includes(':')) {
      throw new PermissionError('ADS_PATH_DENIED', `NTFS Alternate Data Stream syntax is denied: ${rawPath}`);
    }

    const resolved = path.win32.resolve(rawPath);
    const segments = resolved.slice(3).split('\\').filter(Boolean);
    for (const seg of segments) {
      if (RESERVED_WIN_NAMES.test(seg)) {
        throw new PermissionError('RESERVED_DEVICE_NAME', `Windows reserved device name denied: ${seg}`);
      }
    }

    // Resolve symlinks/junctions via realpathSync.native
    let canonical = resolved;
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync.native(resolved);
      if (symlinkPolicy === 'deny' && real.toLowerCase() !== resolved.toLowerCase()) {
        throw new PermissionError('SYMLINK_DENIED', `Symlink/junction denied: ${resolved} -> ${real}`);
      }
      canonical = real;
    } else {
      if (!allowNonExistent) {
        throw new PermissionError('PATH_NOT_FOUND', `Path does not exist: ${resolved}`);
      }
      // Walk up to nearest existing parent and ensure no symlink escape
      let cur = path.win32.dirname(resolved);
      const tailParts = [path.win32.basename(resolved)];
      while (!fs.existsSync(cur)) {
        const parent = path.win32.dirname(cur);
        if (parent === cur) break;
        tailParts.unshift(path.win32.basename(cur));
        cur = parent;
      }
      if (fs.existsSync(cur)) {
        const realParent = fs.realpathSync.native(cur);
        if (symlinkPolicy === 'deny' && realParent.toLowerCase() !== cur.toLowerCase()) {
          throw new PermissionError('SYMLINK_DENIED', `Symlink/junction ancestor denied: ${cur} -> ${realParent}`);
        }
        canonical = path.win32.join(realParent, ...tailParts);
      }
    }

    return canonical;
  }

  isUnderPrefix(canonicalLower, prefixLower) {
    return canonicalLower === prefixLower || canonicalLower.startsWith(`${prefixLower}\\`);
  }

  checkPathAccess({
    actorId,
    traceId = null,
    taskId = null,
    rawPath,
    mode = 'read',
    allowedPaths = [],
    deniedPaths = [],
    symlinkPolicy = 'deny',
    allowNonExistent = false,
  }) {
    let canonical;
    try {
      canonical = this.validateWindowsPath(rawPath, { allowNonExistent, symlinkPolicy });
    } catch (err) {
      this.audit({
        traceId,
        taskId,
        actorId,
        action: `path.${mode}`,
        resource: String(rawPath),
        decision: 'deny',
        reason: err.code || err.message,
      });
      throw err;
    }

    const lower = canonical.replace(/[\\]+$/, '').toLowerCase();
    const allDenied = [
      ...this.deniedGlobalPaths,
      ...deniedPaths.map((p) => this.normalizePrefix(p)),
    ];

    for (const d of allDenied) {
      if (this.isUnderPrefix(lower, d)) {
        this.audit({
          traceId,
          taskId,
          actorId,
          action: `path.${mode}`,
          resource: canonical,
          decision: 'deny',
          reason: `Matched denied path policy: ${d}`,
        });
        throw new PermissionError('PATH_DENIED', `Access denied to restricted path: ${canonical}`);
      }
    }

    const normalizedAllowed = allowedPaths.map((p) => this.normalizePrefix(p));
    const matched = normalizedAllowed.some((a) => this.isUnderPrefix(lower, a));
    if (!matched) {
      this.audit({
        traceId,
        taskId,
        actorId,
        action: `path.${mode}`,
        resource: canonical,
        decision: 'deny',
        reason: 'Path is outside allowed_paths policy',
      });
      throw new PermissionError('PATH_OUT_OF_SCOPE', `Path outside allowed ${mode} policy: ${canonical}`);
    }

    this.audit({
      traceId,
      taskId,
      actorId,
      action: `path.${mode}`,
      resource: canonical,
      decision: 'allow',
      reason: 'Canonical path verified within policy',
    });
    return canonical;
  }

  /**
   * Evaluates task-level permissions against Agent Card ceiling, skill policy,
   * parent permission subset rule, and approval threshold.
   */
  evaluateTaskPolicy({
    traceId,
    taskId,
    agentCard,
    skill,
    requestedPermissions,
    parentPermissions = null,
    taskStagingDir = null,
  }) {
    const reqDanger = requestedPermissions.danger_level || skill.danger_level;
    const reqRank = DANGER_RANK[reqDanger];
    const agentRank = DANGER_RANK[agentCard.danger_level];
    const skillRank = DANGER_RANK[skill.danger_level];

    if (reqRank === undefined || reqRank > agentRank || reqRank > skillRank) {
      const reason = `Requested danger_level=${reqDanger} exceeds agent(${agentCard.danger_level})/skill(${skill.danger_level}) ceiling`;
      this.audit({
        traceId,
        taskId,
        actorId: agentCard.agent_id,
        action: 'task.authorize',
        resource: `${agentCard.agent_id}:${skill.skill_id}`,
        decision: 'deny',
        reason,
      });
      throw new PermissionError('DANGER_CEILING_EXCEEDED', reason);
    }

    if (requestedPermissions.allow_network === true && this.config.security?.allow_external_network_by_default !== true) {
      const reason = 'External network access denied by default local-first policy';
      this.audit({
        traceId,
        taskId,
        actorId: agentCard.agent_id,
        action: 'task.authorize',
        resource: 'network',
        decision: 'deny',
        reason,
      });
      throw new PermissionError('NETWORK_DENIED', reason);
    }

    // Enforce child permissions <= parent permissions (prevent privilege escalation)
    if (parentPermissions) {
      const parentRank = DANGER_RANK[parentPermissions.danger_level ?? 'L0_READ_ONLY'];
      if (reqRank > parentRank) {
        const reason = `Privilege escalation blocked: child danger_level=${reqDanger} > parent=${parentPermissions.danger_level}`;
        this.audit({
          traceId,
          taskId,
          actorId: agentCard.agent_id,
          action: 'task.subset_check',
          resource: `${agentCard.agent_id}:${skill.skill_id}`,
          decision: 'deny',
          reason,
        });
        throw new PermissionError('PRIVILEGE_ESCALATION', reason);
      }
    }

    // Validate requested read & write paths against Agent Card path_policy
    const extraRead = taskStagingDir ? [taskStagingDir] : [];
    const extraWrite = taskStagingDir ? [taskStagingDir] : [];

    for (const rp of requestedPermissions.read_paths || []) {
      this.checkPathAccess({
        actorId: agentCard.agent_id,
        traceId,
        taskId,
        rawPath: rp,
        mode: 'read',
        allowedPaths: [...(agentCard.path_policy?.allowed_read_paths || []), ...extraRead],
        deniedPaths: agentCard.path_policy?.denied_paths || [],
        symlinkPolicy: agentCard.path_policy?.symlink_policy || 'deny',
        allowNonExistent: false,
      });
    }

    for (const wp of requestedPermissions.write_paths || []) {
      this.checkPathAccess({
        actorId: agentCard.agent_id,
        traceId,
        taskId,
        rawPath: wp,
        mode: 'write',
        allowedPaths: [...(agentCard.path_policy?.allowed_write_paths || []), ...extraWrite],
        deniedPaths: agentCard.path_policy?.denied_paths || [],
        symlinkPolicy: agentCard.path_policy?.symlink_policy || 'deny',
        allowNonExistent: true,
      });
    }

    // Validate MCP tools requested are allowed by skill
    const skillTools = new Set(skill.allowed_mcp_tools || []);
    for (const toolName of requestedPermissions.allowed_mcp_tools || []) {
      if (!skillTools.has(toolName)) {
        const reason = `MCP tool "${toolName}" is not allowlisted for skill ${skill.skill_id}`;
        this.audit({
          traceId,
          taskId,
          actorId: agentCard.agent_id,
          action: 'mcp.tool_policy',
          resource: toolName,
          decision: 'deny',
          reason,
        });
        throw new PermissionError('MCP_TOOL_DENIED', reason);
      }
    }

    // Determine whether human approval gate is triggered
    const globalThresh = this.config.security?.default_require_approval_from_level || 'L2_EXEC_LOCAL';
    const agentThresh = agentCard.approval_policy?.require_approval_from_level || globalThresh;
    const effectiveThreshRank = Math.min(DANGER_RANK[globalThresh], DANGER_RANK[agentThresh]);
    const autoApproved = new Set(agentCard.approval_policy?.auto_approve_skills || []);

    const requiresApproval = reqRank >= effectiveThreshRank && !autoApproved.has(skill.skill_id);

    this.audit({
      traceId,
      taskId,
      actorId: agentCard.agent_id,
      action: 'task.authorize',
      resource: `${agentCard.agent_id}:${skill.skill_id}`,
      decision: requiresApproval ? 'require_approval' : 'allow',
      reason: requiresApproval
        ? `Danger level ${reqDanger} requires human approval (threshold rank=${effectiveThreshRank})`
        : `Authorized at danger level ${reqDanger}`,
    });

    return {
      allowed: true,
      requiresApproval,
      effectiveDangerLevel: reqDanger,
    };
  }

  redactText({ text, traceId = null, taskId = null, actorId = 'context_service' }) {
    if (this.config.security?.redact_secret_patterns === false) {
      return { text, count: 0 };
    }
    const res = redactSecretsInText(text);
    if (res.count > 0) {
      this.audit({
        traceId,
        taskId,
        actorId,
        action: 'secret.redact',
        resource: 'context_or_message',
        decision: 'redacted',
        reason: `Redacted ${res.count} secret match(es): ${res.matchedTypes.join(', ')}`,
      });
    }
    return res;
  }

  audit({ traceId = null, taskId = null, actorId, action, resource, decision, reason, detail = {} }) {
    this.db.prepare(`
      INSERT INTO audit_logs (trace_id, task_id, actor_id, action, resource, decision, reason, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      traceId,
      taskId,
      actorId,
      action,
      resource,
      decision,
      reason,
      JSON.stringify(detail),
      nowIso()
    );
  }

  listAuditLogs({ limit = 100, taskId = null } = {}) {
    if (taskId) {
      return this.db.prepare(`
        SELECT * FROM audit_logs WHERE task_id = ? ORDER BY audit_id DESC LIMIT ?
      `).all(taskId, limit);
    }
    return this.db.prepare(`
      SELECT * FROM audit_logs ORDER BY audit_id DESC LIMIT ?
    `).all(limit);
  }
}
