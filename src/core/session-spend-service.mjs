import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
 * SessionSpendService:
 * 100% standalone native local Session Hub & Real-Time Spend Ledger ("当时开销").
 * Directly parses local Claude Code, Codex CLI, and Antigravity (Agy) session JSONL logs
 * plus AgentHub's own SQLite rooms — 100% standalone.
 */
export class SessionSpendService {
  constructor({ db, roomService, providerPricingService, logger = null }) {
    this.db = db;
    this.roomService = roomService;
    this.providerPricingService = providerPricingService;
    this.logger = logger;
    // File-level mtime parse cache: filePath -> { mtimeMs, size, parsed }
    this.fileCache = new Map();
  }

  priceEvent({ agentId, model, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens = 0, semantics, timestampMs, hasRateLimits = false }) {
    const prov = this.providerPricingService?.providers?.[agentId] || {};
    const actualModel = model || prov.actual_model || (agentId === 'claude' ? 'claude-opus-4-6' : agentId === 'codex' ? 'gpt-5.3-codex' : 'gemini-4-neon-high');
    const unit = this.providerPricingService?.lookupModelPricing(actualModel);
    const ov = this.providerPricingService?.overrides || { usd_to_cny: 7.2, deepseek_time_pricing: true, cn_holidays: [] };
    const fx = ov.usd_to_cny || 7.2;
    const multiplier = Number(prov.cost_multiplier) > 0 ? Number(prov.cost_multiplier) : 1.0;

    // Historical per-event billing classification stays accurate even after switching providers later!
    const isClearlyThirdPartyApiModel = /^(deepseek-|glm-|qwen|kimi|moonshot|minimax|grok-)/i.test(actualModel);
    const isSub = agentId === 'agy'
      ? true
      : isClearlyThirdPartyApiModel
        ? false
        : hasRateLimits
          ? true
          : Boolean(prov.is_subscription);

    const isDs = /deepseek/i.test(actualModel) || (!model && /deepseek/i.test(prov.provider_name || ''));
    const timeTier = (isDs && ov.deepseek_time_pricing !== false)
      ? resolveDeepSeekPricingTier(new Date(timestampMs), ov.cn_holidays)
      : null;
    const tierMult = timeTier ? timeTier.multiplier : 1.0;

    const nonCachedIn = semantics === 'openai' ? Math.max(0, inputTokens - cacheReadTokens) : inputTokens;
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
          if (total > 0 && total === lastTotalTokens) continue; // Deduplicate identical heartbeat snapshots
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
            thinkingTokens: 0, // Codex output_tokens already includes reasoning_output_tokens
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
      '现在你可以直接在下方继续提问，或 `@claude @codex @agy` 让团队基于上述上下文接力协作。',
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
   * Computes REAL-TIME local spend ("当时开销") across Today / 7 Days / 30 Days directly
   * from native Claude, Codex, and Agy session logs using AgentHub's standalone pricing +
   * DeepSeek Peak/Off-Peak 50% engine (100% standalone).
   */
  getSpendLedger({ days = 30 } = {}) {
    this.providerPricingService?.refreshIfChanged();
    const nowMs = Date.now();
    const todayKey = bjDateKey(nowMs);
    const cutoff30 = nowMs - Math.max(1, Number(days) || 30) * 86400_000;
    const cutoff7 = nowMs - 7 * 86400_000;

    const native = this.scanAllNativeSessions({ maxPerSource: 100 });
    const makeBucket = () => ({
      requests: 0,
      api_requests: 0,
      sub_requests: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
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
    const bySource = { claude: makeBucket(), codex: makeBucket(), agy: makeBucket() };
    const byModel = new Map();
    const byDay = new Map();

    const addTo = (b, p) => {
      b.requests += 1;
      b.input_tokens += p.input_tokens;
      b.cache_read_tokens += p.cache_read_tokens;
      b.output_tokens += p.output_tokens;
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

    for (const s of native) {
      if (s.mtime_ms < cutoff30) continue;
      for (const ev of s.events) {
        if (ev.timestampMs < cutoff30) continue;
        const p = this.priceEvent(ev);
        addTo(month, p);
        if (ev.timestampMs >= cutoff7) addTo(week, p);
        if (p.bj_date === todayKey) addTo(today, p);
        if (bySource[s.source]) addTo(bySource[s.source], p);

        if (!byModel.has(p.model)) byModel.set(p.model, { model: p.model, is_subscription: p.is_subscription, ...makeBucket() });
        addTo(byModel.get(p.model), p);

        if (ev.timestampMs >= cutoff7) {
          if (!byDay.has(p.bj_date)) byDay.set(p.bj_date, { date: p.bj_date, ...makeBucket() });
          addTo(byDay.get(p.bj_date), p);
        }
      }
    }

    const roundBucket = (b) => ({
      ...b,
      api_cost_usd: Number(b.api_cost_usd.toFixed(5)),
      api_cost_cny: Number(b.api_cost_cny.toFixed(4)),
      sub_equiv_usd: Number(b.sub_equiv_usd.toFixed(5)),
      sub_equiv_cny: Number(b.sub_equiv_cny.toFixed(4)),
      cost_usd: Number(b.cost_usd.toFixed(5)),
      cost_cny: Number(b.cost_cny.toFixed(4)),
      peak_cny: Number(b.peak_cny.toFixed(4)),
      off_peak_cny: Number(b.off_peak_cny.toFixed(4)),
    });

    return {
      generated_at: new Date(nowMs).toISOString(),
      bj_today: todayKey,
      deepseek_tier_now: resolveDeepSeekPricingTier(new Date(nowMs), this.providerPricingService?.overrides?.cn_holidays),
      source_mode: 'native-standalone-logs',
      today: roundBucket(today),
      last_7d: roundBucket(week),
      last_30d: roundBucket(month),
      by_source: {
        claude: { ...roundBucket(bySource.claude), is_subscription: Boolean(this.providerPricingService?.providers?.claude?.is_subscription) },
        codex: { ...roundBucket(bySource.codex), is_subscription: Boolean(this.providerPricingService?.providers?.codex?.is_subscription) },
        agy: { ...roundBucket(bySource.agy), is_subscription: Boolean(this.providerPricingService?.providers?.agy?.is_subscription) },
      },
      by_model: [...byModel.values()]
        .map(roundBucket)
        .sort((a, b) => (b.api_cost_cny - a.api_cost_cny) || (b.cost_cny - a.cost_cny))
        .slice(0, 12),
      daily_7d: [...byDay.values()]
        .map(roundBucket)
        .sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
}
