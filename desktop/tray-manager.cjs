const electron = process.versions && process.versions.electron ? require('electron') : {};
const { app, BrowserWindow, Notification, Tray, ipcMain, nativeImage, screen, shell } = electron;
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const AGENT_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Agy',
  copilot: 'Copilot',
  dsh: 'DSH',
};

const POPOVER_WIDTH = 348;

function formatMoney(cny, usd, currency = 'CNY') {
  const isUsd = String(currency || 'CNY').toUpperCase() === 'USD';
  const val = Number(isUsd ? usd : cny) || 0;
  const sym = isUsd ? '$' : '¥';
  if (val === 0) return `${sym}0.00`;
  if (val < 0.01) return `${sym}${val.toFixed(4)}`;
  if (val < 1) return `${sym}${val.toFixed(3)}`;
  return `${sym}${val.toFixed(2)}`;
}

function formatSingleCurrency(val, currency = 'CNY') {
  const isUsd = String(currency || 'CNY').toUpperCase() === 'USD';
  const n = Number(val) || 0;
  const sym = isUsd ? '$' : '¥';
  return `${sym}${n.toFixed(2)}`;
}

function formatTraySpendSummary(ledger, currency = 'CNY') {
  const today = ledger?.today || {};
  const week = ledger?.last_7d || {};
  const month = ledger?.last_30d || {};

  const todayVal = formatMoney(today.api_cost_cny, today.api_cost_usd, currency);
  const weekVal = formatMoney(week.api_cost_cny, week.api_cost_usd, currency);
  const monthVal = formatMoney(month.api_cost_cny, month.api_cost_usd, currency);

  const todayReqs = Number(today.requests || 0);
  const todayApiReqs = Number(today.api_requests || 0);
  const todaySubReqs = Math.max(0, todayReqs - todayApiReqs);

  let todayCnt = '暂无调用';
  if (todayReqs > 0) {
    if (todayApiReqs === 0 && todaySubReqs > 0) todayCnt = `${todayReqs}次 · 订阅`;
    else if (todaySubReqs > 0) todayCnt = `${todayApiReqs}API / ${todaySubReqs}订阅`;
    else todayCnt = `${todayApiReqs}次 API`;
  }

  const weekApiReqs = Number(week.api_requests || 0);
  const monthApiReqs = Number(month.api_requests || 0);
  const tier = ledger?.deepseek_tier_now?.tier || '';
  const tierLabel = ledger?.deepseek_tier_now?.label || '';

  return {
    todayVal,
    todayCnt,
    weekVal,
    weekCnt: `${weekApiReqs}次 API`,
    monthVal,
    monthCnt: `${monthApiReqs}次 API`,
    tierLabel,
    isPeak: tier === 'peak',
    tooltipLine: `今日 API ${todayVal} · 近 7 日 ${weekVal}`,
  };
}

function isFiniteNumber(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function buildTrayQuotaItems(balances) {
  if (!balances || typeof balances !== 'object') {
    return { items: [], tooltipParts: [] };
  }

  const items = [];
  const tooltipParts = [];
  const coveredAgents = new Set();

  // 1. Merge API key / platform account balances cleanly (no duplicate rows for shared DeepSeek account)
  const mergedApi = [];
  for (const acc of balances.api_accounts || []) {
    if (!acc?.ok || !isFiniteNumber(acc.total_balance)) continue;
    const rawProv = String(acc.provider_name || acc.host || 'API').replace(/\s*平台账号\s*\(DSH\)/i, '').trim();
    const cur = String(acc.currency || 'CNY').toUpperCase();
    const val = Number(acc.total_balance);
    const hit = mergedApi.find(
      (m) =>
        m.provider.toLowerCase() === rawProv.toLowerCase() &&
        m.currency === cur &&
        Math.abs(m.balance - val) < 0.05
    );
    const accAgents = Array.isArray(acc.agents) ? acc.agents : [];
    for (const aid of accAgents) coveredAgents.add(aid);
    if (hit) {
      for (const aid of accAgents) {
        if (!hit.agents.includes(aid)) hit.agents.push(aid);
      }
    } else {
      mergedApi.push({
        provider: rawProv,
        currency: cur,
        balance: val,
        agents: [...accAgents],
      });
    }
  }

  for (const m of mergedApi) {
    const display = formatSingleCurrency(m.balance, m.currency);
    const who = m.agents.map((id) => AGENT_LABELS[id] || id).join(' · ');
    items.push({
      type: 'balance',
      icon: /deepseek/i.test(m.provider) ? 'ds' : 'claude',
      name: m.provider,
      sub: who,
      balance: m.balance,
      display,
    });
    if (tooltipParts.length < 2) tooltipParts.push(`${m.provider} ${display}`);
  }

  // 2. Agy quota (Gemini + third-party pools)
  const agySum = balances.agy_quota?.ok ? balances.agy_quota.summary : null;
  if (agySum) {
    coveredAgents.add('agy');
    const bars = [];
    if (Number.isFinite(agySum.gemini_5h_pct)) {
      bars.push({ label: '5 小时窗口', pct: agySum.gemini_5h_pct, text: `${Math.round(agySum.gemini_5h_pct)}%` });
    }
    if (Number.isFinite(agySum.gemini_weekly_pct)) {
      bars.push({ label: '本周额度', pct: agySum.gemini_weekly_pct, text: `${Math.round(agySum.gemini_weekly_pct)}%` });
    }
    if (bars.length > 0) {
      items.push({
        type: 'bars',
        icon: 'agy',
        name: 'Agy · Gemini',
        sub: agySum.gemini_5h_reset ? agySum.gemini_5h_reset.replace('后刷新', '重置') : '',
        rightTag: Number.isFinite(agySum.third_party_weekly_pct)
          ? `第三方周 ${Math.round(agySum.third_party_weekly_pct)}%`
          : '',
        bars,
      });
      if (Number.isFinite(agySum.gemini_5h_pct)) tooltipParts.push(`Agy 5h ${Math.round(agySum.gemini_5h_pct)}%`);
    }
  }

  // 3. GitHub Copilot premium requests quota
  const copSum = balances.copilot_quota?.ok ? balances.copilot_quota.summary : null;
  if (copSum && Number.isFinite(copSum.premium_remaining_pct)) {
    coveredAgents.add('copilot');
    const hasCnt = Number.isFinite(copSum.premium_entitlement) && copSum.premium_entitlement > 0;
    items.push({
      type: 'bars',
      icon: 'copilot',
      name: 'Copilot',
      sub: copSum.reset_in ? copSum.reset_in.replace('后刷新', '重置') : '高级请求',
      rightTag: hasCnt ? `${copSum.premium_remaining}/${copSum.premium_entitlement}` : '',
      bars: [
        {
          label: '高级请求余量',
          pct: copSum.premium_remaining_pct,
          text: `${Math.round(copSum.premium_remaining_pct)}%`,
        },
      ],
    });
  }

  // 4. Other subscription / coding-plan accounts (portable across machines)
  for (const [aid, info] of Object.entries(balances.by_agent || {})) {
    if (coveredAgents.has(aid) || !info) continue;
    const label = AGENT_LABELS[aid] || aid;
    if (info.billing_mode === 'subscription' || info.billing_mode === 'coding_plan') {
      const b5 = info.subscription_limits?.buckets?.find((b) => b.window === '5h');
      const bwk = info.subscription_limits?.buckets?.find((b) => b.window === 'weekly');
      const bars = [];
      if (Number.isFinite(b5?.remaining_pct)) bars.push({ label: '5 小时窗口', pct: b5.remaining_pct, text: `${Math.round(b5.remaining_pct)}%` });
      if (Number.isFinite(bwk?.remaining_pct)) bars.push({ label: '本周额度', pct: bwk.remaining_pct, text: `${Math.round(bwk.remaining_pct)}%` });
      if (bars.length > 0) {
        items.push({ type: 'bars', icon: aid === 'claude' ? 'claude' : 'ds', name: `${label} 套餐`, sub: '', bars });
      }
    } else if (info.ok && isFiniteNumber(info.total_balance)) {
      items.push({
        type: 'balance',
        icon: aid === 'claude' ? 'claude' : 'ds',
        name: info.provider_name || label,
        sub: label,
        balance: Number(info.total_balance),
        display: formatSingleCurrency(info.total_balance, info.currency || 'CNY'),
      });
    }
  }

  return { items, tooltipParts };
}

function computePopoverBounds({ trayBounds = null, workArea, displayBounds = null, anchorPt, width = POPOVER_WIDTH, height = 520 }) {
  const wa = workArea;
  const db = displayBounds || wa;
  const w = width;
  const h = Math.min(Math.max(260, height), wa.height - 16);
  const clampX = (val) => Math.max(wa.x + 6, Math.min(wa.x + wa.width - w - 6, Math.round(val)));
  const clampY = (val) => Math.max(wa.y + 6, Math.min(wa.y + wa.height - h - 6, Math.round(val)));

  const hasTray = Boolean(trayBounds && trayBounds.width > 0 && trayBounds.height > 0);
  const isLeftTaskbar = wa.x > db.x && anchorPt.x <= wa.x + 12;
  const isRightTaskbar = wa.x + wa.width < db.x + db.width && anchorPt.x >= wa.x + wa.width - 12;
  const isTopTaskbar = (wa.y > db.y && anchorPt.y <= wa.y + 12) || (!isLeftTaskbar && !isRightTaskbar && anchorPt.y < wa.y + wa.height / 2);

  let x;
  let y;
  if (isLeftTaskbar) {
    x = wa.x + 6;
    y = clampY(anchorPt.y - h / 2);
  } else if (isRightTaskbar) {
    x = wa.x + wa.width - w - 6;
    y = clampY(anchorPt.y - h / 2);
  } else if (isTopTaskbar) {
    x = clampX(anchorPt.x - w / 2);
    y = wa.y + 6;
  } else {
    x = clampX(anchorPt.x - w / 2);
    y = wa.y + wa.height - h - 6;
    if (hasTray && trayBounds.y > wa.y && trayBounds.y < wa.y + wa.height + 60) {
      y = clampY(Math.min(wa.y + wa.height - h - 4, trayBounds.y - h - 2));
    }
  }

  return { x, y, width: w, height: h };
}

class SystemTrayManager {
  constructor({
    getMainWindow,
    getDataDir,
    getStateDir,
    getThemeMode,
    onSetTheme,
    onCaptureScreen,
    gatewayPort = 18790,
    iconPath,
    onQuit,
  }) {
    this.getMainWindow = getMainWindow;
    this.getDataDir = getDataDir;
    this.getStateDir = getStateDir;
    this.getThemeMode = getThemeMode || (() => 'light');
    this.onSetTheme = onSetTheme;
    this.onCaptureScreen = onCaptureScreen;
    this.gatewayPort = gatewayPort;
    this.iconPath = iconPath;
    this.onQuit = onQuit;

    this.tray = null;
    this.popoverWin = null;
    this.popoverHeight = 520;
    this.lastBlurHideAt = 0;
    this.pollTimer = null;
    this.ipcBound = false;
    this.ipcHandlers = null;
    this.refreshing = false;
    this.refreshSeq = 0;
    this.closeToTray = this.loadCloseToTraySetting();
    this.trayHintShown = this.loadTrayHintShown();

    this.stats = {
      ready: false,
      tasksWorking: 0,
      quotaItems: [],
      spend: {
        todayVal: '--', todayCnt: '--',
        weekVal: '--', weekCnt: '--',
        monthVal: '--', monthCnt: '--',
        tierLabel: '', isPeak: false,
      },
      tooltipSpend: '今日 API：加载中…',
      tooltipBalances: [],
      updatedTime: '',
    };
  }

  getSettingsPath() {
    return path.win32.join(this.getDataDir(), 'app-settings.json');
  }

  getPricingOverridesPath() {
    return path.win32.join(this.getDataDir(), 'pricing-overrides.json');
  }

  getTrayStatePath() {
    return path.win32.join(this.getStateDir(), 'tray-state.json');
  }

  loadCloseToTraySetting() {
    try {
      const p = this.getSettingsPath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (typeof parsed.close_to_tray === 'boolean') return parsed.close_to_tray;
      }
    } catch { /* fallback to default true */ }
    return true;
  }

  saveCloseToTraySetting(enabled) {
    this.closeToTray = Boolean(enabled);
    try {
      const p = this.getSettingsPath();
      let cur = {};
      if (fs.existsSync(p)) {
        try { cur = JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch { cur = {}; }
      }
      cur.close_to_tray = this.closeToTray;
      cur.updated_at = new Date().toISOString();
      fs.mkdirSync(path.win32.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(cur, null, 2), 'utf8');
    } catch { /* non-fatal */ }
    this.sendTrayAction({ action: 'close-to-tray-changed', enabled: this.closeToTray });
    this.pushPopoverState();
    return this.closeToTray;
  }

  loadDisplayCurrency() {
    try {
      const p = this.getPricingOverridesPath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed?.display_currency) return String(parsed.display_currency).toUpperCase();
      }
    } catch { /* ignore */ }
    return 'CNY';
  }

  loadTrayHintShown() {
    try {
      const p = this.getTrayStatePath();
      if (fs.existsSync(p)) {
        return Boolean(JSON.parse(fs.readFileSync(p, 'utf8'))?.tray_hint_shown);
      }
    } catch { /* ignore */ }
    return false;
  }

  markTrayHintShown() {
    this.trayHintShown = true;
    try {
      const p = this.getTrayStatePath();
      fs.mkdirSync(path.win32.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify({ tray_hint_shown: true }, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  showMainWindow() {
    this.hidePopover();
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  }

  hideMainWindow({ showFirstTimeHint = false } = {}) {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;
    win.hide();
    if (showFirstTimeHint && !this.trayHintShown && Notification?.isSupported?.()) {
      this.markTrayHintShown();
      try {
        const n = new Notification({
          title: 'AgentHub 已最小化到托盘',
          body: '任务会在后台继续运行；左键点击图标恢复窗口，右键打开快捷面板查看额度与开销。',
        });
        n.on('click', () => this.showMainWindow());
        n.show();
      } catch { /* ignore */ }
    }
  }

  toggleMainWindow() {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible() || win.isMinimized()) {
      this.showMainWindow();
    } else {
      this.hideMainWindow({ showFirstTimeHint: false });
    }
  }

  sendTrayAction(payload) {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('desktop:tray-action', payload); } catch { /* ignore */ }
  }

  fetchLocalJson(pathname, timeoutMs = 2000) {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: this.gatewayPort,
          path: pathname,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) return resolve(null);
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch { resolve(null); }
          });
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    });
  }

  async refreshStats({ forceBalances = false, timeoutMs = 2500 } = {}) {
    if (this.refreshing && !forceBalances) return this.stats;
    const seq = ++this.refreshSeq;
    this.refreshing = true;
    this.pushPopoverState();
    try {
      const balPath = forceBalances ? '/api/accounts/balances?force=1' : '/api/accounts/balances';
      const [health, ledger, balances] = await Promise.all([
        this.fetchLocalJson('/api/health', timeoutMs),
        this.fetchLocalJson('/api/spend/ledger?days=30', timeoutMs),
        this.fetchLocalJson(balPath, forceBalances ? 10000 : timeoutMs),
      ]);
      if (seq !== this.refreshSeq) return this.stats;
      this.closeToTray = this.loadCloseToTraySetting();
      const currency = this.loadDisplayCurrency();

      this.stats.ready = Boolean(health?.ok);
      this.stats.tasksWorking = health ? Number(health.tasks_working || 0) : 0;
      if (ledger && ledger.today) {
        const sp = formatTraySpendSummary(ledger, currency);
        this.stats.spend = sp;
        this.stats.tooltipSpend = sp.tooltipLine;
      }
      if (balances) {
        const q = buildTrayQuotaItems(balances);
        this.stats.quotaItems = q.items;
        this.stats.tooltipBalances = q.tooltipParts;
      }
      if (health || ledger || balances) {
        const now = new Date();
        this.stats.updatedTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')} 更新`;
      }
    } finally {
      if (seq === this.refreshSeq) {
        this.refreshing = false;
        this.updateTooltip();
        this.pushPopoverState();
      }
    }
    return this.stats;
  }

  updateTooltip() {
    if (!this.tray || this.tray.isDestroyed()) return;
    const ver = app?.getVersion ? `v${app.getVersion()}` : '';
    const runningSuffix = this.stats.tasksWorking > 0 ? ` · ${this.stats.tasksWorking} 个任务进行中` : '';
    const rows = [`AgentHub ${ver}${runningSuffix}`, this.stats.tooltipSpend];
    if (this.stats.tooltipBalances.length > 0) {
      rows.push(this.stats.tooltipBalances.join(' · '));
    }
    this.tray.setToolTip(rows.join('\n'));
  }

  buildPopoverPayload() {
    const win = this.getMainWindow();
    const windowVisible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
    let launchAtLogin = false;
    try { launchAtLogin = Boolean(app.getLoginItemSettings().openAtLogin); } catch { /* ignore */ }
    return {
      version: app?.getVersion ? app.getVersion() : '1.6.0',
      theme: this.getThemeMode() === 'dark' ? 'dark' : 'light',
      ready: this.stats.ready,
      tasksWorking: this.stats.tasksWorking,
      windowVisible,
      refreshing: this.refreshing,
      updatedTime: this.stats.updatedTime,
      quotaItems: this.stats.quotaItems,
      spend: this.stats.spend,
      tierLabel: this.stats.spend.tierLabel,
      isPeak: this.stats.spend.isPeak,
      closeToTray: this.closeToTray,
      launchAtLogin,
      isPackaged: Boolean(app?.isPackaged),
    };
  }

  pushPopoverState() {
    if (!this.popoverWin || this.popoverWin.isDestroyed()) return;
    try {
      this.popoverWin.webContents.send('tray-pop:state', this.buildPopoverPayload());
    } catch { /* ignore */ }
  }

  positionPopover() {
    if (!this.popoverWin || this.popoverWin.isDestroyed()) return;
    const trayBounds = this.tray && !this.tray.isDestroyed() ? this.tray.getBounds() : null;
    const cursorPt = screen.getCursorScreenPoint();
    const anchorPt = (trayBounds && trayBounds.width > 0 && trayBounds.height > 0)
      ? { x: Math.round(trayBounds.x + trayBounds.width / 2), y: Math.round(trayBounds.y + trayBounds.height / 2) }
      : cursorPt;
    const display = screen.getDisplayNearestPoint(anchorPt);
    const bounds = computePopoverBounds({
      trayBounds,
      workArea: display.workArea,
      displayBounds: display.bounds,
      anchorPt,
      width: POPOVER_WIDTH,
      height: this.popoverHeight,
    });

    this.popoverWin.setBounds(bounds, false);
  }

  showPopover() {
    if (!this.popoverWin || this.popoverWin.isDestroyed()) this.createPopoverWindow();
    if (!this.popoverWin || this.popoverWin.isDestroyed()) return;
    this.pushPopoverState();
    this.positionPopover();
    this.popoverWin.show();
    this.popoverWin.focus();
    // Background refresh so the popup opens instantaneously with zero lag
    this.refreshStats({ forceBalances: false, timeoutMs: 2500 }).catch(() => {});
  }

  hidePopover() {
    if (this.popoverWin && !this.popoverWin.isDestroyed() && this.popoverWin.isVisible()) {
      this.popoverWin.hide();
    }
  }

  togglePopover() {
    if (this.popoverWin && !this.popoverWin.isDestroyed() && this.popoverWin.isVisible()) {
      this.hidePopover();
      return;
    }
    if (Date.now() - this.lastBlurHideAt < 260) {
      return;
    }
    this.showPopover();
  }

  isAuthorizedPopoverSender(event) {
    return Boolean(this.popoverWin && !this.popoverWin.isDestroyed() && event.sender === this.popoverWin.webContents);
  }

  bindPopoverIpc() {
    if (this.ipcBound || !ipcMain) return;
    this.ipcBound = true;

    const onReady = (event) => {
      if (!this.isAuthorizedPopoverSender(event)) return;
      this.pushPopoverState();
    };
    const onResize = (event, rawH) => {
      if (!this.isAuthorizedPopoverSender(event)) return;
      const nextH = Math.max(280, Math.min(720, Math.round(Number(rawH) || 500)));
      if (Math.abs(nextH - this.popoverHeight) < 2) return;
      this.popoverHeight = nextH;
      if (this.popoverWin.isVisible()) this.positionPopover();
    };
    const onAction = async (event, payload = {}) => {
      if (!this.isAuthorizedPopoverSender(event)) return;
      const type = String(payload?.type || '');
      try {
        if (type === 'hide-popover') {
          this.hidePopover();
        } else if (type === 'toggle-window') {
          this.hidePopover();
          this.toggleMainWindow();
        } else if (type === 'new-chat') {
          this.showMainWindow();
          this.sendTrayAction({ action: 'new-chat' });
        } else if (type === 'open-browser') {
          this.showMainWindow();
          this.sendTrayAction({ action: 'open-browser' });
        } else if (type === 'capture-screen') {
          this.hidePopover();
          if (typeof this.onCaptureScreen === 'function') {
            await this.onCaptureScreen();
          }
        } else if (type === 'switch-view' && payload.view) {
          this.showMainWindow();
          this.sendTrayAction({ action: 'switch-view', view: payload.view });
        } else if (type === 'toggle-theme') {
          const next = this.getThemeMode() === 'dark' ? 'light' : 'dark';
          if (typeof this.onSetTheme === 'function') this.onSetTheme(next);
          this.sendTrayAction({ action: 'theme-changed', theme: next });
          this.pushPopoverState();
        } else if (type === 'refresh') {
          await this.refreshStats({ forceBalances: true, timeoutMs: 3000 });
        } else if (type === 'set-close-to-tray') {
          this.saveCloseToTraySetting(Boolean(payload.value));
        } else if (type === 'set-login') {
          if (app?.isPackaged) {
            app.setLoginItemSettings({ openAtLogin: Boolean(payload.value), path: process.execPath });
          }
          this.pushPopoverState();
        } else if (type === 'open-data-dir') {
          this.hidePopover();
          await shell.openPath(this.getStateDir()).catch(() => {});
        } else if (type === 'quit') {
          this.hidePopover();
          if (typeof this.onQuit === 'function') this.onQuit();
        }
      } catch { /* keep tray alive on transient action errors */ }
    };

    this.ipcHandlers = { onReady, onResize, onAction };
    ipcMain.on('tray-pop:ready', onReady);
    ipcMain.on('tray-pop:resize', onResize);
    ipcMain.on('tray-pop:action', onAction);
  }

  createPopoverWindow() {
    if (!BrowserWindow || (this.popoverWin && !this.popoverWin.isDestroyed())) return;
    this.popoverWin = new BrowserWindow({
      width: POPOVER_WIDTH,
      height: this.popoverHeight,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.win32.join(__dirname, 'tray-popover-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.popoverWin.setAlwaysOnTop(true, 'pop-up-menu');
    this.popoverWin.webContents.on('will-navigate', (e) => e.preventDefault());
    this.popoverWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.popoverWin.loadFile(path.win32.join(__dirname, 'tray-popover.html')).catch(() => {});
    this.popoverWin.on('blur', () => {
      if (this.popoverWin && !this.popoverWin.isDestroyed() && this.popoverWin.isVisible()) {
        this.lastBlurHideAt = Date.now();
        this.popoverWin.hide();
      }
    });
    this.popoverWin.on('closed', () => {
      this.popoverWin = null;
    });
  }

  init() {
    if (this.tray && !this.tray.isDestroyed()) return this.tray;
    this.bindPopoverIpc();
    let img = null;
    if (this.iconPath && fs.existsSync(this.iconPath)) {
      img = nativeImage.createFromPath(this.iconPath);
    }
    this.tray = new Tray(img || nativeImage.createEmpty());
    this.updateTooltip();
    this.createPopoverWindow();

    this.tray.on('click', () => {
      this.hidePopover();
      this.toggleMainWindow();
    });
    this.tray.on('double-click', () => this.showMainWindow());
    this.tray.on('right-click', () => this.togglePopover());

    this.pollTimer = setInterval(() => {
      this.refreshStats({ forceBalances: false, timeoutMs: 2500 }).catch(() => {});
    }, 30000);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();

    return this.tray;
  }

  dispose() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.ipcHandlers && ipcMain) {
      ipcMain.removeListener('tray-pop:ready', this.ipcHandlers.onReady);
      ipcMain.removeListener('tray-pop:resize', this.ipcHandlers.onResize);
      ipcMain.removeListener('tray-pop:action', this.ipcHandlers.onAction);
      this.ipcHandlers = null;
      this.ipcBound = false;
    }
    if (this.popoverWin && !this.popoverWin.isDestroyed()) {
      try { this.popoverWin.destroy(); } catch { /* ignore */ }
    }
    this.popoverWin = null;
    if (this.tray && !this.tray.isDestroyed()) {
      try { this.tray.destroy(); } catch { /* ignore */ }
    }
    this.tray = null;
  }
}

module.exports = {
  SystemTrayManager,
  formatMoney,
  formatTraySpendSummary,
  buildTrayQuotaItems,
  computePopoverBounds,
};
