# Ohmkar Remote HMI

Windows 10/11 remote HMI viewing and control system with HMI-only screen streaming, Device ID + Password authentication, single-controller locking, and cross-network relay support.

## Architecture

- **`relay-server/`** — Secure WebSocket relay server handling Device ID + Password authentication, host registration, single-controller exclusive locking, and encrypted/tunneled frame & input forwarding.
- **`host-app/`** — Windows Office Host application (Electron + Node.js). Connects to the physical HMI over LAN using its existing IP (VNC/RFB) without modifying HMI IP or SDMS communication, and streams **only** the HMI screen to the relay. Never exposes the Windows desktop.
- **`remote-app/`** — Windows Remote HMI application (Electron + Node.js). Authenticates with Device ID + Password and renders/controls the remote HMI screen.
- **`shared/`** — Shared protocol constants, message types, and validation helpers.
- **`tools/mock-hmi-vnc.js`** — Local mock VNC/RFB HMI server for end-to-end testing without physical HMI hardware.

## Quick Start (Development)

1. Install Node.js LTS (v20+ or v22+) on Windows 10/11.
2. Install dependencies in each package:
   ```powershell
   cd relay-server; npm install
   cd ..\host-app; npm install
   cd ..\remote-app; npm install
   ```
3. Start the Relay Server:
   ```powershell
   cd relay-server; npm start
   ```
4. (Optional, for testing without physical HMI) Start the Mock HMI VNC Server:
   ```powershell
   node tools\mock-hmi-vnc.js
   ```
5. Start the Office Host App:
   ```powershell
   cd host-app; npm start
   ```
6. Start the Remote HMI App:
   ```powershell
   cd remote-app; npm start
   ```

## Building Windows Installers

```powershell
cd host-app; npm run dist
cd ..\remote-app; npm run dist
```
