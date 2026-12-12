'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { RemoteClient } = require('./remoteClient');

let mainWindow = null;
let remoteClient = null;

function getPrefsPath() {
  return path.join(app.getPath('userData'), 'remote-prefs.json');
}

function loadPrefs() {
  const defaults = {
    relayUrl: 'ws://127.0.0.1:8443',
    deviceId: '',
    clientId: '',
  };
  try {
    const raw = fs.readFileSync(getPrefsPath(), 'utf8');
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

function savePrefs(prefs) {
  const current = loadPrefs();
  const next = {
    relayUrl: prefs.relayUrl ?? current.relayUrl,
    deviceId: prefs.deviceId ?? current.deviceId,
    clientId: prefs.clientId ?? current.clientId,
  };
  fs.mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
  fs.writeFileSync(getPrefsPath(), JSON.stringify(next, null, 2), 'utf8');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1024,
    height: 720,
    minWidth: 760,
    minHeight: 540,
    title: 'Ohmkar Remote HMI — Viewer',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  remoteClient = new RemoteClient();

  const forward = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, payload);
    }
  };

  remoteClient.on('state', (s) => forward('remote:state', s));
  remoteClient.on('rejected', (r) => forward('remote:rejected', r));
  remoteClient.on('screenInfo', (info) => forward('remote:screen-info', info));
  remoteClient.on('hmiStatus', (st) => forward('remote:hmi-status', st));
  remoteClient.on('error', (err) => forward('remote:error', err));
  remoteClient.on('frame', (rect) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:frame', {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        rgba: new Uint8Array(rect.rgba),
      });
    }
  });

  ipcMain.handle('remote:get-prefs', () => loadPrefs());

  ipcMain.handle('remote:connect', (_evt, params) => {
    savePrefs(params);
    remoteClient.connect(params);
    return true;
  });

  ipcMain.handle('remote:disconnect', () => {
    remoteClient.disconnect(false);
    return true;
  });

  ipcMain.on('remote:pointer', (_evt, { x, y, buttonMask }) => {
    remoteClient.sendPointerEvent(x, y, buttonMask);
  });

  ipcMain.on('remote:key', (_evt, { down, keySym }) => {
    remoteClient.sendKeyEvent(down, keySym);
  });

  ipcMain.on('remote:full-frame', () => {
    remoteClient.requestFullFrame();
  });

  createWindow();
});

app.on('window-all-closed', () => {
  if (remoteClient) remoteClient.disconnect(true);
  app.quit();
});
