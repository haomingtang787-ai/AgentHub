import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nowIso } from './ids.mjs';

const execFileAsync = promisify(execFile);

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split(/[-.]/).slice(0, 3).map((x) => Number(x) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split(/[-.]/).slice(0, 3).map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

function extractSemver(raw) {
  const m = String(raw || '').match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return m ? m[1] : null;
}

async function fetchNpmLatestVersion(pkgName, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `https://registry.npmjs.org/${encodeURIComponent(pkgName).replace('%2F', '/')}/latest`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, version: null, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { ok: true, version: String(data.version || '').trim() || null };
  } catch (err) {
    return { ok: false, version: null, error: err?.name === 'AbortError' ? '查询超时' : (err?.message || '网络不可达') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * CliUpdaterService:
 * On-demand local Windows CLI version checker & safe updater for ALL 5 local agents:
 * Claude Code, Codex CLI, Agy, GitHub Copilot CLI, and DeepSeek Harness (DSH).
 * Strict local-first rule: NEVER queries external registries automatically at boot — only on user trigger!
 */
export class CliUpdaterService {
  constructor({ config = null, permissionService = null, logger = null } = {}) {
    this.config = config;
    this.permissionService = permissionService;
    this.logger = logger;
    this.lastCheck = null;
    this.statePath = config?.storage?.data_dir
      ? path.win32.join(config.storage.data_dir, 'cli-update-state.json')
      : null;
    this.verifiedState = this.loadVerifiedState();
  }

  loadVerifiedState() {
    if (!this.statePath || !fs.existsSync(this.statePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  saveVerifiedState() {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.win32.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(this.statePath, JSON.stringify(this.verifiedState, null, 2), 'utf8');
    } catch { /* non-fatal */ }
  }

  recordVerifiedLatest(agentId, version) {
    if (!agentId || !version) return;
    this.verifiedState[agentId] = {
      verified_version: String(version).trim(),
      verified_at: nowIso(),
    };
    this.saveVerifiedState();
  }

  isRecentlyVerified(agentId, currentVersion, maxAgeMs = 24 * 60 * 60 * 1000) {
    const rec = this.verifiedState?.[agentId];
    if (!rec || !rec.verified_version || !currentVersion) return false;
    if (String(rec.verified_version).trim() !== String(currentVersion).trim()) return false;
    const ts = Date.parse(rec.verified_at || '');
    return Number.isFinite(ts) && (Date.now() - ts) < maxAgeMs;
  }

  async probeBinaryVersion(cmd) {
    if (!cmd) return null;
    try {
      const { stdout, stderr } = await execFileAsync(cmd, ['--version'], {
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
        shell: /\.(cmd|bat)$/i.test(cmd),
      });
      return extractSemver(`${stdout || ''}\n${stderr || ''}`);
    } catch {
      return null;
    }
  }

  async stopAgyServerBeforeUpdate(cmd) {
    if (!cmd) return;
    try {
      await execFileAsync(cmd, ['server', 'stop'], {
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
        shell: /\.(cmd|bat)$/i.test(cmd),
      });
    } catch {
      // Non-fatal: server might already be inactive
    }
  }

  async checkUpdates(discoverySnapshot) {
    const agents = discoverySnapshot?.agents || {};
    const [claudeLatest, codexLatest, copilotLatest] = await Promise.all([
      fetchNpmLatestVersion('@anthropic-ai/claude-code'),
      fetchNpmLatestVersion('@openai/codex'),
      agents.copilot?.installed ? fetchNpmLatestVersion('@github/copilot') : Promise.resolve(null),
    ]);

    const buildStatus = (id, npmRes, updateStrategy, { canAuto = true, note = null } = {}) => {
      const a = agents[id];
      const cur = a?.detected_version || null;
      const latest = npmRes?.version || null;
      const hasUpdate = Boolean(cur && latest && compareSemver(cur, latest) < 0);
      return {
        agent_id: id,
        installed: Boolean(a?.installed),
        current_version: cur,
        latest_version: latest,
        has_update: hasUpdate,
        resolved_from: a?.resolved_from || 'not-found',
        can_auto_update: Boolean(a?.installed && canAuto),
        strategy: updateStrategy,
        note,
        check_error: npmRes && !npmRes.ok ? npmRes.error : null,
      };
    };

    const claudeFrom = agents.claude?.resolved_from || '';
    const claudeStrategy = /npm|pkg-mgr|path-shim/i.test(claudeFrom) ? 'npm-global' : 'native-self-update';
    const codexFrom = agents.codex?.resolved_from || '';
    const codexStrategy = codexFrom === 'codex-desktop-msix' ? 'msix-store' : 'npm-global';

    const copFrom = agents.copilot?.resolved_from || '';
    const copIsVscodeShim = /vscode|copilot-shim/i.test(copFrom) || /Microsoft VS Code/i.test(agents.copilot?.resolved_command || '');
    const copStrategy = copIsVscodeShim ? 'vscode-bundled' : 'npm-global';

    const agyCur = agents.agy?.detected_version || null;
    const agyVerified = this.isRecentlyVerified('agy', agyCur);

    const report = {
      checked_at: nowIso(),
      agents: {
        claude: buildStatus('claude', claudeLatest, claudeStrategy),
        codex: buildStatus('codex', codexLatest, codexStrategy, { canAuto: codexFrom !== 'codex-desktop-msix' }),
        agy: {
          agent_id: 'agy',
          installed: Boolean(agents.agy?.installed),
          current_version: agyCur,
          latest_version: agyVerified ? agyCur : null,
          has_update: false,
          verified_latest: agyVerified,
          verified_at: agyVerified ? this.verifiedState.agy?.verified_at : null,
          resolved_from: agents.agy?.resolved_from || 'not-found',
          can_auto_update: Boolean(agents.agy?.installed),
          strategy: 'native-self-update',
          note: agyVerified
            ? '已通过 agy update 校验为最新版本'
            : '独立发行版，点击右侧可检查并更新（无需依赖 npm）',
        },
        copilot: buildStatus('copilot', copilotLatest, copStrategy, {
          canAuto: !copIsVscodeShim,
          note: copIsVscodeShim ? '随 VS Code Copilot 扩展自动更新（或安装 npm @github/copilot）' : null,
        }),
        dsh: {
          agent_id: 'dsh',
          installed: Boolean(agents.dsh?.installed),
          current_version: agents.dsh?.detected_version || null,
          latest_version: null,
          has_update: false,
          resolved_from: agents.dsh?.resolved_from || 'not-found',
          can_auto_update: false,
          strategy: 'desktop-bundled',
          note: '随 DeepSeek Harness 桌面客户端内置更新',
        },
      },
    };
    this.lastCheck = report;
    return report;
  }

  async updateAgent(agentId, discoverySnapshot) {
    const a = discoverySnapshot?.agents?.[agentId];
    if (!a || !a.installed) {
      throw Object.assign(new Error(`本机未检测到 @${agentId}，请先安装后再更新`), { status: 400 });
    }

    let cmd = '';
    let args = [];
    let label = '';
    let timeoutMs = 120000;

    if (agentId === 'claude') {
      if (/npm|pkg-mgr|path-shim/i.test(a.resolved_from || '') || /\.js$/i.test(a.resolved_args?.[0] || '')) {
        cmd = 'npm.cmd';
        args = ['install', '-g', '@anthropic-ai/claude-code@latest'];
        label = 'npm install -g @anthropic-ai/claude-code@latest';
      } else {
        cmd = a.resolved_command;
        args = ['update'];
        label = 'claude update';
      }
    } else if (agentId === 'codex') {
      if (a.resolved_from === 'codex-desktop-msix') {
        throw Object.assign(new Error('Codex 来自 WindowsApps (Codex Desktop MSIX)，请直接通过 Codex 桌面端或 Microsoft Store 更新'), { status: 400 });
      }
      cmd = 'npm.cmd';
      args = ['install', '-g', '@openai/codex@latest'];
      label = 'npm install -g @openai/codex@latest';
    } else if (agentId === 'agy') {
      cmd = a.resolved_command;
      args = [...(Array.isArray(a.resolved_args) ? a.resolved_args : []), 'update'];
      label = 'agy update';
      // agy.exe binary is ~330MB; give generous timeout so downloads never time out mid-flight
      timeoutMs = 300000;
    } else if (agentId === 'copilot') {
      const copIsVscodeShim = /vscode|copilot-shim/i.test(a.resolved_from || '') || /(?:Microsoft VS Code|copilot-shim)/i.test(a.resolved_command || '');
      if (copIsVscodeShim) {
        throw Object.assign(new Error('当前 Copilot CLI 来自 VS Code 内置 shim，请直接通过 VS Code 扩展自动更新'), { status: 400 });
      }
      cmd = 'npm.cmd';
      args = ['install', '-g', '@github/copilot@latest'];
      label = 'npm install -g @github/copilot@latest';
    } else if (agentId === 'dsh') {
      throw Object.assign(new Error('DeepSeek Harness (`dsh`) 由桌面客户端内置维护，请在 DeepSeek Harness 客户端内检查更新'), { status: 400 });
    } else {
      throw Object.assign(new Error(`不支持更新目标: ${agentId}`), { status: 400 });
    }

    this.permissionService?.audit({
      traceId: `cli_upd_${Date.now()}`,
      taskId: null,
      actorId: 'user',
      action: 'cli.update',
      resource: `${agentId}:${label}`,
      decision: 'allow',
      reason: 'User explicitly triggered local Windows CLI update in Ecology Center',
    });

    const t0 = Date.now();
    const runExec = async () => {
      if (agentId === 'agy') {
        // Release Windows .exe file lock held by lingering `agy server` before self-replacement
        await this.stopAgyServerBeforeUpdate(cmd);
      }
      const isCmd = /\.(cmd|bat)$/i.test(cmd);
      const execCmd = isCmd ? (process.env.ComSpec || 'cmd.exe') : cmd;
      const execArgs = isCmd ? ['/d', '/s', '/c', `"${cmd}" ${args.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ')}`] : args;
      return execFileAsync(execCmd, execArgs, {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: isCmd,
      });
    };

    let stdout = '';
    let stderr = '';
    try {
      const out = await runExec();
      stdout = out.stdout || '';
      stderr = out.stderr || '';
    } catch (err) {
      const firstDetail = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`;
      const isRetryableWinLock = agentId === 'agy' && /(access is denied|being used by another process|ebusy|rename|lock|econnreset|timeout)/i.test(firstDetail);
      if (isRetryableWinLock) {
        this.logger?.warn('cli_updater.agy_retry_after_lock', { detail: firstDetail.slice(0, 300) });
        await new Promise((r) => setTimeout(r, 1500));
        try {
          const retryOut = await runExec();
          stdout = retryOut.stdout || '';
          stderr = retryOut.stderr || '';
        } catch (err2) {
          const detail2 = `${err2.stdout || ''}\n${err2.stderr || ''}\n${err2.message || ''}`.trim().slice(-1200);
          throw Object.assign(new Error(`更新 @${agentId} 失败（已自动重试一次）: ${detail2}`), { status: 500 });
        }
      } else {
        const detail = firstDetail.trim().slice(-1200);
        throw Object.assign(new Error(`更新 @${agentId} 失败: ${detail}`), { status: 500 });
      }
    }

    const output = `${stdout}\n${stderr}`.trim().slice(-1500);
    const alreadyLatest = /already\s+(on|at)\s+the\s+latest|up[\s-]to[\s-]date|已是最新/i.test(output);
    let postVersion = a.detected_version || null;
    if (agentId === 'agy') {
      const probed = await this.probeBinaryVersion(a.resolved_command);
      if (probed) postVersion = probed;
      // Only mark as verified latest when CLI actually confirmed up-to-date OR version visibly upgraded
      if (postVersion && (alreadyLatest || postVersion !== a.detected_version)) {
        this.recordVerifiedLatest('agy', postVersion);
      }
    }

    return {
      ok: true,
      agent_id: agentId,
      command: label,
      duration_ms: Date.now() - t0,
      already_latest: alreadyLatest,
      detected_version: postVersion,
      output: output || '更新命令执行完成',
    };
  }
}
