'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('ink', {
  bootstrap: () => ipcRenderer.invoke('shell:bootstrap'),
  state: () => ipcRenderer.invoke('shell:state'),

  onState: (cb) => on('shell:state', cb),
  onLayout: (cb) => on('shell:layout', cb),
  onFocusAddress: (cb) => on('shell:focus-address', cb),
  onDownloads: (cb) => on('downloads:update', cb),
  onExtensions: (cb) => on('ext:changed', cb),
  onSettings: (cb) => on('settings:changed', cb),

  tab: {
    new: (url) => ipcRenderer.send('tab:new', { url }),
    close: (id) => ipcRenderer.send('tab:close', { id }),
    select: (id) => ipcRenderer.send('tab:select', { id }),
    reorder: (id, index) => ipcRenderer.send('tab:reorder', { id, index }),
    navigate: (input, id) => ipcRenderer.send('tab:navigate', { input, id }),
    back: () => ipcRenderer.send('tab:back'),
    forward: () => ipcRenderer.send('tab:forward'),
    reload: () => ipcRenderer.send('tab:reload'),
    stop: () => ipcRenderer.send('tab:stop'),
    resetZoom: () => ipcRenderer.send('tab:reset-zoom'),
    dragState: (dragging) => ipcRenderer.send('tab:drag-state', { dragging }),
    detach: (id, x, y) => ipcRenderer.send('tab:detach', { id, x, y })
  },

  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    maximize: () => ipcRenderer.send('win:maximize'),
    close: () => ipcRenderer.send('win:close'),
    newWindow: () => ipcRenderer.send('window:new')
  },

  popover: {
    open: (type, anchor, size) => ipcRenderer.send('popover:open', { type, anchor, size }),
    close: () => ipcRenderer.send('popover:close')
  },

  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    patch: (patch) => ipcRenderer.invoke('settings:patch', patch),
    reset: () => ipcRenderer.invoke('settings:reset'),
    chooseDownloadDir: () => ipcRenderer.invoke('settings:choose-download-dir'),
    networkStats: () => ipcRenderer.invoke('settings:network-stats'),
    open: (hash) => ipcRenderer.send('settings:open', hash)
  },

  downloads: {
    list: () => ipcRenderer.invoke('downloads:list'),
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
    list: () => ipcRenderer.invoke('ext:list'),
    installFile: () => ipcRenderer.invoke('ext:install-file'),
    installUnpacked: () => ipcRenderer.invoke('ext:install-unpacked'),
    toggle: (id, enabled) => ipcRenderer.invoke('ext:toggle', { id, enabled }),
    remove: (id) => ipcRenderer.invoke('ext:remove', { id }),
    openStore: (store) => ipcRenderer.send('ext:open-store', { store })
  },

  app: {
    openSwf: () => ipcRenderer.invoke('app:open-swf'),
    openExternal: (url) => ipcRenderer.send('app:open-external', { url }),
    memory: () => ipcRenderer.invoke('app:memory'),
    clearData: () => ipcRenderer.invoke('app:clear-data')
  }
});
