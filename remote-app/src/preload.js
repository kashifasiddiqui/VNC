'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteApi', {
  getPrefs: () => ipcRenderer.invoke('remote:get-prefs'),
  connect: (params) => ipcRenderer.invoke('remote:connect', params),
  disconnect: () => ipcRenderer.invoke('remote:disconnect'),
  sendPointer: (x, y, buttonMask) => ipcRenderer.send('remote:pointer', { x, y, buttonMask }),
  sendKey: (down, keySym) => ipcRenderer.send('remote:key', { down, keySym }),
  requestFullFrame: () => ipcRenderer.send('remote:full-frame'),
  onState: (cb) => ipcRenderer.on('remote:state', (_e, d) => cb(d)),
  onRejected: (cb) => ipcRenderer.on('remote:rejected', (_e, d) => cb(d)),
  onScreenInfo: (cb) => ipcRenderer.on('remote:screen-info', (_e, d) => cb(d)),
  onHmiStatus: (cb) => ipcRenderer.on('remote:hmi-status', (_e, d) => cb(d)),
  onError: (cb) => ipcRenderer.on('remote:error', (_e, d) => cb(d)),
  onFrame: (cb) => ipcRenderer.on('remote:frame', (_e, d) => cb(d)),
});
