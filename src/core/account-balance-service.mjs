import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nowIso } from './ids.mjs';

const execFileAsync = promisify(execFile);

function hashKeyFingerprint(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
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

async function fetchJsonWithTimeout(url, headers, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      json: null,
      error: err?.name === 'AbortError' ? '查询超时' : (err?.message || '网络不可达'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Queries official provider balance APIs using the user's locally configured key.
 * NEVER returns, logs, or persists the API key/token!
 */
async function queryProviderBalance({ host, providerName, baseUrl, token }) {
  const h = String(host || '').toLowerCase();
  if (!token) {
    return { supported: false, ok: false, reason: '未检测到本地 API Key' };
  }

  // 1. DeepSeek Official (`GET https://api.deepseek.com/user/balance`)
  if (h.includes('deepseek.com')) {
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
    const infos = Array.isArray(res.json.balance_infos) ? res.json.balance_infos : [];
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

  // 2. Moonshot / Kimi (`GET <origin>/v1/users/me/balance`)
  if (h.includes('moonshot.cn') || h.includes('moonshot.ai')) {
    const origin = h.includes('moonshot.ai') ? 'https://api.moonshot.ai' : 'https://api.moonshot.cn';
    const res = await fetchJsonWithTimeout(`${origin}/v1/users/me/balance`, {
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
      currency: h.includes('moonshot.ai') ? 'USD' : 'CNY',
      total_balance: total,
      topped_up_balance: Number(d.cash_balance ?? 0),
      granted_balance: Number(d.voucher_balance ?? 0),
    };
  }

  // 3. SiliconFlow (`GET https://api.siliconflow.cn/v1/user/info`)
  if (h.includes('siliconflow.cn')) {
    const res = await fetchJsonWithTimeout('https://api.siliconflow.cn/v1/user/info', {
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
      provider_name: providerName || 'SiliconFlow',
      is_available: total > 0,
      currency: 'CNY',
      total_balance: total,
      topped_up_balance: Number(d.chargeBalance ?? 0),
      granted_balance: Number(d.balance ?? 0),
    };
  }

  // 4. OpenRouter (`GET https://openrouter.ai/api/v1/credits`)
  if (h.includes('openrouter.ai')) {
    const res = await fetchJsonWithTimeout('https://openrouter.ai/api/v1/credits', {
      Authorization: `Bearer ${token}`,
    });
    if (!res.ok || !res.json?.data) {
      return { supported: true, ok: false, reason: res.error || `OpenRouter 余额接口 HTTP ${res.status}` };
    }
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
    };
  }

  return {
    supported: false,
    ok: false,
    provider_name: providerName || h || 'API Provider',
    reason: `${providerName || '当前服务商'} 官方 API 密钥不支持直查余额`,
  };
}

/**
 * AccountBalanceService:
 * 100% standalone live account balance & Antigravity quota aggregator.
 * - Queries official API balance endpoints (DeepSeek, Moonshot, SiliconFlow, OpenRouter) using in-memory local keys
 * - Runs official `agy usage --json` CLI command for real Antigravity weekly & 5-hour quotas
 * - Never logs, persists, or exposes any credential/token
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
    let codexToken = '';
    const codexTomlPath = path.win32.join(home, '.codex', 'config.toml');
    if (fs.existsSync(codexTomlPath)) {
      try {
        codexToken = parseCodexActiveAuth(fs.readFileSync(codexTomlPath, 'utf8')).token;
      } catch { /* ignore */ }
    }
    if (!codexToken) {
      const codexAuthPath = path.win32.join(home, '.codex', 'auth.json');
      if (fs.existsSync(codexAuthPath)) {
        try {
          const a = JSON.parse(fs.readFileSync(codexAuthPath, 'utf8'));
          codexToken = String(a.OPENAI_API_KEY || a.api_key || '').trim();
        } catch { /* ignore */ }
      }
    }
    if (!codexToken) {
      codexToken = String(process.env.OPENAI_API_KEY || '').trim();
    }

    return { claude: claudeToken, codex: codexToken };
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

      // Quick summary values for status bar & cards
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
        const creds = this.readLocalCredentials();
        const home = process.env.USERPROFILE || os.homedir();

        // Separate subscription / local-free agents from pay-as-you-go API accounts cleanly
        const specialAccounts = [];
        const accountGroups = new Map();
        for (const aid of ['claude', 'codex']) {
          const prov = providers[aid];
          if (prov?.is_local_free) {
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
          if (prov?.is_subscription) {
            const subLimits = aid === 'codex' ? readLatestCodexSubscriptionRateLimits(home) : null;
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
                ? '已自动识别官方 OAuth 订阅，额度来自本机最近一次会话回报'
                : '已自动识别官方 OAuth 订阅登录（按订阅额度计费，不产生按量 API 扣费）',
            });
            continue;
          }
          const token = creds[aid] || '';
          const fp = hashKeyFingerprint(token) || `nokey_${aid}`;
          const groupKey = `${(prov?.host || 'unknown').toLowerCase()}::${fp}`;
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
            });
          } else {
            accountGroups.get(groupKey).agents.push(aid);
          }
        }

        const [rawApiResults, agyQuota] = await Promise.all([
          Promise.all(
            [...accountGroups.values()].map(async (g) => {
              const res = await queryProviderBalance({
                host: g.host,
                providerName: g.provider_name,
                baseUrl: g.base_url,
                token: g.token,
              });
              // Explicitly discard token before returning
              return {
                agents: [...g.agents],
                provider_name: res.provider_name || g.provider_name,
                host: g.host,
                color: g.color,
                billing_mode: 'api_key',
                key_count: 1,
                key_fingerprints: g.key_fingerprint ? [g.key_fingerprint] : [],
                ...res,
              };
            })
          ),
          this.queryAgyQuota(),
        ]);

        // Merge same-host accounts with identical balance snapshot (e.g. Claude & Codex using 2 API keys under the same DeepSeek account)
        const mergedApiMap = new Map();
        for (const acc of rawApiResults) {
          const mergeKey = acc.ok
            ? `${acc.host}::${acc.currency}::${acc.total_balance}::${acc.topped_up_balance}::${acc.granted_balance}`
            : `${acc.host}::err::${acc.agents.join(',')}`;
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
        const apiResults = [...mergedApiMap.values(), ...specialAccounts];

        const byAgent = {};
        for (const acc of apiResults) {
          for (const aid of acc.agents) {
            byAgent[aid] = acc;
          }
        }
        byAgent.agy = agyQuota;

        const result = {
          fetched_at: nowIso(),
          api_accounts: apiResults,
          agy_quota: agyQuota,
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
