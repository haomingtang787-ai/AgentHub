import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_DIRECT_NO_PROXY = [
  '127.0.0.1',
  'localhost',
  '::1',
  'api.deepseek.com',
  '.deepseek.com',
  '.moonshot.cn',
  '.siliconflow.cn',
  '.bigmodel.cn',
  '.aliyuncs.com',
  '.volces.com',
  '.minimaxi.com',
  '.baichuan-ai.com',
  '.lingyiwanwu.com',
  '.stepfun.com',
];

function mergeNoProxyLists(...rawValues) {
  const seen = new Set();
  const out = [];
  for (const val of rawValues) {
    if (!val) continue;
    for (const part of String(val).split(/[,;\s]+/)) {
      const item = part.trim();
      if (!item) continue;
      const key = item.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out.join(',');
}

/**
 * Builds a minimal, case-insensitive Windows environment block using strict allowlisting.
 * Prevents leaking unrelated host secrets into child agent processes.
 */
export function buildSanitizedWindowsEnv({
  allowlist = ['SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'PATHEXT', 'PATH'],
  inheritUserEnv = false,
  forceUtf8Env = {},
  agentOverrides = {},
  taskRuntimeEnv = {},
  credentialRef = null,
}) {
  // Index parent process.env case-insensitively (Windows env keys are case-insensitive)
  const parentMap = new Map();
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      parentMap.set(k.toUpperCase(), { key: k, value: v });
    }
  }

  const out = {};
  const setCaseInsensitive = (k, v) => {
    if (v === undefined || v === null) return;
    const upper = k.toUpperCase();
    for (const existingKey of Object.keys(out)) {
      if (existingKey.toUpperCase() === upper) {
        delete out[existingKey];
      }
    }
    out[k] = String(v);
  };

  if (inheritUserEnv) {
    // Preserve full native Windows user environment so existing CLI skills, plugins,
    // MCP runtimes, and login sessions behave identically to running the native desktop app.
    for (const [, entry] of parentMap.entries()) {
      if (/^ELECTRON_/i.test(entry.key)) continue;
      setCaseInsensitive(entry.key, entry.value);
    }
  } else {
    for (const allowedKey of allowlist) {
      const found = parentMap.get(allowedKey.toUpperCase());
      if (found) {
        setCaseInsensitive(found.key, found.value);
      }
    }
  }

  for (const [k, v] of Object.entries(forceUtf8Env)) {
    setCaseInsensitive(k, v);
  }
  for (const [k, v] of Object.entries(agentOverrides)) {
    setCaseInsensitive(k, v);
  }
  for (const [k, v] of Object.entries(taskRuntimeEnv)) {
    setCaseInsensitive(k, v);
  }

  // Optional single-key credential injection by env var reference (never CLI argv!)
  if (credentialRef && typeof credentialRef === 'string') {
    const cred = parentMap.get(credentialRef.toUpperCase());
    if (cred) {
      setCaseInsensitive(cred.key, cred.value);
    }
  }

  // Always merge loopback + China-direct API domains into NO_PROXY while preserving
  // host proxy routing for overseas endpoints (OpenAI/ChatGPT/Anthropic/Google).
  const parentNoProxy = parentMap.get('NO_PROXY')?.value || '';
  const currentNoProxyKey = Object.keys(out).find((k) => k.toUpperCase() === 'NO_PROXY');
  const currentNoProxy = currentNoProxyKey ? out[currentNoProxyKey] : '';
  const mergedNoProxy = mergeNoProxyLists(
    DEFAULT_DIRECT_NO_PROXY.join(','),
    parentNoProxy,
    currentNoProxy
  );
  setCaseInsensitive('NO_PROXY', mergedNoProxy);

  return out;
}

/**
 * Decodes Windows child stdout/stderr bytes as UTF-8, with optional GB18030 fallback
 * for legacy CP936/GBK console utilities.
 */
export function decodeWindowsBytes(buf, encodingMode = 'utf-8') {
  if (!buf || buf.length === 0) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    if (encodingMode === 'gb18030-fallback') {
      try {
        return new TextDecoder('gb18030').decode(buf);
      } catch {
        // Fallback to lossy UTF-8
      }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
}

/**
 * Retrieves Windows process CreationDate in ISO-8601 UTC via CIM so crash recovery
 * can distinguish original process from a recycled PID.
 */
export async function getWindowsProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const psCmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [PSCustomObject]@{ pid=$p.ProcessId; name=$p.Name; creation=$p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { windowsHide: true, timeout: 5000 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export async function isSameWindowsProcessAlive(pid, expectedCreationIso = null) {
  const info = await getWindowsProcessInfo(pid);
  if (!info) return false;
  if (!expectedCreationIso || !info.creation) return true;
  const diffMs = Math.abs(Date.parse(info.creation) - Date.parse(expectedCreationIso));
  return Number.isFinite(diffMs) ? diffMs <= 3000 : true;
}

/**
 * Terminates a Windows process AND its entire descendant process tree using
 * native `taskkill.exe /PID <pid> /T /F`, then verifies termination.
 */
export async function killWindowsProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { killed: false, reason: 'invalid_pid' };
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 8000,
    });
    return { killed: true, reason: 'taskkill_ok' };
  } catch (err) {
    // Exit code 128 means process already exited
    const stderr = String(err?.stderr || err?.message || '');
    if (/not found|没有找到进程/i.test(stderr) || err?.code === 128) {
      return { killed: true, reason: 'already_exited' };
    }
    return { killed: false, reason: stderr.slice(0, 300) };
  }
}

/**
 * Runs a quick offline probe (e.g. --version) with shell:false and windowsHide:true.
 */
export function runProbeCommand({ executable, args = [], cwd, env, timeoutMs = 6000, encoding = 'utf-8' }) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];

    let child;
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, durationMs: Date.now() - start, output: String(err.message) });
      return;
    }

    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      if (child.pid) await killWindowsProcessTree(child.pid);
      resolve({ ok: false, exitCode: null, durationMs: Date.now() - start, output: 'Probe timed out' });
    }, timeoutMs);

    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, durationMs: Date.now() - start, output: String(err.message) });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = decodeWindowsBytes(Buffer.concat(stdoutChunks), encoding).trim();
      const errOut = decodeWindowsBytes(Buffer.concat(stderrChunks), encoding).trim();
      const combined = (out || errOut).split(/\r?\n/)[0] || '';
      resolve({
        ok: code === 0,
        exitCode: code,
        durationMs: Date.now() - start,
        output: combined.slice(0, 240),
      });
    });
  });
}
