const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, nativeTheme, screen, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { EmbeddedBrowserManager } = require('./browser-manager.cjs');
const { captureScreenRegion, readClipboardImage } = require('./screen-snip.cjs');

const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || 18790);
const GATEWAY_URL = `http://127.0.0.1:${GATEWAY_PORT}`;

const EXECUTABLE_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe',
  '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.msi', '.msp',
  '.scr', '.com', '.pif', '.lnk', '.reg', '.hta', '.cpl', '.msc',
  '.jar', '.py', '.pyw', '.sh', '.rb', '.pl',
]);

const THEME_OVERLAY = {
  light: { bg: '#f7f7f5', symbol: '#18181b' },
  dark: { bg: '#0e0f12', symbol: '#e4e4e7' },
};

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let gatewayChild = null;
let ownsGatewayProcess = false;
let isShuttingDown = false;
let gatewayRestartTimestamps = [];
let browserManager = null;

function getDefaultDataDir() {
  const dir = app.isPackaged
    ? path.win32.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'AgentHubGateway', 'data')
    : path.win32.join(getAppRoot(), 'data');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ensureBrowserManager() {
  if (!browserManager) {
    browserManager = new EmbeddedBrowserManager({
      getMainWindow: () => mainWindow,
      getDataDir: getDefaultDataDir,
      gatewayPort: GATEWAY_PORT,
    });
  }
  return browserManager;
}

function getAppRoot() {
  return path.win32.resolve(__dirname, '..');
}

function getStateDir() {
  const dir = path.win32.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'AgentHubGateway');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getWindowStatePath() {
  return path.win32.join(getStateDir(), 'window-state.json');
}

function loadWindowState() {
  const fallback = { width: 1380, height: 860, maximized: false, theme: 'light' };
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf8');
    const parsed = JSON.parse(raw);
    const width = Math.max(960, Math.min(3840, Number(parsed.width) || 1380));
    const height = Math.max(620, Math.min(2160, Number(parsed.height) || 860));
    const state = {
      width,
      height,
      maximized: Boolean(parsed.maximized),
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
    };
    if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const b = d.workArea;
        return parsed.x >= b.x - 100 && parsed.x < b.x + b.width - 100
          && parsed.y >= b.y - 20 && parsed.y < b.y + b.height - 80;
      });
      if (visible) {
        state.x = Math.round(parsed.x);
        state.y = Math.round(parsed.y);
      }
    }
    return state;
  } catch {
    return fallback;
  }
}

let currentThemeMode = 'light';
let saveStateTimer = null;
function scheduleSaveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const maximized = mainWindow.isMaximized();
      const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      fs.writeFileSync(
        getWindowStatePath(),
        JSON.stringify({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          maximized,
          theme: currentThemeMode,
        }, null, 2),
        'utf8'
      );
    } catch {
      // Ignore transient write errors
    }
  }, 300);
}

function sanitizeWindowsFilename(name, fallback = 'transcript.md') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 120);
  return cleaned || fallback;
}

function resolveNodeExecutable() {
  try {
    const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
    if (first) return { cmd: first, useElectronAsNode: false };
  } catch {
    // Fallback to standard paths
  }
  const home = process.env.USERPROFILE || '';
  const localAppData = process.env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  const candidates = [
    process.env.NVM_SYMLINK ? path.win32.join(process.env.NVM_SYMLINK, 'node.exe') : '',
    process.env.FNM_MULTISHELL_PATH ? path.win32.join(process.env.FNM_MULTISHELL_PATH, 'node.exe') : '',
    process.env.VOLTA_HOME ? path.win32.join(process.env.VOLTA_HOME, 'bin', 'node.exe') : '',
    path.win32.join(localAppData, 'Volta', 'bin', 'node.exe'),
    path.win32.join(home, 'scoop', 'shims', 'node.exe'),
    path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return { cmd: c, useElectronAsNode: false };
  }
  // Ultimate cross-machine fallback: run Electron's own bundled Node.js runtime!
  return { cmd: process.execPath, useElectronAsNode: true };
}

function checkGatewayHealth() {
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port: GATEWAY_PORT, path: '/api/health', timeout: 1500 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(Boolean(res.statusCode === 200 && parsed.ok));
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureGatewayRunning() {
  if (await checkGatewayHealth()) {
    ownsGatewayProcess = false;
    return;
  }

  const rootDir = getAppRoot();
  const entry = path.win32.join(rootDir, 'src', 'main.mjs');
  const nodeResolved = resolveNodeExecutable();

  const defaultDataDir = getDefaultDataDir();

  const fallbackProjectsRoot = path.win32.join(app.getPath('home'), 'AgentHubProjects');
  let defaultWorkspace = fallbackProjectsRoot;
  let projectsRoot = fallbackProjectsRoot;
  try {
    const setFile = path.win32.join(defaultDataDir, 'app-settings.json');
    if (fs.existsSync(setFile)) {
      const saved = JSON.parse(fs.readFileSync(setFile, 'utf8'));
      if (saved.projects_root && String(saved.projects_root).trim()) {
        projectsRoot = path.win32.resolve(String(saved.projects_root).trim());
      }
      if (saved.default_workspace && String(saved.default_workspace).trim()) {
        defaultWorkspace = path.win32.resolve(String(saved.default_workspace).trim());
      } else {
        defaultWorkspace = projectsRoot;
      }
    }
  } catch { /* fallback to AgentHubProjects */ }
  try { fs.mkdirSync(projectsRoot, { recursive: true }); } catch { /* ignore */ }
  try { fs.mkdirSync(defaultWorkspace, { recursive: true }); } catch { /* ignore */ }

  const env = {
    ...process.env,
    ...(nodeResolved.useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    NO_PROXY: '127.0.0.1,localhost,::1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    GATEWAY_PORT: String(GATEWAY_PORT),
    GATEWAY_DATA_DIR: process.env.GATEWAY_DATA_DIR || defaultDataDir,
    AGENTHUB_PROJECTS_ROOT: process.env.AGENTHUB_PROJECTS_ROOT || projectsRoot,
    GATEWAY_DEFAULT_WORKSPACE: process.env.GATEWAY_DEFAULT_WORKSPACE || defaultWorkspace,
    ...(browserManager ? browserManager.getBridgeEnv() : {}),
    ...(app.isPackaged ? { AGENTHUB_INSTALL_DIR: path.win32.dirname(process.execPath) } : {}),
  };

  gatewayChild = spawn(nodeResolved.cmd, [entry], {
    cwd: rootDir,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownsGatewayProcess = true;

  let stderrBuf = '';
  gatewayChild.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  // Self-healing watchdog with bounded exponential backoff (max 5 restarts per 2 min)
  const spawnedChild = gatewayChild;
  spawnedChild.on('exit', () => {
    if (isShuttingDown || gatewayChild !== spawnedChild) return;
    gatewayChild = null;
    ownsGatewayProcess = false;
    const now = Date.now();
    gatewayRestartTimestamps = gatewayRestartTimestamps.filter((t) => now - t < 120000);
    if (gatewayRestartTimestamps.length >= 5) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        dialog.showErrorBox(
          '本地网关多次异常退出',
          '本地网关在 2 分钟内连续重启超过 5 次，已暂停自动拉起。请检查端口或日志后重启应用。'
        );
      }
      return;
    }
    gatewayRestartTimestamps.push(now);
    const delayMs = Math.min(15000, 1200 * (2 ** (gatewayRestartTimestamps.length - 1)));
    setTimeout(() => {
      if (!isShuttingDown && mainWindow && !mainWindow.isDestroyed()) {
        ensureGatewayRunning().catch(() => {});
      }
    }, delayMs);
  });

  // Allow up to 25s for initial startup local discovery + health probes on cold Windows machines
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (gatewayChild.exitCode !== null) {
      throw new Error(`本地网关启动提前退出 (code=${gatewayChild.exitCode}):\n${stderrBuf}`);
    }
    if (await checkGatewayHealth()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  throw new Error(`等待本地网关 127.0.0.1:${GATEWAY_PORT} 就绪超时。\n${stderrBuf}`);
}

function stopOwnedGateway() {
  if (!ownsGatewayProcess || !gatewayChild?.pid) return;
  const pid = gatewayChild.pid;
  gatewayChild = null;
  ownsGatewayProcess = false;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    // Already exited
  }
}

function applyWindowTheme(mode) {
  const effective = mode === 'dark' ? 'dark' : 'light';
  currentThemeMode = effective;
  const pal = THEME_OVERLAY[effective];
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setBackgroundColor(pal.bg);
      if (typeof mainWindow.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay({
          color: pal.bg,
          symbolColor: pal.symbol,
          height: 36,
        });
      }
    } catch {
      // Ignore on unsupported platforms
    }
  }
  scheduleSaveWindowState();
}

function createWindow() {
  Menu.setApplicationMenu(null);
  const saved = loadWindowState();
  currentThemeMode = saved.theme || 'light';
  const pal = THEME_OVERLAY[currentThemeMode];
  const iconPath = path.win32.join(__dirname, 'icon.ico');

  mainWindow = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    minWidth: 960,
    minHeight: 620,
    title: 'AgentHub',
    backgroundColor: pal.bg,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: pal.bg,
      symbolColor: pal.symbol,
      height: 36,
    },
    show: false,
    webPreferences: {
      preload: path.win32.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) {
      try {
        const logFile = path.win32.join(getStateDir(), 'renderer-errors.log');
        fs.appendFileSync(logFile, `[${new Date().toISOString()}] L${level} ${sourceId}:${line} ${message}\n`, 'utf8');
      } catch { /* ignore */ }
    }
  });
  mainWindow.loadFile(path.win32.join(__dirname, 'splash.html'));

  mainWindow.once('ready-to-show', () => {
    if (saved.maximized) mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', scheduleSaveWindowState);
  mainWindow.on('unmaximize', scheduleSaveWindowState);

  // Native Windows context menu (eliminates browser-like right-click menus)
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const template = [];
    if (params.isEditable) {
      template.push(
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll }
      );
    } else if (params.selectionText && params.selectionText.trim().length > 0) {
      template.push({ label: '复制', role: 'copy' });
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  // Open external links safely in default browser, block popup windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(GATEWAY_URL)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    if (browserManager) {
      try { browserManager.dispose(); } catch { /* ignore */ }
    }
    mainWindow = null;
  });
}

// Built-in Chromium Browser IPC Handlers
ipcMain.handle('desktop:browser-get-state', async () => ensureBrowserManager().getState());
ipcMain.handle('desktop:browser-new-tab', async (_event, url = 'about:blank') => {
  const bm = ensureBrowserManager();
  bm.createTab(url || 'about:blank', true);
  return bm.getState();
});
ipcMain.handle('desktop:browser-close-tab', async (_event, tabId) => ensureBrowserManager().closeTab(tabId));
ipcMain.handle('desktop:browser-switch-tab', async (_event, tabId) => ensureBrowserManager().switchTab(tabId));
ipcMain.handle('desktop:browser-navigate', async (_event, opts) => ensureBrowserManager().navigate(opts || {}));
ipcMain.handle('desktop:browser-back', async (_event, tabId) => ensureBrowserManager().goBack(tabId));
ipcMain.handle('desktop:browser-forward', async (_event, tabId) => ensureBrowserManager().goForward(tabId));
ipcMain.handle('desktop:browser-reload', async (_event, tabId) => ensureBrowserManager().reload(tabId));
ipcMain.handle('desktop:browser-stop', async (_event, tabId) => ensureBrowserManager().stop(tabId));
ipcMain.handle('desktop:browser-devtools', async (_event, tabId) => ensureBrowserManager().openDevTools(tabId));
ipcMain.handle('desktop:browser-set-bounds', async (_event, rect) => ensureBrowserManager().setBounds(rect || {}));
ipcMain.handle('desktop:browser-screenshot', async (_event, opts) => ensureBrowserManager().captureScreenshot(opts || {}));
ipcMain.handle('desktop:browser-console', async (_event, opts) => ensureBrowserManager().getConsole(opts || {}));
ipcMain.handle('desktop:capture-screen-region', async (_event, opts) => captureScreenRegion(mainWindow, opts || {}));
ipcMain.handle('desktop:read-clipboard-image', async () => readClipboardImage());
ipcMain.handle('desktop:browser-probe-local', async () => ensureBrowserManager().probeLocalServers());

ipcMain.handle('desktop:pick-folder', async (_event, defaultPath) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择要绑定到会话的本地工作区目录',
    defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('desktop:pick-folders', async (_event, defaultPath) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择要引用到对话的本地文件夹（可多选）',
    defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
    properties: ['openDirectory', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths?.length) return [];
  return res.filePaths.slice(0, 8).map((fp) => {
    let itemCount = 0;
    try { itemCount = fs.readdirSync(fp).length; } catch { /* ignore */ }
    return { path: fp, name: path.win32.basename(fp) || fp, kind: 'folder', size: 0, item_count: itemCount };
  });
});

ipcMain.handle('desktop:inspect-paths', async (_event, rawPaths) => {
  if (!Array.isArray(rawPaths)) return [];
  const out = [];
  for (const raw of rawPaths.slice(0, 8)) {
    const fp = String(raw || '').trim();
    if (!fp || !fs.existsSync(fp)) continue;
    try {
      const st = fs.statSync(fp);
      const isDir = st.isDirectory();
      const baseName = path.win32.basename(fp) || fp;
      let itemCount = 0;
      if (isDir) {
        try { itemCount = fs.readdirSync(fp).length; } catch { /* ignore */ }
      }
      out.push({
        path: fp,
        name: baseName,
        kind: isDir ? 'folder' : (/\.(png|jpe?g|webp|gif|bmp)$/i.test(baseName) ? 'image' : 'file'),
        size: isDir ? 0 : st.size,
        item_count: itemCount,
      });
    } catch { /* ignore unreadable path */ }
  }
  return out;
});

ipcMain.handle('desktop:pick-files', async (_event, defaultPath) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择要附加到消息的文件或图片',
    defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
    properties: ['openFile', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths?.length) return [];
  return res.filePaths.slice(0, 8).map((fp) => {
    let size = 0;
    try { size = fs.statSync(fp).size; } catch { /* ignore */ }
    return { path: fp, name: path.win32.basename(fp), size };
  });
});

ipcMain.handle('desktop:pick-cli-file', async (_event, defaultPath) => {
  const initPath = defaultPath && fs.existsSync(defaultPath)
    ? defaultPath
    : (defaultPath && fs.existsSync(path.win32.dirname(defaultPath)) ? path.win32.dirname(defaultPath) : undefined);
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择本机 Agent CLI 可执行文件 (.exe / .cmd / .bat / .js)',
    defaultPath: initPath,
    properties: ['openFile'],
    filters: [
      { name: '可执行文件与脚本', extensions: ['exe', 'cmd', 'bat', 'js', 'mjs', 'cjs'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePaths?.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('desktop:open-path', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) return { ok: false, action: 'missing' };
  try {
    const st = fs.statSync(targetPath);
    if (st.isFile()) {
      const ext = path.win32.extname(targetPath).toLowerCase();
      // Safety guard: never auto-execute Windows scripts or binaries on click; reveal in Explorer instead
      if (EXECUTABLE_EXTS.has(ext)) {
        shell.showItemInFolder(targetPath);
        return { ok: true, action: 'revealed' };
      }
    }
    const err = await shell.openPath(targetPath);
    return { ok: err === '', action: 'opened' };
  } catch {
    return { ok: false, action: 'error' };
  }
});

ipcMain.handle('desktop:reveal-path', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  shell.showItemInFolder(targetPath);
  return true;
});

ipcMain.handle('desktop:open-external', async (_event, rawUrl) => {
  if (/^https?:\/\//i.test(String(rawUrl || ''))) {
    await shell.openExternal(String(rawUrl));
    return true;
  }
  return false;
});

ipcMain.handle('desktop:save-file', async (_event, { defaultName = 'transcript.md', content = '' }) => {
  const safeName = sanitizeWindowsFilename(defaultName, 'transcript.md');
  const finalName = safeName.toLowerCase().endsWith('.md') ? safeName : `${safeName}.md`;
  const res = await dialog.showSaveDialog(mainWindow, {
    title: '导出会话纪要',
    defaultPath: path.win32.join(app.getPath('documents'), finalName),
    filters: [
      { name: 'Markdown 文档', extensions: ['md'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePath) return { saved: false };
  fs.writeFileSync(res.filePath, String(content || ''), 'utf8');
  return { saved: true, filePath: res.filePath };
});

ipcMain.handle('desktop:set-theme', async (_event, pref) => {
  const effective = pref === 'system'
    ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    : (pref === 'dark' ? 'dark' : 'light');
  applyWindowTheme(effective);
  return { effective };
});

ipcMain.handle('desktop:get-system-theme', async () => ({
  dark: nativeTheme.shouldUseDarkColors,
}));

ipcMain.handle('desktop:get-app-info', async () => {
  let launchAtLogin = false;
  try {
    launchAtLogin = Boolean(app.getLoginItemSettings().openAtLogin);
  } catch { /* ignore */ }
  return {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    exePath: process.execPath,
    installDir: app.isPackaged ? path.win32.dirname(process.execPath) : getAppRoot(),
    stateDir: getStateDir(),
    launchAtLogin,
  };
});

ipcMain.handle('desktop:set-launch-at-login', async (_event, enabled) => {
  if (!app.isPackaged) {
    return { ok: false, reason: '请先安装桌面版 AgentHub.exe 后再启用开机自启', launchAtLogin: false };
  }
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath });
  return { ok: true, launchAtLogin: Boolean(app.getLoginItemSettings().openAtLogin) };
});

ipcMain.handle('desktop:quit-for-update', async () => {
  isShuttingDown = true;
  stopOwnedGateway();
  setTimeout(() => app.quit(), 200);
  return { ok: true };
});

ipcMain.handle('desktop:notify', async (_event, { title = 'AgentHub', body = '' } = {}) => {
  if (!Notification.isSupported()) return false;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return false;
  const n = new Notification({ title: String(title).slice(0, 80), body: String(body).slice(0, 220) });
  n.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  n.show();
  return true;
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  createWindow();
  try {
    await ensureBrowserManager().startBridgeServer();
    await ensureGatewayRunning();
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(GATEWAY_URL);
    }
  } catch (err) {
    dialog.showErrorBox('AgentHub 启动失败', String(err.message || err));
    app.quit();
  }
});

app.on('before-quit', () => {
  isShuttingDown = true;
  if (browserManager) {
    try { browserManager.dispose(); } catch { /* ignore */ }
  }
  stopOwnedGateway();
});

app.on('window-all-closed', () => {
  isShuttingDown = true;
  if (browserManager) {
    try { browserManager.dispose(); } catch { /* ignore */ }
  }
  stopOwnedGateway();
  app.quit();
});
