import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sha256Text, safeJsonParse } from './ids.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';

export class RegistryService {
  constructor({ db, config, eventBus, logger }) {
    this.db = db;
    this.config = config;
    this.eventBus = eventBus;
    this.logger = logger;
    this.cardSchema = JSON.parse(
      fs.readFileSync(path.win32.join(config.workspace_root, 'contracts', 'agent-card.schema.json'), 'utf8')
    );
  }

  loadFromConfigFile(agentsConfigPath, { hydrateCards = null } = {}) {
    const resolved = path.win32.resolve(agentsConfigPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Agents config not found: ${resolved}`);
    }
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const rawCards = Array.isArray(raw.agents) ? raw.agents : [];
    const cards = typeof hydrateCards === 'function' ? hydrateCards(rawCards) : rawCards;
    const registered = [];
    const activeIds = new Set();

    for (const card of cards) {
      activeIds.add(card.agent_id);
      registered.push(this.registerAgentCard(card));
    }
    // Disable any stale agents from older configs no longer present in the active config file
    const allExisting = this.db.prepare('SELECT agent_id FROM agents').all();
    for (const row of allExisting) {
      if (!activeIds.has(row.agent_id)) {
        this.db.prepare("UPDATE agents SET enabled = 0, health_status = 'offline' WHERE agent_id = ?").run(row.agent_id);
      }
    }
    this.logger.info(`Loaded ${registered.length} agent card(s) from ${resolved}`);
    return registered;
  }

  registerAgentCard(card) {
    const check = validateAgainstSchema(this.cardSchema, card, 'AgentCard');
    if (!check.valid) {
      throw new Error(`Invalid Agent Card (${card?.agent_id || 'unknown'}): ${check.errors.join('; ')}`);
    }

    // Refuse non-loopback endpoints
    if (card.location?.endpoint_url && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?(\/.*)?$/i.test(card.location.endpoint_url)) {
      throw new Error(`SECURITY_POLICY_VIOLATION: Agent ${card.agent_id} endpoint_url must be local loopback`);
    }

    const cardJson = JSON.stringify(card);
    const cardSha = sha256Text(cardJson);
    const ts = nowIso();
    const enabledInt = card.enabled === false ? 0 : 1;

    this.db.inTransaction(() => {
      const existing = this.db.prepare('SELECT agent_id, created_at FROM agents WHERE agent_id = ?').get(card.agent_id);
      if (existing) {
        this.db.prepare(`
          UPDATE agents
          SET name = ?, version = ?, role = ?, adapter_type = ?, danger_level = ?,
              max_concurrent = ?, enabled = ?, card_json = ?, card_sha256 = ?, updated_at = ?
          WHERE agent_id = ?
        `).run(
          card.name,
          card.version,
          card.role,
          card.adapter_type,
          card.danger_level,
          card.concurrency.max_concurrent_tasks,
          enabledInt,
          cardJson,
          cardSha,
          ts,
          card.agent_id
        );
      } else {
        this.db.prepare(`
          INSERT INTO agents (
            agent_id, name, version, role, adapter_type, danger_level,
            max_concurrent, enabled, health_status, card_json, card_sha256,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?)
        `).run(
          card.agent_id,
          card.name,
          card.version,
          card.role,
          card.adapter_type,
          card.danger_level,
          card.concurrency.max_concurrent_tasks,
          enabledInt,
          cardJson,
          cardSha,
          ts,
          ts
        );
      }

      this.eventBus.emit({
        traceId: 'trc_system_registry',
        taskId: null,
        eventType: 'agent.registered',
        actorType: 'system',
        actorId: 'registry',
        payload: {
          agent_id: card.agent_id,
          adapter_type: card.adapter_type,
          role: card.role,
          enabled: enabledInt === 1,
          skills: card.skills.map((s) => s.skill_id),
        },
      });
    });

    return this.getAgent(card.agent_id);
  }

  hydrate(row) {
    if (!row) return null;
    const card = safeJsonParse(row.card_json, {});
    return {
      agent_id: row.agent_id,
      name: row.name,
      version: row.version,
      role: row.role,
      adapter_type: row.adapter_type,
      danger_level: row.danger_level,
      max_concurrent: row.max_concurrent,
      enabled: row.enabled === 1,
      health_status: row.health_status,
      last_health_at: row.last_health_at,
      last_health_detail: row.last_health_detail,
      card_sha256: row.card_sha256,
      card,
    };
  }

  getAgent(agentId) {
    const row = this.db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId);
    return this.hydrate(row);
  }

  listAgents({ enabledOnly = false, capability = null, role = null } = {}) {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY role ASC, agent_id ASC').all();
    return rows
      .map((r) => this.hydrate(r))
      .filter((a) => (!enabledOnly || a.enabled))
      .filter((a) => (!role || a.role === role))
      .filter((a) => (!capability || (a.card.capabilities || []).includes(capability)));
  }

  getSkill(agentRecord, skillId) {
    if (!agentRecord?.card?.skills) return null;
    return agentRecord.card.skills.find((s) => s.skill_id === skillId) || null;
  }

  updateHealth(agentId, { status, detail }) {
    const ts = nowIso();
    const prev = this.db.prepare('SELECT health_status FROM agents WHERE agent_id = ?').get(agentId);
    if (!prev) return;

    this.db.inTransaction(() => {
      this.db.prepare(`
        UPDATE agents
        SET health_status = ?, last_health_at = ?, last_health_detail = ?, updated_at = ?
        WHERE agent_id = ?
      `).run(status, ts, detail, ts, agentId);

      if (prev.health_status !== status) {
        this.eventBus.emit({
          traceId: 'trc_system_health',
          taskId: null,
          eventType: 'agent.health_changed',
          actorType: 'watchdog',
          actorId: 'health_checker',
          payload: {
            agent_id: agentId,
            previous: prev.health_status,
            current: status,
            detail,
          },
        });
      }
    });
  }
}
