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
    const comspec = process.env.ComSpec || 'cmd.exe';
    const { stdout } = await execFileAsync(comspec, ['/d', '/s', '/c', 'npm.cmd prefix -g'], {
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true,
    });
    const dir = String(stdout || '').trim().split(/\r?\n/)[0]?.trim();
    if (dir && fs.existsSync(dir)) return dir;
  } catch { /* fallback to .npmrc */ }
  try {
    const npmrc = path.win32.join(process.env.USERPROFILE || os.homedir(), '.npmrc');
    if (fs.existsSync(npmrc)) {
      const m = fs.readFileSync(npmrc, 'utf8').match(/^\s*prefix\s*=\s*["']?([^"'\r\n]+)["']?/im);
      const dir = m?.[1]?.trim();
      if (dir && fs.existsSync(dir)) return dir;
    }
  } catch { /* ignore */ }
  return null;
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
    const useElectronNode = /AgentHub\.exe$/i.test(String(command || '')) && !extraEnv.ELECTRON_RUN_AS_NODE;
    const baseNoProxy = String(process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const r of ['127.0.0.1', 'localhost', '::1']) {
      if (!baseNoProxy.some((p) => p.toLowerCase() === r)) baseNoProxy.push(r);
    }
    const { stdout, stderr } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: {
        ...process.env,
        NO_PROXY: baseNoProxy.join(','),
        ...(useElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...extraEnv,
      },
    });
    const rawOut = `${stdout || ''}\n${stderr || ''}`.trim();
    if (!rawOut && args.includes('--version')) {
      return { ok: false, output: 'empty version output', version: null, durationMs: Date.now() - start };
    }
    const out = rawOut.split(/\r?\n/)[0]?.trim() || 'ready';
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
          entryPath: targetPath,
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
          const ex = path.win32.resolve(dir, m[1].replace(/^%~dp0[\\/]+/i, ''));
          const js = path.win32.resolve(dir, m[2].replace(/^%~dp0[\\/]+/i, ''));
          if (fs.existsSync(ex)) {
            return {
              executablePath: ex,
              command: ex,
              entryPath: targetPath,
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

function isIgnorableAuxiliaryExe(fileName) {
  return /^(?:unins\d*|uninstall.*|elevate|update|squirrel|crashpad.*|createdump|7z[a-z]*|vc_redist.*|setup.*|installer|restarter|elevator|fsnotifier|winprocesslisthelper|msiexec)\.exe$/i.test(
    String(fileName || '').trim()
  );
}

function findMainExecutableInDir(dirPath, maxDepth = 1) {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  try {
    if (!fs.statSync(dirPath).isDirectory()) return null;
  } catch {
    return null;
  }
  const queue = [{ dir: dirPath, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isFile() && /\.exe$/i.test(ent.name) && !isIgnorableAuxiliaryExe(ent.name)) {
        return path.win32.join(dir, ent.name);
      }
    }
    if (depth < maxDepth) {
      for (const ent of entries) {
        if (ent.isDirectory() && !/^(?:locales|resources|node_modules|cache|logs|crashpad|codecache|\..*)$/i.test(ent.name)) {
          queue.push({ dir: path.win32.join(dir, ent.name), depth: depth + 1 });
        }
      }
    }
  }
  return null;
}

function extractExeFromRegistryValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const cleaned = s.replace(/,\s*-?\d+\s*$/, '').replace(/^"+|"+$/g, '').trim();
  const exeMatch = cleaned.match(/^([A-Za-z]:\\[^"]*?\.exe)/i);
  const candidate = exeMatch ? exeMatch[1] : cleaned;
  if (/\.exe$/i.test(candidate) && fs.existsSync(candidate) && !isIgnorableAuxiliaryExe(path.win32.basename(candidate))) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

async function scanWindowsUninstallRegistry(namePattern) {
  const hives = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const matchedKeys = [];
  await Promise.all(
    hives.map(async (hive) => {
      try {
        const { stdout } = await execFileAsync('reg.exe', ['query', hive, '/s', '/v', 'DisplayName'], {
          encoding: 'utf8',
          timeout: 3500,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        let curKey = null;
        for (const rawLine of String(stdout || '').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (/^HKEY_/i.test(line)) {
            curKey = line;
            continue;
          }
          const m = line.match(/^DisplayName\s+REG_\w+\s+(.+)$/i);
          if (m && curKey) {
            const displayName = m[1].trim();
            if (namePattern.test(displayName)) {
              matchedKeys.push({ key: curKey, displayName });
            }
          }
        }
      } catch { /* non-fatal */ }
    })
  );

  const records = [];
  await Promise.all(
    matchedKeys.slice(0, 20).map(async ({ key, displayName }) => {
      try {
        const { stdout } = await execFileAsync('reg.exe', ['query', key], {
          encoding: 'utf8',
          timeout: 2000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
        });
        const fields = {};
        for (const rawLine of String(stdout || '').split(/\r?\n/)) {
          const m = rawLine.trim().match(/^(DisplayVersion|InstallLocation|DisplayIcon|UninstallString)\s+REG_\w+\s+(.+)$/i);
          if (m) fields[m[1].toLowerCase()] = m[2].trim();
        }
        const iconExe = extractExeFromRegistryValue(fields.displayicon);
        const installLoc = fields.installlocation ? fields.installlocation.replace(/^"+|"+$/g, '').trim() : '';
        const iconDirRaw = (fields.displayicon || '').replace(/,\s*-?\d+\s*$/, '').replace(/^"+|"+$/g, '').trim();
        const uninstMatch = (fields.uninstallstring || '').match(/([A-Za-z]:\\[^"]*?\.exe)/i);
        const candidateDirs = [
          installLoc,
          iconDirRaw && /^[A-Za-z]:\\/.test(iconDirRaw) ? path.win32.dirname(iconDirRaw) : '',
          uninstMatch ? path.win32.dirname(uninstMatch[1]) : '',
        ].filter(Boolean);
        let appExe = iconExe;
        if (!appExe) {
          for (const d of candidateDirs) {
            const foundExe = findMainExecutableInDir(d, 1);
            if (foundExe) { appExe = foundExe; break; }
          }
        }
        if (!appExe) return;
        records.push({
          displayName,
          version: fields.displayversion || null,
          appExe,
          appDir: path.win32.dirname(appExe),
        });
      } catch { /* ignore */ }
    })
  );
  return records;
}

function findInstalledVsCodeExtension(home, prefixes = []) {
  if (!prefixes || prefixes.length === 0) return null;
  const extRoot = path.win32.join(home, '.vscode', 'extensions');
  if (!fs.existsSync(extRoot)) return null;
  try {
    const entries = fs.readdirSync(extRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const low = ent.name.toLowerCase();
      if (prefixes.some((p) => low.startsWith(p.toLowerCase()))) {
        const full = path.win32.join(extRoot, ent.name);
        if (fs.existsSync(path.win32.join(full, 'package.json'))) {
          return full;
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Passive Windows-wide scanner for additional local AI CLIs, desktop apps & IDE extensions.
 * STRICT REAL-RUNTIME POLICY:
 * A tool is ONLY reported when a verified executable (.exe / .cmd / .bat) or active VS Code
 * extension actually exists on disk. Uninstalled leftover dot-dirs or empty shell folders
 * (e.g. ~/.cursor with only hooks.json, or TRAE folder with only debug.log) are strictly ignored.
 * Excludes ollama & openclaw per user policy and excludes the 5 core team agents.
 */
async function discoverOtherLocalAiTools(home, appData, localAppData) {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const specs = [
    {
      id: 'qoder',
      name: 'Qoder',
      cmds: ['qoder'],
      extraBins: [path.win32.join(home, '.qoder', 'entry', 'qoder.cmd')],
      progDirs: ['Qoder CN', 'Qoder'],
      regPattern: /^Qoder\b/i,
      kind: 'cli+ide',
    },
    {
      id: 'workbuddy',
      name: 'WorkBuddy',
      cmds: ['workbuddy'],
      extraBins: [],
      progDirs: ['WorkBuddy'],
      regPattern: /^WorkBuddy\b/i,
      kind: 'desktop-agent',
    },
    {
      id: 'grok',
      name: 'Grok Build',
      cmds: ['grok'],
      extraBins: [],
      progDirs: ['Grok Build'],
      regPattern: /^Grok\s*Build\b/i,
      kind: 'cli',
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      cmds: ['gemini'],
      extraBins: [],
      progDirs: [],
      regPattern: null,
      kind: 'cli',
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      cmds: ['opencode'],
      extraBins: [],
      progDirs: ['OpenCode'],
      regPattern: /^OpenCode\b/i,
      kind: 'cli',
    },
    {
      id: 'kimi',
      name: 'Kimi CLI',
      cmds: ['kimi'],
      extraBins: [],
      progDirs: [],
      regPattern: null,
      kind: 'cli',
    },
    {
      id: 'qwen',
      name: 'Qwen Code CLI',
      cmds: ['qwen'],
      extraBins: [],
      progDirs: [],
      regPattern: null,
      kind: 'cli',
    },
    {
      id: 'aider',
      name: 'Aider CLI',
      cmds: ['aider'],
      extraBins: [],
      progDirs: [],
      regPattern: null,
      kind: 'cli',
    },
    {
      id: 'cline',
      name: 'Cline',
      cmds: ['cline'],
      extraBins: [],
      progDirs: [],
      regPattern: /^Cline\b/i,
      vscodePrefixes: ['saoudrizwan.claude-dev-'],
      kind: 'ide-agent',
    },
    {
      id: 'roocode',
      name: 'Roo Code',
      cmds: [],
      extraBins: [],
      progDirs: [],
      regPattern: null,
      vscodePrefixes: ['rooveterinaryinc.roo-cline-'],
      kind: 'ide-agent',
    },
    {
      id: 'codebuddy',
      name: 'CodeBuddy',
      cmds: ['codebuddy'],
      extraBins: [],
      progDirs: ['CodeBuddy', 'CodeBuddy CN'],
      regPattern: /^CodeBuddy\b/i,
      vscodePrefixes: ['tencent-cloud.coding-copilot-'],
      kind: 'cli+ide',
    },
    {
      id: 'stepcode',
      name: 'StepCode',
      cmds: ['stepcode'],
      extraBins: [],
      progDirs: ['StepCode'],
      regPattern: /^StepCode\b/i,
      kind: 'cli',
    },
    {
      id: 'zcode',
      name: 'ZCode',
      cmds: ['zcode'],
      extraBins: [],
      progDirs: ['ZCode'],
      regPattern: /^ZCode\b/i,
      kind: 'cli',
    },
    {
      id: 'goose',
      name: 'Goose CLI',
      cmds: ['goose'],
      extraBins: [],
      progDirs: ['Goose'],
      regPattern: /^Goose\b/i,
      kind: 'cli',
    },
    {
      id: 'kiro',
      name: 'Kiro',
      cmds: ['kiro'],
      extraBins: [],
      progDirs: ['Kiro'],
      regPattern: /^Kiro\b/i,
      kind: 'ide-agent',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      cmds: ['cursor'],
      extraBins: [],
      progDirs: ['cursor', 'Cursor'],
      regPattern: /^Cursor\b/i,
      kind: 'ide-agent',
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      cmds: ['windsurf'],
      extraBins: [],
      progDirs: ['Windsurf'],
      regPattern: /^Windsurf\b/i,
      kind: 'ide-agent',
    },
    {
      id: 'trae',
      name: 'TRAE',
      cmds: ['trae'],
      extraBins: [],
      progDirs: ['Trae', 'TRAE', 'Trae CN', 'TRAE SOLO CN'],
      regPattern: /^TRAE\b/i,
      kind: 'ide-agent',
    },
  ];

  const regCombinedPattern = /^(?:Qoder|WorkBuddy|Grok\s*Build|OpenCode|Cline|CodeBuddy|StepCode|ZCode|Goose|Kiro|Cursor|Windsurf|TRAE)\b/i;
  const regApps = await scanWindowsUninstallRegistry(regCombinedPattern);

  const found = await Promise.all(
    specs.map(async (s) => {
      // 1. Verified CLI binary in PATH or explicit known bin path
      let cliPath = null;
      for (const c of s.cmds || []) {
        const hits = await whereWindows(c);
        const validHit = hits.find((h) => fs.existsSync(h));
        if (validHit) {
          cliPath = validHit;
          break;
        }
      }
      if (!cliPath) {
        for (const extra of s.extraBins || []) {
          if (extra && fs.existsSync(extra)) {
            try {
              if (fs.statSync(extra).isFile()) {
                cliPath = extra;
                break;
              }
            } catch { /* ignore */ }
          }
        }
      }

      // 2. Verified desktop/IDE executable via Windows Uninstall registry or standard install dirs
      let appExe = null;
      let appDir = null;
      let version = null;
      let displayName = s.name;

      // For generic-named CLI binaries (like ~/.grok/bin/agent.exe), confirm --version actually belongs to this tool
      if (cliPath && s.verifyVersionPattern) {
        const probe = await probeCliVersion(cliPath, ['--version'], 2500);
        if (!probe.ok || !s.verifyVersionPattern.test(probe.output || '')) {
          cliPath = null;
        } else if (probe.version) {
          version = probe.version;
        }
      }
      if (s.regPattern) {
        const regHit = regApps.find((r) => s.regPattern.test(r.displayName));
        if (regHit) {
          appExe = regHit.appExe;
          appDir = regHit.appDir;
          version = regHit.version;
          // Keep clean concise name (strip trailing version number from DisplayName)
          const cleaned = regHit.displayName.replace(/\s+\d+\.\d+(?:\.\d+)*\s*$/, '').trim();
          if (cleaned) displayName = cleaned;
        }
      }
      if (!appExe && Array.isArray(s.progDirs)) {
        const roots = [path.win32.join(localAppData, 'Programs'), programFiles, programFilesX86];
        for (const dirName of s.progDirs) {
          for (const root of roots) {
            const candidateDir = path.win32.join(root, dirName);
            const exe = findMainExecutableInDir(candidateDir, 1);
            if (exe) {
              appExe = exe;
              appDir = candidateDir;
              break;
            }
          }
          if (appExe) break;
        }
      }

      // 3. Verified IDE extension
      const extDir = findInstalledVsCodeExtension(home, s.vscodePrefixes);

      // Strict filter: require at least one real verified executable or installed IDE extension!
      if (!cliPath && !appExe && !extDir) return null;

      let statusLabel = '已安装';
      if (cliPath && appExe) statusLabel = 'CLI + 应用';
      else if (cliPath) statusLabel = 'CLI 可用';
      else if (appExe) statusLabel = '桌面应用';
      else if (extDir) statusLabel = 'VS Code 扩展';

      return {
        id: s.id,
        name: displayName,
        version,
        kind: s.kind,
        status_label: statusLabel,
        cli_path: cliPath,
        app_exe: appExe,
        app_dir: appDir,
        ext_dir: extDir,
        has_cli: Boolean(cliPath),
      };
    })
  );
  return found.filter(Boolean);
}

export function parseSemverTuple(rawVersion) {
  const m = String(rawVersion || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
  };
}

export function isDshLegacyNoHeadlessAuthVersion(rawVersion) {
  const v = parseSemverTuple(rawVersion);
  if (!v) return false;
  if (v.major !== 0) return v.major < 0;
  if (v.minor < 4) return true;
  if (v.minor === 4 && v.patch === 0 && Boolean(v.prerelease)) return true;
  return false;
}

const DSH_HEADLESS_AUTH_CAP_RE = /\b(oauth|account[-_]?login|desktop[-_]?auth|use[-_]?session[-_]?auth|keyring|credential[-_]?store|browser[-_]?login|signed[-_]?in)\b/i;

async function probeDshHeadlessAuthSupport(bin, version) {
  if (!bin?.command || isDshLegacyNoHeadlessAuthVersion(version)) {
    return { checked: false, supportsAccountAuth: false, helpExcerpt: '' };
  }
  try {
    const useElectronNode = /AgentHub\.exe$/i.test(String(bin.command || '')) && !(bin.extraEnv || {}).ELECTRON_RUN_AS_NODE;
    const baseNoProxy = String(process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const r of ['127.0.0.1', 'localhost', '::1']) {
      if (!baseNoProxy.some((p) => p.toLowerCase() === r)) baseNoProxy.push(r);
    }
    const { stdout, stderr } = await execFileAsync(bin.command, [...(bin.args || []), 'headless', '--help'], {
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true,
      env: {
        ...process.env,
        NO_PROXY: baseNoProxy.join(','),
        ...(useElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...(bin.extraEnv || {}),
      },
    });
    const text = `${stdout || ''}\n${stderr || ''}`;
    return {
      checked: true,
      supportsAccountAuth: DSH_HEADLESS_AUTH_CAP_RE.test(text),
      helpExcerpt: text.slice(0, 400),
    };
  } catch {
    return { checked: true, supportsAccountAuth: false, helpExcerpt: '' };
  }
}

export function evaluateDshAvailability({ version, hasApiKey = false, headlessAuthSupported = false }) {
  if (hasApiKey) {
    return { available: true, status_badge: '可用', unavailable_reason: null, probe_detail: null };
  }
  if (headlessAuthSupported) {
    return {
      available: true,
      status_badge: '可用',
      unavailable_reason: null,
      probe_detail: `已检测到 DSH v${version || '?'} 无头账号鉴权支持`,
    };
  }
  if (version && !isDshLegacyNoHeadlessAuthVersion(version)) {
    return {
      available: false,
      status_badge: '需配置 API Key',
      unavailable_reason: `当前 DSH v${version} 暂未检测到无头账号直连支持；可配置 DEEPSEEK_API_KEY 或等待官方更新`,
      probe_detail: `v${version} 无头模式未检测到账号直连选项，需配置 DEEPSEEK_API_KEY`,
    };
  }
  return {
    available: false,
    status_badge: '版本不可用',
    unavailable_reason: '当前版本暂不可用，请等待 dsh 官方更新',
    probe_detail: `版本不可用（v${version || '?'} 暂不支持无头账号鉴权，请等待 dsh 官方更新）`,
  };
}

function hasDshHeadlessApiKey(home) {
  if (String(process.env.DEEPSEEK_API_KEY || '').trim()) return true;
  const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
    ? process.env.DSH_HOME
    : path.win32.join(home, '.dsh');
  const patchPath = path.win32.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml');
  if (fs.existsSync(patchPath)) {
    try {
      const raw = fs.readFileSync(patchPath, 'utf8');
      if (/\bapiKey\s*:\s*['"]?sk-[A-Za-z0-9_-]{8,}/i.test(raw)) return true;
    } catch { /* ignore */ }
  }
  return false;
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
      if (agentId === 'dsh' && probe.ok && !hasDshHeadlessApiKey(home)) {
        const cap = await probeDshHeadlessAuthSupport(bin, probe.version);
        const evalRes = evaluateDshAvailability({
          version: probe.version,
          hasApiKey: false,
          headlessAuthSupported: cap.supportsAccountAuth,
        });
        return {
          agent_id: agentId,
          installed: true,
          available: evalRes.available,
          status_badge: evalRes.status_badge,
          unavailable_reason: evalRes.unavailable_reason,
          detected_version: probe.version,
          resolved_command: bin.command,
          resolved_executable: bin.executablePath,
          resolved_entry_path: bin.entryPath || null,
          resolved_args: bin.args,
          probe_args: bin.probeArgs,
          resolved_from: bin.source,
          probe_ms: probe.durationMs,
          probe_detail: evalRes.probe_detail,
        };
      }
      return {
        agent_id: agentId,
        installed: true,
        available: probe.ok,
        status_badge: probe.ok ? '可用' : '不可用',
        unavailable_reason: probe.ok ? null : probe.output,
        detected_version: probe.version,
        resolved_command: bin.command,
        resolved_executable: bin.executablePath,
        resolved_entry_path: bin.entryPath || null,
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
