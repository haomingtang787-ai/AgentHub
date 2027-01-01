import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * AgentHub 100% Standalone Model Pricing Catalog (USD per 1M tokens).
 * Zero external tool dependency — works identically on any Windows PC out of the box.
 * Priority order:
 *   1) User local custom overrides (`<data_dir>/pricing-overrides.json`, editable in AgentHub UI)
 *   2) AgentHub built-in catalog (this table, 65+ mainstream models with prefix fallback)
 */
const BUILTIN_PRICING = {
  // DeepSeek family (base peak rates; off-peak 50% discount applied dynamically by Beijing Time!)
  'deepseek-flash': { display_name: 'DeepSeek V4.1 Flash', input: 0.30, output: 1.20, cache_read: 0.006, cache_write: 0 },
  'deepseek-v4.1-flash': { display_name: 'DeepSeek V4.1 Flash', input: 0.30, output: 1.20, cache_read: 0.006, cache_write: 0 },
  'deepseek-v4-flash': { display_name: 'DeepSeek V4 Flash', input: 0.30, output: 1.20, cache_read: 0.006, cache_write: 0 },
  'deepseek-v4-pro': { display_name: 'DeepSeek V4 Pro', input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 0 },
  'deepseek-chat': { display_name: 'DeepSeek Chat', input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0 },
  'deepseek-reasoner': { display_name: 'DeepSeek Reasoner', input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0 },
  'deepseek-r1': { display_name: 'DeepSeek R1', input: 0.55, output: 2.19, cache_read: 0.14, cache_write: 0 },
  'deepseek-v3.2': { display_name: 'DeepSeek V3.2', input: 0.28, output: 0.42, cache_read: 0.028, cache_write: 0 },
  'deepseek-v3.1': { display_name: 'DeepSeek V3.1', input: 0.55, output: 1.67, cache_read: 0.055, cache_write: 0 },
  'deepseek-v3': { display_name: 'DeepSeek V3', input: 0.28, output: 1.11, cache_read: 0.028, cache_write: 0 },

  // GitHub Copilot / Microsoft MAI models
  'mai-code-2-flash': { display_name: 'MAI Code 2 Flash', input: 0.30, output: 1.20, cache_read: 0.03, cache_write: 0 },
  'raptor-mini': { display_name: 'Raptor Mini', input: 0.20, output: 0.80, cache_read: 0.02, cache_write: 0 },
  'gpt-4o': { display_name: 'GPT-4o', input: 2.50, output: 10.0, cache_read: 1.25, cache_write: 0 },
  'gpt-4o-mini': { display_name: 'GPT-4o Mini', input: 0.15, output: 0.60, cache_read: 0.075, cache_write: 0 },
  'gpt-4.1-mini': { display_name: 'GPT-4.1 Mini', input: 0.40, output: 1.60, cache_read: 0.10, cache_write: 0 },

  // Anthropic Claude family
  'claude-opus-5-5': { display_name: 'Claude Opus 5.5', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'claude-sonnet-5-5': { display_name: 'Claude Sonnet 5.5', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'claude-opus-4-8': { display_name: 'Claude Opus 4.8', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'claude-opus-4-7': { display_name: 'Claude Opus 4.7', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'claude-opus-4-6': { display_name: 'Claude Opus 4.6', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'claude-opus-4-5': { display_name: 'Claude Opus 4.5', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'claude-opus-4': { display_name: 'Claude Opus 4', input: 15.0, output: 75.0, cache_read: 1.50, cache_write: 18.75 },
  'claude-sonnet-4-6': { display_name: 'Claude Sonnet 4.6', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'claude-sonnet-4-5': { display_name: 'Claude Sonnet 4.5', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'claude-sonnet-4': { display_name: 'Claude Sonnet 4', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'claude-haiku-4-5': { display_name: 'Claude Haiku 4.5', input: 1.0, output: 5.0, cache_read: 0.10, cache_write: 1.25 },
  'claude-fable-5': { display_name: 'Claude Fable 5', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'opus': { display_name: 'Claude Opus', input: 5.0, output: 25.0, cache_read: 0.50, cache_write: 6.25 },
  'sonnet': { display_name: 'Claude Sonnet', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },
  'haiku': { display_name: 'Claude Haiku', input: 1.0, output: 5.0, cache_read: 0.10, cache_write: 1.25 },
  'fable': { display_name: 'Claude Fable', input: 3.0, output: 15.0, cache_read: 0.30, cache_write: 3.75 },

  // OpenAI / Codex family
  'gpt-6': { display_name: 'GPT-6', input: 2.50, output: 15.0, cache_read: 0.25, cache_write: 0 },
  'gpt-5.4': { display_name: 'GPT-5.4', input: 2.50, output: 15.0, cache_read: 0.25, cache_write: 0 },
  'gpt-5.3-codex': { display_name: 'GPT-5.3 Codex', input: 1.75, output: 14.0, cache_read: 0.175, cache_write: 0 },
  'gpt-5.2-codex': { display_name: 'GPT-5.2 Codex', input: 1.75, output: 14.0, cache_read: 0.175, cache_write: 0 },
  'gpt-5-codex': { display_name: 'GPT-5 Codex', input: 1.25, output: 10.0, cache_read: 0.125, cache_write: 0 },
  'gpt-5': { display_name: 'GPT-5', input: 1.25, output: 10.0, cache_read: 0.125, cache_write: 0 },
  'gpt-5-mini': { display_name: 'GPT-5 Mini', input: 0.25, output: 2.0, cache_read: 0.025, cache_write: 0 },
  'gpt-4.1': { display_name: 'GPT-4.1', input: 2.0, output: 8.0, cache_read: 0.50, cache_write: 0 },
  'o3': { display_name: 'OpenAI o3', input: 2.0, output: 8.0, cache_read: 0.50, cache_write: 0 },
  'o4-mini': { display_name: 'OpenAI o4-mini', input: 1.10, output: 4.40, cache_read: 0.275, cache_write: 0 },

  // Google Gemini / Antigravity family
  'gemini-4-neon': { display_name: 'Gemini Neon', input: 3.0, output: 15.0, cache_read: 0.15, cache_write: 0 },
  'gemini-4-carbon': { display_name: 'Gemini Carbon', input: 1.25, output: 10.0, cache_read: 0.125, cache_write: 0 },
  'gemini-4-helium': { display_name: 'Gemini Helium', input: 0.50, output: 3.0, cache_read: 0.05, cache_write: 0 },
  'gemini-helium': { display_name: 'Gemini Helium', input: 0.50, output: 3.0, cache_read: 0.05, cache_write: 0 },
  'gemini-4-hydrogen': { display_name: 'Gemini Hydrogen', input: 0.15, output: 0.60, cache_read: 0.015, cache_write: 0 },
  'gemini-3.5-flash-lite': { display_name: 'Gemini 3.5 Flash Lite', input: 0.10, output: 0.40, cache_read: 0.01, cache_write: 0 },
  'gemini-2.5-pro': { display_name: 'Gemini 2.5 Pro', input: 1.25, output: 10.0, cache_read: 0.31, cache_write: 0 },
  'gemini-2.5-flash': { display_name: 'Gemini 2.5 Flash', input: 0.30, output: 2.50, cache_read: 0.075, cache_write: 0 },

  // Popular Chinese & OpenRouter providers
  'glm-5': { display_name: 'GLM-5', input: 1.0, output: 3.2, cache_read: 0.20, cache_write: 0 },
  'glm-4.7': { display_name: 'GLM-4.7', input: 0.60, output: 2.20, cache_read: 0.11, cache_write: 0 },
  'glm-4.6': { display_name: 'GLM-4.6', input: 0.60, output: 2.20, cache_read: 0.11, cache_write: 0 },
  'glm-4.5': { display_name: 'GLM-4.5', input: 0.55, output: 2.00, cache_read: 0.10, cache_write: 0 },
  'kimi-k2.5': { display_name: 'Kimi K2.5', input: 0.60, output: 2.50, cache_read: 0.15, cache_write: 0 },
  'kimi-k2': { display_name: 'Kimi K2', input: 0.60, output: 2.50, cache_read: 0.15, cache_write: 0 },
  'qwen3-coder': { display_name: 'Qwen3 Coder', input: 0.30, output: 1.20, cache_read: 0.06, cache_write: 0 },
  'qwen3-max': { display_name: 'Qwen3 Max', input: 1.20, output: 6.0, cache_read: 0.24, cache_write: 0 },
  'minimax-m4': { display_name: 'MiniMax M4', input: 0.30, output: 1.20, cache_read: 0.03, cache_write: 0 },
  'minimax-m2': { display_name: 'MiniMax M2', input: 0.30, output: 1.20, cache_read: 0.03, cache_write: 0 },
  'step-2': { display_name: 'Step-2', input: 0.50, output: 2.00, cache_read: 0.10, cache_write: 0 },
  'mimo-v2': { display_name: 'Xiaomi MiMo V2', input: 0.25, output: 1.00, cache_read: 0.05, cache_write: 0 },
  'grok-4': { display_name: 'Grok 4', input: 3.0, output: 15.0, cache_read: 0.75, cache_write: 0 },
};

const KNOWN_ENDPOINT_PROVIDERS = [
  { match: /(?:^|\.)deepseek\.com$/i, name: 'DeepSeek', category: 'cn_official', color: '#1E88E5', website: 'https://platform.deepseek.com' },
  { match: /(?:^|\.)anthropic\.com$/i, name: 'Anthropic Official', category: 'official', color: '#C2590A', website: 'https://console.anthropic.com' },
  { match: /(?:^|\.)openai\.com$/i, name: 'OpenAI Official', category: 'official', color: '#047857', website: 'https://platform.openai.com' },
  { match: /(?:^|\.)githubcopilot\.com$|(?:^|\.)github\.com$/i, name: 'GitHub Copilot', category: 'official', color: '#0969DA', website: 'https://github.com/settings/copilot' },
  { match: /(?:^|\.)openai\.azure\.com$|(?:^|\.)cognitiveservices\.azure\.com$/i, name: 'Azure OpenAI', category: 'enterprise', color: '#0078D4', website: 'https://ai.azure.com' },
  { match: /(?:^|\.)googleapis\.com$|(?:^|\.)google\.dev$/i, name: 'Google Official', category: 'official', color: '#4285F4', website: 'https://ai.google.dev' },
  { match: /(?:^|\.)openrouter\.ai$/i, name: 'OpenRouter', category: 'aggregator', color: '#6D28D9', website: 'https://openrouter.ai' },
  { match: /(?:^|\.)siliconflow\.(?:cn|com)$/i, name: '硅基流动 SiliconFlow', category: 'aggregator', color: '#4F46E5', website: 'https://siliconflow.cn' },
  { match: /(?:^|\.)stepfun\.(?:com|ai)$/i, name: '阶跃星辰 StepFun', category: 'cn_official', color: '#0EA5E9', website: 'https://platform.stepfun.com' },
  { match: /(?:^|\.)novita\.ai$/i, name: 'Novita AI', category: 'aggregator', color: '#7C3AED', website: 'https://novita.ai' },
  { match: /(?:^|\.)xiaomimimo\.com$/i, name: '小米 MiMo', category: 'cn_official', color: '#FF6900', website: 'https://platform.xiaomimimo.com' },
  { match: /(?:^|\.)88api\.(?:ai|net)$/i, name: '88API 中转', category: 'relay', color: '#0D9488', website: 'https://88api.ai' },
  { match: /(?:^|\.)zenmux\.ai$/i, name: 'ZenMux', category: 'aggregator', color: '#6366F1', website: 'https://zenmux.ai' },
  { match: /(?:^|\.)opencode\.ai$/i, name: 'OpenCode Go', category: 'aggregator', color: '#334155', website: 'https://opencode.ai' },
  { match: /(?:^|\.)openkodo\.(?:ai|dev)$/i, name: 'OpenKodo', category: 'aggregator', color: '#0891B2', website: 'https://openkodo.ai' },
  { match: /(?:^|\.)commandcode\.ai$/i, name: 'Command Code', category: 'aggregator', color: '#475569', website: 'https://commandcode.ai' },
  { match: /(?:^|\.)bigmodel\.cn$|(?:^|\.)z\.ai$/i, name: '智谱 GLM', category: 'cn_official', color: '#2563EB', website: 'https://open.bigmodel.cn' },
  { match: /(?:^|\.)moonshot\.cn$|(?:^|\.)moonshot\.ai$|(?:^|\.)kimi\.com$|(?:^|\.)kimi\.ai$/i, name: 'Kimi / Moonshot', category: 'cn_official', color: '#0F172A', website: 'https://platform.moonshot.cn' },
  { match: /(?:^|\.)aliyuncs\.com$/i, name: '阿里云百炼 Qwen', category: 'cn_official', color: '#EA580C', website: 'https://bailian.console.aliyun.com' },
  { match: /(?:^|\.)volces\.com$/i, name: '火山方舟 Volcengine', category: 'cn_official', color: '#0284C7', website: 'https://console.volcengine.com' },
  { match: /(?:^|\.)minimaxi\.com$|(?:^|\.)minimax\.(?:chat|cn|io)$/i, name: 'MiniMax', category: 'cn_official', color: '#E11D48', website: 'https://platform.minimaxi.com' },
  { match: /(?:^|\.)x\.ai$/i, name: 'xAI Grok', category: 'official', color: '#111827', website: 'https://x.ai' },
  { match: /(?:^|\.)groq\.com$/i, name: 'Groq', category: 'aggregator', color: '#F55036', website: 'https://console.groq.com' },
  { match: /(?:^|\.)together\.xyz$/i, name: 'Together AI', category: 'aggregator', color: '#2563EB', website: 'https://api.together.xyz' },
  { match: /(?:^|\.)fireworks\.ai$/i, name: 'Fireworks AI', category: 'aggregator', color: '#7C3AED', website: 'https://fireworks.ai' },
  { match: /^(?:127\.0\.0\.1|localhost|::1)$/i, name: '本地代理 / Local Proxy', category: 'local_proxy', color: '#64748B', website: null },
];

// Official Chinese statutory public holiday dates (YYYY-MM-DD, Beijing Time)
// DeepSeek bills ALL day as off-peak (50% off) on weekends and Chinese public holidays.
const DEFAULT_CN_HOLIDAYS = new Set([
  // 2026
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  // 2027 (State Council official weekday holidays included so DeepSeek bills 0.5x off-peak accurately)
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09', '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]);

/**
 * Evaluates DeepSeek official time-of-day pricing tier strictly in Beijing Time (UTC+8):
 * - Peak (1.0x): Mon-Fri (excluding Chinese public holidays), 09:00-12:00 & 14:00-18:00 CST (01:00-04:00 & 06:00-10:00 UTC)
 * - Off-Peak (0.5x, 50% off): All other weekday hours + all day Sat/Sun + Chinese public holidays
 */
export function resolveDeepSeekPricingTier(dateInput = new Date(), extraHolidays = []) {
  const ts = typeof dateInput === 'number'
    ? (Number.isFinite(dateInput) ? dateInput : Date.now())
    : (dateInput instanceof Date ? dateInput.getTime() : Date.parse(dateInput || '') || Date.now());
  const bj = new Date(ts + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  const hh = bj.getUTCHours();
  const mm = bj.getUTCMinutes();
  const dow = bj.getUTCDay(); // 0=Sun .. 6=Sat
  const dateStr = `${y}-${m}-${d}`;
  const timeStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;

  const isWeekend = dow === 0 || dow === 6;
  const isHoliday = DEFAULT_CN_HOLIDAYS.has(dateStr) || (Array.isArray(extraHolidays) && extraHolidays.includes(dateStr));
  const inPeakWindow = (hh >= 9 && hh < 12) || (hh >= 14 && hh < 18);
  const isPeak = !isWeekend && !isHoliday && inPeakWindow;

  return {
    tier: isPeak ? 'peak' : 'off_peak',
    multiplier: isPeak ? 1.0 : 0.5,
    label: isPeak ? '高峰原价' : '非高峰半价',
    discount_pct: isPeak ? 0 : 50,
    reason: isWeekend ? '周末全天半价' : isHoliday ? '法定节假日全天半价' : isPeak ? '工作日高峰时段 (09-12 / 14-18)' : '非高峰时段半价',
    bj_date: dateStr,
    bj_time: timeStr,
    schedule: '工作日 09:00-12:00 / 14:00-18:00 (北京时间) 为高峰原价，其余及周末/节假日半价',
  };
}

function isDeepSeekTarget({ providerHost, providerName }) {
  const h = String(providerHost || '').trim().toLowerCase();
  if (h) {
    return /(?:^|\.)deepseek\.com$/i.test(h);
  }
  return /^deepseek$/i.test(String(providerName || '').trim());
}

function parseHost(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function classifyProviderByUrl(rawUrl, fallbackOfficial) {
  if (!rawUrl || !String(rawUrl).trim()) {
    return { ...fallbackOfficial, base_url: fallbackOfficial.default_url || '', host: parseHost(fallbackOfficial.default_url || '') };
  }
  const host = parseHost(rawUrl);
  if (host) {
    for (const p of KNOWN_ENDPOINT_PROVIDERS) {
      if (p.match.test(host)) {
        return {
          name: p.name,
          category: p.category,
          color: p.color,
          website: p.website,
          base_url: rawUrl.trim(),
          host,
        };
      }
    }
    return {
      name: `自定义 API (${host})`,
      category: 'custom',
      color: '#475569',
      website: null,
      base_url: rawUrl.trim(),
      host,
    };
  }
  return { ...fallbackOfficial, base_url: rawUrl.trim(), host: null };
}

export function stripTomlComment(rawLine) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

function parseCodexTomlProviders(tomlText) {
  const result = {
    profile: '',
    model_provider: '',
    model: '',
    model_reasoning_effort: '',
    providers: {},
    profiles: {},
  };
  let curSection = null;
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      curSection = secMatch[1].trim();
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
      if (key === 'profile') result.profile = val;
      else if (key === 'model_provider') result.model_provider = val;
      else if (key === 'model') result.model = val;
      else if (key === 'model_reasoning_effort') result.model_reasoning_effort = val;
    } else if (curSection.startsWith('model_providers.')) {
      const provKey = curSection.slice('model_providers.'.length).replace(/^["']|["']$/g, '');
      if (!result.providers[provKey]) result.providers[provKey] = {};
      if (key === 'name' || key === 'base_url' || key === 'wire_api' || key === 'env_key') {
        result.providers[provKey][key] = val;
      }
      if (key === 'experimental_bearer_token' || key === 'env_key') {
        result.providers[provKey].has_auth = Boolean(val);
      }
    } else if (curSection.startsWith('profiles.')) {
      const profKey = curSection.slice('profiles.'.length).replace(/^["']|["']$/g, '');
      if (!result.profiles[profKey]) result.profiles[profKey] = {};
      if (['model_provider', 'model', 'model_reasoning_effort'].includes(key)) {
        result.profiles[profKey][key] = val;
      }
    }
  }
  // Apply active [profiles.<name>] overrides if configured
  if (result.profile && result.profiles[result.profile]) {
    const pf = result.profiles[result.profile];
    if (pf.model_provider) result.model_provider = pf.model_provider;
    if (pf.model) result.model = pf.model;
    if (pf.model_reasoning_effort) result.model_reasoning_effort = pf.model_reasoning_effort;
  }
  return result;
}

function detectLocalFreeEndpoint(rawUrl, providerKey = '') {
  const pk = String(providerKey || '').toLowerCase();
  if (pk === 'ollama') return { isLocalFree: true, name: 'Ollama (本地模型)' };
  if (pk === 'lmstudio' || pk === 'lm-studio') return { isLocalFree: true, name: 'LM Studio (本地模型)' };
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = u.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1') {
      if (u.port === '11434') return { isLocalFree: true, name: 'Ollama (本地模型)' };
      if (u.port === '1234') return { isLocalFree: true, name: 'LM Studio (本地模型)' };
    }
  } catch { /* ignore */ }
  return { isLocalFree: false, name: null };
}

function stripJsonc(text) {
  return String(text || '').replace(/^\uFEFF/, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Inspects DSH native profiles (`~/.dsh/profiles/{desktop,web,headless}/cordis.patch.yml`)
 * and `$DSH_HOME/.credentials.yaml` (ONLY structure/flags — never returns secret values).
 */
export function inspectDshLocalConfig(home) {
  const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
    ? process.env.DSH_HOME
    : path.win32.join(home, '.dsh');
  const result = {
    dsh_home: dshHome,
    exists: fs.existsSync(dshHome),
    provider: '',
    model: '',
    base_url: '',
    has_account_grant: false,
    account_issuer: '',
    has_api_key: Boolean(process.env.DEEPSEEK_API_KEY),
    profile_source: '',
  };
  if (!result.exists) return result;

  // Check ~/.dsh/.credentials.yaml for deepseek-account-platform/default OAuth grant
  const credPath = path.win32.join(dshHome, '.credentials.yaml');
  if (fs.existsSync(credPath)) {
    try {
      const lines = fs.readFileSync(credPath, 'utf8').split(/\r?\n/);
      let inTarget = false;
      let targetIndent = -1;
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
        if (tm && tm[1].trim()) result.has_account_grant = true;
        const im = trimmed.match(/^issuer\s*:\s*['"]?([^'"]+)['"]?$/);
        if (im && im[1].trim()) result.account_issuer = im[1].trim();
      }
    } catch { /* ignore */ }
  }

  // Read active default model & provider from web/desktop/headless cordis.patch.yml
  for (const prof of ['desktop', 'web', 'headless', 'acp']) {
    const patchPath = path.win32.join(dshHome, 'profiles', prof, 'cordis.patch.yml');
    if (!fs.existsSync(patchPath)) continue;
    try {
      const raw = fs.readFileSync(patchPath, 'utf8');
      const idx = raw.indexOf('agent-default-model');
      if (idx !== -1) {
        const snippet = raw.slice(idx, idx + 450);
        const pm = snippet.match(/\bprovider\s*:\s*['"]?([A-Za-z0-9_.-]+)['"]?/);
        const mm = snippet.match(/\bmodel\s*:\s*['"]?([A-Za-z0-9_.:/-]+)['"]?/);
        if (pm && !result.provider) result.provider = pm[1].trim();
        if (mm && !result.model) result.model = mm[1].trim();
        if (pm || mm) result.profile_source = `dsh-profile-${prof}`;
      }
      if (!result.base_url) {
        const bm = raw.match(/\b(?:baseUrl|base_url|apiBase)\s*:\s*['"]?(https?:\/\/[^\s'"]+)['"]?/i);
        if (bm) result.base_url = bm[1].trim();
      }
    } catch { /* ignore */ }
  }
  return result;
}

function inspectCopilotLocalConfig(home) {
  const copilotDir = path.win32.join(home, '.copilot');
  const out = {
    exists: fs.existsSync(copilotDir),
    model: '',
    base_url: String(process.env.COPILOT_PROVIDER_BASE_URL || '').trim(),
    source: 'copilot-native',
  };
  for (const fn of ['settings.json', 'config.json']) {
    const fp = path.win32.join(copilotDir, fn);
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(stripJsonc(fs.readFileSync(fp, 'utf8')));
      if (!out.model && typeof parsed.model === 'string' && parsed.model.trim()) {
        out.model = parsed.model.trim();
        out.source = `copilot-${fn}`;
      }
      if (!out.base_url && typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()) {
        out.base_url = parsed.baseUrl.trim();
      }
    } catch { /* ignore */ }
  }
  if (!out.model) {
    const dbPath = path.win32.join(copilotDir, 'session-store.db');
    if (fs.existsSync(dbPath)) {
      let db = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const hasTbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_usage_events'").get();
        if (hasTbl) {
          const row = db.prepare("SELECT model FROM assistant_usage_events WHERE model IS NOT NULL AND model != '' ORDER BY id DESC LIMIT 1").get();
          if (row?.model) {
            out.model = String(row.model).trim();
            out.source = 'copilot-session-db';
          }
        }
      } catch { /* ignore */ } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
  }
  return out;
}

export class ProviderPricingService {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.providers = {};
    this.overridesPath = path.win32.join(config.storage.data_dir, 'pricing-overrides.json');
    this.overrides = this.loadOverrides();
    this.lastConfigFingerprint = '';
  }

  computeConfigFingerprint() {
    const home = process.env.USERPROFILE || os.homedir();
    const dshHome = process.env.DSH_HOME || path.win32.join(home, '.dsh');
    const watchFiles = [
      path.win32.join(home, '.claude', 'settings.json'),
      path.win32.join(home, '.claude', '.credentials.json'),
      path.win32.join(home, '.codex', 'config.toml'),
      path.win32.join(home, '.codex', 'auth.json'),
      path.win32.join(home, '.copilot', 'config.json'),
      path.win32.join(home, '.copilot', 'settings.json'),
      path.win32.join(dshHome, '.credentials.yaml'),
      path.win32.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
      path.win32.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
      this.overridesPath,
    ];
    return watchFiles
      .map((fp) => {
        try {
          const st = fs.statSync(fp);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return '0';
        }
      })
      .join('|');
  }

  /**
   * Fast (~0.05ms) hot-reload check: whenever the user edits ~/.codex/config.toml,
   * runs `codex login` / `claude login`, or switches API keys while AgentHub is open,
   * providers & billing mode update automatically without restarting AgentHub!
   */
  refreshIfChanged() {
    const fp = this.computeConfigFingerprint();
    if (!this.providers.claude || fp !== this.lastConfigFingerprint) {
      this.refresh();
      return true;
    }
    return false;
  }

  loadOverrides() {
    const defaults = {
      usd_to_cny: 7.2,
      display_currency: 'CNY', // 'CNY' | 'USD'
      deepseek_time_pricing: true, // Auto 50% off during DeepSeek off-peak hours (CST)
      cn_holidays: [],
      agent_multipliers: {}, // e.g. { claude: 1.0, codex: 1.0, dsh: 1.0 }
      custom_models: {}, // model_id -> { display_name, input, output, cache_read, cache_write }
      custom_balance_queries: {}, // agent_id -> { enabled, label, url, auth_header, auth_prefix, balance_path, used_path, total_path, currency, divisor }
    };
    try {
      if (fs.existsSync(this.overridesPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.overridesPath, 'utf8'));
        return {
          usd_to_cny: Number(parsed.usd_to_cny) > 0 ? Number(parsed.usd_to_cny) : 7.2,
          display_currency: parsed.display_currency === 'USD' ? 'USD' : 'CNY',
          deepseek_time_pricing: parsed.deepseek_time_pricing !== false,
          cn_holidays: Array.isArray(parsed.cn_holidays) ? parsed.cn_holidays : [],
          agent_multipliers: parsed.agent_multipliers && typeof parsed.agent_multipliers === 'object' ? parsed.agent_multipliers : {},
          custom_models: parsed.custom_models && typeof parsed.custom_models === 'object' ? parsed.custom_models : {},
          custom_balance_queries: parsed.custom_balance_queries && typeof parsed.custom_balance_queries === 'object' ? parsed.custom_balance_queries : {},
        };
      }
    } catch {
      // Ignore corrupt override file
    }
    return defaults;
  }

  saveOverrides(patch = {}) {
    const cur = this.loadOverrides();
    if (patch.usd_to_cny !== undefined && Number(patch.usd_to_cny) > 0) {
      cur.usd_to_cny = Number(Number(patch.usd_to_cny).toFixed(4));
    }
    if (patch.display_currency === 'CNY' || patch.display_currency === 'USD') {
      cur.display_currency = patch.display_currency;
    }
    if (patch.deepseek_time_pricing !== undefined) {
      cur.deepseek_time_pricing = Boolean(patch.deepseek_time_pricing);
    }
    if (Array.isArray(patch.cn_holidays)) {
      cur.cn_holidays = patch.cn_holidays.map((s) => String(s).trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
    }
    if (patch.agent_multipliers && typeof patch.agent_multipliers === 'object') {
      for (const [k, v] of Object.entries(patch.agent_multipliers)) {
        const num = Number(v);
        if (num > 0 && num <= 100) cur.agent_multipliers[k] = num;
      }
    }
    if (patch.custom_models && typeof patch.custom_models === 'object') {
      for (const [modelId, cfg] of Object.entries(patch.custom_models)) {
        const key = String(modelId || '').trim().toLowerCase();
        if (!key) continue;
        if (cfg === null) {
          delete cur.custom_models[key];
        } else if (typeof cfg === 'object') {
          cur.custom_models[key] = {
            display_name: String(cfg.display_name || modelId).slice(0, 60),
            input: Math.max(0, Number(cfg.input) || 0),
            output: Math.max(0, Number(cfg.output) || 0),
            cache_read: Math.max(0, Number(cfg.cache_read) || 0),
            cache_write: Math.max(0, Number(cfg.cache_write) || 0),
          };
        }
      }
    }
    if (patch.custom_balance_queries && typeof patch.custom_balance_queries === 'object') {
      for (const [aid, cfg] of Object.entries(patch.custom_balance_queries)) {
        const key = String(aid || '').trim().toLowerCase();
        if (!key) continue;
        if (cfg === null || cfg.enabled === false && !cfg.url) {
          delete cur.custom_balance_queries[key];
        } else if (typeof cfg === 'object') {
          const urlStr = String(cfg.url || '').trim();
          if (urlStr && !/^https?:\/\//i.test(urlStr)) continue;
          cur.custom_balance_queries[key] = {
            enabled: cfg.enabled !== false && Boolean(urlStr),
            label: String(cfg.label || '').trim().slice(0, 48),
            url: urlStr.slice(0, 320),
            auth_header: String(cfg.auth_header || 'Authorization').trim().slice(0, 64),
            auth_prefix: cfg.auth_prefix === undefined ? 'Bearer ' : String(cfg.auth_prefix).slice(0, 32),
            balance_path: String(cfg.balance_path || 'data.total_available').trim().slice(0, 120),
            used_path: String(cfg.used_path || '').trim().slice(0, 120),
            total_path: String(cfg.total_path || '').trim().slice(0, 120),
            currency: String(cfg.currency || 'CNY').trim().toUpperCase().slice(0, 8) || 'CNY',
            divisor: Number(cfg.divisor) > 0 ? Number(cfg.divisor) : 1,
          };
        }
      }
    }
    fs.mkdirSync(path.win32.dirname(this.overridesPath), { recursive: true });
    fs.writeFileSync(this.overridesPath, JSON.stringify(cur, null, 2), 'utf8');
    this.overrides = cur;
    this.refresh();
    return this.getSummary();
  }

  lookupModelPricing(rawModelId) {
    const key = String(rawModelId || '').trim().toLowerCase();
    if (!key) return null;
    const strippedTier = key.replace(/-(?:tiered-)?(none|low|medium|high|xhigh|max)$/i, '');

    // 1. User custom override (highest priority — 100% standalone)
    if (this.overrides.custom_models[key]) {
      return { model_id: key, ...this.overrides.custom_models[key], source: 'user-override' };
    }
    if (strippedTier !== key && this.overrides.custom_models[strippedTier]) {
      return { model_id: strippedTier, ...this.overrides.custom_models[strippedTier], source: 'user-override' };
    }

    // 2. AgentHub standalone built-in pricing catalog (100% self-contained)
    if (BUILTIN_PRICING[key]) {
      return { model_id: key, ...BUILTIN_PRICING[key], source: 'agenthub-builtin' };
    }
    if (strippedTier !== key && BUILTIN_PRICING[strippedTier]) {
      return { model_id: strippedTier, ...BUILTIN_PRICING[strippedTier], source: 'agenthub-builtin' };
    }

    // Longest prefix match inside AgentHub's built-in catalog
    let bestKey = '';
    let bestEntry = null;
    for (const [k, v] of Object.entries(BUILTIN_PRICING)) {
      if ((key.startsWith(k) || strippedTier.startsWith(k)) && k.length > bestKey.length) {
        bestKey = k;
        bestEntry = { model_id: k, ...v, source: 'agenthub-builtin' };
      }
    }
    return bestEntry;
  }

  /**
   * Detects the REAL active provider, API endpoint, mapped upstream model, and unit pricing
   * for Claude, Codex, and Agy directly from each CLI's own native configs and environment variables.
   */
  refresh() {
    const home = process.env.USERPROFILE || os.homedir();
    this.overrides = this.loadOverrides();
    this.lastConfigFingerprint = this.computeConfigFingerprint();

    // ---- 1. Claude Code real provider, OAuth subscription & model mapping ----
    let claudeSettings = {};
    const claudeSettingsPath = path.win32.join(home, '.claude', 'settings.json');
    if (fs.existsSync(claudeSettingsPath)) {
      try { claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')); } catch { /* ignore */ }
    }
    let claudeCreds = {};
    const claudeCredsPath = path.win32.join(home, '.claude', '.credentials.json');
    if (fs.existsSync(claudeCredsPath)) {
      try { claudeCreds = JSON.parse(fs.readFileSync(claudeCredsPath, 'utf8')); } catch { /* ignore */ }
    }
    const cEnv = { ...(claudeSettings.env || {}), ...process.env };
    const claudeBaseUrl = String(cEnv.ANTHROPIC_BASE_URL || '').trim();
    const claudeHasApiKey = Boolean(cEnv.ANTHROPIC_AUTH_TOKEN || cEnv.ANTHROPIC_API_KEY);
    const claudeHasOAuth = Boolean(claudeCreds?.claudeAiOauth?.accessToken || claudeCreds?.claudeAiOauth?.refreshToken);
    const claudeIsThirdParty = Boolean(claudeBaseUrl && !/anthropic\.com/i.test(claudeBaseUrl));
    const claudeLocalFree = detectLocalFreeEndpoint(claudeBaseUrl);
    const claudeIsSubscription = !claudeIsThirdParty && !claudeHasApiKey && claudeHasOAuth;

    const claudeAliasMap = {
      opus: cEnv.ANTHROPIC_DEFAULT_OPUS_MODEL || cEnv.ANTHROPIC_MODEL || '',
      sonnet: cEnv.ANTHROPIC_DEFAULT_SONNET_MODEL || cEnv.ANTHROPIC_MODEL || '',
      haiku: cEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL || cEnv.ANTHROPIC_MODEL || '',
      fable: cEnv.ANTHROPIC_DEFAULT_FABLE_MODEL || cEnv.ANTHROPIC_MODEL || '',
    };
    const claudeAlias = String(claudeSettings.model || 'opus').trim().toLowerCase();
    const claudeActualModel = claudeAliasMap[claudeAlias] || cEnv.ANTHROPIC_MODEL || claudeSettings.model || 'claude-opus-4-6';
    const claudeBaseProv = classifyProviderByUrl(claudeBaseUrl, {
      name: claudeIsSubscription ? 'Claude 订阅 (OAuth)' : 'Anthropic Official',
      category: 'official',
      color: '#C2590A',
      website: 'https://console.anthropic.com',
      default_url: 'https://api.anthropic.com',
    });
    const claudeProvName = claudeLocalFree.isLocalFree ? claudeLocalFree.name : claudeBaseProv.name;
    const claudeMultiplier = Number(this.overrides.agent_multipliers.claude) || 1.0;

    // ---- 2. Codex CLI real provider, ChatGPT OAuth subscription & model (~/.codex/config.toml + auth.json) ----
    let codexParsed = { profile: '', model_provider: '', model: '', model_reasoning_effort: '', providers: {}, profiles: {} };
    const codexTomlPath = path.win32.join(home, '.codex', 'config.toml');
    if (fs.existsSync(codexTomlPath)) {
      try { codexParsed = parseCodexTomlProviders(fs.readFileSync(codexTomlPath, 'utf8')); } catch { /* ignore */ }
    }
    let codexAuth = {};
    const codexAuthPath = path.win32.join(home, '.codex', 'auth.json');
    if (fs.existsSync(codexAuthPath)) {
      try { codexAuth = JSON.parse(fs.readFileSync(codexAuthPath, 'utf8')); } catch { /* ignore */ }
    }
    const activeCodexBlock = codexParsed.providers[codexParsed.model_provider] || {};
    const codexBaseUrl = String(activeCodexBlock.base_url || process.env.OPENAI_BASE_URL || '').trim();
    const codexLocalFree = detectLocalFreeEndpoint(codexBaseUrl, codexParsed.model_provider);
    const codexIsThirdParty = Boolean(
      (codexBaseUrl && !/openai\.com/i.test(codexBaseUrl)) ||
      (codexParsed.model_provider && !/^openai$/i.test(codexParsed.model_provider))
    );
    const codexHasCustomApiKey = Boolean(
      activeCodexBlock.has_auth ||
      (activeCodexBlock.env_key && process.env[activeCodexBlock.env_key]) ||
      codexAuth.OPENAI_API_KEY ||
      process.env.OPENAI_API_KEY
    );
    const codexHasChatGptOAuth = Boolean(
      String(codexAuth.auth_mode || '').toLowerCase().includes('chatgpt') ||
      codexAuth.tokens?.access_token ||
      codexAuth.tokens?.id_token ||
      codexAuth.tokens?.refresh_token
    );
    // When using official OpenAI (no third-party base_url/provider) with ChatGPT OAuth login -> Subscription!
    const codexIsSubscription = !codexIsThirdParty && !codexLocalFree.isLocalFree && codexHasChatGptOAuth && !codexAuth.OPENAI_API_KEY && !process.env.OPENAI_API_KEY;
    const codexActualModel = codexParsed.model || 'gpt-5.3-codex';
    const codexBaseProv = classifyProviderByUrl(codexBaseUrl, {
      name: codexIsSubscription ? 'ChatGPT 订阅 (Codex)' : 'OpenAI Official',
      category: 'official',
      color: '#047857',
      website: codexIsSubscription ? 'https://chatgpt.com/codex/settings/usage' : 'https://platform.openai.com',
      default_url: codexIsSubscription ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com',
    });
    const codexProvName = codexLocalFree.isLocalFree
      ? codexLocalFree.name
      : (codexBaseProv.category === 'local_proxy' || codexBaseProv.category === 'custom')
        ? (activeCodexBlock.name || codexBaseProv.name)
        : codexBaseProv.name;
    const codexMultiplier = Number(this.overrides.agent_multipliers.codex) || 1.0;

    // ---- 3. Agy (Antigravity) provider ----
    const agyProvName = 'Google Antigravity';
    const agyMultiplier = Number(this.overrides.agent_multipliers.agy) || 1.0;

    // ---- 4. GitHub Copilot CLI provider (~/.copilot/config.json + session-store.db) ----
    const copilotInfo = inspectCopilotLocalConfig(home);
    const copilotIsThirdParty = Boolean(copilotInfo.base_url && !/github(?:copilot)?\.com/i.test(copilotInfo.base_url));
    const copilotBaseProv = classifyProviderByUrl(copilotInfo.base_url, {
      name: 'GitHub Copilot 订阅',
      category: 'official',
      color: '#0969DA',
      website: 'https://github.com/settings/copilot',
      default_url: 'https://api.githubcopilot.com',
    });
    const copilotMultiplier = Number(this.overrides.agent_multipliers.copilot) || 1.0;

    // ---- 5. DeepSeek Harness (DSH) provider (~/.dsh/.credentials.yaml + profiles/*/cordis.patch.yml) ----
    const dshInfo = inspectDshLocalConfig(home);
    const dshUsesAccount = dshInfo.provider === 'deepseek-account' || (!dshInfo.base_url && dshInfo.has_account_grant);
    const dshActualModel = dshInfo.model || 'deepseek-flash';
    const dshEffectiveUrl = dshInfo.base_url || (dshUsesAccount ? (dshInfo.account_issuer || 'https://platform.deepseek.com') : 'https://api.deepseek.com');
    const dshLocalFree = detectLocalFreeEndpoint(dshEffectiveUrl, dshInfo.provider);
    const dshBaseProv = classifyProviderByUrl(dshEffectiveUrl, {
      name: dshUsesAccount ? 'DeepSeek 平台账号 (DSH)' : 'DeepSeek API (DSH)',
      category: 'cn_official',
      color: '#0D9488',
      website: 'https://platform.deepseek.com',
      default_url: 'https://platform.deepseek.com',
    });
    const dshProvName = dshLocalFree.isLocalFree
      ? dshLocalFree.name
      : dshUsesAccount
        ? 'DeepSeek 平台账号 (DSH)'
        : dshBaseProv.name;
    const dshMultiplier = Number(this.overrides.agent_multipliers.dsh) || 1.0;

    const buildAgentProvider = ({
      agentId,
      providerName,
      category,
      color,
      baseUrl,
      host,
      wireFormat,
      isThirdParty,
      isLocalFree = false,
      authMode = 'api-key',
      cliDefaultModel,
      actualModel,
      aliasMap = null,
      authConfigured,
      costMultiplier,
      source,
      isSubscription = false,
    }) => {
      const unitPricing = isLocalFree
        ? { model_id: actualModel, display_name: actualModel, input: 0, output: 0, cache_read: 0, cache_write: 0, source: 'local-free' }
        : this.lookupModelPricing(actualModel);
      const isDs = !isLocalFree && isDeepSeekTarget({ providerHost: host, providerName, modelId: actualModel });
      const timeTier = (isDs && this.overrides.deepseek_time_pricing)
        ? resolveDeepSeekPricingTier(new Date(), this.overrides.cn_holidays)
        : null;
      const effMult = timeTier ? timeTier.multiplier : 1.0;

      return {
        agent_id: agentId,
        provider_name: providerName,
        category: isLocalFree ? 'local_free' : category,
        color,
        base_url: baseUrl,
        host,
        wire_format: wireFormat,
        config_source: source,
        auth_mode: authMode,
        is_third_party: isThirdParty,
        is_subscription: isSubscription,
        is_local_free: isLocalFree,
        cli_default_model: cliDefaultModel,
        actual_model: actualModel,
        alias_map: aliasMap,
        auth_configured: authConfigured,
        cost_multiplier: costMultiplier,
        detected_from: source,
        time_tier: timeTier,
        pricing: unitPricing
          ? {
              model_id: unitPricing.model_id,
              display_name: unitPricing.display_name,
              input_per_m_usd: unitPricing.input,
              output_per_m_usd: unitPricing.output,
              cache_read_per_m_usd: unitPricing.cache_read,
              cache_write_per_m_usd: unitPricing.cache_write,
              effective_input_per_m_usd: Number((unitPricing.input * effMult).toFixed(4)),
              effective_output_per_m_usd: Number((unitPricing.output * effMult).toFixed(4)),
              effective_cache_read_per_m_usd: Number((unitPricing.cache_read * effMult).toFixed(5)),
              input_per_m_cny: Number((unitPricing.input * this.overrides.usd_to_cny).toFixed(3)),
              output_per_m_cny: Number((unitPricing.output * this.overrides.usd_to_cny).toFixed(3)),
              cache_read_per_m_cny: Number((unitPricing.cache_read * this.overrides.usd_to_cny).toFixed(4)),
              effective_input_per_m_cny: Number((unitPricing.input * effMult * this.overrides.usd_to_cny).toFixed(3)),
              effective_output_per_m_cny: Number((unitPricing.output * effMult * this.overrides.usd_to_cny).toFixed(3)),
              effective_cache_read_per_m_cny: Number((unitPricing.cache_read * effMult * this.overrides.usd_to_cny).toFixed(4)),
              source: unitPricing.source,
            }
          : null,
      };
    };

    this.providers = {
      claude: buildAgentProvider({
        agentId: 'claude',
        providerName: claudeProvName,
        category: claudeBaseProv.category,
        color: claudeBaseProv.color,
        baseUrl: claudeBaseUrl || 'https://api.anthropic.com',
        host: claudeBaseProv.host || 'api.anthropic.com',
        wireFormat: 'anthropic',
        isThirdParty: claudeIsThirdParty,
        isSubscription: claudeIsSubscription,
        isLocalFree: claudeLocalFree.isLocalFree,
        authMode: claudeIsSubscription ? 'oauth-subscription' : (claudeLocalFree.isLocalFree ? 'local' : 'api-key'),
        cliDefaultModel: claudeSettings.model || 'opus',
        actualModel: claudeActualModel,
        aliasMap: claudeAliasMap,
        authConfigured: claudeHasApiKey || claudeHasOAuth || claudeLocalFree.isLocalFree,
        costMultiplier: claudeMultiplier,
        source: claudeIsSubscription ? 'claude-oauth' : (fs.existsSync(claudeSettingsPath) ? 'claude-settings' : 'env/default'),
      }),
      codex: buildAgentProvider({
        agentId: 'codex',
        providerName: codexProvName,
        category: codexBaseProv.category,
        color: codexBaseProv.color,
        baseUrl: codexBaseUrl || (codexIsSubscription ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com'),
        host: codexBaseProv.host || (codexIsSubscription ? 'chatgpt.com' : 'api.openai.com'),
        wireFormat: activeCodexBlock.wire_api || 'responses',
        isThirdParty: codexIsThirdParty,
        isSubscription: codexIsSubscription,
        isLocalFree: codexLocalFree.isLocalFree,
        authMode: codexIsSubscription ? 'chatgpt-oauth' : (codexLocalFree.isLocalFree ? 'local' : 'api-key'),
        cliDefaultModel: codexParsed.model || null,
        actualModel: codexActualModel,
        authConfigured: codexHasCustomApiKey || codexHasChatGptOAuth || codexLocalFree.isLocalFree,
        costMultiplier: codexMultiplier,
        source: codexIsSubscription ? 'codex-auth-oauth' : (fs.existsSync(codexTomlPath) ? 'codex-toml' : 'env/default'),
      }),
      agy: buildAgentProvider({
        agentId: 'agy',
        providerName: agyProvName,
        category: 'official',
        color: '#6D28D9',
        baseUrl: 'Google Antigravity Service',
        host: 'antigravity.google',
        wireFormat: 'agy-native',
        isThirdParty: false,
        isSubscription: true,
        authMode: 'agy-account',
        cliDefaultModel: 'gemini-4-neon-high',
        actualModel: 'gemini-4-neon-high',
        authConfigured: true,
        costMultiplier: agyMultiplier,
        source: 'agy-native',
      }),
      copilot: buildAgentProvider({
        agentId: 'copilot',
        providerName: copilotIsThirdParty ? copilotBaseProv.name : 'GitHub Copilot',
        category: copilotBaseProv.category,
        color: '#0969DA',
        baseUrl: copilotInfo.base_url || 'https://api.githubcopilot.com',
        host: copilotBaseProv.host || 'api.githubcopilot.com',
        wireFormat: 'copilot-native',
        isThirdParty: copilotIsThirdParty,
        isSubscription: !copilotIsThirdParty,
        authMode: copilotIsThirdParty ? 'byok-api-key' : 'github-copilot-oauth',
        cliDefaultModel: copilotInfo.model || 'gpt-4.1',
        actualModel: copilotInfo.model || 'gpt-4.1',
        authConfigured: copilotInfo.exists || copilotIsThirdParty,
        costMultiplier: copilotMultiplier,
        source: copilotInfo.source,
      }),
      dsh: buildAgentProvider({
        agentId: 'dsh',
        providerName: dshProvName,
        category: dshBaseProv.category,
        color: '#0D9488',
        baseUrl: dshEffectiveUrl,
        host: dshBaseProv.host || (dshUsesAccount ? 'platform.deepseek.com' : 'api.deepseek.com'),
        wireFormat: dshUsesAccount ? 'deepseek-account' : 'deepseek-api',
        isThirdParty: Boolean(dshInfo.base_url && !/deepseek\.com/i.test(dshInfo.base_url)),
        isSubscription: false,
        isLocalFree: dshLocalFree.isLocalFree,
        authMode: dshUsesAccount ? 'deepseek-account-oauth' : (dshLocalFree.isLocalFree ? 'local' : 'api-key'),
        cliDefaultModel: dshActualModel,
        actualModel: dshActualModel,
        authConfigured: dshInfo.has_account_grant || dshInfo.has_api_key || dshLocalFree.isLocalFree,
        costMultiplier: dshMultiplier,
        source: dshInfo.profile_source || (dshInfo.has_account_grant ? 'dsh-credentials' : 'dsh-default'),
      }),
    };

    return this.providers;
  }

  /**
   * Resolves the real upstream model actually executed for a given agent turn
   * (e.g. Claude alias `opus` -> `deepseek-flash` via `~/.claude/settings.json`).
   */
  resolveActualModel(agentId, modelOverride = '') {
    this.refreshIfChanged();
    const prov = this.providers[agentId];
    const ov = String(modelOverride || '').trim();
    if (agentId === 'claude') {
      if (ov) {
        const lower = ov.toLowerCase();
        if (prov?.alias_map?.[lower]) return prov.alias_map[lower];
        return ov;
      }
      return prov?.actual_model || 'claude-opus-4-6';
    }
    if (ov) return ov;
    if (prov?.actual_model) return prov.actual_model;
    if (agentId === 'codex') return 'gpt-5.3-codex';
    if (agentId === 'copilot') return 'gpt-4.1';
    if (agentId === 'dsh') return 'deepseek-flash';
    return 'gemini-4-neon-high';
  }

  /**
   * Computes exact real-world cost (USD + CNY) and throughput (tok/s + TTFT) for a completed agent turn.
   * Replaces inaccurate CLI-reported Anthropic/OpenAI pricing when routed via DeepSeek or custom APIs!
   */
  enrichTurnUsage({ agentId, modelOverride = '', usage = null, durationMs = null, ttftMs = null, timestamp = new Date() }) {
    this.refreshIfChanged();
    const prov = this.providers[agentId] || {};
    const actualModel = this.resolveActualModel(agentId, modelOverride);
    const unit = this.lookupModelPricing(actualModel);
    const multiplier = Number(prov.cost_multiplier) > 0 ? Number(prov.cost_multiplier) : 1.0;
    const fx = this.overrides.usd_to_cny || 7.2;

    const isDs = isDeepSeekTarget({ providerHost: prov.host, providerName: prov.provider_name, modelId: actualModel });
    const timeTier = (isDs && this.overrides.deepseek_time_pricing)
      ? resolveDeepSeekPricingTier(timestamp, this.overrides.cn_holidays)
      : null;
    const tierMultiplier = timeTier ? timeTier.multiplier : 1.0;

    const rawIn = Number(usage?.input_tokens || 0);
    const cacheRead = Number(usage?.cache_read_tokens ?? usage?.cached_input_tokens ?? 0);
    const cacheWrite = Number(usage?.cache_creation_tokens ?? 0);
    const outTok = Number(usage?.output_tokens || 0);
    const thinkTok = Number(usage?.thinking_tokens || 0);
    const semantics = usage?.input_token_semantics || (agentId === 'codex' ? 'openai' : 'anthropic');

    // OpenAI/Codex `input_tokens` includes `cached_input_tokens`; Copilot includes cache read + write; Anthropic/Agy/DSH separates them
    const nonCachedIn = semantics === 'copilot'
      ? Math.max(0, rawIn - cacheRead - cacheWrite)
      : semantics === 'openai'
        ? Math.max(0, rawIn - cacheRead)
        : rawIn;
    const totalBillableOut = outTok + thinkTok;

    let costUsd = null;
    if (unit && (nonCachedIn > 0 || cacheRead > 0 || cacheWrite > 0 || totalBillableOut > 0)) {
      const rawUsd =
        (nonCachedIn / 1e6) * unit.input +
        (cacheRead / 1e6) * unit.cache_read +
        (cacheWrite / 1e6) * unit.cache_write +
        (totalBillableOut / 1e6) * unit.output;
      costUsd = Number((rawUsd * tierMultiplier * multiplier).toFixed(6));
    } else if (typeof usage?.cost_usd === 'number' && !prov.is_third_party) {
      costUsd = Number(usage.cost_usd.toFixed(6));
    }

    const costCny = costUsd !== null ? Number((costUsd * fx).toFixed(5)) : null;

    // Throughput calculation: generation window = totalDuration - TTFT (falls back cleanly to totalDuration)
    const validTtft = Number.isFinite(ttftMs) && ttftMs > 0 && durationMs && ttftMs < durationMs ? Math.round(ttftMs) : null;
    const genMs = durationMs ? Math.max(250, validTtft ? durationMs - validTtft : durationMs) : null;
    const tokPerSec = genMs && totalBillableOut > 0
      ? Number((totalBillableOut / (genMs / 1000)).toFixed(1))
      : null;

    return {
      input_tokens: nonCachedIn,
      cache_read_tokens: cacheRead,
      cache_creation_tokens: cacheWrite,
      output_tokens: outTok,
      thinking_tokens: thinkTok,
      cost_usd: costUsd,
      cost_cny: costCny,
      cli_reported_cost_usd: typeof usage?.cost_usd === 'number' ? usage.cost_usd : null,
      ttft_ms: validTtft,
      tok_per_sec: tokPerSec,
      provider_name: prov.provider_name || agentId,
      provider_host: prov.host || null,
      actual_model: actualModel,
      pricing_model: unit?.model_id || null,
      pricing_source: unit?.source || 'unknown',
      pricing_tier: timeTier?.tier || null,
      tier_label: timeTier?.label || null,
      tier_multiplier: tierMultiplier,
      is_third_party: Boolean(prov.is_third_party),
      is_subscription: Boolean(prov.is_subscription),
      usd_to_cny: fx,
      cost_multiplier: multiplier,
      num_turns: usage?.num_turns ?? 1,
    };
  }

  getSummary() {
    return {
      mode: 'standalone',
      deepseek_tier_now: resolveDeepSeekPricingTier(new Date(), this.overrides.cn_holidays),
      overrides: this.overrides,
      providers: this.providers,
      builtin_models_count: Object.keys(BUILTIN_PRICING).length,
      custom_models_count: Object.keys(this.overrides.custom_models || {}).length,
    };
  }
}
