import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nowIso } from './ids.mjs';
import { discoverNativeExtensionsAsync } from './native-extensions.mjs';
import { ProviderPricingService } from './provider-pricing.mjs';

const execFileAsync = promisify(execFile);

function isRealPath(p) {
  return typeof p === 'string' && p.length > 0 && p.toLowerCase() !== 'auto' && fs.existsSync(p);
}

function extractSemver(text, fallback = '1.0.0') {
  const m = String(text || '').match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return m ? m[1] : fallback;
}

async function whereWindows(cmdName) {
  try {
    const { stdout } = await execFileAsync('where.exe', [cmdName], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && fs.existsSync(l));
  } catch {
    return [];
  }
}

export async function resolveWindowsNodeBinary() {
  if (process.execPath && /node\.exe$/i.test(process.execPath) && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  const fromPath = await whereWindows('node.exe');
  if (fromPath.length > 0) return fromPath[0];
  const home = process.env.USERPROFILE || os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  const candidates = [
    path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.win32.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
    process.env.NVM_SYMLINK ? path.win32.join(process.env.NVM_SYMLINK, 'node.exe') : '',
    process.env.FNM_MULTISHELL_PATH ? path.win32.join(process.env.FNM_MULTISHELL_PATH, 'node.exe') : '',
    process.env.VOLTA_HOME ? path.win32.join(process.env.VOLTA_HOME, 'bin', 'node.exe') : '',
    path.win32.join(localAppData, 'Volta', 'bin', 'node.exe'),
    path.win32.join(home, 'scoop', 'shims', 'node.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\node.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.execPath;
}

async function detectNpmGlobalPrefix() {
  try {
    const { stdout } = await execFileAsync('npm.cmd', ['prefix', '-g'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const dir = String(stdout || '').trim().split(/\r?\n/)[0]?.trim();
    return dir && fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

function getExtraWindowsBinDirs(home, appData, localAppData, npmPrefix) {
  const dirs = [
    npmPrefix,
    path.win32.join(appData, 'npm'),
    process.env.PNPM_HOME,
    path.win32.join(localAppData, 'pnpm'),
    process.env.VOLTA_HOME ? path.win32.join(process.env.VOLTA_HOME, 'bin') : '',
    path.win32.join(localAppData, 'Volta', 'bin'),
    path.win32.join(home, '.bun', 'bin'),
    path.win32.join(localAppData, 'Yarn', 'bin'),
    path.win32.join(home, 'scoop', 'shims'),
    path.win32.join(home, '.local', 'bin'),
  ].filter((d) => d && fs.existsSync(d));
  return [...new Set(dirs)];
}

function findNewestSubdirFile(baseDir, relFile) {
  if (!baseDir || !fs.existsSync(baseDir)) return null;
  try {
    const dirs = fs.readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const d of dirs) {
      const full = path.win32.join(baseDir, d, relFile);
      if (fs.existsSync(full)) return full;
    }
  } catch {
    // Ignore permission errors (e.g. WindowsApps)
  }
  return null;
}

function findCodexFromTomlHint(home) {
  const tomlPath = path.win32.join(home, '.codex', 'config.toml');
  if (!fs.existsSync(tomlPath)) return null;
  try {
    const raw = fs.readFileSync(tomlPath, 'utf8');
    const m = raw.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+codex\.exe)['"]/i);
    if (m && fs.existsSync(m[1])) return m[1];
  } catch { /* ignore */ }
  return null;
}

/**
 * Unwraps npm / pnpm / yarn / scoop `.cmd` shims on Windows into a real `.exe` or `.js` target
 * so adapters can spawn with `shell: false` safely.
 */
function unwrapShimToTarget(shimPath, knownRelTargets = []) {
  if (!shimPath || !fs.existsSync(shimPath)) return null;
  const dir = path.win32.dirname(shimPath);
  for (const rel of knownRelTargets) {
    const candidate = path.win32.resolve(dir, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (!/\.(cmd|bat|ps1)$/i.test(shimPath)) return shimPath;
  try {
    const raw = fs.readFileSync(shimPath, 'utf8').slice(0, 4096);
    const matches = [...raw.matchAll(/(?:%~dp0|%dp0%|\$basedir)[\\/]+([^\s"'`]+?\.(?:exe|js|mjs|cjs))/gi)];
    for (const m of matches) {
      const candidate = path.win32.resolve(dir, m[1].replace(/\//g, '\\'));
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore unreadable shim
  }
  return null;
}

async function probeCliVersion(command, args, timeoutMs = 6000, extraEnv = {}) {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1', ...extraEnv },
    });
    const out = `${stdout || ''}\n${stderr || ''}`.trim().split(/\r?\n/)[0]?.trim() || 'ready';
    return {
      ok: true,
      output: out,
      version: extractSemver(out, null),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || 'probe failed').trim().slice(0, 260);
    return {
      ok: false,
      output: detail,
      version: null,
      durationMs: Date.now() - start,
    };
  }
}

async function discoverClaudeBinary(home, appData, localAppData, nodeExe, configFallback, extraBinDirs = [], manualOverride = null) {
  const checked = [];
  const tryExe = (exePath, source) => {
    if (!exePath) return null;
    checked.push(exePath);
    if (!fs.existsSync(exePath)) return null;
    if (/\.exe$/i.test(exePath)) {
      return { executablePath: exePath, command: exePath, args: [], probeArgs: ['--version'], source };
    }
    if (/\.(js|mjs|cjs)$/i.test(exePath)) {
      return { executablePath: nodeExe, command: nodeExe, args: [exePath], probeArgs: [exePath, '--version'], source };
    }
    if (/\.(cmd|bat|ps1)$/i.test(exePath)) {
      const unwrapped = unwrapShimToTarget(exePath, [
        'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
        'node_modules\\@anthropic-ai\\claude-code\\cli.js',
      ]);
      if (unwrapped && unwrapped !== exePath) return tryExe(unwrapped, `${source}-shim`);
    }
    return null;
  };

  // 0. User manual override (cross-machine custom path escape hatch)
  if (isRealPath(manualOverride)) {
    const found = tryExe(manualOverride, 'user-override');
    if (found) return found;
  }

  // 1. PATH lookup (unwrap .cmd shim cleanly)
  const whereHits = await whereWindows('claude');
  for (const hit of whereHits) {
    const found = tryExe(hit, 'path');
    if (found) return found;
  }

  // 2. Standard Windows & package-manager install locations (npm / pnpm / bun / yarn / Volta / Scoop / Claude Desktop)
  const claudeDesktopBin = findNewestSubdirFile(path.win32.join(appData, 'Claude', 'claude-code'), 'claude.exe');
  const candidates = [
    [path.win32.join(home, '.claude', 'local', 'claude.exe'), 'user-claude-local'],
    [path.win32.join(home, '.local', 'bin', 'claude.exe'), 'user-local-bin'],
    [path.win32.join(localAppData, 'Programs', 'claude-code', 'claude.exe'), 'localappdata-programs'],
    [path.win32.join(localAppData, 'AnthropicClaude', 'claude.exe'), 'localappdata-anthropic'],
    claudeDesktopBin ? [claudeDesktopBin, 'claude-desktop-bundled'] : null,
    ...extraBinDirs.flatMap((d) => [
      [path.win32.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), 'pkg-mgr-exe'],
      [path.win32.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), 'pkg-mgr-js'],
      [path.win32.join(d, 'claude.exe'), 'pkg-mgr-bin'],
      [path.win32.join(d, 'claude.cmd'), 'pkg-mgr-cmd'],
    ]),
  ].filter(Boolean);
  for (const [cand, src] of candidates) {
    const found = tryExe(cand, src);
    if (found) return found;
  }

  // 3. Explicit config fallback
  if (isRealPath(configFallback)) {
    const found = tryExe(configFallback, 'config-fallback');
    if (found) return found;
  }

  return { executablePath: null, command: null, args: [], probeArgs: ['--version'], source: 'not-found', checked };
}

async function discoverCodexBinary(home, appData, localAppData, nodeExe, configFallback, extraBinDirs = [], manualOverride = null) {
  const checked = [];
  const tryTarget = (targetPath, source) => {
    if (!targetPath) return null;
    checked.push(targetPath);
    if (!fs.existsSync(targetPath)) return null;
    if (/\.exe$/i.test(targetPath)) {
      return { executablePath: targetPath, command: targetPath, args: [], probeArgs: ['--version'], source };
    }
    if (/\.(js|mjs|cjs)$/i.test(targetPath)) {
      return { executablePath: nodeExe, command: nodeExe, args: [targetPath], probeArgs: [targetPath, '--version'], source };
    }
    if (/\.(cmd|bat|ps1)$/i.test(targetPath)) {
      const unwrapped = unwrapShimToTarget(targetPath, [
        'node_modules\\@openai\\codex\\bin\\codex.js',
        'node_modules\\@openai\\codex\\bin\\codex.exe',
      ]);
      if (unwrapped && unwrapped !== targetPath) return tryTarget(unwrapped, `${source}-shim`);
    }
    return null;
  };

  if (isRealPath(manualOverride)) {
    const found = tryTarget(manualOverride, 'user-override');
    if (found) return found;
  }

  // 1. PATH lookup
  const whereHits = await whereWindows('codex');
  for (const hit of whereHits) {
    const found = tryTarget(hit, 'path');
    if (found) return found;
  }

  // 2. Standard Windows, package managers, and Codex Desktop MSIX (WindowsApps)
  const tomlHint = findCodexFromTomlHint(home);
  const candidates = [
    ...extraBinDirs.flatMap((d) => [
      [path.win32.join(d, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), 'pkg-mgr-js'],
      [path.win32.join(d, 'node_modules', '@openai', 'codex', 'bin', 'codex.exe'), 'pkg-mgr-exe'],
      [path.win32.join(d, 'codex.exe'), 'pkg-mgr-bin'],
      [path.win32.join(d, 'codex.cmd'), 'pkg-mgr-cmd'],
    ]),
    [path.win32.join(localAppData, 'Programs', 'codex', 'codex.exe'), 'localappdata-programs'],
    [path.win32.join(home, '.codex', 'bin', 'codex.exe'), 'user-codex-bin'],
    [path.win32.join(home, '.local', 'bin', 'codex.exe'), 'user-local-bin'],
    tomlHint ? [tomlHint, 'codex-desktop-msix'] : null,
  ].filter(Boolean);
  for (const [cand, src] of candidates) {
    const found = tryTarget(cand, src);
    if (found) return found;
  }

  if (isRealPath(configFallback)) {
    const found = tryTarget(configFallback, 'config-fallback');
    if (found) return found;
  }

  return { executablePath: null, command: null, args: [], probeArgs: ['--version'], source: 'not-found', checked };
}

async function discoverAgyBinary(home, appData, localAppData, nodeExe, configFallback, extraBinDirs = [], manualOverride = null) {
  const checked = [];
  const tryExe = (exePath, source) => {
    if (!exePath) return null;
    checked.push(exePath);
    if (!fs.existsSync(exePath)) return null;
    if (/\.exe$/i.test(exePath)) {
      return { executablePath: exePath, command: exePath, args: [], probeArgs: ['--version'], source };
    }
    if (/\.(js|mjs|cjs)$/i.test(exePath)) {
      return { executablePath: nodeExe, command: nodeExe, args: [exePath], probeArgs: [exePath, '--version'], source };
    }
    if (/\.(cmd|bat|ps1)$/i.test(exePath)) {
      const unwrapped = unwrapShimToTarget(exePath, ['agy.exe']);
      if (unwrapped && unwrapped !== exePath) return tryExe(unwrapped, `${source}-shim`);
    }
    return null;
  };

  if (isRealPath(manualOverride)) {
    const found = tryExe(manualOverride, 'user-override');
    if (found) return found;
  }

  // 1. PATH lookup
  const whereHits = await whereWindows('agy');
  for (const hit of whereHits) {
    const found = tryExe(hit, 'path');
    if (found) return found;
  }

  // 2. Standard Windows install locations
  const candidates = [
    [path.win32.join(localAppData, 'agy', 'bin', 'agy.exe'), 'localappdata-agy'],
    [path.win32.join(home, '.agy', 'bin', 'agy.exe'), 'user-agy-bin'],
    [path.win32.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'), 'localappdata-programs'],
    [path.win32.join(localAppData, 'Programs', 'agy', 'agy.exe'), 'localappdata-programs-agy'],
    ...extraBinDirs.map((d) => [path.win32.join(d, 'agy.exe'), 'pkg-mgr-bin']),
  ];
  for (const [cand, src] of candidates) {
    const found = tryExe(cand, src);
    if (found) return found;
  }

  if (isRealPath(configFallback)) {
    const found = tryExe(configFallback, 'config-fallback');
    if (found) return found;
  }

  return { executablePath: null, command: null, args: [], probeArgs: ['--version'], source: 'not-found', checked };
}

async function discoverCopilotBinary(home, appData, localAppData, nodeExe, configFallback, extraBinDirs = [], manualOverride = null) {
  const checked = [];
  const tryExe = (exePath, source) => {
    if (!exePath) return null;
    checked.push(exePath);
    if (!fs.existsSync(exePath)) return null;
    if (/\.exe$/i.test(exePath)) {
      return { executablePath: exePath, command: exePath, args: [], probeArgs: ['--version'], source };
    }
    if (/\.(js|mjs|cjs)$/i.test(exePath)) {
      return { executablePath: nodeExe, command: nodeExe, args: [exePath], probeArgs: [exePath, '--version'], source };
    }
    if (/\.(cmd|bat|ps1)$/i.test(exePath)) {
      const unwrapped = unwrapShimToTarget(exePath, ['copilot.exe', 'node_modules\\@github\\copilot\\index.js']);
      if (unwrapped && unwrapped !== exePath) return tryExe(unwrapped, `${source}-shim`);
    }
    return null;
  };

  if (isRealPath(manualOverride)) {
    const found = tryExe(manualOverride, 'user-override');
    if (found) return found;
  }

  // 1. PATH lookup
  const whereHits = await whereWindows('copilot');
  for (const hit of whereHits) {
    const found = tryExe(hit, 'path');
    if (found) return found;
  }

  // 2. Standard Windows install locations (VS Code Copilot shim, ~/.local/bin, npm/pnpm/bun)
  const candidates = [
    [path.win32.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim', 'copilot.exe'), 'vscode-copilot-shim'],
    [path.win32.join(localAppData, 'Programs', 'Microsoft VS Code Insiders', 'bin', 'copilot-shim', 'copilot.exe'), 'vscode-insiders-shim'],
    [path.win32.join(home, '.local', 'bin', 'copilot.exe'), 'user-local-bin'],
    ...extraBinDirs.flatMap((d) => [
      [path.win32.join(d, 'copilot.exe'), 'pkg-mgr-bin'],
      [path.win32.join(d, 'copilot.cmd'), 'pkg-mgr-cmd'],
    ]),
  ];
  for (const [cand, src] of candidates) {
    const found = tryExe(cand, src);
    if (found) return found;
  }

  if (isRealPath(configFallback)) {
    const found = tryExe(configFallback, 'config-fallback');
    if (found) return found;
  }

  return { executablePath: null, command: null, args: [], probeArgs: ['--version'], source: 'not-found', checked };
}

async function discoverDshBinary(home, appData, localAppData, nodeExe, configFallback, extraBinDirs = [], manualOverride = null) {
  const checked = [];
  const tryCmdOrExe = (targetPath, source) => {
    if (!targetPath) return null;
    checked.push(targetPath);
    if (!fs.existsSync(targetPath)) return null;
    const lower = targetPath.toLowerCase();
    if (/\.cmd$/i.test(lower)) {
      const dir = path.win32.dirname(targetPath);
      const harnessExe = path.win32.resolve(dir, '..', '..', '..', '..', 'DeepSeek Harness.exe');
      const cliJs = path.win32.resolve(dir, '..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
      if (fs.existsSync(harnessExe)) {
        return {
          executablePath: harnessExe,
          command: harnessExe,
          args: ['--expose-internals', cliJs],
          probeArgs: ['--expose-internals', cliJs, '--version'],
          extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
          source: `${source}-unwrapped`,
        };
      }
      // Fallback: parse custom dsh.cmd if installed in a different layout
      try {
        const raw = fs.readFileSync(targetPath, 'utf8');
        const m = raw.match(/"([^"]+DeepSeek Harness\.exe)"\s+--expose-internals\s+"([^"]+cli\.js)"/i);
        if (m) {
          const ex = path.win32.resolve(dir, m[1].replace(/^%~dp0/i, ''));
          const js = path.win32.resolve(dir, m[2].replace(/^%~dp0/i, ''));
          if (fs.existsSync(ex)) {
            return {
              executablePath: ex,
              command: ex,
              args: ['--expose-internals', js],
              probeArgs: ['--expose-internals', js, '--version'],
              extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
              source: `${source}-parsed`,
            };
          }
        }
      } catch { /* ignore */ }
    }
    if (/\.exe$/i.test(lower)) {
      const baseDir = path.win32.dirname(targetPath);
      const cliJs = path.win32.join(baseDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
      if (lower.endsWith('deepseek harness.exe')) {
        return {
          executablePath: targetPath,
          command: targetPath,
          args: ['--expose-internals', cliJs],
          probeArgs: ['--expose-internals', cliJs, '--version'],
          extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
          source,
        };
      }
      return { executablePath: targetPath, command: targetPath, args: [], probeArgs: ['--version'], source };
    }
    return null;
  };

  if (isRealPath(manualOverride)) {
    const found = tryCmdOrExe(manualOverride, 'user-override');
    if (found) return found;
  }

  const whereHits = await whereWindows('dsh');
  for (const hit of whereHits) {
    const found = tryCmdOrExe(hit, 'path');
    if (found) return found;
  }

  const candidates = [
    [path.win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), 'localappdata-dsh-cmd'],
    [path.win32.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'), 'localappdata-dsh-exe'],
    ...extraBinDirs.map((d) => [path.win32.join(d, 'dsh.cmd'), 'pkg-mgr-cmd']),
  ];
  for (const [cand, src] of candidates) {
    const found = tryCmdOrExe(cand, src);
    if (found) return found;
  }

  if (isRealPath(configFallback)) {
    const found = tryCmdOrExe(configFallback, 'config-fallback');
    if (found) return found;
  }

  return { executablePath: null, command: null, args: [], probeArgs: ['--version'], source: 'not-found', checked };
}

function buildAgyFamilyCatalog(rawLines) {
  const agyModels = [{ id: '', label: '跟随本机默认', family: '', baked_effort: null }];
  const agyFamilyMap = new Map();
  const agySeen = new Set(['']);
  for (const line of rawLines) {
    const trimmed = String(line || '').trim();
    if (!trimmed || trimmed.startsWith('Fetching')) continue;
    const parts = trimmed.split(/\t+/);
    const id = parts[0]?.trim();
    const label = parts[1]?.trim() || id;
    if (id && /^[a-z0-9][a-z0-9._-]+$/i.test(id) && !agySeen.has(id)) {
      agySeen.add(id);
      const effMatch = id.match(/^(.*)-(none|low|medium|high|xhigh|max)$/i);
      const familyId = effMatch ? effMatch[1] : id;
      const bakedEffort = effMatch ? effMatch[2].toLowerCase() : null;
      const familyLabel = bakedEffort
        ? label.replace(/\s*\((?:none|low|medium|high|xhigh|max)\)\s*$/i, '').trim()
        : label;
      agyModels.push({ id, label, family: familyId, baked_effort: bakedEffort });

      let fam = agyFamilyMap.get(familyId);
      if (!fam) {
        fam = { family_id: familyId, label: familyLabel || familyId, default_variant_id: id, variants: {} };
        agyFamilyMap.set(familyId, fam);
      }
      if (bakedEffort) {
        fam.variants[bakedEffort] = id;
      }
    }
  }
  const tierPref = ['high', 'medium', 'low', 'xhigh', 'max', 'none'];
  const agyFamilies = [
    { family_id: '', label: '跟随本机默认', default_variant_id: '', variants: {} },
    ...[...agyFamilyMap.values()].map((f) => {
      const preferred = tierPref.find((t) => f.variants[t]);
      return {
        ...f,
        default_variant_id: preferred ? f.variants[preferred] : f.default_variant_id,
      };
    }),
  ];
  return { agyModels, agyFamilies };
}

async function fetchAgyModelsLines(agyCommand, cachePath) {
  if (!agyCommand || !fs.existsSync(agyCommand)) return [];
  try {
    const { stdout } = await execFileAsync(agyCommand, ['models'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1' },
    });
    const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0 && cachePath) {
      try {
        fs.mkdirSync(path.win32.dirname(cachePath), { recursive: true });
        fs.writeFileSync(cachePath, JSON.stringify({ updated_at: nowIso(), lines }, null, 2), 'utf8');
      } catch { /* ignore cache write error */ }
    }
    return lines;
  } catch {
    return [];
  }
}

async function discoverModelCatalog({ home, agyCommand, cacheDir = null, onAgyRefresh = null }) {
  // 1. Claude local defaults + standard aliases
  let claudeDefaultModel = '';
  let claudeDefaultEffort = '';
  const claudeSettingsPath = path.win32.join(home, '.claude', 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    try {
      const cs = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      if (typeof cs.model === 'string') claudeDefaultModel = cs.model.trim();
      if (typeof cs.effortLevel === 'string') claudeDefaultEffort = cs.effortLevel.trim();
    } catch { /* ignore */ }
  }
  const claudeModels = [
    { id: '', label: claudeDefaultModel ? `跟随本机默认 (${claudeDefaultModel})` : '跟随本机默认' },
    { id: 'opus', label: 'Claude Opus' },
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'haiku', label: 'Claude Haiku' },
    { id: 'fable', label: 'Claude Fable' },
  ];
  if (claudeDefaultModel && !claudeModels.some((m) => m.id === claudeDefaultModel)) {
    claudeModels.splice(1, 0, { id: claudeDefaultModel, label: `${claudeDefaultModel} (本机配置)` });
  }

  // 2. Codex local defaults (~/.codex/config.toml) + native Codex models cache (~/.codex/models_cache.json)
  let codexDefaultModel = '';
  let codexDefaultEffort = '';
  const codexToml = path.win32.join(home, '.codex', 'config.toml');
  if (fs.existsSync(codexToml)) {
    try {
      const raw = fs.readFileSync(codexToml, 'utf8');
      const mm = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      const em = raw.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
      if (mm) codexDefaultModel = mm[1].trim();
      if (em) codexDefaultEffort = em[1].trim();
    } catch { /* ignore */ }
  }
  const codexSeen = new Set(['']);
  const codexModels = [
    { id: '', label: codexDefaultModel ? `跟随本机默认 (${codexDefaultModel})` : '跟随本机默认' },
  ];
  const addCodexModel = (id, label) => {
    const clean = String(id || '').trim();
    if (!clean || codexSeen.has(clean)) return;
    codexSeen.add(clean);
    codexModels.push({ id: clean, label: label || clean });
  };
  if (codexDefaultModel) addCodexModel(codexDefaultModel, `${codexDefaultModel} (本机配置)`);
  const codexNativeCache = path.win32.join(home, '.codex', 'models_cache.json');
  if (fs.existsSync(codexNativeCache)) {
    try {
      const cat = JSON.parse(fs.readFileSync(codexNativeCache, 'utf8'));
      const list = Array.isArray(cat.models) ? cat.models : Array.isArray(cat) ? cat : [];
      for (const m of list.slice(0, 30)) {
        const slug = typeof m === 'string' ? m : (m.slug || m.id || m.name);
        const disp = typeof m === 'object' ? (m.display_name || m.name || slug) : slug;
        addCodexModel(slug, disp);
      }
    } catch { /* ignore */ }
  }
  for (const [id, label] of [
    ['gpt-5.3-codex', 'GPT-5.3 Codex'],
    ['gpt-5.4', 'GPT-5.4'],
    ['gpt-5.2-codex', 'GPT-5.2 Codex'],
    ['gpt-5.1-codex-mini', 'GPT-5.1 Codex Mini'],
    ['deepseek-flash', 'DeepSeek Flash'],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
  ]) {
    addCodexModel(id, label);
  }

  // 3. Agy live model list (`agy.exe models`) — cached locally for instant startup & refreshed with 15s timeout!
  const agyCachePath = cacheDir ? path.win32.join(cacheDir, 'agy-models-cache.json') : null;
  let cachedAgyLines = [];
  if (agyCachePath && fs.existsSync(agyCachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(agyCachePath, 'utf8'));
      if (Array.isArray(parsed.lines)) cachedAgyLines = parsed.lines;
    } catch { /* ignore corrupt cache */ }
  }

  let agyLines = cachedAgyLines;
  if (cachedAgyLines.length > 0) {
    // Instant startup from cache + non-blocking background refresh
    fetchAgyModelsLines(agyCommand, agyCachePath).then((fresh) => {
      if (fresh.length > 0 && typeof onAgyRefresh === 'function') {
        onAgyRefresh(buildAgyFamilyCatalog(fresh));
      }
    }).catch(() => {});
  } else {
    agyLines = await fetchAgyModelsLines(agyCommand, agyCachePath);
  }
  const { agyModels, agyFamilies } = buildAgyFamilyCatalog(agyLines);

  return {
    claude: {
      default_model: claudeDefaultModel || null,
      default_effort: claudeDefaultEffort || null,
      models: claudeModels,
      efforts: [
        { id: '', label: '默认' },
        { id: 'low', label: '低' },
        { id: 'medium', label: '中' },
        { id: 'high', label: '高' },
        { id: 'xhigh', label: '极高' },
        { id: 'max', label: '最大' },
      ],
    },
    codex: {
      default_model: codexDefaultModel || null,
      default_effort: codexDefaultEffort || null,
      models: codexModels,
      efforts: [
        { id: '', label: codexDefaultEffort ? `默认(${codexDefaultEffort})` : '默认' },
        { id: 'low', label: '低' },
        { id: 'medium', label: '中' },
        { id: 'high', label: '高' },
        { id: 'xhigh', label: '极高' },
      ],
    },
    agy: {
      default_model: null,
      default_effort: null,
      effort_in_model: true,
      families: agyFamilies,
      models: agyModels,
      efforts: [],
    },
    copilot: {
      default_model: null,
      default_effort: null,
      models: [
        { id: '', label: '默认（跟随 Copilot）' },
        { id: 'claude-sonnet-4.6', label: 'Claude Sonnet 4.6' },
        { id: 'gpt-5.4', label: 'GPT-5.4' },
        { id: 'gpt-5-mini', label: 'GPT-5 Mini' },
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
      ],
      efforts: [
        { id: '', label: '默认' },
        { id: 'low', label: '低' },
        { id: 'medium', label: '中' },
        { id: 'high', label: '高' },
        { id: 'xhigh', label: '极高' },
      ],
    },
    dsh: {
      default_model: 'deepseek-flash',
      default_effort: 'high',
      models: [
        { id: '', label: '默认（跟随 ~/.dsh 配置）' },
        { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
        { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
        { id: 'deepseek-chat', label: 'DeepSeek Chat' },
      ],
      efforts: [
        { id: '', label: '默认' },
        { id: 'low', label: '低' },
        { id: 'medium', label: '中' },
        { id: 'high', label: '高' },
      ],
    },
  };
}

/**
 * Passive Windows-wide scanner for additional local AI CLIs & coding tools
 * (modeled after CC-Switch's broad local ecosystem detection; excludes ollama & openclaw per user policy).
 */
async function discoverOtherLocalAiTools(home, appData, localAppData) {
  const specs = [
    { id: 'qoder', name: 'Qoder CLI / IDE', cmd: 'qoder', dotDir: '.qoder', progDir: 'Qoder CN', kind: 'cli+ide' },
    { id: 'gemini', name: 'Gemini CLI', cmd: 'gemini', dotDir: '.gemini', progDir: null, kind: 'cli', requireCmd: true },
    { id: 'opencode', name: 'OpenCode', cmd: 'opencode', dotDir: '.opencode', progDir: null, kind: 'cli' },
    { id: 'kimi', name: 'Kimi CLI', cmd: 'kimi', dotDir: '.kimi', progDir: null, kind: 'cli' },
    { id: 'qwen', name: 'Qwen Code CLI', cmd: 'qwen', dotDir: '.qwen', progDir: null, kind: 'cli' },
    { id: 'aider', name: 'Aider CLI', cmd: 'aider', dotDir: '.aider', progDir: null, kind: 'cli' },
    { id: 'cline', name: 'Cline', cmd: 'cline', dotDir: '.cline', progDir: null, kind: 'ide-agent' },
    { id: 'codebuddy', name: 'CodeBuddy', cmd: 'codebuddy', dotDir: '.codebuddy', progDir: null, kind: 'cli+ide' },
    { id: 'workbuddy', name: 'WorkBuddy', cmd: 'workbuddy', dotDir: '.workbuddy', progDir: null, kind: 'desktop-agent' },
    { id: 'stepcode', name: 'StepCode', cmd: 'stepcode', dotDir: '.stepcode', progDir: null, kind: 'cli' },
    { id: 'zcode', name: 'ZCode', cmd: 'zcode', dotDir: '.zcode', progDir: null, kind: 'cli' },
    { id: 'grok', name: 'Grok Build', cmd: 'grok', dotDir: '.grok', progDir: null, kind: 'cli' },
    { id: 'goose', name: 'Goose CLI', cmd: 'goose', dotDir: '.config\\goose', progDir: null, kind: 'cli' },
    { id: 'kiro', name: 'Kiro', cmd: 'kiro', dotDir: '.kiro', progDir: 'Kiro', kind: 'ide-agent' },
    { id: 'cursor', name: 'Cursor', cmd: 'cursor', dotDir: '.cursor', progDir: 'cursor', kind: 'ide-agent' },
    { id: 'windsurf', name: 'Windsurf', cmd: 'windsurf', dotDir: '.windsurf', progDir: 'Windsurf', kind: 'ide-agent' },
    { id: 'trae', name: 'TRAE', cmd: 'trae', dotDir: '.trae', progDir: 'TRAE SOLO CN', kind: 'ide-agent' },
  ];

  const found = await Promise.all(
    specs.map(async (s) => {
      const whereHits = s.cmd ? await whereWindows(s.cmd) : [];
      const dotPath = s.dotDir ? path.win32.join(home, s.dotDir) : '';
      const hasDot = Boolean(dotPath && fs.existsSync(dotPath));
      const progPath = s.progDir ? path.win32.join(localAppData, 'Programs', s.progDir) : '';
      const hasProg = Boolean(progPath && fs.existsSync(progPath));
      if (s.requireCmd && whereHits.length === 0) return null;
      if (whereHits.length === 0 && !hasDot && !hasProg) return null;
      return {
        id: s.id,
        name: s.name,
        kind: s.kind,
        cli_path: whereHits[0] || null,
        config_dir: hasDot ? dotPath : null,
        app_dir: hasProg ? progPath : null,
        has_cli: whereHits.length > 0,
      };
    })
  );
  return found.filter(Boolean);
}

/**
 * LocalDiscoveryService:
 * Runs automatically at gateway startup (and on-demand via rescan) to discover local Windows CLI
 * agents (Claude, Codex, Agy), verify executability & versions, hydrate portable Agent Cards,
 * and build a consistent cached snapshot of native Skills, Plugins, and MCP servers.
 */
export class LocalDiscoveryService {
  constructor({ config, logger, providerPricingService = null }) {
    this.config = config;
    this.logger = logger;
    this.providerPricingService = providerPricingService || new ProviderPricingService({ config, logger });
    this.cliOverridesPath = path.win32.join(config.storage.data_dir, 'cli-overrides.json');
    this.snapshot = null;
    this.lastAgentsConfigPath = null;
  }

  loadCliOverrides() {
    try {
      if (fs.existsSync(this.cliOverridesPath)) {
        const obj = JSON.parse(fs.readFileSync(this.cliOverridesPath, 'utf8'));
        return obj && typeof obj === 'object' ? obj : {};
      }
    } catch { /* ignore */ }
    return {};
  }

  saveCliOverrides(patch = {}) {
    const cur = this.loadCliOverrides();
    for (const id of ['claude', 'codex', 'agy', 'copilot', 'dsh']) {
      if (patch[id] === undefined) continue;
      const val = String(patch[id] || '').trim();
      if (!val) delete cur[id];
      else cur[id] = val;
    }
    fs.mkdirSync(path.win32.dirname(this.cliOverridesPath), { recursive: true });
    fs.writeFileSync(this.cliOverridesPath, JSON.stringify(cur, null, 2), 'utf8');
    return cur;
  }

  resolveDefaultWorkspace() {
    try {
      const setPath = path.win32.join(this.config.storage.data_dir, 'app-settings.json');
      if (fs.existsSync(setPath)) {
        const saved = JSON.parse(fs.readFileSync(setPath, 'utf8'));
        const candidate = String(saved.default_workspace || saved.projects_root || '').trim();
        if (candidate && fs.existsSync(candidate)) return path.win32.resolve(candidate);
      }
    } catch { /* ignore */ }
    const envWs = process.env.GATEWAY_DEFAULT_WORKSPACE;
    if (envWs && fs.existsSync(envWs)) return path.win32.resolve(envWs);
    const fallback = path.win32.join(os.homedir(), 'AgentHubProjects');
    try { fs.mkdirSync(fallback, { recursive: true }); } catch { /* ignore */ }
    return fallback;
  }

  async runDiscovery({ workspaceDir = null, cardsHint = [] } = {}) {
    const startTs = Date.now();
    const home = process.env.USERPROFILE || os.homedir();
    const appData = process.env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    const effectiveWorkspace = workspaceDir && fs.existsSync(workspaceDir)
      ? path.win32.resolve(workspaceDir)
      : this.resolveDefaultWorkspace();

    const [nodeExe, npmPrefix] = await Promise.all([
      resolveWindowsNodeBinary(),
      detectNpmGlobalPrefix(),
    ]);
    const extraBinDirs = getExtraWindowsBinDirs(home, appData, localAppData, npmPrefix);
    const cliOverrides = this.loadCliOverrides();

    const fallbackFor = (id) => {
      const c = cardsHint.find((x) => x.agent_id === id);
      if (!c) return null;
      if (id === 'codex' && Array.isArray(c.startup?.args) && isRealPath(c.startup.args[0])) {
        return c.startup.args[0];
      }
      return isRealPath(c.location?.executable_path) ? c.location.executable_path : null;
    };

    const [claudeBin, codexBin, agyBin, copilotBin, dshBin] = await Promise.all([
      discoverClaudeBinary(home, appData, localAppData, nodeExe, fallbackFor('claude'), extraBinDirs, cliOverrides.claude),
      discoverCodexBinary(home, appData, localAppData, nodeExe, fallbackFor('codex'), extraBinDirs, cliOverrides.codex),
      discoverAgyBinary(home, appData, localAppData, nodeExe, fallbackFor('agy'), extraBinDirs, cliOverrides.agy),
      discoverCopilotBinary(home, appData, localAppData, nodeExe, fallbackFor('copilot'), extraBinDirs, cliOverrides.copilot),
      discoverDshBinary(home, appData, localAppData, nodeExe, fallbackFor('dsh'), extraBinDirs, cliOverrides.dsh),
    ]);

    const probeEntry = async (agentId, bin) => {
      if (!bin.command) {
        return {
          agent_id: agentId,
          installed: false,
          available: false,
          detected_version: null,
          resolved_command: null,
          resolved_executable: null,
          resolved_args: [],
          probe_args: bin.probeArgs,
          resolved_from: 'not-found',
          probe_ms: 0,
          probe_detail: `未在本机 PATH 或默认目录检测到 ${agentId} CLI`,
        };
      }
      const probe = await probeCliVersion(bin.command, bin.probeArgs, 6000, bin.extraEnv || {});
      return {
        agent_id: agentId,
        installed: true,
        available: probe.ok,
        detected_version: probe.version,
        resolved_command: bin.command,
        resolved_executable: bin.executablePath,
        resolved_args: bin.args,
        probe_args: bin.probeArgs,
        resolved_from: bin.source,
        probe_ms: probe.durationMs,
        probe_detail: probe.ok ? `OK (${probe.durationMs}ms): ${probe.output}` : `Probe failed: ${probe.output}`,
      };
    };

    const [claudeProbe, codexProbe, agyProbe, copilotProbe, dshProbe, extensions, modelCatalog, otherTools] = await Promise.all([
      probeEntry('claude', claudeBin),
      probeEntry('codex', codexBin),
      probeEntry('agy', agyBin),
      probeEntry('copilot', copilotBin),
      probeEntry('dsh', dshBin),
      discoverNativeExtensionsAsync({
        workspaceDir: effectiveWorkspace,
        discoveredBinaries: {
          claude: claudeBin.command && /\.exe$/i.test(claudeBin.command) ? claudeBin.command : null,
          agy: agyBin.command && /\.exe$/i.test(agyBin.command) ? agyBin.command : null,
        },
      }),
      discoverModelCatalog({
        home,
        agyCommand: agyBin.command && /\.exe$/i.test(agyBin.command) ? agyBin.command : null,
        cacheDir: this.config.storage?.data_dir || null,
        onAgyRefresh: ({ agyModels, agyFamilies }) => {
          if (this.snapshot?.model_catalog?.agy) {
            this.snapshot.model_catalog.agy.models = agyModels;
            this.snapshot.model_catalog.agy.families = agyFamilies;
          }
        },
      }),
      discoverOtherLocalAiTools(home, appData, localAppData),
    ]);

    const providerSummary = this.providerPricingService.refresh() && this.providerPricingService.getSummary();

    const agentsMap = {
      claude: { ...claudeProbe, provider: providerSummary.providers.claude || null },
      codex: { ...codexProbe, provider: providerSummary.providers.codex || null },
      agy: { ...agyProbe, provider: providerSummary.providers.agy || null },
      copilot: {
        ...copilotProbe,
        default_room_enabled: false,
        provider: providerSummary.providers.copilot || null,
      },
      dsh: {
        ...dshProbe,
        default_room_enabled: false,
        provider: providerSummary.providers.dsh || null,
      },
    };

    const allAgents = Object.values(agentsMap);
    const allExt = Object.values(extensions);
    const summary = {
      agents_total: allAgents.length,
      agents_available: allAgents.filter((a) => a.available).length,
      other_tools_detected: otherTools.length,
      total_skills: allExt.reduce((acc, e) => acc + (e.skills?.length || 0), 0),
      total_plugins: allExt.reduce((acc, e) => acc + (e.plugins?.length || 0), 0),
      total_mcps: new Set(allExt.flatMap((e) => e.mcp_servers || [])).size,
      pricing_models_loaded: Number(providerSummary.builtin_models_count || 0) + Number(providerSummary.custom_models_count || 0),
    };

    this.snapshot = {
      scanned_at: nowIso(),
      duration_ms: Date.now() - startTs,
      machine_host: os.hostname(),
      workspace_dir: effectiveWorkspace,
      node_executable: nodeExe,
      scanned_bin_dirs: extraBinDirs,
      cli_overrides: cliOverrides,
      summary,
      agents: agentsMap,
      other_local_tools: otherTools,
      providers: providerSummary.providers,
      pricing: providerSummary,
      extensions,
      model_catalog: modelCatalog,
    };

    this.logger?.info('Startup local discovery completed', {
      duration_ms: this.snapshot.duration_ms,
      agents_available: `${summary.agents_available}/${summary.agents_total}`,
      total_skills: summary.total_skills,
      total_plugins: summary.total_plugins,
    });

    return this.snapshot;
  }

  /**
   * Hydrates portable Agent Cards ("auto" or missing cross-machine paths) using startup discovery.
   * Deterministic offline test cards (protocol === 'lag-stdio-json') are left completely untouched.
   */
  hydrateCards(cards) {
    if (!this.snapshot) return cards;
    const ws = this.snapshot.workspace_dir;
    const stagingDir = this.config.storage.staging_dir;

    return cards.map((rawCard) => {
      const card = structuredClone(rawCard);
      const protocol = card.metadata?.cli_protocol;
      const shouldDiscover =
        card.metadata?.auto_discover === true ||
        ['claude-cli', 'codex-cli', 'agy-cli', 'copilot-cli', 'dsh-cli'].includes(protocol);

      if (!shouldDiscover) return card;

      // Hydrate workspace_dir and path_policy dynamically if "auto" or missing on this machine
      if (!isRealPath(card.location?.working_dir)) {
        card.location.working_dir = ws;
      }
      if (card.path_policy) {
        const fixPaths = (arr, fallback) => {
          const mapped = (arr || []).map((p) => (String(p).toLowerCase() === 'auto' ? fallback : p));
          return mapped.length > 0 ? [...new Set(mapped)] : [fallback];
        };
        card.path_policy.allowed_read_paths = fixPaths(card.path_policy.allowed_read_paths, ws);
        card.path_policy.allowed_write_paths = fixPaths(card.path_policy.allowed_write_paths, stagingDir);
      }

      const discovered = this.snapshot.agents[card.agent_id];
      if (!discovered) return card;

      if (discovered.installed) {
        card.location.executable_path = discovered.resolved_executable;
        card.startup.command = discovered.resolved_command;
        card.startup.args = discovered.resolved_args;
        card.metadata = {
          ...(card.metadata || {}),
          probe_args: discovered.probe_args,
          resolved_from: discovered.resolved_from,
          discovered_at: this.snapshot.scanned_at,
        };
        if (discovered.detected_version) {
          card.version = discovered.detected_version;
        }
        card.enabled = card.enabled !== false && discovered.available;
      } else {
        // Not installed locally: keep valid schema fields & cleanly disable so app stays stable
        card.location.executable_path = null;
        card.startup.command = null;
        card.startup.args = [];
        card.enabled = false;
        card.metadata = {
          ...(card.metadata || {}),
          resolved_from: 'not-found',
          discovered_at: this.snapshot.scanned_at,
          unavailable_reason: discovered.probe_detail,
        };
      }

      return card;
    });
  }

  getSnapshot() {
    return this.snapshot;
  }

  getExtensionsSnapshot() {
    return this.snapshot?.extensions || {};
  }

  async rescan({ registryService, orchestrator, roomService, agentsConfigPath, workspaceDir = null } = {}) {
    const targetCfg = agentsConfigPath || this.lastAgentsConfigPath;
    let cardsHint = [];
    if (targetCfg && fs.existsSync(targetCfg)) {
      try {
        cardsHint = JSON.parse(fs.readFileSync(targetCfg, 'utf8')).agents || [];
      } catch { /* ignore */ }
    }
    const snap = await this.runDiscovery({ workspaceDir, cardsHint });
    if (registryService && targetCfg && fs.existsSync(targetCfg)) {
      registryService.loadFromConfigFile(targetCfg, { hydrateCards: (cards) => this.hydrateCards(cards) });
    }
    if (orchestrator) {
      await orchestrator.runHealthChecks();
    }
    if (roomService) {
      roomService.ensureDefaultRoom();
    }
    return snap;
  }
}
