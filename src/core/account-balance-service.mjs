import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { nowIso } from './ids.mjs';

const execFileAsync = promisify(execFile);

function hashKeyFingerprint(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

function parseNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function getByDotPath(obj, dotPath) {
  if (!obj || !dotPath) return undefined;
  const parts = String(dotPath).trim().split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(p)) cur = cur[Number(p)];
    else cur = cur[p];
  }
  return cur;
}

function parseCodexActiveAuth(tomlText) {
  let profile = '';
  let modelProvider = '';
  const providers = {};
  const profiles = {};
  let curSection = null;
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      curSection = sec[1].trim();
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!curSection) {
      if (key === 'profile') profile = val;
      else if (key === 'model_provider') modelProvider = val;
    } else if (curSection.startsWith('model_providers.')) {
      const pKey = curSection.slice('model_providers.'.length).replace(/^["']|["']$/g, '');
      if (!providers[pKey]) providers[pKey] = {};
      if (['base_url', 'experimental_bearer_token', 'env_key', 'name'].includes(key)) {
        providers[pKey][key] = val;
      }
    } else if (curSection.startsWith('profiles.')) {
      const pfKey = curSection.slice('profiles.'.length).replace(/^["']|["']$/g, '');
      if (!profiles[pfKey]) profiles[pfKey] = {};
      if (key === 'model_provider') profiles[pfKey][key] = val;
    }
  }
  if (profile && profiles[profile]?.model_provider) {
    modelProvider = profiles[profile].model_provider;
  }
  const active = providers[modelProvider] || {};
  let token = active.experimental_bearer_token || '';
  if (!token && active.env_key && process.env[active.env_key]) {
    token = process.env[active.env_key];
  }
  return {
    baseUrl: active.base_url || process.env.OPENAI_BASE_URL || '',
    token: String(token || '').trim(),
  };
}

/**
 * Reads DSH's shared platform login grant (`records["deepseek-account-platform/default"]`)
 * from `$DSH_HOME/.credentials.yaml` strictly in memory — NEVER logs or returns token to clients.
 */
function readDshAccountGrant(home) {
  const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
    ? process.env.DSH_HOME
    : path.win32.join(home, '.dsh');
  const credPath = path.win32.join(dshHome, '.credentials.yaml');
  if (!fs.existsSync(credPath)) return null;
  try {
    const lines = fs.readFileSync(credPath, 'utf8').split(/\r?\n/);
    let inTarget = false;
    let targetIndent = -1;
    let token = '';
    let issuer = '';
    for (const raw of lines) {
      if (!raw.trim() || raw.trim().startsWith('#')) continue;
      const indent = raw.match(/^(\s*)/)[1].length;
      const trimmed = raw.trim();
      if (!inTarget) {
        if (/^['"]?deepseek-account-platform\/default['"]?\s*:/.test(trimmed)) {
          inTarget = true;
          targetIndent = indent;
        }
        continue;
      }
      if (indent <= targetIndent) break;
      const tm = trimmed.match(/^token\s*:\s*['"]?([^'"]+)['"]?$/);
      if (tm) token = tm[1].trim();
      const im = trimmed.match(/^issuer\s*:\s*['"]?([^'"]+)['"]?$/);
      if (im) issuer = im[1].trim();
    }
    return token ? { token, issuer: issuer || 'https://platform.deepseek.com' } : null;
  } catch {
    return null;
  }
}

/**
 * Reads Claude Code's cached OAuth usage utilization (`~/.claude/.claude.json`)
 * written automatically by Claude Code's own `/usage` checks.
 */
function readClaudeCachedSubscriptionUsage(home) {
  const fp = path.win32.join(home, '.claude', '.claude.json');
  if (!fs.existsSync(fp)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const util = doc?.cachedUsageUtilization?.utilization;
    if (!util || typeof util !== 'object') return null;
    const buckets = [];
    const addWin = (raw, label, winId) => {
      const usedPct = parseNum(raw?.utilization);
      if (usedPct === null) return;
      const remPct = Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(1))));
      const resetIso = raw?.resets_at || null;
      buckets.push({
        window: winId,
        name: label,
        remaining_pct: remPct,
        reset_time: resetIso,
        reset_in: formatResetCountdown(resetIso),
      });
    };
    addWin(util.five_hour, '5 小时额度剩余', '5h');
    addWin(util.seven_day, '7 天额度剩余', 'weekly');
    if (buckets.length === 0) return null;
    const fetchedMs = parseNum(doc.cachedUsageUtilization.fetchedAtMs);
    return {
      updated_at: fetchedMs ? new Date(fetchedMs).toISOString() : null,
      buckets,
    };
  } catch {
    return null;
  }
}

/**
 * Reads the latest ChatGPT Codex subscription rate-limit snapshot (5h / weekly)
 * from Codex's own native local session JSONL logs when running in subscription mode.
 */
function readLatestCodexSubscriptionRateLimits(home) {
  const root = path.win32.join(home, '.codex', 'sessions');
  if (!fs.existsSync(root)) return null;
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length > 0 && files.length < 60) {
    const { dir, depth } = stack.pop();
    if (depth > 5) continue;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      const full = path.win32.join(dir, ent.name);
      if (ent.isDirectory()) stack.push({ dir: full, depth: depth + 1 });
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          files.push({ path: full, mtimeMs: st.mtimeMs });
        } catch { /* ignore */ }
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const f of files.slice(0, 6)) {
    try {
      const lines = fs.readFileSync(f.path, 'utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.includes('rate_limits')) continue;
        const o = JSON.parse(line);
        const rl = o?.payload?.rate_limits;
        if (rl && (rl.primary || rl.secondary)) {
          const toBucket = (raw, winLabel, winId) => {
            if (!raw || typeof raw.used_percent !== 'number') return null;
            const remPct = Math.max(0, Math.min(100, Number((100 - raw.used_percent).toFixed(1))));
            const resetIso = raw.resets_at ? new Date(Number(raw.resets_at) * 1000).toISOString() : null;
            return {
              window: winId,
              name: winLabel,
              remaining_pct: remPct,
              reset_time: resetIso,
              reset_in: formatResetCountdown(resetIso),
            };
          };
          const buckets = [
            toBucket(rl.primary, '5 小时额度剩余', '5h'),
            toBucket(rl.secondary, '每周额度剩余', 'weekly'),
          ].filter(Boolean);
          if (buckets.length > 0) {
            return { updated_at: new Date(f.mtimeMs).toISOString(), buckets };
          }
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

function formatResetCountdown(resetIso) {
  if (!resetIso) return '';
  const diffMs = Date.parse(resetIso) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '即将刷新';
  const totalMin = Math.round(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hrs = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hrs}小时后刷新`;
  if (hrs > 0) return `${hrs}小时${mins}分后刷新`;
  return `${Math.max(1, mins)}分钟后刷新`;
}

/**
 * Executes Windows `curl.exe` passing sensitive headers ONLY via stdin (`-K -`),
 * so API keys and auth tokens NEVER appear in process argv, task manager, or logs.
 */
function curlJsonViaStdin(url, headers = {}, { timeoutSec = 8, direct = true, noRedirect = false } = {}) {
  return new Promise((resolve) => {
    const args = [
      '-sS',
      '--ssl-no-revoke',
      '--max-time', String(timeoutSec),
      '-A', 'Mozilla/5.0 AgentHub/1.2',
      '-w', '\n__HTTP_STATUS__:%{http_code}',
      '-K', '-',
    ];
    if (direct) args.push('--noproxy', '*');
    if (!noRedirect) args.push('-L');
    args.push(url);

    const safeCfg = Object.entries({ Accept: 'application/json', ...headers })
      .filter(([k, v]) => k && v !== undefined && v !== null)
      .map(([k, v]) => {
        const cleanVal = String(v).replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return `header = "${k}: ${cleanVal}"`;
      })
      .join('\n');

    const child = spawn('curl.exe', args, { windowsHide: true });
    const outChunks = [];
    let outBytes = 0;
    const errChunks = [];
    let errBytes = 0;
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve(res);
    };
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, status: 0, json: null, error: '查询超时' });
    }, (timeoutSec + 2) * 1000);
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdout.on('data', (d) => {
      outBytes += d.length;
      if (outBytes <= 2 * 1024 * 1024) outChunks.push(d);
    });
    child.stderr.on('data', (d) => {
      errBytes += d.length;
      if (errBytes <= 64 * 1024) errChunks.push(d);
    });
    child.on('error', (err) => finish({ ok: false, status: 0, json: null, error: err?.message || 'curl 不可用' }));
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const markerIdx = stdout.lastIndexOf('\n__HTTP_STATUS__:');
      let bodyText = stdout;
      let status = 0;
      if (markerIdx !== -1) {
        bodyText = stdout.slice(0, markerIdx);
        status = Number(stdout.slice(markerIdx + '\n__HTTP_STATUS__:'.length).trim()) || 0;
      }
      if (code !== 0 && status === 0) {
        finish({ ok: false, status: 0, json: null, error: (stderr || '网络连接失败').trim().slice(0, 140) });
        return;
      }
      let json = null;
      try { json = JSON.parse(bodyText.replace(/^\uFEFF/, '')); } catch { /* non-json */ }
      const ok = status >= 200 && status < 300 && json !== null;
      finish({
        ok,
        status,
        json,
        error: ok ? null : (status ? `HTTP ${status}` : '响应非 JSON'),
      });
    });
    try {
      child.stdin.end(safeCfg + '\n');
    } catch { /* ignore */ }
  });
}

/**
 * Windows proxy-resilient JSON GET helper:
 * 1) Native Node `fetch` first (fast, preserves TLS fingerprint for DeepSeek Platform & OAuth APIs)
 * 2) If transport fails or proxy intercepts with non-JSON HTML, retry via `curl.exe --noproxy *` (bypassing broken system proxy)
 * 3) Final fallback via `curl.exe` honoring system proxy (for overseas endpoints behind VPN)
 */
async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 7500, { noRedirect = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let fetchErr = '';
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: noRedirect ? 'manual' : 'follow',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* ignore */ }
    if (res.ok && json !== null) {
      return { ok: true, status: res.status, json };
    }
    // Auth / rate-limit / proxy-auth / redirect-blocked or structured error JSON -> don't retry across 3 transports
    if (res.status === 401 || res.status === 403 || res.status === 407 || res.status === 429
      || (noRedirect && res.status >= 300 && res.status < 400)
      || (res.status >= 400 && json !== null)) {
      return { ok: false, status: res.status, json, error: `HTTP ${res.status}` };
    }
    fetchErr = `HTTP ${res.status}`;
  } catch (err) {
    fetchErr = err?.name === 'AbortError' ? '查询超时' : (err?.message || '网络不可达');
  } finally {
    clearTimeout(timer);
  }

  // Fallback 1: Direct curl bypassing Windows system proxy (fixes domestic APIs when Clash/VPN HTTP proxy rejects them)
  const timeoutSec = Math.max(4, Math.ceil(timeoutMs / 1000));
  const directRes = await curlJsonViaStdin(url, headers, { timeoutSec, direct: true, noRedirect });
  if (directRes.ok || directRes.status === 401 || directRes.status === 403) {
    return directRes;
  }

  // Fallback 2: curl with system proxy (for overseas endpoints when direct is blocked)
  const proxyRes = await curlJsonViaStdin(url, headers, { timeoutSec, direct: false, noRedirect });
  if (proxyRes.ok || proxyRes.status === 401 || proxyRes.status === 403) {
    return proxyRes;
  }

  return {
    ok: false,
    status: directRes.status || proxyRes.status || 0,
    json: directRes.json || proxyRes.json || null,
    error: fetchErr || directRes.error || proxyRes.error || '网络不可达',
  };
}

function safeOriginFromUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

function safePathFromUrl(rawUrl) {
  try {
    return new URL(String(rawUrl || '').trim()).pathname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Executes a user-configured custom balance query (CC-Switch custom usage query style)
 * without ever evaluating untrusted JS code — uses safe JSON dot-path extraction.
 */
async function queryCustomBalanceEndpoint(customCfg, token, providerName) {
  if (!customCfg?.enabled || !customCfg?.url) return null;
  const headers = {};
  if (token && customCfg.auth_header) {
    headers[customCfg.auth_header] = `${customCfg.auth_prefix ?? 'Bearer '}${token}`;
  }
  const res = await fetchJsonWithTimeout(customCfg.url, headers, 8000);
  if (!res.ok || !res.json) {
    return {
      supported: true,
      ok: false,
      provider_name: customCfg.label || providerName || '自定义余额接口',
      reason: res.error || `自定义余额接口返回 HTTP ${res.status}`,
      query_source: 'custom',
    };
  }
  const divisor = Number(customCfg.divisor) > 0 ? Number(customCfg.divisor) : 1;
  const rawBal = parseNum(getByDotPath(res.json, customCfg.balance_path));
  const rawUsed = customCfg.used_path ? parseNum(getByDotPath(res.json, customCfg.used_path)) : null;
  const rawTotal = customCfg.total_path ? parseNum(getByDotPath(res.json, customCfg.total_path)) : null;

  let balance = rawBal !== null ? rawBal / divisor : null;
  if (balance === null && rawTotal !== null && rawUsed !== null) {
    balance = (rawTotal - rawUsed) / divisor;
  }
  if (balance === null || !Number.isFinite(balance)) {
    return {
      supported: true,
      ok: false,
      provider_name: customCfg.label || providerName || '自定义余额接口',
      reason: `接口已响应，但未从路径 "${customCfg.balance_path}" 解析到数字余额`,
      query_source: 'custom',
    };
  }
  return {
    supported: true,
    ok: true,
    provider_name: customCfg.label || providerName || '自定义余额接口',
    is_available: balance > 0,
    currency: customCfg.currency || 'CNY',
    total_balance: Number(balance.toFixed(4)),
    topped_up_balance: rawTotal !== null ? Number((rawTotal / divisor).toFixed(4)) : Number(balance.toFixed(4)),
    granted_balance: 0,
    used_balance: rawUsed !== null ? Number((rawUsed / divisor).toFixed(4)) : null,
    query_source: 'custom',
  };
}

/**
 * CC-Switch-grade universal balance & coding-plan quota query engine.
 * Supports:
 * - Pay-as-you-go APIs: DeepSeek, Moonshot/Kimi, SiliconFlow (.cn/.com), OpenRouter (/credits + /key fallback),
 *   StepFun, Novita AI, Xiaomi MiMo, 88API, plus generic NewAPI/OneAPI auto-probe
 * - Coding/Token Plans: Kimi For Coding, Zhipu GLM, MiniMax, OpenCode Go, MiMo Token Plan, OpenKodo
 * - User custom balance endpoints (dot-path extractor)
 * NEVER returns, logs, or persists the API key/token!
 */
async function queryProviderBalance({ host, providerName, baseUrl, token, customQuery = null }) {
  const h = String(host || '').toLowerCase();
  const urlPath = safePathFromUrl(baseUrl);
  const origin = safeOriginFromUrl(baseUrl);

  // 0. User-configured custom balance query takes highest priority
  if (customQuery?.enabled && customQuery?.url) {
    return queryCustomBalanceEndpoint(customQuery, token, providerName);
  }

  if (!token) {
    return { supported: false, ok: false, reason: '未检测到本地 API Key' };
  }

  // 1. DeepSeek Official (`GET https://api.deepseek.com/user/balance`)
  if (/(?:^|\.)deepseek\.com$/i.test(h)) {
    const res = await fetchJsonWithTimeout('https://api.deepseek.com/user/balance', {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json) {
      return {
        supported: true,
        ok: false,
        reason: res.error || `DeepSeek 余额接口返回 HTTP ${res.status}`,
      };
    }
    const rawInfos = Array.isArray(res.json.balance_infos) ? res.json.balance_infos : [];
    const nonEmpty = rawInfos.filter((b) => parseNum(b.total_balance) > 0);
    const infos = nonEmpty.length > 0 ? nonEmpty : rawInfos;
    const primary = infos.find((x) => x.currency === 'CNY') || infos[0] || null;
    return {
      supported: true,
      ok: true,
      provider_name: providerName || 'DeepSeek',
      is_available: Boolean(res.json.is_available),
      currency: primary?.currency || 'CNY',
      total_balance: Number(primary?.total_balance ?? 0),
      topped_up_balance: Number(primary?.topped_up_balance ?? 0),
      granted_balance: Number(primary?.granted_balance ?? 0),
      balance_infos: infos.map((b) => ({
        currency: b.currency,
        total_balance: Number(b.total_balance ?? 0),
        topped_up_balance: Number(b.topped_up_balance ?? 0),
        granted_balance: Number(b.granted_balance ?? 0),
      })),
    };
  }

  // 2. Kimi For Coding Plan (`GET https://api.kimi.{com,ai}/coding/v1/usages`)
  if ((h.endsWith('kimi.com') || h.endsWith('kimi.ai')) && urlPath.startsWith('/coding')) {
    const base = h.endsWith('kimi.ai') ? 'https://api.kimi.ai/coding/v1' : 'https://api.kimi.com/coding/v1';
    const res = await fetchJsonWithTimeout(`${base}/usages`, { Authorization: `Bearer ${token}` });
    if (!res.ok || !res.json) {
      return { supported: true, ok: false, reason: res.error || `Kimi Coding 额度接口 HTTP ${res.status}` };
    }
    const buckets = [];
    const limits = Array.isArray(res.json.limits) ? res.json.limits : [];
    const pushLimit = (item, fallbackLabel) => {
      if (!item) return;
      const d = item.detail || item;
      const lim = parseNum(d.limit ?? d.total);
      const rem = parseNum(d.remaining);
      const used = parseNum(d.used);
      let pct = null;
      if (lim > 0 && rem !== null) pct = Math.max(0, Math.min(100, Number(((rem / lim) * 100).toFixed(1))));
      else if (lim > 0 && used !== null) pct = Math.max(0, Math.min(100, Number((((lim - used) / lim) * 100).toFixed(1))));
      if (pct !== null) {
        buckets.push({
          window: item.window?.duration === 300 ? '5h' : 'weekly',
          name: fallbackLabel,
          remaining_pct: pct,
          reset_time: d.resetTime || null,
          reset_in: formatResetCountdown(d.resetTime),
        });
      }
    };
    if (res.json.usage) pushLimit(res.json.usage, '月度 / 周期额度剩余');
    for (const l of limits) pushLimit(l, l.scope || '窗口额度剩余');
    return {
      supported: true,
      ok: true,
      billing_mode: 'coding_plan',
      provider_name: 'Kimi For Coding',
      is_available: true,
      subscription_limits: { buckets },
      note: 'Kimi For Coding 套餐实时额度',
    };
  }

  // 3. Moonshot / Kimi Pay-as-you-go (`GET <origin>/v1/users/me/balance`)
  if (/(?:^|\.)moonshot\.(?:cn|ai)$/i.test(h)) {
    const apiOrigin = /(?:^|\.)moonshot\.ai$/i.test(h) ? 'https://api.moonshot.ai' : 'https://api.moonshot.cn';
    const res = await fetchJsonWithTimeout(`${apiOrigin}/v1/users/me/balance`, {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json?.data) {
      return { supported: true, ok: false, reason: res.error || `Moonshot 余额接口 HTTP ${res.status}` };
    }
    const d = res.json.data;
    const total = Number(d.available_balance ?? 0);
    return {
      supported: true,
      ok: true,
      provider_name: providerName || 'Moonshot / Kimi',
      is_available: total > 0,
      currency: /(?:^|\.)moonshot\.ai$/i.test(h) ? 'USD' : 'CNY',
      total_balance: total,
      topped_up_balance: Number(d.cash_balance ?? 0),
      granted_balance: Number(d.voucher_balance ?? 0),
    };
  }

  // 4. SiliconFlow CN & EN (`GET https://api.siliconflow.{cn,com}/v1/user/info`)
  if (/(?:^|\.)siliconflow\.(?:cn|com)$/i.test(h)) {
    const isCn = /(?:^|\.)siliconflow\.cn$/i.test(h);
    const res = await fetchJsonWithTimeout(`https://api.siliconflow.${isCn ? 'cn' : 'com'}/v1/user/info`, {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json?.data) {
      return { supported: true, ok: false, reason: res.error || `SiliconFlow 余额接口 HTTP ${res.status}` };
    }
    const d = res.json.data;
    const total = Number(d.totalBalance ?? d.balance ?? 0);
    return {
      supported: true,
      ok: true,
      provider_name: providerName || (isCn ? '硅基流动 SiliconFlow' : 'SiliconFlow (EN)'),
      is_available: total > 0,
      currency: isCn ? 'CNY' : 'USD',
      total_balance: total,
      topped_up_balance: Number(d.chargeBalance ?? 0),
      granted_balance: Number(d.balance ?? 0),
    };
  }

  // 5. OpenRouter (`GET /api/v1/credits` + automatic 403 fallback to `/api/v1/key`)
  if (/(?:^|\.)openrouter\.ai$/i.test(h)) {
    const res = await fetchJsonWithTimeout('https://openrouter.ai/api/v1/credits', {
      Authorization: `Bearer ${token}`,
    });
    if (res.ok && res.json?.data) {
      const d = res.json.data;
      const totalCredits = Number(d.total_credits ?? 0);
      const totalUsage = Number(d.total_usage ?? 0);
      const rem = Math.max(0, Number((totalCredits - totalUsage).toFixed(4)));
      return {
        supported: true,
        ok: true,
        provider_name: providerName || 'OpenRouter',
        is_available: rem > 0,
        currency: 'USD',
        total_balance: rem,
        topped_up_balance: totalCredits,
        granted_balance: 0,
        used_balance: totalUsage,
      };
    }
    if (res.status === 403) {
      const keyRes = await fetchJsonWithTimeout('https://openrouter.ai/api/v1/key', {
        Authorization: `Bearer ${token}`,
      });
      if (keyRes.ok && keyRes.json?.data) {
        const d = keyRes.json.data;
        const limRem = parseNum(d.limit_remaining);
        const limTot = parseNum(d.limit);
        const usage = parseNum(d.usage) ?? 0;
        return {
          supported: true,
          ok: true,
          provider_name: providerName || 'OpenRouter (Key)',
          is_available: limRem === null ? true : limRem > 0,
          currency: 'USD',
          total_balance: limRem !== null ? Number(limRem.toFixed(4)) : 0,
          topped_up_balance: limTot !== null ? Number(limTot.toFixed(4)) : 0,
          granted_balance: 0,
          used_balance: Number(usage.toFixed(4)),
          note: limRem === null ? `当前 Key 无硬上限，已消费 $${usage.toFixed(4)}` : undefined,
        };
      }
    }
    return { supported: true, ok: false, reason: res.error || `OpenRouter 余额接口 HTTP ${res.status}` };
  }

  // 6. StepFun (`GET https://api.stepfun.com/v1/accounts`)
  if (/(?:^|\.)stepfun\.(?:com|ai)$/i.test(h)) {
    const res = await fetchJsonWithTimeout('https://api.stepfun.com/v1/accounts', {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json) {
      return { supported: true, ok: false, reason: res.error || `StepFun 余额接口 HTTP ${res.status}` };
    }
    const total = parseNum(res.json.balance) ?? 0;
    return {
      supported: true,
      ok: true,
      provider_name: providerName || '阶跃星辰 StepFun',
      is_available: total > 0,
      currency: 'CNY',
      total_balance: total,
      topped_up_balance: parseNum(res.json.total_cash_balance) ?? total,
      granted_balance: parseNum(res.json.total_voucher_balance) ?? 0,
    };
  }

  // 7. Novita AI (`GET https://api.novita.ai/v3/user/balance`, unit = 0.0001 USD)
  if (/(?:^|\.)novita\.ai$/i.test(h)) {
    const res = await fetchJsonWithTimeout('https://api.novita.ai/v3/user/balance', {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json) {
      return { supported: true, ok: false, reason: res.error || `Novita AI 余额接口 HTTP ${res.status}` };
    }
    const avail = (parseNum(res.json.availableBalance) ?? 0) / 10000;
    const cash = (parseNum(res.json.cashBalance) ?? 0) / 10000;
    return {
      supported: true,
      ok: true,
      provider_name: providerName || 'Novita AI',
      is_available: avail > 0,
      currency: 'USD',
      total_balance: Number(avail.toFixed(4)),
      topped_up_balance: Number(cash.toFixed(4)),
      granted_balance: Number(Math.max(0, avail - cash).toFixed(4)),
    };
  }

  // 8. Zhipu GLM Coding Plan (`GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`, raw key without Bearer)
  if (h.endsWith('bigmodel.cn') || h.endsWith('z.ai')) {
    const zpOrigin = h.endsWith('z.ai') ? 'https://api.z.ai' : 'https://open.bigmodel.cn';
    const res = await fetchJsonWithTimeout(`${zpOrigin}/api/monitor/usage/quota/limit`, {
      Authorization: token,
      'Accept-Language': 'en-US,en',
    });
    if (res.ok && res.json?.data?.limits) {
      const buckets = (res.json.data.limits || [])
        .map((l) => {
          const pctUsed = parseNum(l.percentage);
          if (pctUsed === null) return null;
          const remPct = Math.max(0, Math.min(100, Number((100 - pctUsed).toFixed(1))));
          const rawTs = l.nextResetTime;
          const nTs = Number(rawTs);
          const dObj = Number.isFinite(nTs) && nTs > 0 ? new Date(nTs < 1e12 ? nTs * 1000 : nTs) : (rawTs ? new Date(rawTs) : null);
          const resetIso = dObj && Number.isFinite(dObj.getTime()) ? dObj.toISOString() : null;
          return {
            window: l.type === 'TOKENS_LIMIT' ? '5h' : 'weekly',
            name: l.type === 'TOKENS_LIMIT' ? '5 小时 Token 额度剩余' : '套餐周期额度剩余',
            remaining_pct: remPct,
            reset_time: resetIso,
            reset_in: formatResetCountdown(resetIso),
          };
        })
        .filter(Boolean);
      if (buckets.length > 0) {
        return {
          supported: true,
          ok: true,
          billing_mode: 'coding_plan',
          provider_name: '智谱 GLM Coding Plan',
          is_available: true,
          subscription_limits: { buckets },
          note: '智谱 GLM 官方套餐实时额度',
        };
      }
    }
    return { supported: true, ok: false, reason: res.error || `智谱 GLM 额度接口 HTTP ${res.status}` };
  }

  // 9. MiniMax Coding Plan (`GET https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains`)
  if (h.endsWith('minimaxi.com') || h.endsWith('minimax.cn') || h.endsWith('minimax.io')) {
    const mmHost = h.endsWith('minimax.io') ? 'api.minimax.io' : 'api.minimaxi.com';
    const res = await fetchJsonWithTimeout(`https://${mmHost}/v1/api/openplatform/coding_plan/remains`, {
      Authorization: `Bearer ${token}`,
    });
    if (res.ok && Array.isArray(res.json?.model_remains) && res.json.model_remains.length > 0) {
      const first = res.json.model_remains[0];
      const total = parseNum(first.current_interval_total_count) ?? 0;
      const used = parseNum(first.current_interval_usage_count) ?? 0;
      const remPct = total > 0 ? Math.max(0, Math.min(100, Number((((total - used) / total) * 100).toFixed(1)))) : 0;
      const rawEnd = first.end_time;
      const nEnd = Number(rawEnd);
      const dEnd = Number.isFinite(nEnd) && nEnd > 0 ? new Date(nEnd < 1e12 ? nEnd * 1000 : nEnd) : (rawEnd ? new Date(rawEnd) : null);
      const resetIso = dEnd && Number.isFinite(dEnd.getTime()) ? dEnd.toISOString() : null;
      return {
        supported: true,
        ok: true,
        billing_mode: 'coding_plan',
        provider_name: 'MiniMax Coding Plan',
        is_available: remPct > 0,
        subscription_limits: {
          buckets: [{
            window: '5h',
            name: `5 小时额度剩余 (${Math.max(0, total - used)}/${total})`,
            remaining_pct: remPct,
            reset_time: resetIso,
            reset_in: formatResetCountdown(resetIso),
          }],
        },
        note: 'MiniMax 官方 Coding Plan 实时额度',
      };
    }
    return { supported: true, ok: false, reason: res.error || `MiniMax 额度接口 HTTP ${res.status}` };
  }

  // 10. 88API (`GET {origin}/api/usage/token/`, 500000 = ¥1)
  if (origin && origin.startsWith('https://') && (h.endsWith('88api.ai') || h.endsWith('88api.net'))) {
    const res = await fetchJsonWithTimeout(`${origin}/api/usage/token/`, {
      Authorization: `Bearer ${token}`,
    });
    if (res.ok && res.json?.code === true && res.json?.data) {
      const d = res.json.data;
      const uq = d.user_quota;
      const availQuota = parseNum(uq?.total_available ?? d.total_available) ?? 0;
      const usedQuota = parseNum(uq?.total_used ?? d.total_used) ?? 0;
      const availCny = Number((availQuota / 500000).toFixed(4));
      const usedCny = Number((usedQuota / 500000).toFixed(4));
      return {
        supported: true,
        ok: true,
        provider_name: providerName || '88API',
        is_available: availCny > 0 || Boolean(d.unlimited_quota),
        currency: 'CNY',
        total_balance: availCny,
        topped_up_balance: availCny,
        granted_balance: 0,
        used_balance: usedCny,
      };
    }
    return { supported: true, ok: false, reason: res.error || `88API 余额接口 HTTP ${res.status}` };
  }

  // 11. Generic NewAPI / OneAPI / Relay Auto-Probe (for custom HTTPS third-party relays)
  if (origin && origin.startsWith('https://') && !/(?:anthropic|openai|googleapis|google|github)\.com$/i.test(h)) {
    // Try NewAPI `/api/usage/token/` first
    const newApiRes = await fetchJsonWithTimeout(`${origin}/api/usage/token/`, {
      Authorization: `Bearer ${token}`,
    }, 5500);
    if (newApiRes.ok && newApiRes.json?.code === true && newApiRes.json?.data) {
      const d = newApiRes.json.data;
      const uq = d.user_quota;
      const availQuota = parseNum(uq?.total_available ?? d.total_available);
      const usedQuota = parseNum(uq?.total_used ?? d.total_used) ?? 0;
      if (availQuota !== null) {
        const availCny = Number((availQuota / 500000).toFixed(4));
        return {
          supported: true,
          ok: true,
          provider_name: providerName || `NewAPI (${h})`,
          is_available: availCny > 0 || Boolean(d.unlimited_quota),
          currency: 'CNY',
          total_balance: availCny,
          topped_up_balance: availCny,
          granted_balance: 0,
          used_balance: Number((usedQuota / 500000).toFixed(4)),
          note: '已自动兼容 NewAPI/OneAPI 标准余额接口',
        };
      }
    }

    // Try classic OneAPI `/v1/dashboard/billing/subscription` + `/usage`
    const subRes = await fetchJsonWithTimeout(`${origin}/v1/dashboard/billing/subscription`, {
      Authorization: `Bearer ${token}`,
    }, 5500);
    const hardLimit = parseNum(subRes.json?.hard_limit_usd ?? subRes.json?.system_hard_limit_usd);
    if (subRes.ok && hardLimit !== null) {
      const now = new Date();
      const start = new Date(now.getTime() - 99 * 86400_000).toISOString().slice(0, 10);
      const end = new Date(now.getTime() + 86400_000).toISOString().slice(0, 10);
      const usageRes = await fetchJsonWithTimeout(
        `${origin}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`,
        { Authorization: `Bearer ${token}` },
        5500
      );
      const usedUsd = usageRes.ok && parseNum(usageRes.json?.total_usage) !== null
        ? Number((Number(usageRes.json.total_usage) / 100).toFixed(4))
        : 0;
      const remUsd = Math.max(0, Number((hardLimit - usedUsd).toFixed(4)));
      return {
        supported: true,
        ok: true,
        provider_name: providerName || `OneAPI (${h})`,
        is_available: remUsd > 0,
        currency: 'USD',
        total_balance: remUsd,
        topped_up_balance: Number(hardLimit.toFixed(4)),
        granted_balance: 0,
        used_balance: usedUsd,
        note: '已自动兼容 OneAPI Billing 接口',
      };
    }
  }

  return {
    supported: false,
    ok: false,
    provider_name: providerName || h || 'API Provider',
    reason: `${providerName || '当前服务商'} 未匹配官方余额接口（可在右上角「自定义余额接口」配置）`,
  };
}

/**
 * AccountBalanceService:
 * 100% standalone live account balance & quota aggregator covering ALL 5 local agents:
 * - Pay-as-you-go APIs (DeepSeek, Moonshot, SiliconFlow, OpenRouter, StepFun, Novita, 88API, NewAPI/OneAPI, Custom)
 * - Coding Plans (Kimi For Coding, Zhipu GLM, MiniMax)
 * - DeepSeek Harness (DSH) official platform wallet via ~/.dsh/.credentials.yaml
 * - GitHub Copilot live premium request & chat quota via `gh api /copilot_internal/user`
 * - Antigravity (Agy) weekly & 5h quota via `agy usage --json`
 * - Claude & Codex OAuth subscription quotas
 * NEVER logs, persists, or exposes any credential/token.
 */
export class AccountBalanceService {
  constructor({ discoveryService, providerPricingService, logger = null }) {
    this.discoveryService = discoveryService;
    this.providerPricingService = providerPricingService;
    this.logger = logger;
    this.cache = null;
    this.cacheAt = 0;
    this.cacheTtlMs = 60_000;
    this.inFlight = null;
  }

  readLocalCredentials() {
    const home = process.env.USERPROFILE || os.homedir();
    // 1. Claude Code token (~/.claude/settings.json + env)
    let claudeToken = '';
    const claudePath = path.win32.join(home, '.claude', 'settings.json');
    if (fs.existsSync(claudePath)) {
      try {
        const s = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
        claudeToken = String(s.env?.ANTHROPIC_AUTH_TOKEN || s.env?.ANTHROPIC_API_KEY || '').trim();
      } catch { /* ignore */ }
    }
    if (!claudeToken) {
      claudeToken = String(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '').trim();
    }

    // 2. Codex CLI token (~/.codex/config.toml + ~/.codex/auth.json + env)
    // Never fall back to OPENAI_API_KEY when an explicit custom non-OpenAI model_provider is active!
    let codexToken = '';
    let codexHasCustomProvider = false;
    const codexTomlPath = path.win32.join(home, '.codex', 'config.toml');
    if (fs.existsSync(codexTomlPath)) {
      try {
        const parsed = parseCodexActiveAuth(fs.readFileSync(codexTomlPath, 'utf8'));
        codexToken = parsed.token;
        codexHasCustomProvider = Boolean(parsed.baseUrl && !/(?:^|\.)openai\.com$/i.test(safeOriginFromUrl(parsed.baseUrl)?.replace(/^https?:\/\//i, '') || ''));
      } catch { /* ignore */ }
    }
    if (!codexToken && !codexHasCustomProvider) {
      const codexAuthPath = path.win32.join(home, '.codex', 'auth.json');
      if (fs.existsSync(codexAuthPath)) {
        try {
          const a = JSON.parse(fs.readFileSync(codexAuthPath, 'utf8').replace(/^\uFEFF/, ''));
          codexToken = String(a.OPENAI_API_KEY || a.api_key || '').trim();
        } catch { /* ignore */ }
      }
    }
    if (!codexToken && !codexHasCustomProvider) {
      codexToken = String(process.env.OPENAI_API_KEY || '').trim();
    }

    // 3. DSH (DeepSeek Harness) API key or official platform OAuth grant
    const dshGrant = readDshAccountGrant(home);
    const dshApiKey = String(process.env.DEEPSEEK_API_KEY || '').trim();

    // 4. Copilot BYOK key (if any)
    const copilotApiKey = String(process.env.COPILOT_PROVIDER_API_KEY || '').trim();

    return {
      claude: claudeToken,
      codex: codexToken,
      dsh: dshApiKey,
      dshGrant,
      copilot: copilotApiKey,
    };
  }

  /**
   * Queries DeepSeek Harness official account balance (`platform.deepseek.com`)
   * using the shared browser login grant in `~/.dsh/.credentials.yaml` (CC-Switch `dsh_account.rs` compatible).
   */
  async queryDshPlatformBalance(grant) {
    if (!grant?.token) {
      return {
        agents: ['dsh'],
        provider_name: 'DeepSeek Harness (@dsh)',
        host: 'platform.deepseek.com',
        color: '#0D9488',
        billing_mode: 'api_key',
        supported: true,
        ok: false,
        reason: '未检测到 ~/.dsh/.credentials.yaml 登录凭据或 DEEPSEEK_API_KEY',
      };
    }
    const cleanIssuer = String(grant.issuer || '').replace(/\/+$/, '');
    if (cleanIssuer !== 'https://platform.deepseek.com') {
      return {
        agents: ['dsh'],
        provider_name: 'DeepSeek Harness (@dsh)',
        host: cleanIssuer,
        color: '#0D9488',
        billing_mode: 'api_key',
        supported: true,
        ok: false,
        reason: 'DeepSeek 凭据 issuer 与官方平台不一致，请在 DSH 重新登录',
      };
    }
    const offsetSec = -new Date().getTimezoneOffset() * 60;
    const headers = {
      'x-dsh-auth-token': grant.token,
      'x-client-platform': 'web',
      'x-client-bundle-id': '',
      'x-client-locale': 'zh_CN',
      'x-client-timezone-offset': String(offsetSec),
      Accept: 'application/json',
    };
    const [summaryRes, profileRes] = await Promise.all([
      fetchJsonWithTimeout('https://platform.deepseek.com/api/v0/users/get_user_summary', headers, 8000, { noRedirect: true }),
      fetchJsonWithTimeout('https://platform.deepseek.com/auth-api/v0/users/current', headers, 8000, { noRedirect: true }),
    ]);

    if (summaryRes.status === 401 || summaryRes.json?.code === 40003) {
      return {
        agents: ['dsh'],
        provider_name: 'DeepSeek 平台账号 (DSH)',
        host: 'platform.deepseek.com',
        color: '#0D9488',
        billing_mode: 'api_key',
        supported: true,
        ok: false,
        reason: 'DSH 账号登录令牌已过期，请在 DeepSeek Harness 中重新登录',
      };
    }
    if (!summaryRes.ok || summaryRes.json?.code !== 0) {
      return {
        agents: ['dsh'],
        provider_name: 'DeepSeek 平台账号 (DSH)',
        host: 'platform.deepseek.com',
        color: '#0D9488',
        billing_mode: 'api_key',
        supported: true,
        ok: false,
        reason: summaryRes.error || `DeepSeek 平台接口异常 (code=${summaryRes.json?.code ?? summaryRes.status})`,
      };
    }

    const biz = summaryRes.json?.data?.biz_data || {};
    const normalWallets = Array.isArray(biz.normal_wallets) ? biz.normal_wallets : [];
    const bonusWallets = Array.isArray(biz.bonus_wallets) ? biz.bonus_wallets : [];
    const totalCosts = Array.isArray(biz.total_costs) ? biz.total_costs : [];

    const primaryNormal = normalWallets.find((w) => w.currency === 'CNY') || normalWallets[0] || { currency: 'CNY', balance: '0' };
    const currency = primaryNormal.currency || 'CNY';
    const normalBal = parseNum(primaryNormal.balance) ?? 0;
    const primaryBonus = bonusWallets.find((w) => w.currency === currency) || bonusWallets[0];
    const bonusBal = parseNum(primaryBonus?.balance) ?? 0;
    const totalBal = Number((normalBal + bonusBal).toFixed(4));
    const costEntry = totalCosts.find((c) => c.currency === currency) || totalCosts[0];
    const lifetimeCost = parseNum(costEntry?.amount);

    const profBiz = profileRes.ok && profileRes.json?.code === 0 ? profileRes.json?.data?.biz_data : null;
    const acctName = profBiz?.id_profile?.name || profBiz?.mobile || profBiz?.email || '';

    return {
      agents: ['dsh'],
      provider_name: 'DeepSeek 平台账号 (DSH)',
      host: 'platform.deepseek.com',
      color: '#0D9488',
      billing_mode: 'dsh_account',
      supported: true,
      ok: true,
      is_available: totalBal > 0,
      currency,
      total_balance: totalBal,
      topped_up_balance: Number(normalBal.toFixed(4)),
      granted_balance: Number(bonusBal.toFixed(4)),
      lifetime_cost: lifetimeCost !== null ? Number(lifetimeCost.toFixed(2)) : null,
      account_label: acctName || null,
      note: '来自 ~/.dsh 官方登录凭据直查 · 密钥仅内存鉴权不落盘',
    };
  }

  /**
   * Queries live GitHub Copilot subscription & premium-request quota via `gh api /copilot_internal/user`.
   * Zero secret files touched — relies purely on the user's already-authenticated `gh` CLI session.
   */
  async queryCopilotQuota() {
    const snap = this.discoveryService?.getSnapshot();
    const copilotInfo = snap?.agents?.copilot;
    const home = process.env.USERPROFILE || os.homedir();
    const hasCopilotDir = fs.existsSync(path.win32.join(home, '.copilot'));
    if (copilotInfo && !copilotInfo.installed && !hasCopilotDir) {
      return { installed: false, ok: false, reason: '本机未检测到 GitHub Copilot CLI' };
    }
    try {
      const { stdout } = await execFileAsync('gh', ['api', '/copilot_internal/user'], {
        encoding: 'utf8',
        timeout: 9000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim());
      const snaps = parsed?.quota_snapshots || {};
      const resetIso = parsed?.quota_reset_date_utc || parsed?.quota_reset_date || null;
      const resetIn = formatResetCountdown(resetIso);
      const buckets = [];

      const prem = snaps.premium_interactions;
      if (prem) {
        const pct = parseNum(prem.percent_remaining);
        const rem = parseNum(prem.quota_remaining ?? prem.remaining);
        const ent = parseNum(prem.entitlement);
        const used = parseNum(prem.credits_used);
        buckets.push({
          window: 'monthly',
          id: 'premium_interactions',
          name: prem.unlimited
            ? '高级请求 (无限制)'
            : ent
              ? `高级请求剩余 (${rem !== null ? rem.toFixed(rem % 1 === 0 ? 0 : 1) : '--'} / ${ent})`
              : '高级请求剩余',
          remaining_pct: prem.unlimited ? 100 : (pct !== null ? Number(pct.toFixed(1)) : 0),
          remaining_count: rem,
          entitlement: ent,
          used_count: used,
          unlimited: Boolean(prem.unlimited),
          reset_time: resetIso,
          reset_in: resetIn,
        });
      }
      if (snaps.chat) {
        buckets.push({
          window: 'chat',
          id: 'chat',
          name: snaps.chat.unlimited ? 'Chat 对话额度 (无限制)' : 'Chat 对话额度剩余',
          remaining_pct: snaps.chat.unlimited ? 100 : (parseNum(snaps.chat.percent_remaining) ?? 100),
          unlimited: Boolean(snaps.chat.unlimited),
          reset_time: resetIso,
          reset_in: snaps.chat.unlimited ? '' : resetIn,
        });
      }
      if (snaps.completions) {
        buckets.push({
          window: 'completions',
          id: 'completions',
          name: snaps.completions.unlimited ? '代码补全额度 (无限制)' : '代码补全额度剩余',
          remaining_pct: snaps.completions.unlimited ? 100 : (parseNum(snaps.completions.percent_remaining) ?? 100),
          unlimited: Boolean(snaps.completions.unlimited),
          reset_time: resetIso,
          reset_in: snaps.completions.unlimited ? '' : resetIn,
        });
      }

      const planLabel = [parsed?.copilot_plan, parsed?.access_type_sku].filter(Boolean).join(' · ') || 'GitHub Copilot';
      return {
        installed: true,
        ok: true,
        fetched_at: nowIso(),
        provider_name: 'GitHub Copilot',
        plan_name: parsed?.copilot_plan || 'individual',
        access_sku: parsed?.access_type_sku || '',
        plan_label: planLabel,
        reset_date: parsed?.quota_reset_date || null,
        reset_in: resetIn,
        summary: {
          premium_remaining_pct: prem ? (prem.unlimited ? 100 : parseNum(prem.percent_remaining)) : null,
          premium_remaining: prem ? parseNum(prem.quota_remaining ?? prem.remaining) : null,
          premium_entitlement: prem ? parseNum(prem.entitlement) : null,
          reset_in: resetIn,
        },
        buckets,
      };
    } catch (err) {
      return {
        installed: true,
        ok: false,
        fetched_at: nowIso(),
        provider_name: 'GitHub Copilot',
        reason: `查询 Copilot 额度失败（需本机已登录 gh CLI）: ${String(err?.message || '').slice(0, 120)}`,
        buckets: [],
      };
    }
  }

  async queryAgyQuota() {
    const snap = this.discoveryService?.getSnapshot();
    const agyInfo = snap?.agents?.agy;
    if (agyInfo && !agyInfo.installed) {
      return { installed: false, ok: false, reason: '本机未检测到 agy CLI', groups: [] };
    }
    const agyCmd = agyInfo?.resolved_command || 'agy.exe';
    try {
      const { stdout } = await execFileAsync(agyCmd, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(String(stdout || '').trim());
      const rawGroups = parsed?.command?.data?.groups || [];
      const groups = rawGroups.map((g) => ({
        name: g.name || 'Quota',
        description: g.description || '',
        buckets: (g.buckets || []).map((b) => {
          const frac = Number.isFinite(Number(b.remaining_fraction)) ? Number(b.remaining_fraction) : null;
          const pct = frac !== null ? Number((frac * 100).toFixed(1)) : null;
          return {
            id: b.id || '',
            name: b.name || '',
            window: b.window || '',
            remaining_fraction: frac,
            remaining_pct: pct,
            reset_time: b.reset_time || null,
            reset_in: formatResetCountdown(b.reset_time),
            description: b.description || '',
          };
        }),
      }));

      const geminiGroup = groups.find((g) => /gemini/i.test(g.name)) || groups[0] || null;
      const thirdPartyGroup = groups.find((g) => /claude|gpt/i.test(g.name)) || null;
      const geminiWeekly = geminiGroup?.buckets?.find((b) => b.window === 'weekly') || null;
      const gemini5h = geminiGroup?.buckets?.find((b) => b.window === '5h') || null;
      const tpWeekly = thirdPartyGroup?.buckets?.find((b) => b.window === 'weekly') || null;
      const tp5h = thirdPartyGroup?.buckets?.find((b) => b.window === '5h') || null;

      return {
        installed: true,
        ok: true,
        fetched_at: nowIso(),
        summary: {
          gemini_weekly_pct: geminiWeekly?.remaining_pct ?? null,
          gemini_weekly_reset: geminiWeekly?.reset_in || '',
          gemini_5h_pct: gemini5h?.remaining_pct ?? null,
          gemini_5h_reset: gemini5h?.reset_in || '',
          third_party_weekly_pct: tpWeekly?.remaining_pct ?? null,
          third_party_5h_pct: tp5h?.remaining_pct ?? null,
        },
        groups,
      };
    } catch (err) {
      return {
        installed: true,
        ok: false,
        fetched_at: nowIso(),
        reason: `查询 agy usage 失败: ${err?.message || '请确认已登录 agy'}`,
        groups: [],
      };
    }
  }

  async getBalances({ force = false } = {}) {
    if (!force && this.cache && Date.now() - this.cacheAt < this.cacheTtlMs) {
      return this.cache;
    }
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      try {
        this.providerPricingService?.refresh();
        const providers = this.providerPricingService?.providers || {};
        const customBalanceQueries = this.providerPricingService?.overrides?.custom_balance_queries || {};
        const creds = this.readLocalCredentials();
        const home = process.env.USERPROFILE || os.homedir();
        const snap = this.discoveryService?.getSnapshot();

        const specialAccounts = [];
        const accountGroups = new Map();

        // 1. Claude & Codex (pay-as-you-go API / Coding Plan / Official OAuth Subscription / Local Free)
        for (const aid of ['claude', 'codex']) {
          const prov = providers[aid];
          const customQ = customBalanceQueries[aid] || null;
          if (prov?.is_local_free && !customQ?.enabled) {
            specialAccounts.push({
              agents: [aid],
              provider_name: prov.provider_name,
              host: prov.host || 'localhost',
              color: prov.color || '#64748B',
              billing_mode: 'local_free',
              supported: true,
              ok: true,
              is_available: true,
              note: '本地免费模型运行，无云端 API 扣费',
            });
            continue;
          }
          if (prov?.is_subscription && !customQ?.enabled) {
            const subLimits = aid === 'codex'
              ? readLatestCodexSubscriptionRateLimits(home)
              : readClaudeCachedSubscriptionUsage(home);
            specialAccounts.push({
              agents: [aid],
              provider_name: prov.provider_name,
              host: prov.host || '',
              color: prov.color || '#047857',
              billing_mode: 'subscription',
              supported: true,
              ok: true,
              is_available: true,
              subscription_limits: subLimits,
              note: subLimits
                ? '已自动识别官方 OAuth 订阅，额度来自本机最近一次会话/缓存回报'
                : '已自动识别官方 OAuth 订阅登录（按订阅额度计费，不产生按量 API 扣费）',
            });
            continue;
          }
          const token = creds[aid] || '';
          const fp = hashKeyFingerprint(token) || `nokey_${aid}`;
          const customTag = customQ?.enabled ? `::custom:${customQ.url}` : '';
          const groupKey = `${(prov?.host || 'unknown').toLowerCase()}::${fp}${customTag}`;
          if (!accountGroups.has(groupKey)) {
            accountGroups.set(groupKey, {
              group_key: groupKey,
              agents: [aid],
              provider_name: prov?.provider_name || aid,
              host: prov?.host || '',
              base_url: prov?.base_url || '',
              color: prov?.color || '#1d4ed8',
              key_fingerprint: fp.startsWith('nokey_') ? null : fp,
              token,
              customQuery: customQ,
            });
          } else {
            accountGroups.get(groupKey).agents.push(aid);
          }
        }

        // 2. DSH (DeepSeek Harness): official platform account grant OR API key / custom query
        const dshInstalled = Boolean(snap?.agents?.dsh?.installed || providers.dsh?.auth_configured);
        const dshCustomQ = customBalanceQueries.dsh || null;
        let dshPromise = Promise.resolve(null);
        if (dshInstalled) {
          if (dshCustomQ?.enabled) {
            accountGroups.set('dsh::custom', {
              group_key: 'dsh::custom',
              agents: ['dsh'],
              provider_name: dshCustomQ.label || providers.dsh?.provider_name || 'DeepSeek Harness',
              host: providers.dsh?.host || 'platform.deepseek.com',
              base_url: providers.dsh?.base_url || '',
              color: '#0D9488',
              key_fingerprint: null,
              token: creds.dsh || '',
              customQuery: dshCustomQ,
            });
          } else if (providers.dsh?.auth_mode === 'deepseek-account-oauth' && creds.dshGrant) {
            dshPromise = this.queryDshPlatformBalance(creds.dshGrant);
          } else if (creds.dsh) {
            accountGroups.set('dsh::apikey', {
              group_key: 'dsh::apikey',
              agents: ['dsh'],
              provider_name: providers.dsh?.provider_name || 'DeepSeek Harness',
              host: providers.dsh?.host || 'api.deepseek.com',
              base_url: providers.dsh?.base_url || 'https://api.deepseek.com',
              color: '#0D9488',
              key_fingerprint: hashKeyFingerprint(creds.dsh),
              token: creds.dsh,
              customQuery: null,
            });
          } else {
            dshPromise = this.queryDshPlatformBalance(creds.dshGrant);
          }
        }

        // 3. Copilot: custom query / BYOK OR GitHub Copilot live quota (`gh api /copilot_internal/user`)
        const copilotInstalled = Boolean(snap?.agents?.copilot?.installed || providers.copilot?.auth_configured);
        const copilotCustomQ = customBalanceQueries.copilot || null;
        if (copilotCustomQ?.enabled) {
          accountGroups.set('copilot::custom', {
            group_key: 'copilot::custom',
            agents: ['copilot'],
            provider_name: copilotCustomQ.label || 'GitHub Copilot',
            host: providers.copilot?.host || 'api.githubcopilot.com',
            base_url: providers.copilot?.base_url || '',
            color: '#0969DA',
            key_fingerprint: null,
            token: creds.copilot || '',
            customQuery: copilotCustomQ,
          });
        }

        const [rawApiResults, dshResult, agyQuota, copilotQuota] = await Promise.all([
          Promise.all(
            [...accountGroups.values()].map(async (g) => {
              const res = await queryProviderBalance({
                host: g.host,
                providerName: g.provider_name,
                baseUrl: g.base_url,
                token: g.token,
                customQuery: g.customQuery,
              });
              return {
                agents: [...g.agents],
                provider_name: res.provider_name || g.provider_name,
                host: g.host,
                color: g.color,
                billing_mode: res.billing_mode || 'api_key',
                key_count: 1,
                key_fingerprints: g.key_fingerprint ? [g.key_fingerprint] : [],
                ...res,
              };
            })
          ),
          dshPromise,
          this.queryAgyQuota(),
          copilotInstalled && !copilotCustomQ?.enabled ? this.queryCopilotQuota() : Promise.resolve(null),
        ]);

        // Merge same-host API accounts with identical balance snapshot (e.g. Claude & Codex sharing DeepSeek API)
        const mergedApiMap = new Map();
        for (const acc of rawApiResults) {
          const mergeKey = acc.ok && acc.billing_mode === 'api_key'
            ? `${acc.host}::${acc.currency}::${acc.total_balance}::${acc.topped_up_balance}::${acc.granted_balance}`
            : `${acc.host}::${acc.billing_mode}::${acc.agents.join(',')}`;
          if (!mergedApiMap.has(mergeKey)) {
            mergedApiMap.set(mergeKey, acc);
          } else {
            const existing = mergedApiMap.get(mergeKey);
            for (const aid of acc.agents) {
              if (!existing.agents.includes(aid)) existing.agents.push(aid);
            }
            existing.key_count += acc.key_count;
            existing.key_fingerprints.push(...acc.key_fingerprints);
          }
        }

        const apiResults = [...mergedApiMap.values()];
        if (dshResult) apiResults.push(dshResult);
        apiResults.push(...specialAccounts);

        const byAgent = {};
        for (const acc of apiResults) {
          for (const aid of acc.agents) {
            byAgent[aid] = acc;
          }
        }
        byAgent.agy = agyQuota;
        if (copilotQuota) byAgent.copilot = copilotQuota;

        const result = {
          fetched_at: nowIso(),
          api_accounts: apiResults,
          agy_quota: agyQuota,
          copilot_quota: copilotQuota,
          by_agent: byAgent,
        };
        this.cache = result;
        this.cacheAt = Date.now();
        return result;
      } finally {
        this.inFlight = null;
      }
    })();

    return this.inFlight;
  }
}
