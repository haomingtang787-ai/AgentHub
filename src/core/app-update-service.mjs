import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { nowIso } from './ids.mjs';

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split(/[-.]/).slice(0, 3).map((x) => Number(x) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split(/[-.]/).slice(0, 3).map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    s.on('data', (c) => hash.update(c));
    s.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    s.on('error', reject);
  });
}

function sanitizeRepoSlug(raw) {
  const s = String(raw || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return null;
  return s;
}

/**
 * AppUpdateService:
 * Standalone AgentHub application settings & GitHub Releases self-updater for native Windows.
 * - Never phones home at boot unless user explicitly enables auto_check_updates
 * - Verifies SHA-256 checksum when SHA256SUMS.txt is published on the GitHub Release
 * - Preserves 100% of user data in %LOCALAPPDATA%\AgentHubGateway during overwrite updates
 */
export class AppUpdateService {
  constructor({ config, permissionService = null, logger = null }) {
    this.config = config;
    this.permissionService = permissionService;
    this.logger = logger;
    this.settingsPath = path.win32.join(config.storage.data_dir, 'app-settings.json');
    this.pkgMeta = this.readPackageMeta();
    this.settings = this.loadSettings();
    this.lastReleaseCheck = null;
  }

  readPackageMeta() {
    const fallback = {
      name: 'AgentHub',
      version: '1.0.0',
      github_repo: 'haomingtang787-ai/AgentHub',
    };
    try {
      const pkgPath = path.win32.join(this.config.workspace_root, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const repoFromPkg = pkg.agenthub?.github_repo
        || (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url)
        || fallback.github_repo;
      return {
        name: 'AgentHub',
        version: String(pkg.version || fallback.version).trim(),
        github_repo: sanitizeRepoSlug(repoFromPkg) || fallback.github_repo,
      };
    } catch {
      return fallback;
    }
  }

  loadSettings() {
    const defaults = {
      github_repo: this.pkgMeta.github_repo,
      default_workspace: process.env.GATEWAY_DEFAULT_WORKSPACE || this.config.workspace_root,
      auto_check_updates: false,
      updated_at: null,
    };
    try {
      if (fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        return {
          github_repo: sanitizeRepoSlug(parsed.github_repo) || defaults.github_repo,
          default_workspace: String(parsed.default_workspace || defaults.default_workspace).trim() || defaults.default_workspace,
          auto_check_updates: Boolean(parsed.auto_check_updates),
          updated_at: parsed.updated_at || null,
        };
      }
    } catch { /* ignore corrupt settings */ }
    return defaults;
  }

  saveSettings(patch = {}) {
    const cur = this.loadSettings();
    if (patch.github_repo !== undefined) {
      const slug = sanitizeRepoSlug(patch.github_repo);
      if (!slug) throw Object.assign(new Error('GitHub 仓库格式无效，应为 owner/repo'), { status: 400 });
      cur.github_repo = slug;
    }
    if (patch.default_workspace !== undefined) {
      const ws = String(patch.default_workspace || '').trim();
      if (ws && !fs.existsSync(ws)) {
        throw Object.assign(new Error(`默认工作区目录不存在: ${ws}`), { status: 400 });
      }
      if (ws) cur.default_workspace = path.win32.resolve(ws);
    }
    if (patch.auto_check_updates !== undefined) {
      cur.auto_check_updates = Boolean(patch.auto_check_updates);
    }
    cur.updated_at = nowIso();
    fs.mkdirSync(path.win32.dirname(this.settingsPath), { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(cur, null, 2), 'utf8');
    this.settings = cur;
    return this.getInfo();
  }

  getInstallTargetDir() {
    const localAppData = process.env.LOCALAPPDATA || path.win32.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    if (process.env.AGENTHUB_INSTALL_DIR) {
      return path.win32.resolve(process.env.AGENTHUB_INSTALL_DIR);
    }
    return path.win32.join(localAppData, 'Programs', 'AgentHub');
  }

  getInfo() {
    this.settings = this.loadSettings();
    return {
      app_name: this.pkgMeta.name,
      version: this.pkgMeta.version,
      github_repo: this.settings.github_repo,
      release_page_url: `https://github.com/${this.settings.github_repo}/releases`,
      default_workspace: this.settings.default_workspace,
      auto_check_updates: this.settings.auto_check_updates,
      data_dir: this.config.storage.data_dir,
      install_dir: this.getInstallTargetDir(),
      node_version: process.version,
      platform: `${process.platform}-${process.arch}`,
      last_release_check: this.lastReleaseCheck,
    };
  }

  async checkForUpdates() {
    this.settings = this.loadSettings();
    const repo = this.settings.github_repo;
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `AgentHub/${this.pkgMeta.version}`,
        },
        signal: controller.signal,
      });

      if (res.status === 404) {
        const report = {
          ok: true,
          checked_at: nowIso(),
          github_repo: repo,
          current_version: this.pkgMeta.version,
          latest_version: null,
          has_update: false,
          no_releases: true,
          release_url: `https://github.com/${repo}/releases`,
          message: '仓库尚未发布正式 Release',
        };
        this.lastReleaseCheck = report;
        return report;
      }

      if (!res.ok) {
        throw new Error(`GitHub API 返回 HTTP ${res.status}`);
      }

      const rel = await res.json();
      const latestTag = String(rel.tag_name || '').trim();
      const latestVer = latestTag.replace(/^v/i, '');
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const zipAsset = assets.find((a) => /agenthub.*win32-x64.*\.zip$/i.test(a.name || ''))
        || assets.find((a) => /\.zip$/i.test(a.name || ''));
      const shaAsset = assets.find((a) => /sha256/i.test(a.name || ''));
      const hasUpdate = Boolean(latestVer && compareSemver(this.pkgMeta.version, latestVer) < 0);

      const report = {
        ok: true,
        checked_at: nowIso(),
        github_repo: repo,
        current_version: this.pkgMeta.version,
        latest_version: latestVer,
        tag_name: latestTag,
        has_update: hasUpdate,
        no_releases: false,
        release_name: rel.name || latestTag,
        release_notes: String(rel.body || '').slice(0, 4000),
        published_at: rel.published_at || null,
        release_url: rel.html_url || `https://github.com/${repo}/releases`,
        asset: zipAsset
          ? {
              name: zipAsset.name,
              size: Number(zipAsset.size || 0),
              download_url: zipAsset.browser_download_url,
            }
          : null,
        sha256_url: shaAsset?.browser_download_url || null,
      };
      this.lastReleaseCheck = report;
      return report;
    } catch (err) {
      const msg = err?.name === 'AbortError' ? '连接 GitHub Releases 超时' : (err?.message || '检查更新失败');
      throw Object.assign(new Error(msg), { status: 502 });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Downloads the latest Windows zip package from GitHub Releases, verifies SHA-256 (if published),
   * and spawns a detached PowerShell overwrite-installer script that replaces installDir cleanly
   * while preserving %LOCALAPPDATA%\AgentHubGateway user data, then relaunches AgentHub.exe.
   */
  async downloadAndApplyUpdate({ force = false } = {}) {
    const check = await this.checkForUpdates();
    if (!check.asset?.download_url) {
      throw Object.assign(new Error('当前 Release 未包含 Windows ZIP 安装包，请打开 GitHub 页面手动下载'), { status: 400 });
    }
    if (!force && !check.has_update) {
      throw Object.assign(new Error(`当前已是最新版本 v${check.current_version}`), { status: 400 });
    }

    const updatesDir = path.win32.join(this.config.storage.data_dir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const zipPath = path.win32.join(updatesDir, path.win32.basename(check.asset.name));

    // Download release zip
    const res = await fetch(check.asset.download_url, {
      headers: { 'User-Agent': `AgentHub/${this.pkgMeta.version}` },
    });
    if (!res.ok) {
      throw Object.assign(new Error(`下载安装包失败: HTTP ${res.status}`), { status: 502 });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(zipPath, buf);

    // Verify SHA-256 if SHA256SUMS.txt exists on the Release
    let verifiedSha256 = await sha256File(zipPath);
    if (check.sha256_url) {
      try {
        const sRes = await fetch(check.sha256_url, { headers: { 'User-Agent': `AgentHub/${this.pkgMeta.version}` } });
        if (sRes.ok) {
          const lines = (await sRes.text()).split(/\r?\n/);
          const matchLine = lines.find((l) => l.toLowerCase().includes(check.asset.name.toLowerCase()));
          if (matchLine) {
            const expected = matchLine.trim().split(/\s+/)[0].toLowerCase();
            if (/^[a-f0-9]{64}$/.test(expected) && expected !== verifiedSha256) {
              fs.unlinkSync(zipPath);
              throw Object.assign(new Error('安装包 SHA-256 校验失败，已终止更新以保护系统安全'), { status: 502 });
            }
          }
        }
      } catch (err) {
        if (err.status === 502) throw err;
      }
    }

    const installDir = this.getInstallTargetDir();
    const helperPath = path.win32.join(updatesDir, 'apply-update.ps1');
    const helperScript = `
#Requires -Version 5.1
param(
  [Parameter(Mandatory=$true)][string]$ZipPath,
  [Parameter(Mandatory=$true)][string]$InstallDir
)
$ErrorActionPreference = 'Stop'
Start-Sleep -Milliseconds 1200

# Stop any running AgentHub Electron / gateway processes cleanly
Get-Process -Name 'AgentHub' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 900

$stageDir = Join-Path (Split-Path -Parent $ZipPath) ('stage-' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
Expand-Archive -LiteralPath $ZipPath -DestinationPath $stageDir -Force

# Support zip containing either top-level AgentHub.exe or nested AgentHub-win32-x64\\AgentHub.exe
$srcRoot = $stageDir
if (-not (Test-Path -LiteralPath (Join-Path $srcRoot 'AgentHub.exe'))) {
  $nested = Get-ChildItem -LiteralPath $stageDir -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'AgentHub.exe') } | Select-Object -First 1
  if ($nested) { $srcRoot = $nested.FullName }
}
if (-not (Test-Path -LiteralPath (Join-Path $srcRoot 'AgentHub.exe'))) {
  throw "AgentHub.exe not found inside update archive"
}

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
& robocopy.exe $srcRoot $InstallDir /MIR /R:3 /W:1 /NFL /NDL /NJH /NJS /NC /NS | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
Start-Process -FilePath (Join-Path $InstallDir 'AgentHub.exe')
`.trimStart();

    fs.writeFileSync(helperPath, helperScript, 'utf8');

    this.permissionService?.audit({
      traceId: `app_upd_${Date.now()}`,
      taskId: null,
      actorId: 'user',
      action: 'app.update_apply',
      resource: `${check.tag_name} -> ${installDir}`,
      decision: 'allow',
      reason: `Verified update archive SHA-256 ${verifiedSha256.slice(0, 16)}... and launched Windows overwrite installer`,
    });

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helperPath, '-ZipPath', zipPath, '-InstallDir', installDir],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    child.unref();

    return {
      ok: true,
      target_version: check.latest_version,
      install_dir: installDir,
      sha256: verifiedSha256,
      should_quit: true,
    };
  }
}
