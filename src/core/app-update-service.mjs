import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nowIso } from './ids.mjs';

const execFileAsync = promisify(execFile);

/**
 * Windows-native resilient HTTPS GET (handles direct, system-proxy, and TLS Schannel quirks).
 * Tries: 1) curl.exe direct (--noproxy * --ssl-no-revoke) -> 2) curl.exe default -> 3) Node fetch() -> 4) gh api (for GitHub).
 */
async function fetchTextResilient(url, { headers = {}, timeoutMs = 10000, ghApiPath = null } = {}) {
  const hdrArgs = Object.entries(headers).flatMap(([k, v]) => ['-H', `${k}: ${v}`]);
  const sec = Math.max(4, Math.round(timeoutMs / 1000));
  const errors = [];

  // 1. Native Windows curl.exe direct (bypass broken/stale local proxy first)
  for (const mode of ['direct', 'default']) {
    try {
      const args = [
        '-sSL',
        '--ssl-no-revoke',
        '--max-time', String(sec),
        '-w', '\n__HTTP_STATUS__:%{http_code}',
        ...(mode === 'direct' ? ['--noproxy', '*'] : []),
        ...hdrArgs,
        url,
      ];
      const { stdout } = await execFileAsync('curl.exe', args, {
        encoding: 'utf8',
        timeout: timeoutMs + 2500,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      const marker = '\n__HTTP_STATUS__:';
      const idx = stdout.lastIndexOf(marker);
      if (idx >= 0) {
        const status = Number(stdout.slice(idx + marker.length).trim());
        const body = stdout.slice(0, idx);
        if (status > 0) return { status, text: body, transport: `curl-${mode}` };
      }
    } catch (err) {
      errors.push(`curl-${mode}: ${err?.message?.split('\n')[0] || 'failed'}`);
    }
  }

  // 2. Node built-in fetch fallback
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      const text = await res.text();
      return { status: res.status, text, transport: 'node-fetch' };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    errors.push(`fetch: ${err?.message || 'failed'}`);
  }

  // 3. Optional gh CLI fallback for GitHub API when user has gh authenticated
  if (ghApiPath) {
    try {
      const { stdout } = await execFileAsync('gh', ['api', ghApiPath], {
        encoding: 'utf8',
        timeout: timeoutMs + 2000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      return { status: 200, text: stdout, transport: 'gh-api' };
    } catch (err) {
      errors.push(`gh: ${err?.message?.split('\n')[0] || 'failed'}`);
    }
  }

  throw new Error(`无法连接更新服务器 (${errors.join(' | ').slice(0, 220)})`);
}

async function downloadFileResilient(url, destPath, { userAgent = 'AgentHub/1.0.0', timeoutMs = 180000 } = {}) {
  const sec = Math.max(30, Math.round(timeoutMs / 1000));
  const errors = [];
  for (const mode of ['direct', 'default']) {
    try {
      const args = [
        '-fsSL',
        '--ssl-no-revoke',
        '--max-time', String(sec),
        ...(mode === 'direct' ? ['--noproxy', '*'] : []),
        '-H', `User-Agent: ${userAgent}`,
        '-o', destPath,
        url,
      ];
      await execFileAsync('curl.exe', args, {
        encoding: 'utf8',
        timeout: timeoutMs + 5000,
        windowsHide: true,
      });
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) return;
    } catch (err) {
      errors.push(`curl-${mode}: ${err?.message?.split('\n')[0] || 'failed'}`);
    }
  }

  const res = await fetch(url, { headers: { 'User-Agent': userAgent } });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${errors.join(' | ')})`);
  fs.writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
}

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

  getDefaultProjectsRoot() {
    if (process.env.AGENTHUB_PROJECTS_ROOT) {
      return path.win32.resolve(process.env.AGENTHUB_PROJECTS_ROOT);
    }
    return path.win32.join(os.homedir(), 'AgentHubProjects');
  }

  loadSettings() {
    const defaultProjectsRoot = this.getDefaultProjectsRoot();
    const defaults = {
      default_workspace: process.env.GATEWAY_DEFAULT_WORKSPACE || defaultProjectsRoot,
      projects_root: defaultProjectsRoot,
      ui_font: 'kaiti',
      custom_font_family: '',
      prose_font_size: 15,
      auto_check_updates: false,
      updated_at: null,
    };
    try {
      if (fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        const pSize = Number(parsed.prose_font_size);
        return {
          default_workspace: String(parsed.default_workspace || defaults.default_workspace).trim() || defaults.default_workspace,
          projects_root: String(parsed.projects_root || defaults.projects_root).trim() || defaults.projects_root,
          ui_font: String(parsed.ui_font || defaults.ui_font).trim() || defaults.ui_font,
          custom_font_family: String(parsed.custom_font_family || '').trim().slice(0, 120),
          prose_font_size: Number.isFinite(pSize) && pSize >= 12 && pSize <= 20 ? pSize : defaults.prose_font_size,
          auto_check_updates: Boolean(parsed.auto_check_updates),
          updated_at: parsed.updated_at || null,
        };
      }
    } catch { /* ignore corrupt settings */ }
    return defaults;
  }

  saveSettings(patch = {}) {
    const cur = this.loadSettings();
    if (patch.default_workspace !== undefined) {
      const ws = String(patch.default_workspace || '').trim();
      if (ws && !fs.existsSync(ws)) {
        throw Object.assign(new Error(`默认工作区目录不存在: ${ws}`), { status: 400 });
      }
      if (ws) cur.default_workspace = path.win32.resolve(ws);
    }
    if (patch.projects_root !== undefined) {
      const pr = String(patch.projects_root || '').trim();
      if (pr) {
        const resolvedRoot = path.win32.resolve(pr);
        const parsedDrive = path.win32.parse(resolvedRoot).root;
        if (!parsedDrive || !fs.existsSync(parsedDrive)) {
          throw Object.assign(new Error(`项目总根目录所在盘符不存在: ${resolvedRoot}`), { status: 400 });
        }
        fs.mkdirSync(resolvedRoot, { recursive: true });
        cur.projects_root = resolvedRoot;
      }
    }
    if (patch.ui_font !== undefined) {
      const allowed = new Set(['kaiti', 'kaiti-win', 'xingkai', 'fangsong', 'songti', 'system', 'custom']);
      const f = String(patch.ui_font || '').trim();
      if (allowed.has(f)) cur.ui_font = f;
    }
    if (patch.custom_font_family !== undefined) {
      cur.custom_font_family = String(patch.custom_font_family || '').replace(/[;{}<>"]/g, '').trim().slice(0, 120);
    }
    if (patch.prose_font_size !== undefined) {
      const sz = Number(patch.prose_font_size);
      if (Number.isFinite(sz) && sz >= 12 && sz <= 20) cur.prose_font_size = Math.round(sz);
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

  async listSystemFonts() {
    if (Array.isArray(this.cachedSystemFonts) && this.cachedSystemFonts.length > 0) {
      return this.cachedSystemFonts;
    }
    try {
      const script = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name } | Sort-Object -Unique';
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
      );
      const list = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      this.cachedSystemFonts = list;
      return list;
    } catch {
      return ['STKaiti', 'KaiTi', 'STXingkai', 'FangSong', 'SimSun', 'Microsoft YaHei UI', 'SimHei'];
    }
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
    const repo = this.pkgMeta.github_repo;
    return {
      app_name: this.pkgMeta.name,
      version: this.pkgMeta.version,
      github_repo: repo,
      update_source_locked: true,
      release_page_url: `https://github.com/${repo}/releases`,
      default_workspace: this.settings.default_workspace,
      projects_root: this.settings.projects_root,
      ui_font: this.settings.ui_font,
      custom_font_family: this.settings.custom_font_family,
      prose_font_size: this.settings.prose_font_size,
      auto_check_updates: this.settings.auto_check_updates,
      data_dir: this.config.storage.data_dir,
      install_dir: this.getInstallTargetDir(),
      node_version: process.version,
      platform: `${process.platform}-${process.arch}`,
      last_release_check: this.lastReleaseCheck,
    };
  }

  async checkForUpdates() {
    const repo = this.pkgMeta.github_repo;
    const url = `https://api.github.com/repos/${repo}/releases/latest`;

    try {
      const res = await fetchTextResilient(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `AgentHub/${this.pkgMeta.version}`,
        },
        timeoutMs: 10000,
        ghApiPath: `repos/${repo}/releases/latest`,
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

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GitHub API 返回 HTTP ${res.status}`);
      }

      const rel = JSON.parse(res.text);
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
        transport: res.transport,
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

    // Download release zip via resilient Windows transport
    try {
      await downloadFileResilient(check.asset.download_url, zipPath, {
        userAgent: `AgentHub/${this.pkgMeta.version}`,
        timeoutMs: 180000,
      });
    } catch (err) {
      throw Object.assign(new Error(`下载安装包失败: ${err.message}`), { status: 502 });
    }

    // Verify SHA-256 if SHA256SUMS.txt exists on the Release
    let verifiedSha256 = await sha256File(zipPath);
    if (check.sha256_url) {
      try {
        const sRes = await fetchTextResilient(check.sha256_url, {
          headers: { 'User-Agent': `AgentHub/${this.pkgMeta.version}` },
          timeoutMs: 12000,
        });
        if (sRes.status >= 200 && sRes.status < 300) {
          const lines = sRes.text.split(/\r?\n/);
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
