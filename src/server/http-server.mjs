import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { safeJsonParse, sha256Buffer } from '../core/ids.mjs';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function timingSafeStrEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class GatewayHttpServer {
  constructor({
    db = null,
    config,
    discoveryService,
    providerPricingService = null,
    skillHubService = null,
    cliUpdaterService = null,
    sessionSpendService = null,
    accountBalanceService = null,
    appUpdateService = null,
    maintenanceService,
    workspaceService = null,
    browserBridgeService = null,
    registryService,
    taskService,
    roomService,
    projectService = null,
    roomOrchestrator,
    patchService,
    statsService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    orchestrator,
    logger,
  }) {
    this.db = db;
    this.config = config;
    this.discoveryService = discoveryService;
    this.providerPricingService = providerPricingService;
    this.skillHubService = skillHubService;
    this.cliUpdaterService = cliUpdaterService;
    this.sessionSpendService = sessionSpendService;
    this.accountBalanceService = accountBalanceService;
    this.appUpdateService = appUpdateService;
    this.maintenanceService = maintenanceService;
    this.workspaceService = workspaceService;
    this.browserBridgeService = browserBridgeService;
    this.registryService = registryService;
    this.taskService = taskService;
    this.roomService = roomService;
    this.projectService = projectService;
    this.roomOrchestrator = roomOrchestrator;
    this.patchService = patchService;
    this.statsService = statsService;
    this.artifactStore = artifactStore;
    this.contextService = contextService;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
    this.orchestrator = orchestrator;
    this.logger = logger;
    this.publicDir = path.win32.join(config.workspace_root, 'src', 'server', 'public');
    this.server = null;
    this.sseClients = new Set();
    this.staticCache = new Map(); // relPath -> { mtimeMs, etag, content, gzipContent, mime }
    this.csrfToken = crypto.randomBytes(24).toString('hex');
    this.startedAt = new Date().toISOString();
  }

  getAllowedOrigins() {
    const port = this.config.bind.port;
    return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  }

  /**
   * Defense-in-depth local loopback security guard:
   * - Validates Host header (prevents DNS rebinding)
   * - Rejects cross-origin browser requests via Origin & Sec-Fetch-Site
   * - Requires application/json + per-boot X-AgentHub-Token on mutating browser requests
   */
  verifyLocalSecurity(req, pathname) {
    const port = this.config.bind.port;
    const host = String(req.headers.host || '').trim().toLowerCase();
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost']);
    if (host && !allowedHosts.has(host)) {
      throw Object.assign(new Error(`Forbidden Host header: ${host}`), { status: 403, code: 'FORBIDDEN_HOST' });
    }

    if (!pathname.startsWith('/api/')) return;

    const origin = String(req.headers.origin || '').trim().toLowerCase();
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    const secFetchMode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
    const allowedOrigins = this.getAllowedOrigins();

    if (origin && !allowedOrigins.has(origin)) {
      throw Object.assign(new Error(`Cross-origin API access blocked: ${origin}`), { status: 403, code: 'CSRF_BLOCKED' });
    }
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      throw Object.assign(new Error(`Cross-site browser request blocked: ${secFetchSite}`), { status: 403, code: 'CSRF_BLOCKED' });
    }

    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const isBrowserReq = Boolean(origin || secFetchSite);
    if (isMutating && isBrowserReq) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (Number(req.headers['content-length'] || 0) > 0 && !ct.includes('application/json')) {
        throw Object.assign(new Error('JSON Content-Type required'), { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' });
      }
      const token = String(req.headers['x-agenthub-token'] || '');
      if (!timingSafeStrEqual(token, this.csrfToken)) {
        throw Object.assign(new Error('Missing or invalid X-AgentHub-Token'), { status: 403, code: 'CSRF_TOKEN_INVALID' });
      }
    }
  }

  sendJson(res, status, obj, req = null) {
    const rawBuf = Buffer.from(JSON.stringify(obj), 'utf8');
    const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
    if (rawBuf.length >= 2048 && /\bgzip\b/i.test(acceptEnc)) {
      zlib.gzip(rawBuf, { level: 4 }, (err, gz) => {
        if (res.writableEnded) return;
        if (err) {
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': rawBuf.length,
            'Cache-Control': 'no-store',
          });
          res.end(rawBuf);
          return;
        }
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
          'Cache-Control': 'no-store',
          Vary: 'Accept-Encoding',
        });
        res.end(gz);
      });
      return;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': rawBuf.length,
      'Cache-Control': 'no-store',
    });
    res.end(rawBuf);
  }

  readJsonBody(req, { maxBytes = 2 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on('data', (c) => {
        if (aborted) return;
        total += c.length;
        if (total > maxBytes) {
          aborted = true;
          reject(Object.assign(new Error(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`), { status: 413 }));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (aborted) return;
        if (chunks.length === 0) return resolve({});
        const parsed = safeJsonParse(Buffer.concat(chunks).toString('utf8'), undefined);
        if (parsed === undefined) {
          reject(Object.assign(new Error('Invalid JSON request body'), { status: 400 }));
          return;
        }
        resolve(parsed);
      });
      req.on('error', reject);
    });
  }

  handleSse(req, res, url) {
    const headerLastId = Number(req.headers['last-event-id'] || 0);
    const queryLastId = Number(url.searchParams.get('last_event_id') || 0);
    const lastEventId = Math.max(headerLastId, queryLastId, 0);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    // Replay missed events from SQLite transactional outbox
    const replay = lastEventId > 0
      ? this.eventBus.listSince(lastEventId, { limit: 500 })
      : this.eventBus.listRecent(60);

    const safeWriteSse = (chunk) => {
      if (res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    };

    for (const ev of replay) {
      if (!safeWriteSse(`id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)) break;
    }

    let cleaned = false;
    const clientEntry = {
      res,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(keepalive);
        unsubscribe();
        this.sseClients.delete(clientEntry);
      },
    };

    const unsubscribe = this.eventBus.subscribe((ev) => {
      const line = ev.ephemeral
        ? `event: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`
        : `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`;
      if (!safeWriteSse(line)) clientEntry.cleanup();
    });

    const keepalive = setInterval(() => {
      if (!safeWriteSse(': ping\n\n')) clientEntry.cleanup();
    }, 15000);

    this.sseClients.add(clientEntry);
    req.on('close', () => clientEntry.cleanup());
    res.on('error', () => clientEntry.cleanup());
  }

  serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (rel.includes('..') || rel.includes('\\') || rel.includes(':')) {
      return this.sendJson(res, 403, { error: 'Forbidden' }, req);
    }
    const full = path.win32.join(this.publicDir, rel);
    let st;
    try {
      st = fs.statSync(full);
      if (!st.isFile()) return this.sendJson(res, 404, { error: 'Not Found' }, req);
    } catch {
      return this.sendJson(res, 404, { error: 'Not Found' }, req);
    }

    let entry = this.staticCache.get(rel);
    if (!entry || entry.mtimeMs !== st.mtimeMs) {
      let content = fs.readFileSync(full);
      const ext = path.win32.extname(full).toLowerCase();
      if (rel === 'index.html') {
        const htmlStr = content.toString('utf8').replace(
          '</head>',
          `  <meta name="agenthub-csrf" content="${this.csrfToken}" />\n</head>`
        );
        content = Buffer.from(htmlStr, 'utf8');
      }
      entry = {
        mtimeMs: st.mtimeMs,
        etag: `"${sha256Buffer(content).slice(0, 16)}"`,
        content,
        gzipContent: content.length >= 1024 ? zlib.gzipSync(content, { level: 5 }) : null,
        mime: STATIC_MIME[ext] || 'application/octet-stream',
      };
      this.staticCache.set(rel, entry);
    }

    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'no-cache' });
      res.end();
      return;
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (entry.gzipContent && /\bgzip\b/i.test(acceptEnc)) {
      res.writeHead(200, {
        'Content-Type': entry.mime,
        'Content-Encoding': 'gzip',
        'Content-Length': entry.gzipContent.length,
        ETag: entry.etag,
        'Cache-Control': 'no-cache',
        Vary: 'Accept-Encoding',
      });
      res.end(entry.gzipContent);
      return;
    }

    res.writeHead(200, {
      'Content-Type': entry.mime,
      'Content-Length': entry.content.length,
      ETag: entry.etag,
      'Cache-Control': 'no-cache',
    });
    res.end(entry.content);
  }

  async route(req, res) {
    const url = new URL(req.url, `http://127.0.0.1:${this.config.bind.port}`);
    const pathname = url.pathname;

    try {
      this.verifyLocalSecurity(req, pathname);

      if (req.method === 'GET' && pathname === '/api/events') {
        return this.handleSse(req, res, url);
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        const agents = this.registryService.listAgents({ enabledOnly: true });
        let tasksTotal = 0;
        let tasksWorking = 0;
        let approvalsPending = 0;
        if (this.db) {
          const tc = this.db.prepare(`
            SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END) AS working FROM tasks
          `).get();
          tasksTotal = Number(tc?.total || 0);
          tasksWorking = Number(tc?.working || 0);
          const ac = this.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'").get();
          const pc = this.db.prepare("SELECT COUNT(*) AS cnt FROM patch_applications WHERE status = 'pending_approval'").get();
          approvalsPending = Number(ac?.cnt || 0) + Number(pc?.cnt || 0);
        } else {
          const tasks = this.taskService.listTasks({ limit: 500 });
          tasksTotal = tasks.length;
          tasksWorking = tasks.filter((t) => t.status === 'working').length;
          approvalsPending = this.taskService.listApprovals({ status: 'pending' }).length;
        }
        const disc = this.discoveryService?.getSnapshot();
        return this.sendJson(res, 200, {
          ok: true,
          service: 'local-agent-gateway-win',
          pid: process.pid,
          started_at: this.startedAt,
          bind: `127.0.0.1:${this.config.bind.port}`,
          mcp_bind: `127.0.0.1:${this.config.bind.mcp_http_port}`,
          node_version: process.version,
          agents_total: agents.length,
          agents_healthy: agents.filter((a) => a.health_status === 'healthy').length,
          tasks_total: tasksTotal,
          tasks_working: tasksWorking,
          approvals_pending: approvalsPending,
          discovery: disc ? { scanned_at: disc.scanned_at, duration_ms: disc.duration_ms, summary: disc.summary } : null,
        }, req);
      }

      if (req.method === 'GET' && pathname === '/api/discovery') {
        const snap = this.discoveryService?.getSnapshot() || await this.discoveryService?.runDiscovery();
        return this.sendJson(res, 200, { discovery: snap });
      }

      if (req.method === 'POST' && pathname === '/api/discovery/rescan') {
        const body = await this.readJsonBody(req);
        const snap = await this.discoveryService.rescan({
          registryService: this.registryService,
          orchestrator: this.orchestrator,
          roomService: this.roomService,
          workspaceDir: body.workspace_dir || null,
        });
        return this.sendJson(res, 200, { ok: true, discovery: snap }, req);
      }

      if (req.method === 'PUT' && pathname === '/api/discovery/cli-overrides') {
        const body = await this.readJsonBody(req);
        const overrides = this.discoveryService.saveCliOverrides(body.overrides || body);
        const snap = await this.discoveryService.rescan({
          registryService: this.registryService,
          orchestrator: this.orchestrator,
          roomService: this.roomService,
          workspaceDir: body.workspace_dir || null,
        });
        return this.sendJson(res, 200, { ok: true, cli_overrides: overrides, discovery: snap }, req);
      }

      if (req.method === 'GET' && pathname === '/api/pricing' && this.providerPricingService) {
        this.providerPricingService.refresh();
        return this.sendJson(res, 200, this.providerPricingService.getSummary(), req);
      }

      if (req.method === 'PUT' && pathname === '/api/pricing/overrides' && this.providerPricingService) {
        const body = await this.readJsonBody(req);
        const summary = this.providerPricingService.saveOverrides(body);
        if (this.discoveryService?.snapshot) {
          this.discoveryService.snapshot.providers = summary.providers;
          this.discoveryService.snapshot.pricing = summary;
          for (const id of ['claude', 'codex', 'agy', 'copilot', 'dsh']) {
            if (this.discoveryService.snapshot.agents?.[id]) {
              this.discoveryService.snapshot.agents[id].provider = summary.providers[id] || null;
            }
          }
          this.accountBalanceService?.cache && (this.accountBalanceService.cacheAt = 0);
        }
        return this.sendJson(res, 200, { ok: true, pricing: summary }, req);
      }

      if (req.method === 'GET' && pathname === '/api/extensions') {
        const snap = this.discoveryService?.getSnapshot() || await this.discoveryService?.runDiscovery();
        return this.sendJson(res, 200, {
          extensions: snap?.extensions || {},
          scanned_at: snap?.scanned_at || null,
          summary: snap?.summary || null,
        }, req);
      }

      // ---- Unified Standalone Skill Hub APIs ----
      if (req.method === 'GET' && pathname === '/api/skills/unified' && this.skillHubService) {
        return this.sendJson(res, 200, this.skillHubService.listUnifiedSkills(), req);
      }

      if (req.method === 'POST' && pathname === '/api/skills/sync' && this.skillHubService) {
        const body = await this.readJsonBody(req);
        const result = this.skillHubService.syncSkillToTargets(body.slug, body.targets);
        const snap = this.discoveryService
          ? await this.discoveryService.rescan({
              registryService: this.registryService,
              orchestrator: this.orchestrator,
              roomService: this.roomService,
            })
          : null;
        return this.sendJson(res, 200, { ...result, discovery: snap }, req);
      }

      if (req.method === 'POST' && pathname === '/api/skills/create' && this.skillHubService) {
        const body = await this.readJsonBody(req);
        const result = this.skillHubService.createUnifiedSkill(body);
        const snap = this.discoveryService
          ? await this.discoveryService.rescan({
              registryService: this.registryService,
              orchestrator: this.orchestrator,
              roomService: this.roomService,
            })
          : null;
        return this.sendJson(res, 201, { ...result, discovery: snap }, req);
      }

      const skillTargetMatch = pathname.match(/^\/api\/skills\/([^/]+)\/target$/);
      if (req.method === 'PATCH' && skillTargetMatch && this.skillHubService) {
        const body = await this.readJsonBody(req);
        const slug = decodeURIComponent(skillTargetMatch[1]);
        const result = this.skillHubService.toggleSkillOnAgent(slug, body.agent_id, Boolean(body.enabled));
        const snap = this.discoveryService
          ? await this.discoveryService.rescan({
              registryService: this.registryService,
              orchestrator: this.orchestrator,
              roomService: this.roomService,
            })
          : null;
        return this.sendJson(res, 200, { ...result, discovery: snap }, req);
      }

      // ---- Native Windows CLI Update Check & Safe Update APIs (Explicit On-Demand Only) ----
      if (req.method === 'POST' && pathname === '/api/cli/check-updates' && this.cliUpdaterService) {
        const snap = this.discoveryService?.getSnapshot() || await this.discoveryService?.runDiscovery();
        const report = await this.cliUpdaterService.checkUpdates(snap);
        return this.sendJson(res, 200, report, req);
      }

      if (req.method === 'POST' && pathname === '/api/cli/update' && this.cliUpdaterService) {
        const body = await this.readJsonBody(req);
        const snapBefore = this.discoveryService?.getSnapshot() || await this.discoveryService?.runDiscovery();
        const result = await this.cliUpdaterService.updateAgent(body.agent_id, snapBefore);
        const snapAfter = this.discoveryService
          ? await this.discoveryService.rescan({
              registryService: this.registryService,
              orchestrator: this.orchestrator,
              roomService: this.roomService,
            })
          : null;
        return this.sendJson(res, 200, { ...result, discovery: snapAfter }, req);
      }

      // ---- Unified Local Session Hub & Real-Time Spend Ledger ("当时开销") ----
      if (req.method === 'GET' && pathname === '/api/sessions/unified' && this.sessionSpendService) {
        const source = url.searchParams.get('source') || 'all';
        const query = url.searchParams.get('q') || '';
        const limit = Number(url.searchParams.get('limit') || 60);
        return this.sendJson(res, 200, this.sessionSpendService.listUnifiedSessions({ source, query, limit }), req);
      }

      if (req.method === 'GET' && pathname === '/api/sessions/preview' && this.sessionSpendService) {
        const id = url.searchParams.get('id') || '';
        const maxTurns = Number(url.searchParams.get('max_turns') || 24);
        return this.sendJson(res, 200, this.sessionSpendService.readSessionTurns(id, maxTurns), req);
      }

      if (req.method === 'POST' && pathname === '/api/sessions/import' && this.sessionSpendService) {
        const body = await this.readJsonBody(req);
        const out = this.sessionSpendService.importSessionIntoRoom(body.session_id);
        return this.sendJson(res, 201, out, req);
      }

      if (req.method === 'GET' && pathname === '/api/spend/ledger' && this.sessionSpendService) {
        const rawDays = url.searchParams.get('days');
        const days = rawDays === 'all' || rawDays === '0' ? 'all' : Number(rawDays || 30);
        return this.sendJson(res, 200, this.sessionSpendService.getSpendLedger({ days }), req);
      }

      // ---- Live API Account Balances (DeepSeek/Moonshot/etc.) & Agy Quota (`agy usage --json`) ----
      if (req.method === 'GET' && pathname === '/api/accounts/balances' && this.accountBalanceService) {
        const force = url.searchParams.get('force') === 'true' || url.searchParams.get('force') === '1';
        const data = await this.accountBalanceService.getBalances({ force });
        return this.sendJson(res, 200, data, req);
      }

      if (req.method === 'POST' && pathname === '/api/accounts/balances/refresh' && this.accountBalanceService) {
        const data = await this.accountBalanceService.getBalances({ force: true });
        return this.sendJson(res, 200, data, req);
      }

      // ---- App Settings & GitHub Releases Update APIs ----
      if (req.method === 'GET' && pathname === '/api/system/fonts' && this.appUpdateService) {
        const fonts = await this.appUpdateService.listSystemFonts();
        return this.sendJson(res, 200, { fonts }, req);
      }

      if (req.method === 'GET' && pathname === '/api/app/settings' && this.appUpdateService) {
        return this.sendJson(res, 200, this.appUpdateService.getInfo(), req);
      }

      if (req.method === 'PUT' && pathname === '/api/app/settings' && this.appUpdateService) {
        const body = await this.readJsonBody(req);
        const info = this.appUpdateService.saveSettings(body);
        return this.sendJson(res, 200, { ok: true, settings: info }, req);
      }

      if (req.method === 'POST' && pathname === '/api/app/check-update' && this.appUpdateService) {
        const report = await this.appUpdateService.checkForUpdates();
        return this.sendJson(res, 200, report, req);
      }

      if (req.method === 'POST' && pathname === '/api/app/apply-update' && this.appUpdateService) {
        const body = await this.readJsonBody(req);
        const out = await this.appUpdateService.downloadAndApplyUpdate({ force: Boolean(body.force) });
        return this.sendJson(res, 202, out, req);
      }

      if (req.method === 'GET' && pathname === '/api/agents') {
        return this.sendJson(res, 200, {
          agents: this.registryService.listAgents({
            enabledOnly: url.searchParams.get('enabled') === 'true',
            capability: url.searchParams.get('capability') || null,
            role: url.searchParams.get('role') || null,
          }),
        });
      }

      if (req.method === 'POST' && pathname === '/api/agents/health-check') {
        const results = await this.orchestrator.runHealthChecks();
        return this.sendJson(res, 200, { results });
      }

      // ---- Project Workspaces, Persistent Charter & Multi-Thread Relay APIs ----
      if (req.method === 'GET' && pathname === '/api/projects' && this.projectService) {
        return this.sendJson(res, 200, { projects: this.projectService.listProjects() }, req);
      }

      if (req.method === 'POST' && pathname === '/api/projects' && this.projectService) {
        const body = await this.readJsonBody(req);
        let validatedWs = null;
        let createdDir = false;
        const autoCreateDir = body.auto_create_dir === true || (body.auto_create_dir !== false && !body.workspace_dir);

        if (autoCreateDir) {
          const fallbackRoot = this.appUpdateService?.getInfo()?.projects_root
            || path.win32.join(os.homedir(), 'AgentHubProjects');
          const rawRoot = String(body.projects_root || fallbackRoot).trim();
          const resolvedRoot = path.win32.resolve(rawRoot);
          const driveRoot = path.win32.parse(resolvedRoot).root;
          if (!driveRoot || !fs.existsSync(driveRoot)) {
            throw Object.assign(new Error(`项目总根目录所在盘符不存在: ${resolvedRoot}`), { status: 400 });
          }

          const rawFolder = String(body.folder_name || body.name || '').trim();
          let safeFolder = rawFolder
            .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
            .replace(/\s+/g, '-')
            .replace(/^[.\s-]+|[.\s-]+$/g, '')
            .slice(0, 80);
          if (!safeFolder || safeFolder === '.' || safeFolder === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safeFolder)) {
            safeFolder = `project-${Date.now().toString(36)}`;
          }

          const targetDir = path.win32.resolve(resolvedRoot, safeFolder);
          const rel = path.win32.relative(resolvedRoot, targetDir);
          if (!rel || rel.startsWith('..') || path.win32.isAbsolute(rel)) {
            throw Object.assign(new Error(`非法项目子目录名: ${rawFolder}`), { status: 400 });
          }

          // Validate path policy BEFORE creating directory on disk
          validatedWs = this.permissionService.checkPathAccess({
            actorId: 'user',
            rawPath: targetDir,
            mode: 'write',
            allowedPaths: [targetDir],
            deniedPaths: [],
            allowNonExistent: true,
          });

          const existedBefore = fs.existsSync(targetDir);
          fs.mkdirSync(targetDir, { recursive: true });
          createdDir = !existedBefore;

          if (body.projects_root && body.save_projects_root !== false && this.appUpdateService) {
            try { this.appUpdateService.saveSettings({ projects_root: resolvedRoot }); } catch { /* non-fatal */ }
          }
        } else if (body.workspace_dir) {
          validatedWs = this.permissionService.checkPathAccess({
            actorId: 'user',
            rawPath: body.workspace_dir,
            mode: 'read',
            allowedPaths: [body.workspace_dir],
            deniedPaths: [],
            allowNonExistent: false,
          });
        }

        const out = this.projectService.createProject({
          name: body.name,
          description: body.description,
          workspaceDir: validatedWs,
          charter: body.charter || { goal: body.goal, stack: body.stack, rules: body.rules, stage: body.stage },
          preset: body.preset || 'blank',
          roles: body.roles || null,
          createInitialRoom: body.create_initial_room !== false,
          initialRoomTitle: body.initial_room_title || '立项与方案对齐',
        });
        return this.sendJson(res, 201, {
          ...out,
          created_dir: createdDir,
          projects_root: this.appUpdateService?.getInfo()?.projects_root || null,
        }, req);
      }

      const projMsItemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/milestones\/([^/]+)$/);
      if (req.method === 'PATCH' && projMsItemMatch && this.projectService) {
        const body = await this.readJsonBody(req);
        const project = this.projectService.updateMilestone(projMsItemMatch[1], projMsItemMatch[2], body, { actorId: 'user' });
        return this.sendJson(res, 200, { project, milestones: project.milestones }, req);
      }
      if (req.method === 'DELETE' && projMsItemMatch && this.projectService) {
        const project = this.projectService.deleteMilestone(projMsItemMatch[1], projMsItemMatch[2], { actorId: 'user' });
        return this.sendJson(res, 200, { project, milestones: project.milestones }, req);
      }

      const projMsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/milestones$/);
      if (req.method === 'GET' && projMsMatch && this.projectService) {
        const project = this.projectService.getProject(projMsMatch[1]);
        if (!project) return this.sendJson(res, 404, { error: 'PROJECT_NOT_FOUND' }, req);
        return this.sendJson(res, 200, { milestones: project.milestones, summary: project.milestone_summary }, req);
      }
      if (req.method === 'POST' && projMsMatch && this.projectService) {
        const body = await this.readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items : [body];
        const project = this.projectService.upsertMilestones(projMsMatch[1], items, {
          replace: Boolean(body.replace),
          actorId: 'user',
        });
        return this.sendJson(res, 201, { project, milestones: project.milestones }, req);
      }

      const projRolesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/roles$/);
      if (req.method === 'PUT' && projRolesMatch && this.projectService) {
        const body = await this.readJsonBody(req);
        const project = this.projectService.updateProjectRoles(projRolesMatch[1], body.roles || [], { actorId: 'user' });
        return this.sendJson(res, 200, { project }, req);
      }

      const projRoomsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/rooms$/);
      if (req.method === 'POST' && projRoomsMatch && this.projectService) {
        const body = await this.readJsonBody(req);
        const out = this.projectService.createProjectThread(projRoomsMatch[1], {
          title: body.title || '',
          sourceRoomId: body.source_room_id || null,
          handoffSummary: body.handoff_summary || '',
          defaultMode: body.default_mode || 'collab',
          directAgentId: body.direct_agent_id || null,
        });
        return this.sendJson(res, 201, out, req);
      }

      const projDetailMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (req.method === 'GET' && projDetailMatch && this.projectService) {
        const project = this.projectService.getProject(projDetailMatch[1]);
        if (!project) return this.sendJson(res, 404, { error: 'PROJECT_NOT_FOUND' }, req);
        const rooms = this.roomService.listRooms().filter((r) => r.project_id === project.project_id);
        return this.sendJson(res, 200, { project, rooms }, req);
      }
      if (req.method === 'PATCH' && projDetailMatch && this.projectService) {
        const body = await this.readJsonBody(req);
        let validatedWs;
        if (body.workspace_dir) {
          validatedWs = this.permissionService.checkPathAccess({
            actorId: 'user',
            rawPath: body.workspace_dir,
            mode: 'read',
            allowedPaths: [body.workspace_dir],
            deniedPaths: [],
            allowNonExistent: false,
          });
        }
        const project = this.projectService.updateProjectCharter(
          projDetailMatch[1],
          { ...body, workspace_dir: validatedWs },
          { actorId: 'user' }
        );
        return this.sendJson(res, 200, { project }, req);
      }
      if (req.method === 'DELETE' && projDetailMatch && this.projectService) {
        const delRooms = url.searchParams.get('delete_rooms') === 'true';
        const out = this.projectService.deleteProject(projDetailMatch[1], { deleteRooms: delRooms });
        return this.sendJson(res, 200, out, req);
      }

      // ---- Group Chat Room APIs ----
      if (req.method === 'GET' && pathname === '/api/rooms/search') {
        const q = url.searchParams.get('q') || '';
        const roomId = url.searchParams.get('room_id') || null;
        const limit = Number(url.searchParams.get('limit') || 30);
        return this.sendJson(res, 200, this.roomService.searchMessages(q, { roomId, limit }), req);
      }

      if (req.method === 'GET' && pathname === '/api/rooms') {
        this.roomService.ensureDefaultRoom();
        return this.sendJson(res, 200, { rooms: this.roomService.listRooms() }, req);
      }

      if (req.method === 'POST' && pathname === '/api/rooms') {
        const body = await this.readJsonBody(req);
        let validatedWorkspace = null;
        if (body.workspace_dir) {
          validatedWorkspace = this.permissionService.checkPathAccess({
            actorId: 'user',
            rawPath: body.workspace_dir,
            mode: 'read',
            allowedPaths: [body.workspace_dir],
            deniedPaths: [],
            allowNonExistent: false,
          });
        }
        const room = this.roomService.createRoom({
          title: body.title,
          description: body.description,
          defaultMode: body.default_mode,
          maxHops: body.max_hops_per_round,
          autoFailover: body.auto_failover ?? true,
          autoSynthesize: body.auto_synthesize ?? false,
          workspaceDir: validatedWorkspace,
          projectId: body.project_id || null,
          participantIds: body.participant_ids || null,
          directAgentId: body.direct_agent_id || null,
        });
        return this.sendJson(res, 201, { room });
      }

      const roomExportMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/export$/);
      if (req.method === 'GET' && roomExportMatch) {
        const md = this.roomService.exportRoomMarkdown(roomExportMatch[1]);
        const buf = Buffer.from(md, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Length': buf.length,
          'Content-Disposition': `attachment; filename="${roomExportMatch[1]}-transcript.md"`,
        });
        res.end(buf);
        return;
      }

      const roundCancelMatch = pathname.match(/^\/api\/rooms\/rounds\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && roundCancelMatch) {
        const body = await this.readJsonBody(req);
        const out = await this.roomOrchestrator.cancelRound(roundCancelMatch[1], body.reason || '用户截断了当前回复');
        return this.sendJson(res, 200, out);
      }

      const roomStopMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/stop$/);
      if (req.method === 'POST' && roomStopMatch) {
        const body = await this.readJsonBody(req);
        const out = await this.roomOrchestrator.stopRoom(roomStopMatch[1], body.reason || '用户截断了当前回复');
        return this.sendJson(res, 200, out);
      }

      const roomClearMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/clear$/);
      if (req.method === 'POST' && roomClearMatch) {
        await this.roomOrchestrator.stopRoom(roomClearMatch[1], '清空当前群聊');
        const out = this.roomService.clearRoomMessages(roomClearMatch[1]);
        return this.sendJson(res, 200, out);
      }

      const roomSynthMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/synthesize$/);
      if (req.method === 'POST' && roomSynthMatch) {
        const body = await this.readJsonBody(req);
        const out = this.roomOrchestrator.triggerManualSynthesis(roomSynthMatch[1], {
          note: body.note || '',
        });
        return this.sendJson(res, 202, out, req);
      }

      // ---- Workspace Intelligence & Attachment Staging APIs ----
      if (req.method === 'GET' && pathname === '/api/workspace/status' && this.workspaceService) {
        const roomId = url.searchParams.get('room_id');
        const room = roomId ? this.roomService.getRoom(roomId) : null;
        const ws = room?.workspace_dir || this.config.workspace_root;
        const status = await this.workspaceService.getWorkspaceStatus(ws);
        return this.sendJson(res, 200, status, req);
      }

      if (req.method === 'GET' && pathname === '/api/workspace/diff' && this.workspaceService) {
        const roomId = url.searchParams.get('room_id');
        const relPath = url.searchParams.get('path') || null;
        const room = roomId ? this.roomService.getRoom(roomId) : null;
        const ws = room?.workspace_dir || this.config.workspace_root;
        const diff = await this.workspaceService.getWorkspaceDiff(ws, relPath);
        return this.sendJson(res, 200, diff, req);
      }

      if (req.method === 'GET' && pathname === '/api/workspace/files' && this.workspaceService) {
        const roomId = url.searchParams.get('room_id');
        const q = url.searchParams.get('q') || '';
        const limit = Number(url.searchParams.get('limit') || 40);
        const room = roomId ? this.roomService.getRoom(roomId) : null;
        const ws = room?.workspace_dir || this.config.workspace_root;
        return this.sendJson(res, 200, this.workspaceService.listWorkspaceFiles(ws, { query: q, limit }), req);
      }

      if (req.method === 'GET' && pathname === '/api/browser/status') {
        const st = this.browserBridgeService
          ? await this.browserBridgeService.getStatus()
          : { ok: true, available: false, reason: '未启用内置浏览器桥接' };
        return this.sendJson(res, 200, st, req);
      }

      if (req.method === 'GET' && pathname === '/api/browser/local-servers') {
        const out = this.browserBridgeService
          ? await this.browserBridgeService.probeLocalServers()
          : { ok: true, servers: [] };
        return this.sendJson(res, 200, out, req);
      }

      if (req.method === 'GET' && pathname === '/api/workspace/file' && this.workspaceService) {
        const roomId = url.searchParams.get('room_id');
        const relPath = url.searchParams.get('path') || '';
        const room = roomId ? this.roomService.getRoom(roomId) : null;
        const ws = room?.workspace_dir || this.config.workspace_root;
        return this.sendJson(res, 200, this.workspaceService.readWorkspaceFilePreview(ws, relPath), req);
      }

      const roomAttachMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/attachments$/);
      if (req.method === 'POST' && roomAttachMatch && this.workspaceService) {
        const body = await this.readJsonBody(req, { maxBytes: 15 * 1024 * 1024 });
        const saved = this.workspaceService.saveAttachment({
          roomId: roomAttachMatch[1],
          filename: body.filename || 'paste.png',
          mimeType: body.mime_type || 'application/octet-stream',
          base64Data: body.data_base64 || '',
        });
        return this.sendJson(res, 201, { attachment: saved }, req);
      }

      const roomMsgMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/messages$/);
      if (req.method === 'POST' && roomMsgMatch) {
        const body = await this.readJsonBody(req);
        const out = this.roomOrchestrator.postUserMessage(roomMsgMatch[1], {
          text: body.text,
          mode: body.mode || null,
          maxHops: body.max_hops || null,
          attachments: body.attachments || [],
          targetAgentId: body.target_agent_id || null,
        });
        return this.sendJson(res, 202, out, req);
      }

      const roomRuntimeMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/runtime-config$/);
      if (req.method === 'PUT' && roomRuntimeMatch) {
        const body = await this.readJsonBody(req);
        const room = this.roomService.updateRuntimeConfig(roomRuntimeMatch[1], {
          permissionMode: body.permission_mode,
          participants: body.participants,
        });
        return this.sendJson(res, 200, { room }, req);
      }

      const roomRolesMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/roles$/);
      if (req.method === 'PUT' && roomRolesMatch) {
        const body = await this.readJsonBody(req);
        const room = this.roomService.updateParticipantsRoles(roomRolesMatch[1], body.participants || []);
        return this.sendJson(res, 200, { room });
      }

      const roomParticipantMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/participants\/([^/]+)$/);
      if (req.method === 'PATCH' && roomParticipantMatch) {
        const body = await this.readJsonBody(req);
        const room = this.roomService.updateParticipant(roomParticipantMatch[1], roomParticipantMatch[2], {
          enabled: body.enabled,
          roleHint: body.role_hint,
          priorityRank: body.priority_rank,
        });
        return this.sendJson(res, 200, { room });
      }

      const roomDetailMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (req.method === 'DELETE' && roomDetailMatch) {
        await this.roomOrchestrator.stopRoom(roomDetailMatch[1], '会话已删除');
        const out = this.roomService.deleteRoom(roomDetailMatch[1]);
        return this.sendJson(res, 200, out);
      }
      if (req.method === 'GET' && roomDetailMatch) {
        const room = this.roomService.getRoom(roomDetailMatch[1]);
        if (!room) return this.sendJson(res, 404, { error: 'ROOM_NOT_FOUND' });
        const limit = Math.min(300, Math.max(10, Number(url.searchParams.get('limit') || 150)));
        const before = url.searchParams.get('before') || null;
        const messages = this.roomService.listRoomMessages(room.room_id, { limit, beforeCreatedAt: before });
        const totalMessages = this.roomService.countRoomMessages(room.room_id);
        const pendingPatches = this.patchService.listPatchApps({ status: 'pending_approval' })
          .filter((p) => !p.room_id || p.room_id === room.room_id);
        const pendingApprovals = this.taskService.listApprovals({ status: 'pending' });
        const inputTasks = this.taskService.listTasks({ status: 'input-required', limit: 20 });
        return this.sendJson(res, 200, {
          room,
          messages,
          total_messages: totalMessages,
          has_more: before ? messages.length === limit : messages.length < totalMessages,
          pending_inline: {
            patches: pendingPatches,
            approvals: pendingApprovals,
            input_tasks: inputTasks,
          },
          live_turns: this.roomOrchestrator.getLiveTurns(room.room_id),
          active_rounds: [...this.roomOrchestrator.activeRounds.values()]
            .filter((r) => r.roomId === room.room_id)
            .map((r) => ({
              round_id: r.roundId,
              trace_id: r.traceId,
              hops_used: r.hopsUsed,
              max_hops: r.maxHops,
              active_task_ids: [...r.activeTaskIds],
            })),
        }, req);
      }

      if (req.method === 'PATCH' && roomDetailMatch) {
        const body = await this.readJsonBody(req);
        let validatedWorkspace = undefined;
        if (body.workspace_dir) {
          validatedWorkspace = this.permissionService.checkPathAccess({
            actorId: 'user',
            rawPath: body.workspace_dir,
            mode: 'read',
            allowedPaths: [body.workspace_dir],
            deniedPaths: [],
            allowNonExistent: false,
          });
        }
        const room = this.roomService.updateRoomSettings(roomDetailMatch[1], {
          title: body.title,
          defaultMode: body.default_mode,
          permissionMode: body.permission_mode,
          maxHops: body.max_hops_per_round,
          autoFailover: body.auto_failover,
          autoSynthesize: body.auto_synthesize,
          workspaceDir: validatedWorkspace,
          directAgentId: body.direct_agent_id,
        });
        return this.sendJson(res, 200, { room });
      }

      // ---- Usage / Cost Stats, System DB Telemetry & Approval-Gated Patch Applier APIs ----
      if (req.method === 'GET' && pathname === '/api/system/diagnostics') {
        const diag = this.maintenanceService?.getSystemDiagnostics({
          orchestrator: this.orchestrator,
          sseClientCount: this.sseClients.size,
        });
        return this.sendJson(res, 200, diag || {}, req);
      }

      if (req.method === 'POST' && pathname === '/api/system/maintenance' && this.maintenanceService) {
        const body = await this.readJsonBody(req);
        const report = this.maintenanceService.runMaintenance({
          vacuum: Boolean(body.vacuum),
          pruneEvents: body.prune_events !== false,
          keepEvents: Number(body.keep_events) || 5000,
          cleanStaging: body.clean_staging !== false,
          stagingMaxAgeMs: body.staging_max_age_ms !== undefined ? Number(body.staging_max_age_ms) : 0,
        });
        return this.sendJson(res, 200, report, req);
      }

      if (req.method === 'GET' && pathname === '/api/stats') {
        return this.sendJson(res, 200, this.statsService.getOverview(), req);
      }

      if (req.method === 'GET' && pathname === '/api/diagnostics/deadlocks') {
        return this.sendJson(res, 200, this.orchestrator.detectDeadlocksAndStalls());
      }

      if (req.method === 'POST' && pathname === '/api/backup') {
        const backupsDir = path.win32.join(this.config.storage.data_dir, 'backups', 'sqlite');
        fs.mkdirSync(backupsDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const destPath = path.win32.join(backupsDir, `gateway-${stamp}.sqlite`);
        const srcDb = new DatabaseSync(this.config.storage.sqlite_path, { readOnly: true });
        try {
          await sqliteBackup(srcDb, destPath);
        } finally {
          srcDb.close();
        }
        const byteSize = fs.statSync(destPath).size;
        const digest = await sha256FileStream(destPath);
        return this.sendJson(res, 201, {
          ok: true,
          backup_file: destPath,
          byte_size: byteSize,
          sha256: digest,
        }, req);
      }

      if (req.method === 'GET' && pathname === '/api/patches') {
        return this.sendJson(res, 200, {
          patches: this.patchService.listPatchApps({ status: url.searchParams.get('status') || null }),
        });
      }

      if (req.method === 'POST' && pathname === '/api/patches/request') {
        const body = await this.readJsonBody(req);
        const patchApp = this.patchService.requestPatchApply({
          artifactId: body.artifact_id,
          workspaceDir: body.workspace_dir || null,
          roomId: body.room_id || null,
          requestedBy: 'user',
        });
        return this.sendJson(res, 201, { patch: patchApp });
      }

      const patchDecideMatch = pathname.match(/^\/api\/patches\/([^/]+)\/decide$/);
      if (req.method === 'POST' && patchDecideMatch) {
        const body = await this.readJsonBody(req);
        const patchApp = this.patchService.decidePatchApply(patchDecideMatch[1], {
          decision: body.decision,
          reason: body.reason || '',
          decidedBy: 'user',
        });
        return this.sendJson(res, 200, { patch: patchApp });
      }

      const patchRollbackMatch = pathname.match(/^\/api\/patches\/([^/]+)\/rollback$/);
      if (req.method === 'POST' && patchRollbackMatch) {
        const body = await this.readJsonBody(req);
        const patchApp = this.patchService.rollbackPatch(patchRollbackMatch[1], {
          actorId: 'user',
          force: Boolean(body.force),
        });
        return this.sendJson(res, 200, { patch: patchApp });
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const tasks = this.taskService.listTasks({
          rootTaskId: url.searchParams.get('root_task_id') || null,
          traceId: url.searchParams.get('trace_id') || null,
          status: url.searchParams.get('status') || null,
          limit: Math.min(200, Number(url.searchParams.get('limit') || 100)),
        });
        return this.sendJson(res, 200, { tasks });
      }

      if (req.method === 'POST' && pathname === '/api/tasks') {
        const body = await this.readJsonBody(req);
        const result = this.taskService.createRootTask({
          goal: body.goal,
          assignedAgentId: body.assigned_agent_id || 'mvp-master-cli',
          skillId: body.skill_id || 'plan.orchestrate',
          acceptanceCriteria: body.acceptance_criteria || null,
          inputPayload: body.input_payload ?? null,
          inputRefs: body.input_refs || [],
          priority: body.priority ?? 50,
          idempotencyKey: body.idempotency_key || null,
          deadlineMs: body.deadline_ms || null,
          retryPolicy: body.retry_policy || null,
          requiredPermissions: body.required_permissions || null,
          requesterAgentId: 'user',
          dedupeWindowMs: Number(body.dedupe_window_ms || 0),
        });
        // Trigger immediate dispatch via serialized notifyWork() queue
        setImmediate(() => this.orchestrator.notifyWork());
        return this.sendJson(res, result.deduplicated ? 200 : 201, result);
      }

      const taskGraphMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/graph$/);
      if (req.method === 'GET' && taskGraphMatch) {
        const task = this.taskService.getTask(taskGraphMatch[1]);
        if (!task) return this.sendJson(res, 404, { error: 'TASK_NOT_FOUND' });
        return this.sendJson(res, 200, this.taskService.getTaskGraph(task.root_task_id));
      }

      const taskInputMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/input$/);
      if (req.method === 'POST' && taskInputMatch) {
        const body = await this.readJsonBody(req);
        const task = this.taskService.supplyInput(taskInputMatch[1], {
          responsePayload: body.response_payload || {},
          note: body.note || '',
          actorId: 'user',
        });
        setImmediate(() => this.orchestrator.notifyWork());
        return this.sendJson(res, 200, { task }, req);
      }

      const taskCancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && taskCancelMatch) {
        const body = await this.readJsonBody(req);
        const canceledIds = await this.orchestrator.cancelTask(taskCancelMatch[1], {
          reason: body.reason || 'Canceled via Web/API',
          actorId: 'user',
        });
        return this.sendJson(res, 200, { canceled_task_ids: canceledIds });
      }

      const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (req.method === 'GET' && taskDetailMatch) {
        const task = this.taskService.getTask(taskDetailMatch[1]);
        if (!task) return this.sendJson(res, 404, { error: 'TASK_NOT_FOUND' });
        return this.sendJson(res, 200, {
          task,
          messages: this.taskService.listMessages(task.task_id),
          attempts: this.taskService.listAttempts(task.task_id),
          artifacts: this.artifactStore.listByTask(task.task_id),
          context_pack: task.context_pack_id ? this.contextService.getContextPack(task.context_pack_id) : null,
          approvals: this.taskService.listApprovals({ taskId: task.task_id }),
        });
      }

      if (req.method === 'GET' && pathname === '/api/approvals') {
        return this.sendJson(res, 200, {
          approvals: this.taskService.listApprovals({ status: url.searchParams.get('status') || null }),
        });
      }

      const approvalDecideMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decide$/);
      if (req.method === 'POST' && approvalDecideMatch) {
        const body = await this.readJsonBody(req);
        const out = this.taskService.decideApproval(approvalDecideMatch[1], {
          decision: body.decision,
          reason: body.reason || '',
          decidedBy: 'user',
        });
        setImmediate(() => this.orchestrator.notifyWork());
        return this.sendJson(res, 200, out, req);
      }

      if (req.method === 'GET' && pathname === '/api/artifacts') {
        const traceId = url.searchParams.get('trace_id');
        const artifacts = traceId
          ? this.artifactStore.listByTrace(traceId)
          : this.artifactStore.listRecent(100);
        return this.sendJson(res, 200, { artifacts });
      }

      const artifactReadMatch = pathname.match(/^\/api\/artifacts\/([^/]+)$/);
      if (req.method === 'GET' && artifactReadMatch) {
        const art = this.artifactStore.readArtifact(artifactReadMatch[1], { actorId: 'user' });
        const isImg = String(art.metadata?.mime_type || '').toLowerCase().startsWith('image/');
        return this.sendJson(res, 200, {
          metadata: art.metadata,
          content: isImg ? '' : art.text,
          data_url: isImg ? `data:${art.metadata.mime_type};base64,${art.buffer.toString('base64')}` : null,
        });
      }

      if (req.method === 'GET' && pathname === '/api/audit') {
        return this.sendJson(res, 200, {
          audit_logs: this.permissionService.listAuditLogs({
            limit: Math.min(200, Number(url.searchParams.get('limit') || 100)),
            taskId: url.searchParams.get('task_id') || null,
          }),
        });
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        return this.serveStatic(req, res, pathname);
      }

      return this.sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
    } catch (err) {
      const status = err.status || (err.name === 'PermissionError' ? 403 : 500);
      return this.sendJson(res, status, {
        error: err.code || 'INTERNAL_ERROR',
        message: err.message,
      });
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.route(req, res).catch((err) => {
          this.logger.error('HTTP route failure', { error: err.message });
          if (!res.headersSent) {
            this.sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err.message });
          }
        });
      });
      this.server.on('error', reject);
      this.server.listen(this.config.bind.port, '127.0.0.1', () => {
        this.logger.info(`Gateway Web & Control API listening on http://127.0.0.1:${this.config.bind.port}`);
        resolve();
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      for (const client of this.sseClients) {
        client.cleanup();
        try { client.res.end(); } catch { /* ignore */ }
      }
      this.sseClients.clear();
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}
