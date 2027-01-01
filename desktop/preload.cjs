const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('agentHubDesktop', {
  isElectron: true,
  platform: process.platform,
  pickFolder: (defaultPath) => ipcRenderer.invoke('desktop:pick-folder', defaultPath),
  pickFolders: (defaultPath) => ipcRenderer.invoke('desktop:pick-folders', defaultPath),
  pickFiles: (defaultPath) => ipcRenderer.invoke('desktop:pick-files', defaultPath),
  pickCliFile: (defaultPath) => ipcRenderer.invoke('desktop:pick-cli-file', defaultPath),
  captureScreenRegion: (opts) => ipcRenderer.invoke('desktop:capture-screen-region', opts),
  readClipboardImage: () => ipcRenderer.invoke('desktop:read-clipboard-image'),
  inspectPaths: (paths) => ipcRenderer.invoke('desktop:inspect-paths', paths),
  getPathForFile: (file) => {
    try { return webUtils?.getPathForFile ? webUtils.getPathForFile(file) : (file?.path || ''); }
    catch { return file?.path || ''; }
  },
  openPath: (targetPath) => ipcRenderer.invoke('desktop:open-path', targetPath),
  revealPath: (targetPath) => ipcRenderer.invoke('desktop:reveal-path', targetPath),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  saveFile: (opts) => ipcRenderer.invoke('desktop:save-file', opts),
  setTheme: (pref) => ipcRenderer.invoke('desktop:set-theme', pref),
  getSystemTheme: () => ipcRenderer.invoke('desktop:get-system-theme'),
  getAppInfo: () => ipcRenderer.invoke('desktop:get-app-info'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('desktop:set-launch-at-login', enabled),
  setCloseToTray: (enabled) => ipcRenderer.invoke('desktop:set-close-to-tray', enabled),
  onTrayAction: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('desktop:tray-action', fn);
    return () => ipcRenderer.removeListener('desktop:tray-action', fn);
  },
  quitForUpdate: () => ipcRenderer.invoke('desktop:quit-for-update'),
  notify: (opts) => ipcRenderer.invoke('desktop:notify', opts),
  browser: {
    getState: () => ipcRenderer.invoke('desktop:browser-get-state'),
    newTab: (url) => ipcRenderer.invoke('desktop:browser-new-tab', url),
    closeTab: (tabId) => ipcRenderer.invoke('desktop:browser-close-tab', tabId),
    switchTab: (tabId) => ipcRenderer.invoke('desktop:browser-switch-tab', tabId),
    navigate: (opts) => ipcRenderer.invoke('desktop:browser-navigate', opts),
    back: (tabId) => ipcRenderer.invoke('desktop:browser-back', tabId),
    forward: (tabId) => ipcRenderer.invoke('desktop:browser-forward', tabId),
    reload: (tabId) => ipcRenderer.invoke('desktop:browser-reload', tabId),
    stop: (tabId) => ipcRenderer.invoke('desktop:browser-stop', tabId),
    openDevTools: (tabId) => ipcRenderer.invoke('desktop:browser-devtools', tabId),
    setBounds: (rect) => ipcRenderer.invoke('desktop:browser-set-bounds', rect),
    screenshot: (opts) => ipcRenderer.invoke('desktop:browser-screenshot', opts),
    getConsole: (opts) => ipcRenderer.invoke('desktop:browser-console', opts),
    probeLocal: () => ipcRenderer.invoke('desktop:browser-probe-local'),
    onState: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('desktop:browser-state', fn);
      return () => ipcRenderer.removeListener('desktop:browser-state', fn);
    },
    onEvent: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('desktop:browser-event', fn);
      return () => ipcRenderer.removeListener('desktop:browser-event', fn);
    },
  },
});
