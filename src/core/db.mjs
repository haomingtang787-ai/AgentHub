import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_STMT_CACHE_SIZE = 256;

export class GatewayDatabase {
  constructor(sqlitePath, schemaSqlPath) {
    this.sqlitePath = sqlitePath;
    this.schemaSqlPath = schemaSqlPath;
    fs.mkdirSync(path.win32.dirname(sqlitePath), { recursive: true });
    this.db = new DatabaseSync(sqlitePath);
    this.txDepth = 0;
    this.afterCommitQueue = [];
    this.stmtCache = new Map();
    this.stmtHits = 0;
    this.stmtMisses = 0;
    this.applyPerformancePragmas();
    this.initializeSchema();
  }

  /**
   * Production Windows NTFS + SQLite WAL performance tuning:
   * - 16 MiB page cache in RAM (negative value = KiB)
   * - 128 MiB memory-mapped I/O for fast indexed reads
   * - In-memory temp tables/sorts
   * - Predictable 1000-page WAL autocheckpoint
   */
  applyPerformancePragmas() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16384;
      PRAGMA mmap_size = 134217728;
      PRAGMA wal_autocheckpoint = 1000;
    `);
  }

  initializeSchema() {
    const ddl = fs.readFileSync(this.schemaSqlPath, 'utf8');
    this.db.exec(ddl);

    // Apply ordered additive SQL migrations from contracts/migrations/ (idempotent via schema_migrations)
    const migrationsDir = path.win32.join(path.win32.dirname(this.schemaSqlPath), 'migrations');
    if (fs.existsSync(migrationsDir)) {
      const applied = new Set(
        this.db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version)
      );
      const files = fs.readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      for (const file of files) {
        const version = file.replace(/\.sql$/i, '');
        if (applied.has(version)) continue;
        const sql = fs.readFileSync(path.win32.join(migrationsDir, file), 'utf8');
        this.db.exec(sql);
      }
    }
  }

  /**
   * Bounded LRU Prepared Statement Cache: eliminates redundant SQL compilation
   * across high-frequency orchestrator ticks, SSE replays, and API reads.
   */
  prepare(sql) {
    const cached = this.stmtCache.get(sql);
    if (cached) {
      this.stmtHits += 1;
      // Refresh LRU position
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, cached);
      return cached;
    }
    this.stmtMisses += 1;
    const stmt = this.db.prepare(sql);
    this.stmtCache.set(sql, stmt);
    if (this.stmtCache.size > MAX_STMT_CACHE_SIZE) {
      const oldestKey = this.stmtCache.keys().next().value;
      this.stmtCache.delete(oldestKey);
    }
    return stmt;
  }

  clearStatementCache() {
    this.stmtCache.clear();
  }

  exec(sql) {
    return this.db.exec(sql);
  }

  /**
   * Registers a callback that runs ONLY after the outermost SQLite transaction commits.
   * Ensures SSE/EventBus subscribers never see uncommitted or rolled-back events.
   */
  onAfterCommit(fn) {
    if (this.txDepth === 0) {
      fn();
    } else {
      this.afterCommitQueue.push(fn);
    }
  }

  /**
   * Runs fn inside a SQLite BEGIN IMMEDIATE transaction (or SAVEPOINT if nested).
   */
  inTransaction(fn) {
    const isOuter = this.txDepth === 0;
    const spName = `sp_lag_${this.txDepth}`;

    if (isOuter) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${spName}`);
    }
    this.txDepth += 1;

    try {
      const result = fn();
      this.txDepth -= 1;
      if (isOuter) {
        this.db.exec('COMMIT');
        const callbacks = this.afterCommitQueue.splice(0, this.afterCommitQueue.length);
        for (const cb of callbacks) {
          try {
            cb();
          } catch {
            // Post-commit observers must not corrupt committed DB state
          }
        }
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      }
      return result;
    } catch (err) {
      this.txDepth -= 1;
      try {
        if (isOuter) {
          this.afterCommitQueue.length = 0;
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        }
      } catch {
        // Ignore secondary rollback error
      }
      throw err;
    }
  }

  getTelemetry() {
    const sqliteVer = this.prepare('SELECT sqlite_version() AS v').get().v;
    const pageSize = Number(this.db.prepare('PRAGMA page_size').get().page_size || 4096);
    const pageCount = Number(this.db.prepare('PRAGMA page_count').get().page_count || 0);
    const freelistCount = Number(this.db.prepare('PRAGMA freelist_count').get().freelist_count || 0);
    const journalMode = String(this.db.prepare('PRAGMA journal_mode').get().journal_mode || 'unknown');
    const dbBytes = fs.existsSync(this.sqlitePath) ? fs.statSync(this.sqlitePath).size : pageSize * pageCount;
    const walPath = `${this.sqlitePath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;

    const totalLookups = this.stmtHits + this.stmtMisses;
    const hitRate = totalLookups > 0 ? Number(((this.stmtHits / totalLookups) * 100).toFixed(1)) : 0;

    const ftsRow = this.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='room_messages_fts'").get();
    const indexCount = Number(
      this.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").get().cnt
    );
    const migrations = this.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version ASC').all();

    const tables = {};
    for (const tbl of ['agents', 'rooms', 'room_messages', 'tasks', 'task_attempts', 'artifacts', 'events', 'audit_logs']) {
      try {
        tables[tbl] = Number(this.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt);
      } catch {
        tables[tbl] = 0;
      }
    }

    return {
      sqlite_version: sqliteVer,
      journal_mode: journalMode,
      sqlite_path: this.sqlitePath,
      db_bytes: dbBytes,
      wal_bytes: walBytes,
      page_size: pageSize,
      page_count: pageCount,
      freelist_count: freelistCount,
      index_count: indexCount,
      fts5_enabled: Boolean(ftsRow),
      migrations_applied: migrations.length,
      latest_migration: migrations.at(-1)?.version || null,
      stmt_cache: {
        size: this.stmtCache.size,
        max_size: MAX_STMT_CACHE_SIZE,
        hits: this.stmtHits,
        misses: this.stmtMisses,
        hit_rate_pct: hitRate,
      },
      tables,
    };
  }

  runOptimize({ vacuum = false } = {}) {
    if (this.txDepth > 0) {
      throw new Error('Cannot run SQLite optimize/vacuum inside an active transaction');
    }
    const ckpt = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    this.db.exec('PRAGMA optimize');
    if (vacuum) {
      this.clearStatementCache();
      this.db.exec('VACUUM');
      this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    }
    const check = this.db.prepare('PRAGMA quick_check').get();
    return {
      checkpoint: ckpt,
      quick_check: check?.quick_check || 'ok',
      vacuumed: Boolean(vacuum),
    };
  }

  close() {
    try {
      this.db.exec('PRAGMA optimize');
    } catch {
      // Ignore optimize error during teardown
    }
    this.clearStatementCache();
    this.db.close();
  }
}
