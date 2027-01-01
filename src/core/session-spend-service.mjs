import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { resolveDeepSeekPricingTier } from './provider-pricing.mjs';

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object' && (c.type === 'text' || c.type === 'input_text' || c.type === 'output_text')) {
          return String(c.text || '');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function cleanUserTitle(raw) {
  const s = String(raw || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '(无标题会话)';
  return s.length > 64 ? `${s.slice(0, 64)}…` : s;
}

function bjDateKey(tsMs) {
  const bj = new Date(tsMs + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function walkFilesBounded(rootDir, ext, maxFiles = 180, maxDepth = 5) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && results.length < maxFiles * 3) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      const full = path.win32.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(ext)) {
        try {
          const st = fs.statSync(full);
          results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* ignore */ }
      }
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

/**
 * Decompresses DSH's concatenated multi-frame `.jsonl.zstd` logs using Node's native `zlib.zstdDecompressSync`,
 * with automatic frame-by-frame recovery if a live session has an incomplete trailing frame.
 */
function decompressDshZstdToText(buf) {
  if (!buf || buf.length === 0) return '';
  if (typeof zlib.zstdDecompressSync !== 'function') return '';
  try {
    return zlib.zstdDecompressSync(buf).toString('utf8');
  } catch {
    // Frame-by-frame fallback (zstd magic = 0x28 0xB5 0x2F 0xFD)
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    const chunks = [];
    let pos = buf.indexOf(magic, 0);
    while (pos !== -1) {
      const next = buf.indexOf(magic, pos + 4);
      const slice = next === -1 ? buf.subarray(pos) : buf.subarray(pos, next);
      try {
        chunks.push(zlib.zstdDecompressSync(slice));
      } catch {
        // Ignore truncated last frame on an actively-writing session
      }
      pos = next;
    }
    return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
  }
}

/**
 * SessionSpendService:
 * 100% standalone native local Session Hub & Real-Time Spend Ledger ("当时开销").
 * Directly parses ALL 5 native local CLI session stores:
 *   1. Claude Code (`~/.claude/projects/<project>/*.jsonl`)
 *   2. Codex CLI (`~/.codex/sessions/YYYY/MM/DD/*.jsonl`)
 *   3. Antigravity / Agy (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`)
 *   4. GitHub Copilot CLI (`~/.copilot/session-store.db` + `~/.copilot/session-state/<id>/events.jsonl`)
 *   5. DeepSeek Harness / DSH (`$DSH_HOME/sessions/<proj>/<sess>/session.*.jsonl(.zstd)`)
 */
export class SessionSpendService {
  constructor({ db, roomService, providerPricingService, logger = null }) {
    this.db = db;
    this.roomService = roomService;
    this.providerPricingService = providerPricingService;
    this.logger = logger;
    // File-level mtime parse cache: filePath -> { mtimeMs, size, parsed }
    this.fileCache = new Map();
    // Copilot SQLite DB cache: { mtimeMs, size, sessions }
    this.copilotDbCache = null;
  }

  priceEvent({
    agentId,
    model,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingTokens = 0,
    semantics,
    timestampMs,
    hasRateLimits = false,
    requestMultiplier = 0,
    explicitIsSubscription = undefined,
  }) {
    const prov = this.providerPricingService?.providers?.[agentId] || {};
    const fallbackModel = agentId === 'claude'
      ? 'claude-opus-4-6'
      : agentId === 'codex'
        ? 'gpt-5.3-codex'
        : agentId === 'copilot'
          ? 'gpt-4.1'
          : agentId === 'dsh'
            ? 'deepseek-flash'
            : 'gemini-4-neon-high';
    const actualModel = model || prov.actual_model || fallbackModel;
    const unit = this.providerPricingService?.lookupModelPricing(actualModel);
    const ov = this.providerPricingService?.overrides || { usd_to_cny: 7.2, deepseek_time_pricing: true, cn_holidays: [] };
    const fx = ov.usd_to_cny || 7.2;
    const multiplier = Number(prov.cost_multiplier) > 0 ? Number(prov.cost_multiplier) : 1.0;

    // Historical per-event billing classification stays accurate even after switching providers later!
    const isClearlyThirdPartyApiModel = /^(deepseek-|glm-|qwen|kimi|moonshot|minimax|grok-)/i.test(actualModel);
    let isSub;
    if (agentId === 'agy') {
      isSub = true;
    } else if (isClearlyThirdPartyApiModel) {
      isSub = false;
    } else if (typeof explicitIsSubscription === 'boolean') {
      isSub = explicitIsSubscription;
    } else if (agentId === 'copilot') {
      isSub = !prov.is_third_party;
    } else if (agentId === 'dsh') {
      isSub = false;
    } else if (hasRateLimits) {
      isSub = true;
    } else {
      isSub = Boolean(prov.is_subscription);
    }

    const provHost = String(prov.host || '').toLowerCase();
    const isDs = /(?:^|\.)deepseek\.com$/i.test(provHost)
      || (!provHost && (agentId === 'dsh' || /deepseek/i.test(prov.provider_name || '')));
    const timeTier = (isDs && !isSub && ov.deepseek_time_pricing !== false)
      ? resolveDeepSeekPricingTier(new Date(timestampMs), ov.cn_holidays)
      : null;
    const tierMult = timeTier ? timeTier.multiplier : 1.0;

    // Token semantics:
    // - 'openai': inputTokens includes cacheReadTokens
    // - 'copilot': inputTokens includes cacheReadTokens + cacheWriteTokens
    // - 'anthropic' / 'fresh': inputTokens is fresh non-cached input (Claude, Agy, DSH)
    const nonCachedIn = semantics === 'copilot'
      ? Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
      : semantics === 'openai'
        ? Math.max(0, inputTokens - cacheReadTokens)
        : inputTokens;
    const totalOut = outputTokens + thinkingTokens;
    let costUsd = 0;
    if (unit && !prov.is_local_free) {
      const raw =
        (nonCachedIn / 1e6) * unit.input +
        (cacheReadTokens / 1e6) * unit.cache_read +
        (cacheWriteTokens / 1e6) * unit.cache_write +
        (totalOut / 1e6) * unit.output;
      costUsd = raw * tierMult * multiplier;
    }

    return {
      model: actualModel,
      input_tokens: nonCachedIn,
      cache_read_tokens: cacheReadTokens,
      output_tokens: totalOut,
      cost_usd: costUsd,
      cost_cny: costUsd * fx,
      is_subscription: isSub,
      request_multiplier: Number(requestMultiplier || 0),
      tier: timeTier?.tier || null,
      bj_date: bjDateKey(timestampMs),
      ts_ms: timestampMs,
    };
  }

  parseClaudeFile(fileInfo) {
    const cached = this.fileCache.get(fileInfo.path);
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) return cached.parsed;

    const sessionId = path.win32.basename(fileInfo.path, '.jsonl');
    let title = '';
    let cwd = '';
    let lastModel = '';
    let msgCount = 0;
    const eventsByKey = new Map();
    let seq = 0;

    try {
      const raw = fs.readFileSync(fileInfo.path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (!cwd && o.cwd) cwd = o.cwd;
        if (o.type === 'user' && o.message) {
          msgCount += 1;
          if (!title) {
            const txt = extractTextFromContent(o.message.content);
            if (txt && !txt.startsWith('<command-')) title = cleanUserTitle(txt);
          }
        } else if (o.type === 'assistant' && o.message) {
          const mid = o.message.id || o.requestId;
          if (!mid || !eventsByKey.has(mid)) msgCount += 1;
          if (o.message.model) lastModel = o.message.model;
          const u = o.message.usage;
          if (u && (u.input_tokens || u.output_tokens || u.cache_read_input_tokens)) {
            const tsMs = Date.parse(o.timestamp || '') || fileInfo.mtimeMs;
            const key = mid || `__anon_${++seq}`;
            const candidate = {
              agentId: 'claude',
              model: o.message.model || lastModel,
              inputTokens: Number(u.input_tokens || 0),
              cacheReadTokens: Number(u.cache_read_input_tokens || 0),
              cacheWriteTokens: Number(u.cache_creation_input_tokens || 0),
              outputTokens: Number(u.output_tokens || 0),
              thinkingTokens: Number(u.output_tokens_details?.thinking_tokens || 0),
              semantics: 'anthropic',
              timestampMs: tsMs,
            };
            const prev = eventsByKey.get(key);
            if (!prev || candidate.outputTokens >= prev.outputTokens) {
              eventsByKey.set(key, candidate);
            }
          }
        }
      }
    } catch { /* ignore unreadable */ }
    const events = [...eventsByKey.values()];

    const parsed = {
      session_id: `claude:${sessionId}`,
      raw_id: sessionId,
      source: 'claude',
      title: title || `Claude 会话 ${sessionId.slice(0, 8)}`,
      workspace_dir: cwd || null,
      model: lastModel || null,
      message_count: msgCount,
      updated_at: new Date(fileInfo.mtimeMs).toISOString(),
      mtime_ms: fileInfo.mtimeMs,
      file_path: fileInfo.path,
      events,
    };
    this.fileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, parsed });
    return parsed;
  }

  parseCodexFile(fileInfo) {
    const cached = this.fileCache.get(fileInfo.path);
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) return cached.parsed;

    const sessionId = path.win32.basename(fileInfo.path, '.jsonl');
    let title = '';
    let cwd = '';
    let curModel = '';
    let msgCount = 0;
    let lastTotalTokens = -1;
    const events = [];

    try {
      const raw = fs.readFileSync(fileInfo.path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'session_meta') {
          if (o.payload?.cwd) cwd = o.payload.cwd;
        } else if (o.type === 'turn_context') {
          if (o.payload?.model) curModel = o.payload.model;
          if (!cwd && o.payload?.cwd) cwd = o.payload.cwd;
        } else if (o.type === 'response_item' && o.payload?.type === 'message') {
          msgCount += 1;
          if (!title && o.payload.role === 'user') {
            const txt = extractTextFromContent(o.payload.content);
            if (txt && !txt.startsWith('# AGENTS.md') && !txt.startsWith('<environment_context')) {
              title = cleanUserTitle(txt);
            }
          }
        } else if (o.type === 'event_msg' && o.payload?.type === 'token_count' && o.payload?.info?.last_token_usage) {
          const total = Number(o.payload.info.total_token_usage?.total_tokens || 0);
          if (total > 0 && total === lastTotalTokens) continue;
          lastTotalTokens = total;
          const u = o.payload.info.last_token_usage;
          const tsMs = Date.parse(o.timestamp || '') || fileInfo.mtimeMs;
          events.push({
            agentId: 'codex',
            model: curModel,
            inputTokens: Number(u.input_tokens || 0),
            cacheReadTokens: Number(u.cached_input_tokens || 0),
            cacheWriteTokens: Number(u.cache_write_input_tokens || 0),
            outputTokens: Number(u.output_tokens || 0),
            thinkingTokens: 0,
            semantics: 'openai',
            timestampMs: tsMs,
            hasRateLimits: Boolean(o.payload?.rate_limits && (o.payload.rate_limits.primary || o.payload.rate_limits.secondary)),
          });
        }
      }
    } catch { /* ignore */ }

    const parsed = {
      session_id: `codex:${sessionId}`,
      raw_id: sessionId,
      source: 'codex',
      title: title || `Codex 会话 ${sessionId.slice(-10)}`,
      workspace_dir: cwd || null,
      model: curModel || null,
      message_count: msgCount,
      updated_at: new Date(fileInfo.mtimeMs).toISOString(),
      mtime_ms: fileInfo.mtimeMs,
      file_path: fileInfo.path,
      events,
    };
    this.fileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, parsed });
    return parsed;
  }

  parseAgyFile(fileInfo, convId) {
    const cached = this.fileCache.get(fileInfo.path);
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) return cached.parsed;

    let title = '';
    let lastModel = '';
    let msgCount = 0;
    const events = [];

    try {
      const raw = fs.readFileSync(fileInfo.path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'USER_INPUT') {
          msgCount += 1;
          if (!title && o.content) title = cleanUserTitle(o.content);
        } else if (o.type === 'PLANNER_RESPONSE') {
          msgCount += 1;
          if (o.model) lastModel = o.model;
          if (o.input_tokens || o.output_tokens || o.cache_read_tokens) {
            const tsMs = Date.parse(o.created_at || '') || fileInfo.mtimeMs;
            events.push({
              agentId: 'agy',
              model: o.model || lastModel,
              inputTokens: Number(o.input_tokens || 0),
              cacheReadTokens: Number(o.cache_read_tokens || 0),
              cacheWriteTokens: 0,
              outputTokens: Number(o.output_tokens || 0),
              thinkingTokens: 0,
              semantics: 'anthropic',
              timestampMs: tsMs,
            });
          }
        }
      }
    } catch { /* ignore */ }

    const parsed = {
      session_id: `agy:${convId}`,
      raw_id: convId,
      source: 'agy',
      title: title || `Agy 会话 ${convId.slice(0, 8)}`,
      workspace_dir: null,
      model: lastModel || null,
      message_count: msgCount,
      updated_at: new Date(fileInfo.mtimeMs).toISOString(),
      mtime_ms: fileInfo.mtimeMs,
      file_path: fileInfo.path,
      events,
    };
    this.fileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, parsed });
    return parsed;
  }

  /**
   * Parses GitHub Copilot CLI native sessions & exact token/premium usage from:
   * 1) `~/.copilot/session-store.db` (`sessions`, `turns`, `assistant_usage_events`)
   * 2) `~/.copilot/session-state/<id>/events.jsonl` (`session.usage_record` for any sessions outside DB)
   */
  scanCopilotSessions(home, maxPerSource = 80) {
    const copilotDir = path.win32.join(home, '.copilot');
    if (!fs.existsSync(copilotDir)) return [];

    const dbPath = path.win32.join(copilotDir, 'session-store.db');
    let dbSessions = [];
    const seenIds = new Set();

    if (fs.existsSync(dbPath)) {
      try {
        const st = fs.statSync(dbPath);
        const walPath = `${dbPath}-wal`;
        const walKey = fs.existsSync(walPath)
          ? (() => { try { const ws = fs.statSync(walPath); return `${ws.mtimeMs}:${ws.size}`; } catch { return ''; } })()
          : '';
        if (this.copilotDbCache && this.copilotDbCache.mtimeMs === st.mtimeMs && this.copilotDbCache.size === st.size && this.copilotDbCache.walKey === walKey) {
          dbSessions = this.copilotDbCache.sessions;
        } else {
          let db = null;
          try {
            db = new DatabaseSync(dbPath, { readOnly: true });
            const sessRows = db.prepare(`
              SELECT s.id, s.cwd, s.summary, s.created_at, s.updated_at,
                     (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_cnt
              FROM sessions s
              ORDER BY s.updated_at DESC
              LIMIT ?
            `).all(maxPerSource);

            const hasUsageTable = Boolean(
              db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_usage_events'").get()
            );
            const usageBySess = new Map();
            if (hasUsageTable) {
              const uRows = db.prepare(`
                SELECT session_id, model, copilot_usage_model, input_tokens, output_tokens,
                       cache_read_tokens, cache_write_tokens, reasoning_tokens,
                       request_multiplier, created_at
                FROM assistant_usage_events
                ORDER BY id ASC
              `).all();
              for (const r of uRows) {
                if (!usageBySess.has(r.session_id)) usageBySess.set(r.session_id, []);
                usageBySess.get(r.session_id).push(r);
              }
            }

            dbSessions = sessRows.map((s) => {
              const updatedMs = Date.parse(s.updated_at || s.created_at || '') || st.mtimeMs;
              const rawUsage = usageBySess.get(s.id) || [];
              let lastModel = null;
              const events = rawUsage.map((r) => {
                const mod = r.copilot_usage_model || r.model || 'gpt-4.1';
                lastModel = mod;
                const tsMs = Date.parse(r.created_at || '') || updatedMs;
                return {
                  agentId: 'copilot',
                  model: mod,
                  inputTokens: Number(r.input_tokens || 0),
                  cacheReadTokens: Number(r.cache_read_tokens || 0),
                  cacheWriteTokens: Number(r.cache_write_tokens || 0),
                  outputTokens: Number(r.output_tokens || 0),
                  thinkingTokens: Number(r.reasoning_tokens || 0),
                  requestMultiplier: Number(r.request_multiplier || 0),
                  semantics: 'copilot',
                  timestampMs: tsMs,
                };
              });
              return {
                session_id: `copilot:${s.id}`,
                raw_id: s.id,
                source: 'copilot',
                storage_kind: 'copilot-db',
                title: cleanUserTitle(s.summary || `Copilot 会话 ${String(s.id).slice(0, 8)}`),
                workspace_dir: s.cwd || null,
                model: lastModel,
                message_count: Number(s.turn_cnt || 0) * 2,
                updated_at: new Date(updatedMs).toISOString(),
                mtime_ms: updatedMs,
                file_path: dbPath,
                events,
              };
            });
            this.copilotDbCache = { mtimeMs: st.mtimeMs, size: st.size, walKey, sessions: dbSessions };
          } finally {
            try { db?.close(); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore locked/unreadable db */ }
    }

    for (const s of dbSessions) seenIds.add(s.raw_id);

    // Also inspect `~/.copilot/session-state/<id>/events.jsonl` for newer sessions not yet in session-store.db
    const stateDir = path.win32.join(copilotDir, 'session-state');
    const stateSessions = [];
    if (fs.existsSync(stateDir)) {
      try {
        const dirs = fs.readdirSync(stateDir, { withFileTypes: true }).filter((e) => e.isDirectory());
        for (const d of dirs) {
          if (seenIds.has(d.name)) continue;
          const evPath = path.win32.join(stateDir, d.name, 'events.jsonl');
          if (!fs.existsSync(evPath)) continue;
          try {
            const st = fs.statSync(evPath);
            if (st.size < 32) continue;
            stateSessions.push(this.parseCopilotEventsFile({ path: evPath, mtimeMs: st.mtimeMs, size: st.size }, d.name));
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }

    return [...dbSessions, ...stateSessions]
      .sort((a, b) => b.mtime_ms - a.mtime_ms)
      .slice(0, maxPerSource);
  }

  parseCopilotEventsFile(fileInfo, sessId) {
    const cached = this.fileCache.get(fileInfo.path);
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) return cached.parsed;

    let title = '';
    let cwd = '';
    let lastModel = '';
    let msgCount = 0;
    const events = [];

    try {
      const raw = fs.readFileSync(fileInfo.path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'session.start' || o.type === 'session.resume') {
          if (o.data?.selectedModel) lastModel = o.data.selectedModel;
          if (!cwd && o.data?.context?.cwd) cwd = o.data.context.cwd;
        } else if (o.type === 'session.model_change' && o.data?.newModel) {
          lastModel = o.data.newModel;
        } else if (o.type === 'user.message') {
          msgCount += 1;
          if (!title && o.data?.content) title = cleanUserTitle(o.data.content);
        } else if (o.type === 'assistant.message') {
          msgCount += 1;
        } else if (o.type === 'session.usage_record' && o.data?.usage) {
          const u = o.data.usage;
          const details = Array.isArray(u.copilotUsage?.tokenDetails) ? u.copilotUsage.tokenDetails : [];
          const findDetail = (k) => details.find((x) => x.tokenType === k)?.tokenCount;
          const cacheRead = Number(findDetail('cache_read') ?? u.cacheReadTokens ?? 0);
          const cacheWrite = Number(findDetail('cache_write') ?? u.cacheWriteTokens ?? 0);
          const freshIn = findDetail('input');
          const inputTokens = freshIn !== undefined
            ? Number(freshIn)
            : Math.max(0, Number(u.inputTokens || 0) - cacheRead - cacheWrite);
          const outputTokens = Number(findDetail('output') ?? u.outputTokens ?? 0);
          if (inputTokens > 0 || outputTokens > 0 || cacheRead > 0) {
            const mod = u.model || lastModel || 'gpt-4.1';
            lastModel = mod;
            events.push({
              agentId: 'copilot',
              model: mod,
              inputTokens,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
              outputTokens,
              thinkingTokens: 0,
              semantics: 'anthropic', // already fresh-subtracted above
              timestampMs: Date.parse(o.timestamp || '') || fileInfo.mtimeMs,
            });
          }
        }
      }
    } catch { /* ignore */ }

    const parsed = {
      session_id: `copilot:${sessId}`,
      raw_id: sessId,
      source: 'copilot',
      storage_kind: 'copilot-events',
      title: title || `Copilot 会话 ${sessId.slice(0, 8)}`,
      workspace_dir: cwd || null,
      model: lastModel || null,
      message_count: msgCount,
      updated_at: new Date(fileInfo.mtimeMs).toISOString(),
      mtime_ms: fileInfo.mtimeMs,
      file_path: fileInfo.path,
      events,
    };
    this.fileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, parsed });
    return parsed;
  }

  /**
   * Parses a DeepSeek Harness (`~/.dsh/sessions/<project>/<session>/session.v4.jsonl(.zstd)`) file.
   * Compatible with CC-Switch `session_usage_dsh.rs`: extracts `assistant/message` and `compaction/summary` usage.
   */
  parseDshFile(fileInfo, sessDirName) {
    const cached = this.fileCache.get(fileInfo.path);
    if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) return cached.parsed;

    let sessionId = sessDirName;
    let title = '';
    let cwd = '';
    let lastModel = '';
    let msgCount = 0;
    const events = [];

    try {
      const rawText = fileInfo.path.toLowerCase().endsWith('.zstd')
        ? decompressDshZstdToText(fs.readFileSync(fileInfo.path))
        : fs.readFileSync(fileInfo.path, 'utf8');

      for (const line of rawText.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'session') {
          if (o.id) sessionId = o.id;
          if (o.cwd) cwd = o.cwd;
        } else if (o.type === 'session/title') {
          const t = o.data?.title || o.title;
          if (typeof t === 'string' && t.trim()) title = cleanUserTitle(t);
        } else if (o.type === 'request/header' && o.data?.header?.config?.model) {
          lastModel = o.data.header.config.model;
        } else if (o.type === 'user/message') {
          const kind = o.data?.source?.kind;
          if (kind === 'user' || !kind) {
            msgCount += 1;
            if (!title) {
              const txt = extractTextFromContent(o.data?.content);
              if (txt && !txt.startsWith('Time sampled while preparing')) {
                title = cleanUserTitle(txt);
              }
            }
          }
        } else if (o.type === 'assistant/message') {
          msgCount += 1;
          const mod = o.data?.message?.source?.model || lastModel || 'deepseek-flash';
          lastModel = mod;
          const u = o.data?.usage;
          if (u && (u.inputTokens || u.outputTokens || u.cacheReadTokens || u.cacheWriteTokens)) {
            const tsMs = Number(o.time) || fileInfo.mtimeMs;
            events.push({
              agentId: 'dsh',
              model: mod,
              inputTokens: Number(u.inputTokens || 0),
              cacheReadTokens: Number(u.cacheReadTokens || 0),
              cacheWriteTokens: Number(u.cacheWriteTokens || 0),
              outputTokens: Number(u.outputTokens || 0),
              thinkingTokens: 0,
              semantics: 'anthropic', // DSH inputTokens is fresh non-cached input
              timestampMs: tsMs,
            });
          }
        } else if (o.type === 'compaction/summary' && o.data?.usage) {
          const mod = o.data.model || lastModel || 'deepseek-flash';
          lastModel = mod;
          const u = o.data.usage;
          if (u.inputTokens || u.outputTokens || u.cacheReadTokens) {
            events.push({
              agentId: 'dsh',
              model: mod,
              inputTokens: Number(u.inputTokens || 0),
              cacheReadTokens: Number(u.cacheReadTokens || 0),
              cacheWriteTokens: Number(u.cacheWriteTokens || 0),
              outputTokens: Number(u.outputTokens || 0),
              thinkingTokens: 0,
              semantics: 'anthropic',
              timestampMs: Number(o.time) || fileInfo.mtimeMs,
            });
          }
        }
      }
    } catch { /* ignore unreadable */ }

    const parsed = {
      session_id: `dsh:${sessionId}`,
      raw_id: sessionId,
      source: 'dsh',
      title: title || `DSH 会话 ${String(sessionId).slice(-8)}`,
      workspace_dir: cwd || null,
      model: lastModel || 'deepseek-flash',
      message_count: msgCount,
      updated_at: new Date(fileInfo.mtimeMs).toISOString(),
      mtime_ms: fileInfo.mtimeMs,
      file_path: fileInfo.path,
      events,
    };
    this.fileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, parsed });
    return parsed;
  }

  scanDshSessions(home, maxPerSource = 80) {
    const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
      ? process.env.DSH_HOME
      : path.win32.join(home, '.dsh');
    const sessRoot = path.win32.join(dshHome, 'sessions');
    if (!fs.existsSync(sessRoot)) return [];

    const candidates = [];
    try {
      for (const proj of fs.readdirSync(sessRoot, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const projPath = path.win32.join(sessRoot, proj.name);
        let sessDirs;
        try { sessDirs = fs.readdirSync(projPath, { withFileTypes: true }); } catch { continue; }
        for (const s of sessDirs) {
          if (!s.isDirectory()) continue;
          const sPath = path.win32.join(projPath, s.name);
          let files;
          try { files = fs.readdirSync(sPath); } catch { continue; }
          for (const f of files) {
            if (!f.startsWith('session.') || (!f.endsWith('.jsonl.zstd') && !f.endsWith('.jsonl'))) continue;
            const fp = path.win32.join(sPath, f);
            try {
              const st = fs.statSync(fp);
              if (st.size < 32) continue;
              candidates.push({ path: fp, mtimeMs: st.mtimeMs, size: st.size, sessDirName: s.name });
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates.slice(0, maxPerSource).map((f) => this.parseDshFile(f, f.sessDirName));
  }

  scanAllNativeSessions({ maxPerSource = 80 } = {}) {
    const home = process.env.USERPROFILE || os.homedir();
    const sessions = [];

    // 1. Claude native sessions (~/.claude/projects/*/*.jsonl)
    const claudeFiles = walkFilesBounded(path.win32.join(home, '.claude', 'projects'), '.jsonl', maxPerSource, 3);
    for (const f of claudeFiles) {
      if (f.size < 64) continue;
      sessions.push(this.parseClaudeFile(f));
    }

    // 2. Codex native sessions (~/.codex/sessions/YYYY/MM/DD/*.jsonl)
    const codexFiles = walkFilesBounded(path.win32.join(home, '.codex', 'sessions'), '.jsonl', maxPerSource, 5);
    for (const f of codexFiles) {
      if (f.size < 64) continue;
      sessions.push(this.parseCodexFile(f));
    }

    // 3. Agy native sessions (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
    const brainRoot = path.win32.join(home, '.gemini', 'antigravity', 'brain');
    if (fs.existsSync(brainRoot)) {
      const agyList = [];
      try {
        for (const ent of fs.readdirSync(brainRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const tp = path.win32.join(brainRoot, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(tp)) continue;
          try {
            const st = fs.statSync(tp);
            agyList.push({ path: tp, mtimeMs: st.mtimeMs, size: st.size, convId: ent.name });
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      agyList.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const f of agyList.slice(0, maxPerSource)) {
        sessions.push(this.parseAgyFile(f, f.convId));
      }
    }

    // 4. GitHub Copilot native sessions (~/.copilot/session-store.db + session-state/*/events.jsonl)
    sessions.push(...this.scanCopilotSessions(home, maxPerSource));

    // 5. DeepSeek Harness (DSH) native sessions (~/.dsh/sessions/*/*/session.*.jsonl(.zstd))
    sessions.push(...this.scanDshSessions(home, maxPerSource));

    sessions.sort((a, b) => b.mtime_ms - a.mtime_ms);
    return sessions;
  }

  listUnifiedSessions({ source = 'all', query = '', limit = 60 } = {}) {
    this.providerPricingService?.refreshIfChanged();
    const q = String(query || '').trim().toLowerCase();
    const native = this.scanAllNativeSessions({ maxPerSource: 60 });
    const rows = [];

    for (const s of native) {
      if (source !== 'all' && s.source !== source) continue;
      if (q && !s.title.toLowerCase().includes(q) && !(s.workspace_dir || '').toLowerCase().includes(q) && !(s.model || '').toLowerCase().includes(q)) {
        continue;
      }
      let costUsd = 0;
      let costCny = 0;
      let inTok = 0;
      let outTok = 0;
      let isSub = Boolean(this.providerPricingService?.providers?.[s.source]?.is_subscription);
      for (const ev of s.events) {
        const p = this.priceEvent(ev);
        costUsd += p.cost_usd;
        costCny += p.cost_cny;
        inTok += p.input_tokens + p.cache_read_tokens;
        outTok += p.output_tokens;
        isSub = p.is_subscription;
      }
      rows.push({
        session_id: s.session_id,
        source: s.source,
        title: s.title,
        workspace_dir: s.workspace_dir,
        model: s.model,
        message_count: s.message_count,
        request_count: s.events.length,
        input_tokens: inTok,
        output_tokens: outTok,
        is_subscription: isSub,
        cost_usd: Number(costUsd.toFixed(5)),
        cost_cny: Number(costCny.toFixed(4)),
        updated_at: s.updated_at,
      });
    }

    return {
      total: rows.length,
      counts: {
        claude: native.filter((x) => x.source === 'claude').length,
        codex: native.filter((x) => x.source === 'codex').length,
        agy: native.filter((x) => x.source === 'agy').length,
        copilot: native.filter((x) => x.source === 'copilot').length,
        dsh: native.filter((x) => x.source === 'dsh').length,
      },
      sessions: rows.slice(0, Math.min(120, Math.max(10, Number(limit) || 60))),
    };
  }

  readSessionTurns(sessionId, maxTurns = 24) {
    const native = this.scanAllNativeSessions({ maxPerSource: 80 });
    const target = native.find((s) => s.session_id === sessionId);
    if (!target || !fs.existsSync(target.file_path)) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { status: 404 });
    }

    const turns = [];
    if (target.source === 'copilot' && target.storage_kind === 'copilot-db') {
      let db = null;
      try {
        db = new DatabaseSync(target.file_path, { readOnly: true });
        const rows = db.prepare(
          'SELECT user_message, assistant_response, timestamp FROM turns WHERE session_id = ? ORDER BY turn_index ASC'
        ).all(target.raw_id);
        for (const r of rows) {
          if (r.user_message) turns.push({ role: 'user', text: String(r.user_message).slice(0, 2000), timestamp: r.timestamp || '' });
          if (r.assistant_response) turns.push({ role: 'assistant', text: String(r.assistant_response).slice(0, 2000), timestamp: r.timestamp || '' });
        }
      } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    } else if (target.source === 'dsh') {
      const rawText = target.file_path.toLowerCase().endsWith('.zstd')
        ? decompressDshZstdToText(fs.readFileSync(target.file_path))
        : fs.readFileSync(target.file_path, 'utf8');
      for (const line of rawText.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'user/message' && (o.data?.source?.kind === 'user' || !o.data?.source?.kind)) {
          const txt = extractTextFromContent(o.data?.content).trim();
          if (txt && !txt.startsWith('Time sampled while preparing')) {
            turns.push({ role: 'user', text: txt.slice(0, 2000), timestamp: o.time ? new Date(Number(o.time)).toISOString() : '' });
          }
        } else if (o.type === 'assistant/message') {
          const txt = extractTextFromContent(o.data?.message?.content || o.data?.content).trim();
          if (txt) {
            turns.push({ role: 'assistant', text: txt.slice(0, 2000), timestamp: o.time ? new Date(Number(o.time)).toISOString() : '' });
          }
        }
      }
    } else {
      const raw = fs.readFileSync(target.file_path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (target.source === 'claude') {
          if ((o.type === 'user' || o.type === 'assistant') && o.message) {
            const txt = extractTextFromContent(o.message.content).trim();
            if (txt) turns.push({ role: o.type, text: txt.slice(0, 2000), timestamp: o.timestamp || '' });
          }
        } else if (target.source === 'codex') {
          if (o.type === 'response_item' && o.payload?.type === 'message' && (o.payload.role === 'user' || o.payload.role === 'assistant')) {
            const txt = extractTextFromContent(o.payload.content).trim();
            if (txt && !txt.startsWith('# AGENTS.md') && !txt.startsWith('<environment_context')) {
              turns.push({ role: o.payload.role, text: txt.slice(0, 2000), timestamp: o.timestamp || '' });
            }
          }
        } else if (target.source === 'agy') {
          if (o.type === 'USER_INPUT' && o.content) {
            turns.push({ role: 'user', text: String(o.content).slice(0, 2000), timestamp: o.created_at || '' });
          } else if (o.type === 'PLANNER_RESPONSE' && o.content) {
            turns.push({ role: 'assistant', text: String(o.content).slice(0, 2000), timestamp: o.created_at || '' });
          }
        } else if (target.source === 'copilot') {
          if (o.type === 'user.message' && o.data?.content) {
            turns.push({ role: 'user', text: String(o.data.content).slice(0, 2000), timestamp: o.timestamp || '' });
          } else if (o.type === 'assistant.message' && o.data?.content) {
            turns.push({ role: 'assistant', text: String(o.data.content).slice(0, 2000), timestamp: o.timestamp || '' });
          }
        }
      }
    }

    return {
      session: {
        session_id: target.session_id,
        source: target.source,
        title: target.title,
        workspace_dir: target.workspace_dir,
        model: target.model,
        updated_at: target.updated_at,
      },
      turns: turns.slice(-maxTurns),
    };
  }

  importSessionIntoRoom(sessionId) {
    const preview = this.readSessionTurns(sessionId, 10);
    const s = preview.session;
    const room = this.roomService.createRoom({
      title: `[导入·${s.source}] ${s.title}`.slice(0, 90),
      workspaceDir: s.workspace_dir && fs.existsSync(s.workspace_dir) ? s.workspace_dir : null,
      defaultMode: 'collab',
      autoSynthesize: false,
    });

    const summaryLines = [
      `已从本机 **@${s.source}** 历史会话导入上下文（原会话时间：${s.updated_at.slice(0, 19).replace('T', ' ')}）：`,
      '',
      ...preview.turns.slice(-6).map((t) => `- **${t.role === 'user' ? '用户' : `@${s.source}`}**：${t.text.replace(/\s+/g, ' ').slice(0, 260)}`),
      '',
      '现在你可以直接在下方继续提问，或 `@claude @codex @agy @copilot @dsh` 让团队基于上述上下文接力协作。',
    ];
    this.roomService.appendRoomMessage({
      roomId: room.room_id,
      roundId: 'rnd_import',
      senderType: 'system',
      senderId: 'session_hub',
      kind: 'chat',
      content: summaryLines.join('\n'),
    });

    return { ok: true, room };
  }

  /**
   * Reads real AgentHub turn usage persisted in SQLite `room_messages.usage_json`.
   * Essential because AgentHub launches Claude (`--no-session-persistence`) and Codex (`--ephemeral`)
   * without writing native `~/.claude/projects` or `~/.codex/sessions` JSONL files!
   */
  scanGatewayRoomUsageEvents() {
    if (!this.db) return [];
    const out = [];
    try {
      const rows = this.db.prepare(`
        SELECT sender_id, created_at, usage_json
        FROM room_messages
        WHERE sender_type = 'agent' AND usage_json IS NOT NULL
        ORDER BY created_at ASC
      `).all();
      for (const r of rows) {
        const src = String(r.sender_id || '').trim().toLowerCase();
        if (!['claude', 'codex', 'agy', 'copilot', 'dsh'].includes(src)) continue;
        let u;
        try { u = JSON.parse(r.usage_json); } catch { continue; }
        if (!u || typeof u !== 'object') continue;
        const inTok = Number(u.input_tokens || 0);
        const cacheRead = Number(u.cache_read_tokens ?? u.cached_input_tokens ?? 0);
        const cacheWrite = Number(u.cache_creation_tokens || 0);
        const outTok = Number(u.output_tokens || 0);
        const thinkTok = Number(u.thinking_tokens || 0);
        if (inTok <= 0 && cacheRead <= 0 && cacheWrite <= 0 && outTok <= 0 && thinkTok <= 0) continue;
        const tsMs = Date.parse(r.created_at || '') || Date.now();
        out.push({
          source: src,
          agentId: src,
          model: u.actual_model || u.pricing_model || '',
          // enrichTurnUsage already stored fresh non-cached input_tokens (rawIn - cacheRead),
          // so use 'anthropic' semantics here to avoid double-subtracting cacheReadTokens.
          inputTokens: inTok,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          outputTokens: outTok,
          thinkingTokens: thinkTok,
          semantics: 'anthropic',
          timestampMs: tsMs,
          explicitIsSubscription: typeof u.is_subscription === 'boolean' ? u.is_subscription : undefined,
        });
      }
    } catch { /* ignore if table unavailable */ }
    return out;
  }

  /**
   * Computes REAL-TIME local spend ("当时开销") across Today / 7 Days / 30 Days directly
   * from ALL 5 native CLI stores PLUS AgentHub's own SQLite turn ledger (covering ephemeral
   * `--no-session-persistence` Claude & `--ephemeral` Codex runs without double-counting).
   */
  getSpendLedger({ days = 30 } = {}) {
    this.providerPricingService?.refreshIfChanged();
    const nowMs = Date.now();
    const todayKey = bjDateKey(nowMs);
    const isAllTime = days === 'all' || Number(days) <= 0 || Number(days) >= 3650;
    const windowDays = isAllTime ? 0 : Math.max(1, Number(days) || 30);
    const cutoffRange = isAllTime ? 0 : nowMs - windowDays * 86400_000;
    const cutoff7 = nowMs - 7 * 86400_000;

    const native = this.scanAllNativeSessions({ maxPerSource: 100 });
    const makeBucket = () => ({
      requests: 0,
      api_requests: 0,
      sub_requests: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      premium_requests: 0,
      api_cost_usd: 0,
      api_cost_cny: 0,
      sub_equiv_usd: 0,
      sub_equiv_cny: 0,
      cost_usd: 0,
      cost_cny: 0,
      peak_cny: 0,
      off_peak_cny: 0,
    });

    const today = makeBucket();
    const week = makeBucket();
    const month = makeBucket();
    const bySource = {
      claude: makeBucket(),
      codex: makeBucket(),
      agy: makeBucket(),
      copilot: makeBucket(),
      dsh: makeBucket(),
    };
    const bySourceAll = {
      claude: makeBucket(),
      codex: makeBucket(),
      agy: makeBucket(),
      copilot: makeBucket(),
      dsh: makeBucket(),
    };
    const byModel = new Map();
    const byDay = new Map();

    const addTo = (b, p) => {
      b.requests += 1;
      b.input_tokens += p.input_tokens;
      b.cache_read_tokens += p.cache_read_tokens;
      b.output_tokens += p.output_tokens;
      b.premium_requests += p.request_multiplier || 0;
      b.cost_usd += p.cost_usd;
      b.cost_cny += p.cost_cny;
      if (p.is_subscription) {
        b.sub_requests += 1;
        b.sub_equiv_usd += p.cost_usd;
        b.sub_equiv_cny += p.cost_cny;
      } else {
        b.api_requests += 1;
        b.api_cost_usd += p.cost_usd;
        b.api_cost_cny += p.cost_cny;
      }
      if (p.tier === 'peak') b.peak_cny += p.cost_cny;
      else if (p.tier === 'off_peak') b.off_peak_cny += p.cost_cny;
    };

    const recordEvent = (source, ev) => {
      const p = this.priceEvent(ev);
      if (bySourceAll[source]) addTo(bySourceAll[source], p);
      if (ev.timestampMs < cutoffRange) return;
      addTo(month, p);
      if (ev.timestampMs >= cutoff7) addTo(week, p);
      if (p.bj_date === todayKey) addTo(today, p);
      if (bySource[source]) addTo(bySource[source], p);

      if (!byModel.has(p.model)) byModel.set(p.model, { model: p.model, is_subscription: p.is_subscription, ...makeBucket() });
      addTo(byModel.get(p.model), p);

      if (ev.timestampMs >= cutoff7) {
        if (!byDay.has(p.bj_date)) byDay.set(p.bj_date, { date: p.bj_date, ...makeBucket() });
        addTo(byDay.get(p.bj_date), p);
      }
    };

    // 1. Native CLI session logs (record per-source timestamps for dedup on non-ephemeral CLIs)
    const nativeTsBySource = { claude: [], codex: [], agy: [], copilot: [], dsh: [] };
    for (const s of native) {
      for (const ev of s.events) {
        if (nativeTsBySource[s.source]) nativeTsBySource[s.source].push(ev.timestampMs);
        recordEvent(s.source, ev);
      }
    }

    // 2. AgentHub SQLite `room_messages` usage ledger:
    //    - Claude (`--no-session-persistence`) and Codex (`--ephemeral`) NEVER write native logs -> include all.
    //    - Agy / Copilot / DSH write native logs -> only fill in turns missed by native logs (>90s from any native event).
    const gatewayEvents = this.scanGatewayRoomUsageEvents();
    for (const ev of gatewayEvents) {
      if (ev.source === 'claude' || ev.source === 'codex') {
        recordEvent(ev.source, ev);
      } else {
        const nativeArr = nativeTsBySource[ev.source] || [];
        const coveredByNative = nativeArr.some((ts) => Math.abs(ts - ev.timestampMs) <= 90_000);
        if (!coveredByNative) recordEvent(ev.source, ev);
      }
    }

    const roundBucket = (b) => ({
      ...b,
      premium_requests: Number(b.premium_requests.toFixed(2)),
      api_cost_usd: Number(b.api_cost_usd.toFixed(5)),
      api_cost_cny: Number(b.api_cost_cny.toFixed(4)),
      sub_equiv_usd: Number(b.sub_equiv_usd.toFixed(5)),
      sub_equiv_cny: Number(b.sub_equiv_cny.toFixed(4)),
      cost_usd: Number(b.cost_usd.toFixed(5)),
      cost_cny: Number(b.cost_cny.toFixed(4)),
      peak_cny: Number(b.peak_cny.toFixed(4)),
      off_peak_cny: Number(b.off_peak_cny.toFixed(4)),
    });

    const wrapSrc = (id, defaultSub = false) => ({
      ...roundBucket(bySource[id]),
      all_time_requests: bySourceAll[id].requests,
      all_time_cost_cny: Number(bySourceAll[id].cost_cny.toFixed(4)),
      all_time_cost_usd: Number(bySourceAll[id].cost_usd.toFixed(5)),
      is_subscription: Boolean(this.providerPricingService?.providers?.[id]?.is_subscription ?? defaultSub),
    });

    return {
      generated_at: new Date(nowMs).toISOString(),
      bj_today: todayKey,
      window_days: windowDays,
      deepseek_tier_now: resolveDeepSeekPricingTier(new Date(nowMs), this.providerPricingService?.overrides?.cn_holidays),
      source_mode: 'native-logs-plus-gateway-5cli',
      today: roundBucket(today),
      last_7d: roundBucket(week),
      last_30d: roundBucket(month),
      by_source: {
        claude: wrapSrc('claude', false),
        codex: wrapSrc('codex', false),
        agy: wrapSrc('agy', true),
        copilot: wrapSrc('copilot', true),
        dsh: wrapSrc('dsh', false),
      },
      by_model: [...byModel.values()]
        .map(roundBucket)
        .sort((a, b) => (b.api_cost_cny - a.api_cost_cny) || (b.cost_cny - a.cost_cny))
        .slice(0, 14),
      daily_7d: [...byDay.values()]
        .map(roundBucket)
        .sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
}
