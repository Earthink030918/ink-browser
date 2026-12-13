'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('inkPopover', {
  context: () => ipcRenderer.invoke('popover:context'),
  close: () => ipcRenderer.send('popover:close'),

  onDownloads: (cb) => on('downloads:update', cb),
  onExtensions: (cb) => on('ext:changed', cb),
  onSettings: (cb) => on('settings:changed', cb),

  downloads: {
    pause: (id) => ipcRenderer.send('downloads:pause', { id }),
    resume: (id) => ipcRenderer.send('downloads:resume', { id }),
    cancel: (id) => ipcRenderer.send('downloads:cancel', { id }),
    open: (id) => ipcRenderer.send('downloads:open', { id }),
    reveal: (id) => ipcRenderer.send('downloads:reveal', { id }),
    remove: (id) => ipcRenderer.send('downloads:remove', { id }),
    clear: () => ipcRenderer.send('downloads:clear'),
    openFolder: () => ipcRenderer.send('downloads:open-folder')
  },

  ext: {
    installFile: () => ipcRenderer.invoke('ext:install-file'),
    installUnpacked: () => ipcRenderer.invoke('ext:install-unpacked'),
    toggle: (id, enabled) => ipcRenderer.invoke('ext:toggle', { id, enabled }),
    remove: (id) => ipcRenderer.invoke('ext:remove', { id }),
    openStore: (store) => ipcRenderer.send('ext:open-store', { store })
  },

  settings: {
    patch: (patch) => ipcRenderer.invoke('settings:patch', patch),
    open: (hash) => ipcRenderer.send('settings:open', hash)
  }
});
