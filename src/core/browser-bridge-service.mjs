import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/**
 * BrowserBridgeService:
 * Connects the Node.js Gateway & MCP Tool Hub to the live Electron EmbeddedBrowserManager
 * strictly over 127.0.0.1 using an ephemeral per-boot Bearer token.
 * Enables Claude / Codex / Copilot / DSH (and UI APIs) to visibly navigate, inspect,
 * interact with, capture Console errors, and screenshot both localhost dev servers
 * and public websites inside AgentHub's built-in Chromium panel!
 */
export class BrowserBridgeService {
  constructor({ config, artifactStore = null, permissionService = null, logger = null }) {
    this.config = config;
    this.artifactStore = artifactStore;
    this.permissionService = permissionService;
    this.logger = logger;
  }

  resolveBridgeEndpoint() {
    const envUrl = String(process.env.AGENTHUB_BROWSER_BRIDGE_URL || '').trim();
    const envTok = String(process.env.AGENTHUB_BROWSER_BRIDGE_TOKEN || '').trim();

    // Always prefer the fresh runtime file if present AND its Electron PID is still alive
    const filePath = path.win32.join(this.config.storage.data_dir, 'browser-bridge.json');
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const pidAlive = (() => {
          if (!parsed?.pid) return true;
          try { process.kill(Number(parsed.pid), 0); return true; } catch { return false; }
        })();
        if (pidAlive && parsed?.url && parsed?.token && /^http:\/\/127\.0\.0\.1:\d+$/i.test(parsed.url)) {
          return { url: parsed.url, token: parsed.token };
        }
        if (!pidAlive) {
          try { fs.unlinkSync(filePath); } catch { /* ignore */ }
        }
      } catch { /* fallback to env */ }
    }

    if (envUrl && envTok && /^http:\/\/127\.0\.0\.1:\d+$/i.test(envUrl)) {
      return { url: envUrl, token: envTok };
    }
    return null;
  }

  callBridge(command, args = {}, timeoutMs = 28000) {
    const ep = this.resolveBridgeEndpoint();
    if (!ep) {
      return Promise.reject(
        new Error('内置浏览器未连接：请通过 AgentHub 桌面端（AgentHub.exe）启动，以便在右侧面板实时运行内置 Chromium 浏览器。')
      );
    }

    const u = new URL('/bridge/command', ep.url);
    const payload = Buffer.from(JSON.stringify({ command, args }), 'utf8');

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: Number(u.port),
          path: u.pathname,
          method: 'POST',
          timeout: timeoutMs,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            Authorization: `Bearer ${ep.token}`,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try { parsed = JSON.parse(raw); } catch { parsed = { ok: false, message: raw.slice(0, 400) }; }
            if (res.statusCode >= 400 || parsed.ok === false) {
              reject(new Error(parsed.message || parsed.error || `Browser bridge HTTP ${res.statusCode}`));
              return;
            }
            resolve(parsed);
          });
        }
      );
      req.on('error', (err) => reject(new Error(`无法连接桌面端内置浏览器桥接服务: ${err.message}`)));
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`内置浏览器操作超时 (${timeoutMs}ms)`));
      });
      req.write(payload);
      req.end();
    });
  }

  async getStatus() {
    const ep = this.resolveBridgeEndpoint();
    if (!ep) return { ok: true, available: false, reason: '未通过 Electron 桌面端运行' };
    try {
      return await this.callBridge('status', {}, 3000);
    } catch (err) {
      return { ok: true, available: false, reason: err.message };
    }
  }

  async probeLocalServers() {
    const ep = this.resolveBridgeEndpoint();
    if (!ep) return { ok: true, servers: [] };
    try {
      return await this.callBridge('probe_local', {}, 5000);
    } catch {
      return { ok: true, servers: [] };
    }
  }

  async open({ url, newTab = false, waitMs = 350, agentId = 'agent' }) {
    return this.callBridge('open', {
      url,
      new_tab: Boolean(newTab),
      wait_ms: waitMs,
      agent_id: agentId,
    }, 25000);
  }

  async inspect({ maxTextChars = 6000, maxElements = 45, agentId = 'agent' } = {}) {
    return this.callBridge('inspect', {
      max_text_chars: maxTextChars,
      max_elements: maxElements,
      agent_id: agentId,
    }, 15000);
  }

  async screenshot({ taskId, traceId, producerAgentId = 'agent', name = '' } = {}) {
    const saveDir = path.win32.join(this.config.storage.data_dir, 'browser-captures');
    const safeBase = String(name || `browser-${producerAgentId}-${Date.now()}`)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 64);
    const fname = safeBase.endsWith('.png') ? safeBase : `${safeBase}.png`;

    const cap = await this.callBridge('screenshot', {
      save_dir: saveDir,
      filename: fname,
      agent_id: producerAgentId,
    }, 18000);

    let artifactId = null;
    let sha256 = null;
    if (this.artifactStore && cap.file_path && fs.existsSync(cap.file_path) && taskId && traceId) {
      const pngBuf = fs.readFileSync(cap.file_path);
      const stored = this.artifactStore.putArtifact({
        taskId,
        traceId,
        name: fname,
        kind: 'file',
        mimeType: 'image/png',
        content: pngBuf,
        sourceType: 'mcp_tool',
        producerAgentId,
        summary: `Browser screenshot of ${cap.url || 'active tab'} (${cap.width}x${cap.height})`,
      });
      artifactId = stored.artifact_id;
      sha256 = stored.sha256;
    }

    return {
      ok: true,
      tab_id: cap.tab_id,
      url: cap.url,
      title: cap.title,
      width: cap.width,
      height: cap.height,
      byte_size: cap.byte_size,
      file_path: cap.file_path,
      artifact_id: artifactId,
      sha256,
    };
  }

  async interact(args = {}) {
    return this.callBridge('interact', args, 20000);
  }

  async getConsole({ level = 'all', limit = 50, clear = false } = {}) {
    return this.callBridge('console', { level, limit, clear }, 8000);
  }
}
