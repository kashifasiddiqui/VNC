'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage } = require('electron');
const { HostService } = require('./hostService');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let hostService = null;

function getConfigPath() {
  return path.join(app.getPath('userData'), 'host-config.json');
}

function generateDeviceId() {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `OHM-${part()}-${part()}`;
}

function loadConfig() {
  const defaults = {
    hmiHost: '192.168.0.221',
    hmiPort: 5900,
    hmiPassword: '',
    relayUrl: 'ws://127.0.0.1:8443',
    deviceId: generateDeviceId(),
    accessPassword: '',
    autoStart: false,
    autoConnect: false,
  };
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
}

function applyAutoStart(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      args: ['--minimized'],
    });
  } catch {
    // Ignore in unpackaged dev environments if OS restricts
  }
}

function createTray() {
  // Simple 16x16 PNG data URL icon (blue/teal square) so no external .ico file is required in dev
  const iconDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAI0lEQVR4nGNgGAWjgP7gPwMDgz8DEwMDEwMDA4wPkR4Fo4A0AAA02gP74qI3AAAAAElFTkSuQmCC';
  const icon = nativeImage.createFromDataURL(iconDataUrl);
  tray = new Tray(icon);
  tray.setToolTip('Ohmkar Remote HMI Host');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Host Console',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        if (hostService) hostService.stop();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createWindow() {
  const startMinimized = process.argv.includes('--minimized');
  mainWindow = new BrowserWindow({
    width: 780,
    height: 700,
    minWidth: 680,
    minHeight: 620,
    show: !startMinimized,
    title: 'Ohmkar Remote HMI — Office Host',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  if (!gotLock) return;
  const config = loadConfig();
  hostService = new HostService(config);

  hostService.on('status', (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('host:status', status);
    }
  });

  ipcMain.handle('host:get-config', () => loadConfig());
  ipcMain.handle('host:generate-id', () => generateDeviceId());
  ipcMain.handle('host:get-status', () => hostService.getStatus());

  ipcMain.handle('host:save-config', (_evt, newCfg) => {
    const merged = { ...loadConfig(), ...newCfg };
    saveConfig(merged);
    applyAutoStart(merged.autoStart);
    hostService.updateConfig(merged);
    return merged;
  });

  ipcMain.handle('host:start', (_evt, newCfg) => {
    if (newCfg) {
      const merged = { ...loadConfig(), ...newCfg };
      saveConfig(merged);
      applyAutoStart(merged.autoStart);
      hostService.updateConfig(merged);
    }
    hostService.start();
    return hostService.getStatus();
  });

  ipcMain.handle('host:stop', () => {
    hostService.stop();
    return hostService.getStatus();
  });

  ipcMain.handle('host:disconnect-remote', () => {
    hostService.disconnectRemoteController();
    return hostService.getStatus();
  });

  createWindow();
  createTray();

  if (config.autoConnect && config.deviceId && config.accessPassword) {
    hostService.start();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (hostService) hostService.stop();
});
