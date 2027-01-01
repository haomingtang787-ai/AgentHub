const electron = process.versions && process.versions.electron ? require('electron') : {};
const { WebContentsView, Menu, session, shell } = electron;
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BLOCKED_SCHEMES = /^(?:file|javascript|vbscript|data|chrome|chrome-extension|devtools|electron|view-source):/i;
const LOCAL_DEV_PORTS = [3000, 3001, 4173, 4200, 5173, 5174, 5175, 8000, 8080, 8888];
const MAX_TABS = 8;
const MAX_CONSOLE_LOGS = 200;

function normalizeBrowserUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'about:blank';
  if (s === 'about:blank') return 'about:blank';
  if (BLOCKED_SCHEMES.test(s)) {
    throw new Error(`不允许在内置浏览器中打开受限协议: ${s.split(':')[0]}`);
  }
  if (/^https?:\/\//i.test(s)) {
    new URL(s);
    return s;
  }
  if (/^:\d{2,5}(\/.*)?$/.test(s)) {
    return `http://localhost${s}`;
  }
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(?::\d{1,5})?(?:\/.*)?$/i.test(s)) {
    return `http://${s}`;
  }
  // Looks like a domain/host (contains dot, no spaces)
  if (!/\s/.test(s) && /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d{1,5})?(?:\/.*)?$/.test(s)) {
    return `https://${s}`;
  }
  // Plain search keywords -> Bing Search (works reliably across CN/global networks)
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

function cleanUserAgent(rawUa) {
  return String(rawUa || '')
    .replace(/\s*Electron\/[\d.]+/gi, '')
    .replace(/\s*AgentHub\/[\d.]+/gi, '')
    .replace(/\s*local-agent-gateway-win\/[\d.]+/gi, '')
    .trim();
}

function clipText(val, max = 1200) {
  const s = String(val ?? '');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function probeSingleLocalPort(port, timeoutMs = 260) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function fetchLocalTitle(port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/', timeout: timeoutMs, headers: { Accept: 'text/html,*/*' } },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          if (total < 16384) {
            chunks.push(c);
            total += c.length;
          }
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const m = body.match(/<title[^>]*>([^<]{1,80})<\/title>/i);
          resolve({
            port,
            url: `http://localhost:${port}`,
            status: res.statusCode || 200,
            title: m ? m[1].replace(/\s+/g, ' ').trim() : `localhost:${port}`,
          });
        });
      }
    );
    req.on('error', () => resolve({ port, url: `http://localhost:${port}`, status: null, title: `localhost:${port}` }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ port, url: `http://localhost:${port}`, status: null, title: `localhost:${port}` });
    });
  });
}

class EmbeddedBrowserManager {
  constructor({ getMainWindow, getDataDir, gatewayPort = 18790 }) {
    this.getMainWindow = getMainWindow;
    this.getDataDir = getDataDir;
    this.gatewayPort = gatewayPort;
    this.partitionName = 'persist:agenthub_browser';
    this.tabs = new Map(); // tabId -> tab record
    this.tabOrder = [];
    this.activeTabId = null;
    this.visible = false;
    this.bounds = { x: 0, y: 0, width: 0, height: 0 };
    this.seq = 0;
    this.bridgeServer = null;
    this.bridgePort = null;
    this.bridgeToken = crypto.randomBytes(24).toString('hex');
    this.bridgeFilePath = null;
    this.agentBanner = null;
    this.agentBannerTimer = null;
    this.sessionConfigured = false;
  }

  ensureSession() {
    if (this.sessionConfigured) return session.fromPartition(this.partitionName);
    const ses = session.fromPartition(this.partitionName);
    const ua = cleanUserAgent(ses.getUserAgent());
    if (ua) ses.setUserAgent(ua);
    // Deny sensitive browser permissions by default (camera, mic, geolocation, notifications, clipboard)
    if (typeof ses.setPermissionRequestHandler === 'function') {
      ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
    }
    if (typeof ses.setPermissionCheckHandler === 'function') {
      ses.setPermissionCheckHandler(() => false);
    }
    this.sessionConfigured = true;
    return ses;
  }

  isBlockedInternalNavigation(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s || s === 'about:blank') return false;
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
      const host = u.hostname.toLowerCase();
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      if ((host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1')
        && (port === this.gatewayPort || (this.bridgePort && port === this.bridgePort))) {
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  async startBridgeServer() {
    if (this.bridgeServer) return this.getBridgeEnv();

    this.bridgeServer = http.createServer((req, res) => {
      this.handleBridgeRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.code || 'BROWSER_BRIDGE_ERROR', message: err.message }));
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.bridgeServer.once('error', reject);
      this.bridgeServer.listen(0, '127.0.0.1', () => {
        this.bridgePort = this.bridgeServer.address().port;
        resolve();
      });
    });

    this.writeBridgeMetadata();
    return this.getBridgeEnv();
  }

  writeBridgeMetadata() {
    try {
      const dataDir = this.getDataDir();
      fs.mkdirSync(dataDir, { recursive: true });
      this.bridgeFilePath = path.win32.join(dataDir, 'browser-bridge.json');
      fs.writeFileSync(
        this.bridgeFilePath,
        JSON.stringify({
          url: `http://127.0.0.1:${this.bridgePort}`,
          token: this.bridgeToken,
          pid: process.pid,
          started_at: new Date().toISOString(),
        }, null, 2),
        'utf8'
      );
    } catch { /* ignore */ }
  }

  getBridgeEnv() {
    return {
      AGENTHUB_BROWSER_BRIDGE_URL: this.bridgePort ? `http://127.0.0.1:${this.bridgePort}` : '',
      AGENTHUB_BROWSER_BRIDGE_TOKEN: this.bridgeToken,
    };
  }

  async handleBridgeRequest(req, res) {
    const auth = String(req.headers.authorization || '');
    const expected = `Bearer ${this.bridgeToken}`;
    const aBuf = Buffer.from(auth, 'utf8');
    const bBuf = Buffer.from(expected, 'utf8');
    if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED', message: 'Invalid browser bridge token' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/bridge/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...this.getState() }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/bridge/command') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
      return;
    }

    const chunks = [];
    let bodyBytes = 0;
    for await (const chunk of req) {
      bodyBytes += chunk.length;
      if (bodyBytes > 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE', message: 'Bridge request exceeds 1MB limit' }));
        return;
      }
      chunks.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'INVALID_JSON', message: 'Malformed JSON body' }));
      return;
    }
    const cmd = String(body.command || '');
    const args = body.args && typeof body.args === 'object' ? body.args : {};

    let result;
    if (cmd === 'status') {
      result = { ok: true, ...this.getState() };
    } else if (cmd === 'probe_local') {
      result = { ok: true, servers: await this.probeLocalServers() };
    } else if (cmd === 'open') {
      result = await this.navigate({
        url: args.url,
        tabId: args.tab_id || null,
        newTab: Boolean(args.new_tab),
        waitMs: args.wait_ms,
        byAgent: args.agent_id || 'agent',
      });
    } else if (cmd === 'inspect') {
      this.notifyAgentActivity(args.agent_id || 'agent', '正在读取页面结构与内容...');
      result = await this.inspect({
        tabId: args.tab_id || null,
        maxTextChars: args.max_text_chars,
        maxElements: args.max_elements,
      });
    } else if (cmd === 'screenshot') {
      this.notifyAgentActivity(args.agent_id || 'agent', '正在截取页面画面...');
      result = await this.captureScreenshot({
        tabId: args.tab_id || null,
        saveDir: args.save_dir || null,
        filename: args.filename || null,
        byAgent: args.agent_id || 'agent',
      });
    } else if (cmd === 'interact') {
      this.notifyAgentActivity(args.agent_id || 'agent', `正在执行页面交互 (${args.action || 'action'})...`);
      result = await this.interact({ ...args, byAgent: args.agent_id || 'agent' });
    } else if (cmd === 'console') {
      result = this.getConsole({
        tabId: args.tab_id || null,
        level: args.level || 'all',
        limit: args.limit || 50,
        clear: Boolean(args.clear),
      });
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'UNKNOWN_COMMAND', message: `Unknown command: ${cmd}` }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  }

  notifyAgentActivity(agentId, detail) {
    this.agentBanner = { agent_id: agentId, detail, at: Date.now() };
    if (this.agentBannerTimer) clearTimeout(this.agentBannerTimer);
    this.agentBannerTimer = setTimeout(() => {
      this.agentBanner = null;
      this.broadcastState();
    }, 6000);
    this.emitToRenderer('desktop:browser-event', {
      type: 'agent-open',
      agent_id: agentId,
      detail,
    });
    this.broadcastState();
  }

  emitToRenderer(channel, payload) {
    const win = this.getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      try {
        win.webContents.send(channel, payload);
      } catch { /* ignore */ }
    }
  }

  getState() {
    const tabs = this.tabOrder
      .map((id) => this.tabs.get(id))
      .filter(Boolean)
      .map((t) => ({
        tab_id: t.id,
        url: t.url,
        title: t.title || (t.url === 'about:blank' ? '新标签页' : t.url),
        loading: t.loading,
        can_go_back: t.canGoBack,
        can_go_forward: t.canGoForward,
        error_count: t.errorCount,
        console_count: t.consoleLogs.length,
        last_error: t.lastError,
      }));
    const active = this.activeTabId ? tabs.find((x) => x.tab_id === this.activeTabId) || null : null;
    const totalErrors = tabs.reduce((acc, t) => acc + t.error_count, 0);
    return {
      available: true,
      visible: this.visible,
      active_tab_id: this.activeTabId,
      active_tab: active,
      tabs,
      total_errors: totalErrors,
      agent_banner: this.agentBanner,
    };
  }

  broadcastState() {
    this.emitToRenderer('desktop:browser-state', this.getState());
  }

  createTab(initialUrl = 'about:blank', activate = true) {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) throw new Error('Main desktop window is not ready');

    if (this.tabs.size >= MAX_TABS) {
      // Reuse oldest non-active tab cleanly if limit reached
      const oldest = this.tabOrder.find((id) => id !== this.activeTabId) || this.tabOrder[0];
      if (oldest) this.closeTab(oldest);
    }

    // Validate URL strictly BEFORE creating WebContentsView (prevents orphan blank tabs)
    const safeUrl = normalizeBrowserUrl(initialUrl);
    if (this.isBlockedInternalNavigation(safeUrl)) {
      throw new Error('不允许在内置浏览器中打开受限协议或 AgentHub 内部控制端口');
    }

    this.ensureSession();
    const id = `btab_${++this.seq}`;
    const view = new WebContentsView({
      webPreferences: {
        partition: this.partitionName,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webgl: true,
        backgroundThrottling: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    win.contentView.addChildView(view);

    const tab = {
      id,
      view,
      url: 'about:blank',
      title: '新标签页',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      consoleLogs: [],
      errorCount: 0,
      lastError: null,
      createdAt: Date.now(),
    };
    this.tabs.set(id, tab);
    this.tabOrder.push(id);

    const wc = view.webContents;
    const syncNav = () => {
      if (wc.isDestroyed()) return;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.title;
      tab.canGoBack = wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
      tab.canGoForward = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
      this.broadcastState();
    };

    wc.on('did-start-loading', () => {
      tab.loading = true;
      tab.lastError = null;
      this.broadcastState();
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      syncNav();
    });
    wc.on('did-navigate', syncNav);
    wc.on('did-navigate-in-page', syncNav);
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title || tab.url;
      this.broadcastState();
    });
    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED (normal redirect/cancel)
      tab.loading = false;
      const msg = `页面加载失败 (${errorCode}): ${errorDescription} [${validatedURL || tab.url}]`;
      tab.lastError = msg;
      this.pushConsoleLog(tab, 'error', msg, validatedURL || tab.url, 0);
      this.broadcastState();
    });

    // Supports Electron 35+ single-event-object console-message signature AND legacy positional args
    wc.on('console-message', (evOrEvent, legacyLevel, legacyMessage, legacyLine, legacySource) => {
      let levelStr = 'log';
      let msg = '';
      let line = 0;
      let src = '';
      if (evOrEvent && typeof evOrEvent === 'object' && typeof evOrEvent.message === 'string') {
        const lv = evOrEvent.level;
        levelStr = (lv === 'error' || lv === 3) ? 'error' : (lv === 'warning' || lv === 'warn' || lv === 2) ? 'warn' : 'log';
        msg = evOrEvent.message;
        line = evOrEvent.lineNumber || 0;
        src = evOrEvent.sourceId || '';
      } else {
        levelStr = legacyLevel >= 3 ? 'error' : legacyLevel === 2 ? 'warn' : 'log';
        msg = String(legacyMessage || '');
        line = Number(legacyLine || 0);
        src = String(legacySource || '');
      }
      if (!msg.trim()) return;
      this.pushConsoleLog(tab, levelStr, msg, src, line);
      if (levelStr === 'error') this.broadcastState();
    });

    wc.on('will-navigate', (event, targetUrl) => {
      if (this.isBlockedInternalNavigation(targetUrl)) {
        event.preventDefault();
        this.pushConsoleLog(tab, 'error', `已拦截受限跳转: ${clipText(targetUrl, 160)}`, targetUrl, 0);
        this.broadcastState();
      }
    });
    wc.on('will-redirect', (event, targetUrl) => {
      if (this.isBlockedInternalNavigation(targetUrl)) {
        event.preventDefault();
        this.pushConsoleLog(tab, 'error', `已拦截受限重定向: ${clipText(targetUrl, 160)}`, targetUrl, 0);
        this.broadcastState();
      }
    });
    wc.on('render-process-gone', (_e, details) => {
      tab.loading = false;
      tab.lastError = `网页渲染进程异常退出: ${details?.reason || 'unknown'}`;
      this.pushConsoleLog(tab, 'error', tab.lastError, tab.url, 0);
      this.broadcastState();
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (!this.isBlockedInternalNavigation(url) && /^https?:\/\//i.test(String(url || ''))) {
        try {
          if (this.tabs.size < MAX_TABS) {
            this.createTab(url, true);
          } else {
            this.navigate({ url, tabId: tab.id }).catch(() => {});
          }
        } catch { /* ignore */ }
      }
      return { action: 'deny' };
    });

    wc.on('context-menu', (_e, params) => {
      const items = [
        { label: '后退', enabled: tab.canGoBack, click: () => this.goBack(tab.id) },
        { label: '前进', enabled: tab.canGoForward, click: () => this.goForward(tab.id) },
        { label: '刷新', click: () => this.reload(tab.id) },
        { type: 'separator' },
      ];
      if (params.isEditable) {
        items.push(
          { label: '剪切', role: 'cut', enabled: params.editFlags?.canCut },
          { label: '复制', role: 'copy', enabled: params.editFlags?.canCopy },
          { label: '粘贴', role: 'paste', enabled: params.editFlags?.canPaste }
        );
      } else if (params.selectionText) {
        items.push({ label: '复制选中文本', role: 'copy' });
      }
      if (params.linkURL && /^https?:\/\//i.test(params.linkURL) && !this.isBlockedInternalNavigation(params.linkURL)) {
        items.push(
          { label: '在新标签页打开链接', click: () => { try { this.createTab(params.linkURL, true); } catch { /* ignore */ } } },
          { label: '用系统默认浏览器打开', click: () => shell.openExternal(params.linkURL).catch(() => {}) }
        );
      }
      items.push(
        { type: 'separator' },
        { label: '检查元素 (DevTools)', click: () => this.openDevTools(tab.id, params.x, params.y) }
      );
      Menu.buildFromTemplate(items).popup({ window: win });
    });

    if (activate || !this.activeTabId) {
      this.activeTabId = id;
    }
    this.syncActiveViewBounds();

    if (safeUrl && safeUrl !== 'about:blank') {
      tab.url = safeUrl;
      wc.loadURL(safeUrl).catch(() => {});
    }
    this.broadcastState();
    return tab;
  }

  pushConsoleLog(tab, level, text, source = '', line = 0) {
    tab.consoleLogs.push({
      ts: new Date().toISOString(),
      level,
      text: clipText(text, 600),
      source: clipText(source, 200),
      line: Number(line || 0),
    });
    if (tab.consoleLogs.length > MAX_CONSOLE_LOGS) {
      tab.consoleLogs.shift();
    }
    if (level === 'error') {
      tab.errorCount += 1;
    }
  }

  ensureActiveTab(tabId = null) {
    if (tabId && this.tabs.has(tabId)) return this.tabs.get(tabId);
    if (this.activeTabId && this.tabs.has(this.activeTabId)) return this.tabs.get(this.activeTabId);
    return this.createTab('about:blank', true);
  }

  switchTab(tabId) {
    if (!this.tabs.has(tabId)) return this.getState();
    this.activeTabId = tabId;
    this.syncActiveViewBounds();
    this.broadcastState();
    return this.getState();
  }

  closeTab(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return this.getState();
    const win = this.getMainWindow();
    try {
      tab.view.setVisible(false);
      if (win && !win.isDestroyed()) win.contentView.removeChildView(tab.view);
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    } catch { /* ignore */ }

    this.tabs.delete(tabId);
    this.tabOrder = this.tabOrder.filter((id) => id !== tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.tabOrder[this.tabOrder.length - 1] || null;
    }
    this.syncActiveViewBounds();
    this.broadcastState();
    return this.getState();
  }

  setBounds({ x = 0, y = 0, width = 0, height = 0, visible = false } = {}) {
    this.bounds = {
      x: Math.max(0, Math.round(Number(x) || 0)),
      y: Math.max(0, Math.round(Number(y) || 0)),
      width: Math.max(0, Math.round(Number(width) || 0)),
      height: Math.max(0, Math.round(Number(height) || 0)),
    };
    this.visible = Boolean(visible) && this.bounds.width >= 40 && this.bounds.height >= 40;
    this.syncActiveViewBounds();
    return { ok: true, visible: this.visible, bounds: this.bounds };
  }

  syncActiveViewBounds() {
    for (const [id, tab] of this.tabs.entries()) {
      const show = this.visible && id === this.activeTabId;
      try {
        if (show) {
          tab.view.setBounds(this.bounds);
          tab.view.setVisible(true);
        } else {
          tab.view.setVisible(false);
        }
      } catch { /* ignore */ }
    }
  }

  async navigate({ url, tabId = null, newTab = false, waitMs = 300, timeoutMs = 18000, byAgent = null } = {}) {
    const normalized = normalizeBrowserUrl(url);
    if (this.isBlockedInternalNavigation(normalized)) {
      throw new Error('不允许在内置浏览器中打开受限协议或 AgentHub 内部控制端口');
    }
    if (byAgent) {
      this.notifyAgentActivity(byAgent, `正在打开 ${clipText(normalized, 64)}`);
    }

    const tab = newTab ? this.createTab('about:blank', true) : this.ensureActiveTab(tabId);
    this.activeTabId = tab.id;
    tab.lastError = null;
    this.syncActiveViewBounds();

    const wc = tab.view.webContents;
    if (normalized === 'about:blank') {
      await wc.loadURL('about:blank').catch(() => {});
      return { ok: true, tab_id: tab.id, url: 'about:blank', title: '新标签页', console_error_count: tab.errorCount };
    }

    // Load and wait cleanly for page finish (with bounded timeout so SPAs / slow sites never hang forever)
    const loadDone = new Promise((resolve) => {
      let settled = false;
      const done = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!wc.isDestroyed()) {
          wc.removeListener('did-finish-load', onFinish);
          wc.removeListener('did-fail-load', onFail);
          wc.removeListener('destroyed', onDestroyed);
        }
        resolve(status);
      };
      const onFinish = () => done('loaded');
      const onDestroyed = () => done('destroyed');
      const onFail = (_e, code, desc, _u, isMain) => {
        if (!isMain) return;
        if (code === -3) { done('aborted'); return; }
        done(`failed:${code}:${desc}`);
      };
      const timer = setTimeout(() => done('timeout_partial'), Math.min(30000, Math.max(3000, Number(timeoutMs) || 18000)));
      wc.once('did-finish-load', onFinish);
      wc.once('destroyed', onDestroyed);
      wc.on('did-fail-load', onFail);
    });

    tab.url = normalized;
    wc.loadURL(normalized).catch(() => {});
    const status = await loadDone;
    if (status === 'destroyed' || wc.isDestroyed()) {
      return { ok: false, tab_id: tab.id, status: 'destroyed', url: tab.url, title: tab.title, console_error_count: tab.errorCount };
    }
    const settleDelay = Math.min(5000, Math.max(120, Number(waitMs) || 300));
    await new Promise((r) => setTimeout(r, settleDelay));
    if (wc.isDestroyed()) {
      return { ok: false, tab_id: tab.id, status: 'destroyed', url: tab.url, title: tab.title, console_error_count: tab.errorCount };
    }

    tab.url = wc.getURL() || normalized;
    tab.title = wc.getTitle() || tab.url;
    this.broadcastState();

    let textPreview = '';
    try {
      textPreview = await wc.executeJavaScript(
        `(() => (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1400))()`,
        true
      );
    } catch { /* ignore */ }

    return {
      ok: !status.startsWith('failed:'),
      tab_id: tab.id,
      url: tab.url,
      title: tab.title,
      status,
      console_error_count: tab.errorCount,
      recent_errors: tab.consoleLogs.filter((l) => l.level === 'error').slice(-5),
      text_preview: textPreview,
    };
  }

  goBack(tabId = null) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;
    if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
    else if (wc.canGoBack()) wc.goBack();
    return this.getState();
  }

  goForward(tabId = null) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;
    if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
    else if (wc.canGoForward()) wc.goForward();
    return this.getState();
  }

  reload(tabId = null) {
    const tab = this.ensureActiveTab(tabId);
    tab.view.webContents.reload();
    return this.getState();
  }

  stop(tabId = null) {
    const tab = this.ensureActiveTab(tabId);
    tab.view.webContents.stop();
    tab.loading = false;
    this.broadcastState();
    return this.getState();
  }

  openDevTools(tabId = null, inspectX = null, inspectY = null) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;
    if (Number.isFinite(inspectX) && Number.isFinite(inspectY)) {
      wc.inspectElement(Math.round(inspectX), Math.round(inspectY));
    } else if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
    } else {
      wc.openDevTools({ mode: 'detach' });
    }
    return { ok: true, opened: wc.isDevToolsOpened() };
  }

  getConsole({ tabId = null, level = 'all', limit = 50, clear = false } = {}) {
    const tab = this.ensureActiveTab(tabId);
    const lv = String(level || 'all').toLowerCase();
    const filtered = lv === 'all'
      ? tab.consoleLogs
      : tab.consoleLogs.filter((l) => l.level === lv);
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const entries = filtered.slice(-lim);
    const errorCount = tab.errorCount;
    if (clear) {
      tab.consoleLogs = [];
      tab.errorCount = 0;
      tab.lastError = null;
      this.broadcastState();
    }
    return {
      ok: true,
      tab_id: tab.id,
      url: tab.url,
      title: tab.title,
      total_logs: tab.consoleLogs.length,
      error_count: errorCount,
      entries,
    };
  }

  async inspect({ tabId = null, maxTextChars = 6000, maxElements = 45 } = {}) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;
    const limText = Math.min(16000, Math.max(200, Number(maxTextChars) || 6000));
    const limEls = Math.min(100, Math.max(5, Number(maxElements) || 45));

    const snap = await wc.executeJavaScript(`(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0;
      };
      const mkSel = (el) => {
        if (el.id) return '#' + CSS.escape(el.id);
        const tag = el.tagName.toLowerCase();
        const name = el.getAttribute('name');
        if (name) return tag + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
        const aria = el.getAttribute('aria-label');
        if (aria && aria.length <= 40) return tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
        const cls = [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c)).join('');
        return tag + cls;
      };
      const nodes = [...document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [tabindex="0"]')];
      const interactive = [];
      for (const el of nodes) {
        if (interactive.length >= ${limEls}) break;
        if (!vis(el)) continue;
        const r = el.getBoundingClientRect();
        interactive.push({
          idx: interactive.length + 1,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || undefined,
          text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          href: el.tagName === 'A' ? (el.href || '').slice(0, 140) : undefined,
          selector: mkSel(el),
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        });
      }
      const canvases = [...document.querySelectorAll('canvas')].slice(0, 6).map((c) => {
        const r = c.getBoundingClientRect();
        return { id: c.id || '', width: c.width, height: c.height, css_w: Math.round(r.width), css_h: Math.round(r.height) };
      });
      return {
        url: location.href,
        title: document.title,
        viewport: { width: window.innerWidth, height: window.innerHeight, scroll_y: Math.round(window.scrollY), scroll_h: document.documentElement.scrollHeight },
        canvases,
        text_excerpt: (document.body?.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${limText}),
        interactive_elements: interactive,
      };
    })()`, true);

    return {
      ok: true,
      tab_id: tab.id,
      ...snap,
      console_error_count: tab.errorCount,
      console_errors: tab.consoleLogs.filter((l) => l.level === 'error').slice(-20),
      console_logs_recent: tab.consoleLogs.slice(-20),
    };
  }

  async captureScreenshot({ tabId = null, saveDir = null, filename = null, byAgent = null } = {}) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;

    // Ensure non-zero surface if currently hidden (e.g., Agent called screenshot before drawer finished expanding)
    let tempResize = false;
    const prevBounds = { ...this.bounds };
    const prevVisible = this.visible;
    if (!this.visible || this.bounds.width < 100 || this.bounds.height < 100) {
      tempResize = true;
      tab.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
      tab.view.setVisible(true);
      await new Promise((r) => setTimeout(r, 260));
    }

    let img;
    try {
      img = await wc.capturePage();
    } finally {
      if (tempResize) {
        this.bounds = prevBounds;
        this.visible = prevVisible;
        this.syncActiveViewBounds();
      }
    }

    const size = img.getSize();
    const pngBuf = img.toPNG();
    let filePath = null;
    if (saveDir) {
      const resolvedSave = path.win32.resolve(String(saveDir));
      const allowedRoot = path.win32.resolve(this.getDataDir()).replace(/[\\]+$/, '').toLowerCase();
      if (/^(?:\\\\|\/\/)/.test(String(saveDir)) || !resolvedSave.toLowerCase().startsWith(`${allowedRoot}\\`)) {
        throw new Error('截图保存路径仅允许位于应用数据目录内，且不允许使用网络路径');
      }
      fs.mkdirSync(resolvedSave, { recursive: true });
      const safeName = String(filename || `browser-${Date.now()}.png`).replace(/[^a-zA-Z0-9._-]+/g, '_');
      filePath = path.win32.join(resolvedSave, /\.png$/i.test(safeName) ? safeName : `${safeName}.png`);
      fs.writeFileSync(filePath, pngBuf);
    }

    if (byAgent) {
      this.notifyAgentActivity(byAgent, `已截图 (${size.width}x${size.height})`);
    }

    return {
      ok: true,
      tab_id: tab.id,
      url: wc.getURL() || tab.url,
      title: wc.getTitle() || tab.title,
      width: size.width,
      height: size.height,
      byte_size: pngBuf.length,
      file_path: filePath,
      png_base64: saveDir ? undefined : `data:image/png;base64,${pngBuf.toString('base64')}`,
    };
  }

  async interact({ tabId = null, action, selector = '', text = '', x = null, y = null, key = '', clear = false, submit = false, deltaY = 420, to = '', ms = 500, expression = '' } = {}) {
    const tab = this.ensureActiveTab(tabId);
    const wc = tab.view.webContents;
    const act = String(action || '').toLowerCase().trim();
    const errCountBefore = tab.errorCount;
    let actionResult = null;

    if (act === 'wait') {
      const waitMs = Math.min(10000, Math.max(50, Number(ms) || 500));
      await new Promise((r) => setTimeout(r, waitMs));
      actionResult = { waited_ms: waitMs };
    } else if (act === 'click') {
      const hasCoords = x !== null && x !== undefined && x !== '' && y !== null && y !== undefined && y !== ''
        && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
      if (hasCoords && !selector && !text) {
        const cx = Math.round(Number(x));
        const cy = Math.round(Number(y));
        wc.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
        actionResult = { clicked_point: { x: cx, y: cy } };
      } else {
        actionResult = await wc.executeJavaScript(`(() => {
          const sel = ${JSON.stringify(String(selector || ''))};
          const txt = ${JSON.stringify(String(text || '').trim().toLowerCase())};
          let el = sel ? document.querySelector(sel) : null;
          if (!el && txt) {
            const cands = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"], label, span, div')];
            el = cands.find((n) => (n.innerText || n.value || n.getAttribute('aria-label') || '').trim().toLowerCase() === txt)
              || cands.find((n) => (n.innerText || n.value || n.getAttribute('aria-label') || '').trim().toLowerCase().includes(txt));
          }
          if (!el) return { found: false, message: '未找到匹配元素' };
          el.scrollIntoView({ block: 'center', inline: 'center' });
          el.focus?.();
          el.click();
          return { found: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80) };
        })()`, true);
      }
      await new Promise((r) => setTimeout(r, 250));
    } else if (act === 'type') {
      actionResult = await wc.executeJavaScript(`(() => {
        const sel = ${JSON.stringify(String(selector || ''))};
        const val = ${JSON.stringify(String(text ?? ''))};
        const doClear = ${Boolean(clear)};
        const el = sel ? document.querySelector(sel) : document.activeElement;
        if (!el) return { found: false, message: '未找到输入框元素' };
        el.scrollIntoView({ block: 'center' });
        el.focus();
        const tag = el.tagName;
        if (tag === 'SELECT') {
          el.value = val;
        } else if (tag === 'TEXTAREA') {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          const nextVal = doClear ? val : ((el.value || '') + val);
          if (setter) setter.call(el, nextVal); else el.value = nextVal;
        } else if (tag === 'INPUT') {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          const nextVal = doClear ? val : ((el.value || '') + val);
          if (setter) setter.call(el, nextVal); else el.value = nextVal;
        } else if (el.isContentEditable) {
          el.innerText = doClear ? val : ((el.innerText || '') + val);
        } else {
          return { found: false, message: '目标元素不是可输入控件: ' + tag.toLowerCase() };
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { found: true, tag: tag.toLowerCase(), length: String(el.value ?? el.innerText ?? '').length };
      })()`, true);
      if (submit) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        wc.sendInputEvent({ type: 'char', keyCode: '\r' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
        await new Promise((r) => setTimeout(r, 300));
      }
    } else if (act === 'press_key') {
      const k = String(key || 'Enter').trim();
      wc.sendInputEvent({ type: 'keyDown', keyCode: k });
      if (k.length === 1) wc.sendInputEvent({ type: 'char', keyCode: k });
      wc.sendInputEvent({ type: 'keyUp', keyCode: k });
      await new Promise((r) => setTimeout(r, 150));
      actionResult = { pressed: k };
    } else if (act === 'scroll') {
      actionResult = await wc.executeJavaScript(`(() => {
        const to = ${JSON.stringify(String(to || '').toLowerCase())};
        if (to === 'top') window.scrollTo(0, 0);
        else if (to === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(0, ${Number(deltaY) || 420});
        return { scroll_y: Math.round(window.scrollY), scroll_h: document.documentElement.scrollHeight };
      })()`, true);
    } else if (act === 'eval') {
      const expr = String(expression || '').trim();
      if (!expr) throw new Error('eval requires non-empty expression');
      const rawRes = await wc.executeJavaScript(`(async () => { return (${expr}); })()`, true);
      let serialized;
      try {
        serialized = JSON.stringify(rawRes);
      } catch {
        serialized = String(rawRes);
      }
      actionResult = { value: clipText(serialized ?? 'undefined', 6000) };
    } else {
      throw new Error(`不支持的浏览器操作: ${action}（支持 click / type / press_key / scroll / wait / eval）`);
    }

    const newErrors = tab.errorCount > errCountBefore
      ? tab.consoleLogs.filter((l) => l.level === 'error').slice(-(tab.errorCount - errCountBefore))
      : [];

    return {
      ok: true,
      tab_id: tab.id,
      url: wc.getURL() || tab.url,
      title: wc.getTitle() || tab.title,
      action: act,
      action_result: actionResult,
      console_errors_new: newErrors,
    };
  }

  async probeLocalServers() {
    const ports = LOCAL_DEV_PORTS.filter((p) => p !== this.gatewayPort && p !== this.bridgePort);
    const checks = await Promise.all(
      ports.map(async (p) => ((await probeSingleLocalPort(p)) ? p : null))
    );
    const openPorts = checks.filter(Boolean);
    const details = await Promise.all(openPorts.map((p) => fetchLocalTitle(p)));
    return details;
  }

  dispose() {
    if (this.agentBannerTimer) {
      clearTimeout(this.agentBannerTimer);
      this.agentBannerTimer = null;
    }
    for (const id of [...this.tabs.keys()]) {
      this.closeTab(id);
    }
    if (this.bridgeServer) {
      try { this.bridgeServer.closeAllConnections?.(); } catch { /* ignore */ }
      try { this.bridgeServer.close(); } catch { /* ignore */ }
      this.bridgeServer = null;
    }
    if (this.bridgeFilePath && fs.existsSync(this.bridgeFilePath)) {
      try { fs.unlinkSync(this.bridgeFilePath); } catch { /* ignore */ }
    }
  }
}

module.exports = { EmbeddedBrowserManager, normalizeBrowserUrl };
