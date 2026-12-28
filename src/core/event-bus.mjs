import { nowIso, safeJsonParse } from './ids.mjs';
import { redactSecretsDeep } from './logger.mjs';

export class EventBus {
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger;
    this.subscribers = new Set();
  }

  /**
   * Transactional Outbox emit: inserts into SQLite events inside the caller's
   * transaction and notifies live subscribers ONLY after the transaction commits.
   */
  emit({ traceId, taskId = null, eventType, actorType, actorId, payload = {} }) {
    const createdAt = nowIso();
    const redacted = redactSecretsDeep(payload);
    const payloadJson = JSON.stringify(redacted.value);

    const res = this.db.prepare(`
      INSERT INTO events (trace_id, task_id, event_type, actor_type, actor_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(traceId, taskId, eventType, actorType, actorId, payloadJson, createdAt);

    const eventRecord = {
      event_id: Number(res.lastInsertRowid),
      trace_id: traceId,
      task_id: taskId,
      event_type: eventType,
      actor_type: actorType,
      actor_id: actorId,
      payload: redacted.value,
      created_at: createdAt,
    };

    this.db.onAfterCommit(() => {
      this.logger.debug(`event:${eventType}`, {
        event_id: eventRecord.event_id,
        trace_id: traceId,
        task_id: taskId,
        actor: `${actorType}:${actorId}`,
      });
      for (const listener of this.subscribers) {
        try {
          listener(eventRecord);
        } catch {
          // Isolate subscriber errors
        }
      }
    });

    return eventRecord;
  }

  /**
   * High-frequency ephemeral push (e.g. live streaming tokens/status) directly to SSE subscribers
   * without writing rows to SQLite events table.
   */
  emitEphemeral({ traceId = null, taskId = null, eventType, actorType = 'orchestrator', actorId = 'room_orchestrator', payload = {} }) {
    const eventRecord = {
      ephemeral: true,
      event_id: null,
      trace_id: traceId,
      task_id: taskId,
      event_type: eventType,
      actor_type: actorType,
      actor_id: actorId,
      payload,
      created_at: nowIso(),
    };
    for (const listener of this.subscribers) {
      try {
        listener(eventRecord);
      } catch {
        // Isolate subscriber errors
      }
    }
    return eventRecord;
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  listSince(lastEventId = 0, { limit = 200, traceId = null, taskId = null } = {}) {
    let rows;
    if (traceId) {
      rows = this.db.prepare(`
        SELECT * FROM events WHERE event_id > ? AND trace_id = ? ORDER BY event_id ASC LIMIT ?
      `).all(lastEventId, traceId, limit);
    } else if (taskId) {
      rows = this.db.prepare(`
        SELECT * FROM events WHERE event_id > ? AND task_id = ? ORDER BY event_id ASC LIMIT ?
      `).all(lastEventId, taskId, limit);
    } else {
      rows = this.db.prepare(`
        SELECT * FROM events WHERE event_id > ? ORDER BY event_id ASC LIMIT ?
      `).all(lastEventId, limit);
    }
    return rows.map((r) => ({
      event_id: Number(r.event_id),
      trace_id: r.trace_id,
      task_id: r.task_id,
      event_type: r.event_type,
      actor_type: r.actor_type,
      actor_id: r.actor_id,
      payload: safeJsonParse(r.payload_json, {}),
      created_at: r.created_at,
    }));
  }

  listRecent(limit = 100) {
    const rows = this.db.prepare(`
      SELECT * FROM events ORDER BY event_id DESC LIMIT ?
    `).all(limit);
    return rows.reverse().map((r) => ({
      event_id: Number(r.event_id),
      trace_id: r.trace_id,
      task_id: r.task_id,
      event_type: r.event_type,
      actor_type: r.actor_type,
      actor_id: r.actor_id,
      payload: safeJsonParse(r.payload_json, {}),
      created_at: r.created_at,
    }));
  }
}
