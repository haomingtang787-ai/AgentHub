import { WinCliAdapter } from './win-cli-adapter.mjs';
import { HttpApiAdapter } from './http-api-adapter.mjs';
import { McpAgentAdapter } from './mcp-agent-adapter.mjs';
import { WatchFolderAdapter } from './watch-folder-adapter.mjs';

/**
 * Unified Registry of all 4 Windows-native Agent Adapter classes:
 *  - `win-cli`      : Local CLI processes (Claude, Codex, Copilot, Node/PS workers)
 *  - `http-api`     : Local loopback HTTP REST/SSE agents (127.0.0.1 + NO_PROXY)
 *  - `mcp-agent`    : Local MCP stdio servers (JSON-RPC 2.0 + notifications/cancelled)
 *  - `watch-folder` : Closed/legacy folder-drop agents (atomic rename + HMAC + fs.watch/poll)
 */
export class AdapterManager {
  constructor({ config, logger, permissionService }) {
    this.adapters = new Map();
    this.adapters.set('win-cli', new WinCliAdapter({ config, logger, permissionService }));
    this.adapters.set('http-api', new HttpApiAdapter({ config, logger, permissionService }));
    this.adapters.set('mcp-agent', new McpAgentAdapter({ config, logger, permissionService }));
    this.adapters.set('watch-folder', new WatchFolderAdapter({ config, logger, permissionService }));
  }

  getAdapter(adapterType) {
    const adapter = this.adapters.get(adapterType);
    if (!adapter) {
      throw new Error(`Unsupported adapter_type "${adapterType}"`);
    }
    return adapter;
  }

  async healthCheckAgent(agentCard) {
    const adapter = this.adapters.get(agentCard.adapter_type);
    if (!adapter) {
      return { status: 'offline', detail: `Adapter "${agentCard.adapter_type}" not registered` };
    }
    return adapter.healthCheck(agentCard);
  }

  extendTaskTimeout(taskId, extraMs = 120000) {
    for (const adapter of this.adapters.values()) {
      if (adapter?.extendTaskTimeout?.(taskId, extraMs)) return true;
    }
    return false;
  }

  async cancelTask(taskId, adapterType, reason) {
    const adapter = this.adapters.get(adapterType);
    if (!adapter?.cancelTask) return false;
    return adapter.cancelTask(taskId, reason);
  }

  async reconcileOrphanAttempt(attempt) {
    const adapter = this.adapters.get(attempt.adapter_type);
    if (!adapter?.reconcileOrphanAttempt) return { wasAlive: false, killed: false };
    return adapter.reconcileOrphanAttempt(attempt);
  }
}
