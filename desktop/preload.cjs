const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('agentHubDesktop', {
  isElectron: true,
  platform: process.platform,
  pickFolder: (defaultPath) => ipcRenderer.invoke('desktop:pick-folder', defaultPath),
  pickFolders: (defaultPath) => ipcRenderer.invoke('desktop:pick-folders', defaultPath),
  pickFiles: (defaultPath) => ipcRenderer.invoke('desktop:pick-files', defaultPath),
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
  quitForUpdate: () => ipcRenderer.invoke('desktop:quit-for-update'),
  notify: (opts) => ipcRenderer.invoke('desktop:notify', opts),
});
