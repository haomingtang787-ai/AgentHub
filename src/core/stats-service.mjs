export class StatsService {
  constructor({ db, eventBus = null }) {
    this.db = db;
    this.cache = null;
    this.cacheTs = 0;
    this.cacheTtlMs = 3000;

    // Event-driven cache invalidation: stays 100% fresh while avoiding redundant scans on UI polls
    if (eventBus?.subscribe) {
      this._unsubscribe = eventBus.subscribe((ev) => {
        if (ev.ephemeral) return;
        if (
          ev.event_type === 'room.message' ||
          ev.event_type === 'task.completed' ||
          ev.event_type === 'task.failed' ||
          ev.event_type === 'task.canceled' ||
          ev.event_type === 'artifact.created' ||
          ev.event_type === 'agent.health_changed'
        ) {
          this.invalidate();
        }
      });
    }
  }

  invalidate() {
    this.cache = null;
    this.cacheTs = 0;
  }

  getOverview({ bypassCache = false } = {}) {
    const now = Date.now();
    if (!bypassCache && this.cache && now - this.cacheTs < this.cacheTtlMs) {
      return this.cache;
    }

    // 1. Task status breakdown (indexed via idx_tasks_dispatch / idx_tasks_agent_active)
    const taskCounts = {};
    const agentTaskRows = this.db
      .prepare('SELECT assigned_agent_id, status, COUNT(*) AS cnt FROM tasks GROUP BY assigned_agent_id, status')
      .all();

    // 2. Single-pass counts for artifacts, audit logs, and room handoffs/failovers
    const totalArtifacts = Number(this.db.prepare('SELECT COUNT(*) AS cnt FROM artifacts').get().cnt);
    const auditAgg = this.db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE decision = 'deny') AS denies,
        COUNT(*) FILTER (WHERE decision = 'redacted') AS redactions
      FROM audit_logs
    `).get();

    const roomKindAgg = this.db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE kind = 'handoff') AS handoffs,
        COUNT(*) FILTER (WHERE kind = 'failover') AS failovers
      FROM room_messages
    `).get();

    // 3. Single-pass SQLite json_extract aggregation (zero JS row-by-row JSON parsing!)
    const agentRows = this.db.prepare('SELECT agent_id, name, health_status FROM agents ORDER BY agent_id ASC').all();
    const byAgent = new Map();
    for (const a of agentRows) {
      byAgent.set(a.agent_id, {
        agent_id: a.agent_id,
        name: a.name,
        health_status: a.health_status,
        tasks_total: 0,
        tasks_completed: 0,
        tasks_failed: 0,
        chat_turns: 0,
        avg_duration_ms: 0,
        total_duration_ms: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        cost_usd: 0,
        cost_cny: 0,
        avg_tok_per_sec: 0,
        avg_ttft_ms: 0,
      });
    }

    for (const r of agentTaskRows) {
      const cnt = Number(r.cnt);
      taskCounts[r.status] = (taskCounts[r.status] || 0) + cnt;
      const entry = byAgent.get(r.assigned_agent_id);
      if (!entry) continue;
      entry.tasks_total += cnt;
      if (r.status === 'completed') entry.tasks_completed += cnt;
      if (r.status === 'failed') entry.tasks_failed += cnt;
    }

    const msgAggRows = this.db.prepare(`
      SELECT
        sender_id,
        COUNT(*) AS chat_turns,
        COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL THEN duration_ms ELSE 0 END), 0) AS total_duration_ms,
        COALESCE(SUM(CASE WHEN usage_json IS NOT NULL THEN CAST(COALESCE(json_extract(usage_json, '$.input_tokens'), 0) AS INTEGER) ELSE 0 END), 0) AS input_tokens,
        COALESCE(SUM(CASE WHEN usage_json IS NOT NULL THEN CAST(COALESCE(json_extract(usage_json, '$.cache_read_tokens'), json_extract(usage_json, '$.cached_input_tokens'), 0) AS INTEGER) ELSE 0 END), 0) AS cache_read_tokens,
        COALESCE(SUM(CASE WHEN usage_json IS NOT NULL THEN CAST(COALESCE(json_extract(usage_json, '$.output_tokens'), 0) AS INTEGER) ELSE 0 END), 0) AS output_tokens,
        COALESCE(SUM(CASE WHEN usage_json IS NOT NULL THEN CAST(COALESCE(json_extract(usage_json, '$.cost_usd'), 0) AS REAL) ELSE 0 END), 0) AS cost_usd,
        COALESCE(SUM(CASE WHEN usage_json IS NOT NULL THEN CAST(COALESCE(json_extract(usage_json, '$.cost_cny'), COALESCE(json_extract(usage_json, '$.cost_usd'), 0) * 7.2) AS REAL) ELSE 0 END), 0) AS cost_cny,
        AVG(CASE WHEN usage_json IS NOT NULL AND json_extract(usage_json, '$.tok_per_sec') > 0 THEN CAST(json_extract(usage_json, '$.tok_per_sec') AS REAL) END) AS avg_tok_per_sec,
        AVG(CASE WHEN usage_json IS NOT NULL AND json_extract(usage_json, '$.ttft_ms') > 0 THEN CAST(json_extract(usage_json, '$.ttft_ms') AS REAL) END) AS avg_ttft_ms
      FROM room_messages
      WHERE sender_type = 'agent' AND kind IN ('chat', 'synthesis')
      GROUP BY sender_id
    `).all();

    for (const m of msgAggRows) {
      const entry = byAgent.get(m.sender_id);
      if (!entry) continue;
      entry.chat_turns = Number(m.chat_turns || 0);
      entry.total_duration_ms = Number(m.total_duration_ms || 0);
      entry.input_tokens = Number(m.input_tokens || 0);
      entry.cache_read_tokens = Number(m.cache_read_tokens || 0);
      entry.output_tokens = Number(m.output_tokens || 0);
      entry.cost_usd = Number(m.cost_usd || 0);
      entry.cost_cny = Number(m.cost_cny || 0);
      entry.avg_tok_per_sec = m.avg_tok_per_sec ? Number(Number(m.avg_tok_per_sec).toFixed(1)) : 0;
      entry.avg_ttft_ms = m.avg_ttft_ms ? Math.round(Number(m.avg_ttft_ms)) : 0;
    }

    let totalInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let totalCostCny = 0;
    const speedSamples = [];
    const perAgent = [...byAgent.values()].map((e) => {
      totalInputTokens += e.input_tokens;
      totalCacheReadTokens += e.cache_read_tokens;
      totalOutputTokens += e.output_tokens;
      totalCostUsd += e.cost_usd;
      totalCostCny += e.cost_cny;
      if (e.avg_tok_per_sec > 0) speedSamples.push(e.avg_tok_per_sec);
      return {
        ...e,
        avg_duration_ms: e.chat_turns > 0 ? Math.round(e.total_duration_ms / e.chat_turns) : 0,
        cost_usd: Number(e.cost_usd.toFixed(6)),
        cost_cny: Number(e.cost_cny.toFixed(4)),
      };
    });

    const result = {
      tasks_by_status: taskCounts,
      total_artifacts: totalArtifacts,
      total_handoffs: Number(roomKindAgg?.handoffs || 0),
      total_failovers: Number(roomKindAgg?.failovers || 0),
      security_denies: Number(auditAgg?.denies || 0),
      secret_redactions: Number(auditAgg?.redactions || 0),
      usage_totals: {
        input_tokens: totalInputTokens,
        cache_read_tokens: totalCacheReadTokens,
        output_tokens: totalOutputTokens,
        cost_usd: Number(totalCostUsd.toFixed(6)),
        cost_cny: Number(totalCostCny.toFixed(4)),
        avg_tok_per_sec: speedSamples.length > 0
          ? Number((speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length).toFixed(1))
          : 0,
      },
      per_agent: perAgent,
    };

    this.cache = result;
    this.cacheTs = now;
    return result;
  }
}
