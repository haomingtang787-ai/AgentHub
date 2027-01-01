const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('snipApi', {
  onInit: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('snip:init', fn);
  },
  complete: (rect) => ipcRenderer.send('snip:complete', rect),
  cancel: () => ipcRenderer.send('snip:cancel'),
});
