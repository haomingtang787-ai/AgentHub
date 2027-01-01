const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trayPop', {
  onState: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('tray-pop:state', fn);
    return () => ipcRenderer.removeListener('tray-pop:state', fn);
  },
  ready: () => ipcRenderer.send('tray-pop:ready'),
  action: (payload) => ipcRenderer.send('tray-pop:action', payload),
  resize: (height) => ipcRenderer.send('tray-pop:resize', height),
});
