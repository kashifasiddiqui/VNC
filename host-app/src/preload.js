'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hostApi', {
  getConfig: () => ipcRenderer.invoke('host:get-config'),
  saveConfig: (cfg) => ipcRenderer.invoke('host:save-config', cfg),
  generateDeviceId: () => ipcRenderer.invoke('host:generate-id'),
  getStatus: () => ipcRenderer.invoke('host:get-status'),
  start: (cfg) => ipcRenderer.invoke('host:start', cfg),
  stop: () => ipcRenderer.invoke('host:stop'),
  disconnectRemote: () => ipcRenderer.invoke('host:disconnect-remote'),
  onStatus: (cb) => {
    const listener = (_evt, status) => cb(status);
    ipcRenderer.on('host:status', listener);
    return () => ipcRenderer.removeListener('host:status', listener);
  },
});
