# Simple LAN VNC & Ohmkar Branding Guide

This guide explains how to:
1. Build a **simple, direct LAN VNC Viewer** for Ohmkar Equipments (connects using only **IP + Password** — no relay server or Device ID).
2. Add your **Ohmkar application icon** (`.ico`) and **full logo** on the Setup / Login page and Windows installer.

---

## Part 1: Simple Direct VNC (IP + Password Only)

Because this project already includes a pure-Node.js RFB/VNC client ([vncClient.js](host-app/src/vncClient.js) and [vncDes.js](host-app/src/vncDes.js)), you can create a standalone LAN-only Electron app (e.g., `simple-vnc-app/`) that connects directly to the HMI IP over TCP port `5900`.

### 1.1 Folder Structure

```text
simple-vnc-app/
├── package.json
├── assets/
│   ├── icon.ico            # App & Windows installer icon (256x256)
│   ├── ohmkar-logo.png     # Full company logo for the Setup/Login page
│   └── installer-sidebar.bmp  # Optional NSIS installer sidebar (164x314 BMP)
└── src/
    ├── main.js
    ├── preload.js
    ├── index.html
    ├── renderer.js
    ├── keysym.js           # Reuse from remote-app/src/keysym.js
    ├── vncClient.js        # Reuse from host-app/src/vncClient.js
    └── vncDes.js           # Reuse from host-app/src/vncDes.js
```

### 1.2 Direct Connection Flow (`src/main.js`)

Instead of connecting to a WebSocket relay, `main.js` creates `VncClient` directly when the user submits **IP** and **Password**:

```js
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { VncClient } = require('./vncClient');

let mainWindow = null;
let vnc = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1024,
    height: 720,
    title: 'Ohmkar Equipments — VNC Viewer',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

ipcMain.handle('vnc:connect', (_evt, { ip, port = 5900, password = '' }) => {
  if (vnc) vnc.disconnect();

  vnc = new VncClient({ host: ip.trim(), port: Number(port) || 5900, password });

  vnc.on('connect', (info) => {
    mainWindow?.webContents.send('vnc:connected', info);
  });

  vnc.on('rect', (rect) => {
    mainWindow?.webContents.send('vnc:frame', {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      rgba: new Uint8Array(rect.rgba),
    });
  });

  vnc.on('error', (err) => {
    mainWindow?.webContents.send('vnc:error', err.message);
  });

  vnc.on('close', () => {
    mainWindow?.webContents.send('vnc:disconnected');
  });

  vnc.connect();
});

ipcMain.handle('vnc:disconnect', () => {
  if (vnc) {
    vnc.disconnect();
    vnc = null;
  }
});

ipcMain.on('vnc:pointer', (_e, { x, y, buttonMask }) => vnc?.sendPointerEvent(x, y, buttonMask));
ipcMain.on('vnc:key', (_e, { down, keySym }) => vnc?.sendKeyEvent(down, keySym));

app.whenReady().then(createWindow);
```

### 1.3 Simple Setup / Login Form (`src/index.html`)

Only two required inputs (**IP Address** and **Password**, plus an optional Port defaulting to `5900`):

```html
<form id="loginForm" class="login-card">
  <!-- Full Ohmkar Logo on Setup Page -->
  <img src="../assets/ohmkar-logo.png" alt="Ohmkar Equipments" class="brand-logo" />

  <h1>Ohmkar Equipments HMI VNC</h1>
  <p>Enter HMI IP address and VNC password to connect.</p>

  <label>HMI IP Address</label>
  <input type="text" id="hmiIp" value="192.168.0.221" required />

  <label>Port (default 5900)</label>
  <input type="number" id="hmiPort" value="5900" />

  <label>VNC Password</label>
  <input type="password" id="vncPassword" placeholder="Leave blank if none" />

  <button type="submit">Connect</button>
</form>
```

---

## Part 2: Adding Your Ohmkar Logo & App Icon
NOte WHite Mode without ANy AI generated feel and View like you 
### 2.1 Recommended Image Assets

| Asset | File | Format & Size | Where It Appears |
| :--- | :--- | :--- | :--- |
| **App Icon** | `assets/icon.ico` | `.ico` containing `16x16`, `32x32`, `48x48`, `256x256` | Windows `.exe` file, Desktop shortcut, Taskbar, Window title bar |
| **Setup Page Full Logo** | `assets/ohmkar-logo.png` | Transparent `.png` (e.g., `600x160` px) | Top of the Setup / Login screen |
| **Installer Sidebar** *(optional)* | `assets/installer-sidebar.bmp` | 24-bit `.bmp`, `164x314` px | Left banner of the Windows NSIS Setup wizard |

> **Tip:** If you have a `.png` of your icon, you can convert it to a multi-size `.ico` using an online converter (like icoconvert.com) or ImageMagick (`magick logo.png -define icon:auto-resize=256,128,64,48,32,16 icon.ico`).

### 2.2 Styling the Full Logo on the Setup Page

Add this CSS in `src/index.html` so your full Ohmkar logo scales cleanly on the Setup/Login card:

```css
.brand-logo {
  display: block;
  max-width: 240px;
  max-height: 80px;
  width: auto;
  height: auto;
  margin: 0 auto 16px auto;
  object-fit: contain;
}
```

### 2.3 Configuring `package.json` for `electron-builder`

Add the `assets/` folder to `build.files` and point `win.icon` (and optional `nsis.installerSidebar`) to your logo files:

```json
{
  "name": "ohmkar-simple-vnc",
  "version": "1.0.0",
  "main": "src/main.js",
  "scripts": {
    "start": "electron .",
    "dist": "electron-builder --win nsis"
  },
  "devDependencies": {
    "electron": "^33.2.0",
    "electron-builder": "^25.1.8"
  },
  "build": {
    "appId": "com.ohmkar.simplevnc",
    "productName": "Ohmkar Equipments VNC",
    "files": [
      "src/**/*",
      "assets/**/*",
      "package.json"
    ],
    "win": {
      "signAndEditExecutable": false,
      "icon": "assets/icon.ico",
      "target": [
        {
          "target": "nsis",
          "arch": ["x64"]
        }
      ]
    },
    "nsis": {
      "oneClick": false,
      "allowToChangeInstallationDirectory": true,
      "createDesktopShortcut": true,
      "createStartMenuShortcut": true,
      "installerIcon": "assets/icon.ico",
      "uninstallerIcon": "assets/icon.ico",
      "installerSidebar": "assets/installer-sidebar.bmp"
    }
  }
}
```

### 2.4 Build the Branded Windows Installer

```powershell
cd simple-vnc-app
npm.cmd install
npm.cmd run dist
```

Your branded Windows installer will be generated at:
`simple-vnc-app\dist\Ohmkar Equipments VNC Setup 1.0.0.exe`
