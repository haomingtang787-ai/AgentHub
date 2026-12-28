import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './ids.mjs';

const SECRET_PATTERNS = [
  { name: 'openai_key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'anthropic_key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'github_token', regex: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'bearer_token', regex: /(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi },
  { name: 'pem_private_key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: 'kv_secret', regex: /\b((?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?)([A-Za-z0-9._~/+=-]{8,})(["']?)/gi },
];

export function redactSecretsInText(input) {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: input ?? '', count: 0, matchedTypes: [] };
  }
  let text = input;
  let count = 0;
  const matchedTypes = new Set();

  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    text = text.replace(rule.regex, (...args) => {
      count += 1;
      matchedTypes.add(rule.name);
      if (rule.name === 'bearer_token') {
        return `${args[1]}[REDACTED:${rule.name}]`;
      }
      if (rule.name === 'kv_secret') {
        return `${args[1]}[REDACTED:${rule.name}]${args[3]}`;
      }
      return `[REDACTED:${rule.name}]`;
    });
  }

  return { text, count, matchedTypes: [...matchedTypes] };
}

export function redactSecretsDeep(value) {
  let totalCount = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = redactSecretsInText(v);
      totalCount += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return { value: walk(value), count: totalCount };
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export class JsonlLogger {
  constructor({ logsDir, level = 'info', maxFileBytes = 10485760, maxFiles = 5, mirrorStdout = true }) {
    this.logsDir = logsDir;
    this.levelNum = LEVELS[level] ?? LEVELS.info;
    this.maxFileBytes = maxFileBytes;
    this.maxFiles = maxFiles;
    this.mirrorStdout = mirrorStdout;
    this.logFile = path.win32.join(logsDir, 'gateway.jsonl');
    fs.mkdirSync(logsDir, { recursive: true });
  }

  rotateIfNeeded() {
    try {
      if (!fs.existsSync(this.logFile)) return;
      const st = fs.statSync(this.logFile);
      if (st.size < this.maxFileBytes) return;

      for (let i = this.maxFiles - 1; i >= 1; i -= 1) {
        const src = `${this.logFile}.${i}`;
        const dst = `${this.logFile}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      fs.renameSync(this.logFile, `${this.logFile}.1`);
    } catch {
      // Best-effort log rotation; never crash gateway
    }
  }

  write(level, msg, fields = {}) {
    if ((LEVELS[level] ?? 20) < this.levelNum) return;
    const redactedMsg = redactSecretsInText(String(msg));
    const redactedFields = redactSecretsDeep(fields);
    const entry = {
      ts: nowIso(),
      level,
      msg: redactedMsg.text,
      ...redactedFields.value,
    };
    const line = JSON.stringify(entry);
    this.rotateIfNeeded();
    try {
      fs.appendFileSync(this.logFile, `${line}\n`, 'utf8');
    } catch {
      // Never crash gateway on transient log I/O or teardown directory removal
    }
    if (this.mirrorStdout) {
      const stream = level === 'error' ? process.stderr : process.stdout;
      stream.write(`[${entry.ts}] [${level.toUpperCase()}] ${entry.msg}\n`);
    }
  }

  debug(msg, fields) { this.write('debug', msg, fields); }
  info(msg, fields) { this.write('info', msg, fields); }
  warn(msg, fields) { this.write('warn', msg, fields); }
  error(msg, fields) { this.write('error', msg, fields); }
}
