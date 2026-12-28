import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './ids.mjs';

function dirSizeBytes(dirPath) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.win32.join(dirPath, ent.name);
      if (ent.isDirectory()) total += dirSizeBytes(full);
      else if (ent.isFile()) total += fs.statSync(full).size;
    }
  } catch {
    // Ignore transient FS errors
  }
  return total;
}

/**
 * MaintenanceService:
 * Keeps local SQLite & Windows staging storage lean over long-running usage:
 *  - Cleans stale staging directories for terminal/deleted tasks
 *  - Applies bounded retention to high-volume `events` table
 *  - Runs WAL checkpoint, PRAGMA optimize, optional VACUUM, and quick_check
 *  - Reports DB + Node.js runtime performance telemetry
 */
export class MaintenanceService {
  constructor({ db, config, logger, statsService = null }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.statsService = statsService;
    this.timer = null;
    this.lastRunAt = null;
    this.lastReport = null;
  }

  start(intervalMs = 30 * 60 * 1000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.runMaintenance({ vacuum: false, pruneEvents: true, cleanStaging: true, stagingMaxAgeMs: 6 * 3600 * 1000 });
      } catch (err) {
        this.logger?.warn('Background maintenance skipped', { error: err.message });
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  cleanStaleStagingDirs(maxAgeMs = 6 * 3600 * 1000) {
    const stagingRoot = this.config.storage?.staging_dir;
    if (!stagingRoot || !fs.existsSync(stagingRoot)) {
      return { removed: 0, bytes_freed: 0 };
    }
    const activeTaskIds = new Set(
      this.db
        .prepare("SELECT task_id FROM tasks WHERE status IN ('submitted', 'working', 'input-required', 'waiting-approval')")
        .all()
        .map((r) => r.task_id)
    );
    const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
    let removed = 0;
    let bytesFreed = 0;

    for (const ent of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (activeTaskIds.has(ent.name)) continue;
      const full = path.win32.join(stagingRoot, ent.name);
      try {
        const st = fs.statSync(full);
        if (maxAgeMs > 0 && st.mtimeMs > cutoff) continue;
        const sz = dirSizeBytes(full);
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
        bytesFreed += sz;
      } catch {
        // Ignore locked folder
      }
    }
    return { removed, bytes_freed: bytesFreed };
  }

  pruneOldEvents(keepLatest = 5000) {
    const cap = Math.max(200, Number(keepLatest) || 5000);
    const total = Number(this.db.prepare('SELECT COUNT(*) AS cnt FROM events').get().cnt);
    if (total <= cap) return 0;
    const cutoffRow = this.db
      .prepare('SELECT event_id FROM events ORDER BY event_id DESC LIMIT 1 OFFSET ?')
      .get(cap - 1);
    if (!cutoffRow) return 0;
    const res = this.db.prepare('DELETE FROM events WHERE event_id < ?').run(cutoffRow.event_id);
    return Number(res.changes || 0);
  }

  runMaintenance({
    vacuum = false,
    pruneEvents = true,
    keepEvents = 5000,
    cleanStaging = true,
    stagingMaxAgeMs = 0,
  } = {}) {
    const start = Date.now();
    const before = this.db.getTelemetry();

    const staging = cleanStaging ? this.cleanStaleStagingDirs(stagingMaxAgeMs) : { removed: 0, bytes_freed: 0 };
    const eventsPruned = pruneEvents ? this.pruneOldEvents(keepEvents) : 0;
    const opt = this.db.runOptimize({ vacuum });
    this.statsService?.invalidate?.();

    const after = this.db.getTelemetry();
    const report = {
      ok: true,
      ran_at: nowIso(),
      duration_ms: Date.now() - start,
      staging_dirs_removed: staging.removed,
      staging_bytes_freed: staging.bytes_freed,
      events_pruned: eventsPruned,
      db_bytes_before: before.db_bytes,
      db_bytes_after: after.db_bytes,
      wal_bytes_before: before.wal_bytes,
      wal_bytes_after: after.wal_bytes,
      quick_check: opt.quick_check,
      vacuumed: opt.vacuumed,
    };

    this.lastRunAt = report.ran_at;
    this.lastReport = report;
    this.logger?.info('Database & storage maintenance completed', {
      duration_ms: report.duration_ms,
      events_pruned: eventsPruned,
      staging_removed: staging.removed,
      wal_bytes_after: after.wal_bytes,
      quick_check: opt.quick_check,
    });
    return report;
  }

  getSystemDiagnostics({ orchestrator = null, sseClientCount = 0 } = {}) {
    const mem = process.memoryUsage();
    const dbStats = this.db.getTelemetry();
    const stagingDir = this.config.storage?.staging_dir;
    let stagingEntries = 0;
    if (stagingDir && fs.existsSync(stagingDir)) {
      try {
        stagingEntries = fs.readdirSync(stagingDir).length;
      } catch { /* ignore */ }
    }
    return {
      runtime: {
        pid: process.pid,
        node_version: process.version,
        uptime_sec: Math.round(process.uptime()),
        memory_rss_mb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
        heap_used_mb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
        sse_clients: sseClientCount,
        orchestrator_mode: orchestrator?.getSchedulerState?.() || null,
      },
      database: dbStats,
      storage: {
        staging_entries: stagingEntries,
        last_maintenance_at: this.lastRunAt,
        last_maintenance: this.lastReport,
      },
    };
  }
}
