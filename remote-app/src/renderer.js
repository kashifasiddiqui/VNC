'use strict';

const el = (id) => document.getElementById(id);

const loginView = el('loginView');
const viewerView = el('viewerView');
const loginForm = el('loginForm');
const connectBtn = el('connectBtn');
const errorBox = el('errorBox');

const canvas = el('hmiCanvas');
const ctx = canvas.getContext('2d');
const overlayMsg = el('overlayMsg');
const connPill = el('connPill');
const deviceLabel = el('deviceLabel');
const resLabel = el('resLabel');

let fitMode = true;
let hmiWidth = 800;
let hmiHeight = 480;
let currentButtonMask = 0;

function showError(msg) {
  errorBox.textContent = msg;
  errorBox.style.display = 'block';
}

function clearError() {
  errorBox.style.display = 'none';
  errorBox.textContent = '';
}

function showOverlay(msg) {
  if (!msg) {
    overlayMsg.style.display = 'none';
    return;
  }
  overlayMsg.textContent = msg;
  overlayMsg.style.display = 'block';
}

function switchToViewer(deviceId) {
  loginView.style.display = 'none';
  viewerView.style.display = 'flex';
  deviceLabel.textContent = deviceId;
  canvas.focus();
}

function switchToLogin(errorMessage) {
  viewerView.style.display = 'none';
  loginView.style.display = 'flex';
  connectBtn.disabled = false;
  connectBtn.textContent = 'Connect to HMI';
  if (errorMessage) showError(errorMessage);
}

function setCanvasSize(w, h) {
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) {
    hmiWidth = w;
    hmiHeight = h;
    canvas.width = w;
    canvas.height = h;
  }
  resLabel.textContent = `${w} × ${h}`;
}

function getHmiCoords(mouseEvent) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  const scaleX = hmiWidth / rect.width;
  const scaleY = hmiHeight / rect.height;
  const x = Math.max(0, Math.min(hmiWidth - 1, Math.round((mouseEvent.clientX - rect.left) * scaleX)));
  const y = Math.max(0, Math.min(hmiHeight - 1, Math.round((mouseEvent.clientY - rect.top) * scaleY)));
  return { x, y };
}

function buttonsToMask(buttons) {
  let mask = 0;
  if (buttons & 1) mask |= 1; // Left
  if (buttons & 4) mask |= 2; // Middle
  if (buttons & 2) mask |= 4; // Right
  return mask;
}

async function init() {
  const prefs = await window.remoteApi.getPrefs();
  el('relayUrl').value = prefs.relayUrl || 'ws://127.0.0.1:8443';
  el('deviceId').value = prefs.deviceId || '';
  el('clientId').value = prefs.clientId || '';

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();
    connectBtn.disabled = true;
    connectBtn.textContent = 'Connecting...';
    await window.remoteApi.connect({
      relayUrl: el('relayUrl').value.trim(),
      deviceId: el('deviceId').value.trim().toUpperCase(),
      password: el('password').value,
      clientId: el('clientId').value.trim(),
    });
  });

  el('disconnectBtn').addEventListener('click', () => {
    window.remoteApi.disconnect();
    switchToLogin();
  });

  el('refreshBtn').addEventListener('click', () => {
    window.remoteApi.requestFullFrame();
  });

  el('scaleBtn').addEventListener('click', () => {
    fitMode = !fitMode;
    canvas.classList.toggle('fit', fitMode);
    el('scaleBtn').textContent = fitMode ? 'Scale: Fit' : 'Scale: 1:1';
  });

  el('fsBtn').addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
    } else {
      document.exitFullscreen();
    }
  });

  // Mouse & Touch -> RFB PointerEvent
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('mousemove', (e) => {
    const { x, y } = getHmiCoords(e);
    window.remoteApi.sendPointer(x, y, currentButtonMask);
  });

  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    currentButtonMask = buttonsToMask(e.buttons);
    const { x, y } = getHmiCoords(e);
    window.remoteApi.sendPointer(x, y, currentButtonMask);
  });

  canvas.addEventListener('mouseup', (e) => {
    currentButtonMask = buttonsToMask(e.buttons);
    const { x, y } = getHmiCoords(e);
    window.remoteApi.sendPointer(x, y, currentButtonMask);
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x, y } = getHmiCoords(e);
    const wheelBit = e.deltaY < 0 ? 8 : 16;
    window.remoteApi.sendPointer(x, y, currentButtonMask | wheelBit);
    window.remoteApi.sendPointer(x, y, currentButtonMask);
  }, { passive: false });

  // Keyboard -> RFB KeyEvent
  canvas.addEventListener('keydown', (e) => {
    const sym = window.keyEventToKeySym(e);
    if (sym !== null) {
      e.preventDefault();
      window.remoteApi.sendKey(true, sym);
    }
  });

  canvas.addEventListener('keyup', (e) => {
    const sym = window.keyEventToKeySym(e);
    if (sym !== null) {
      e.preventDefault();
      window.remoteApi.sendKey(false, sym);
    }
  });

  // IPC Events from Main Process
  window.remoteApi.onState((s) => {
    if (s.status === 'connected') {
      switchToViewer(s.deviceId);
      connPill.textContent = 'Connected (Locked)';
      connPill.className = 'pill ok';
      if (s.hmiInfo) {
        setCanvasSize(s.hmiInfo.width, s.hmiInfo.height);
      }
      if (s.hmiStatus && !s.hmiStatus.connected) {
        showOverlay(s.hmiStatus.error || 'Waiting for local HMI VNC connection...');
      } else {
        showOverlay(null);
      }
    } else if (s.status === 'reconnecting') {
      if (viewerView.style.display === 'flex') {
        connPill.textContent = `Reconnecting (#${s.attempt})...`;
        connPill.className = 'pill warn';
        showOverlay(s.reason || 'Reconnecting to relay...');
      } else {
        connectBtn.textContent = `Reconnecting (#${s.attempt})...`;
      }
    } else if (s.status === 'disconnected') {
      switchToLogin(s.reason && s.reason !== 'Disconnected by user' ? s.reason : '');
    }
  });

  window.remoteApi.onRejected((r) => {
    switchToLogin(r.message || `Connection rejected (${r.code})`);
  });

  window.remoteApi.onError((msg) => {
    if (loginView.style.display !== 'none') {
      showError(`Connection error: ${msg}`);
    }
  });

  window.remoteApi.onScreenInfo((info) => {
    setCanvasSize(info.width, info.height);
    if (info.name) {
      deviceLabel.textContent = `${el('deviceId').value.trim().toUpperCase()} — ${info.name}`;
    }
  });

  window.remoteApi.onHmiStatus((st) => {
    if (st.connected) {
      showOverlay(null);
    } else {
      showOverlay(st.error || 'HMI disconnected on Office Host');
    }
  });

  window.remoteApi.onFrame((rect) => {
    showOverlay(null);
    if (!rect.width || !rect.height) return;
    const imgData = new ImageData(
      new Uint8ClampedArray(rect.rgba.buffer, rect.rgba.byteOffset, rect.rgba.byteLength),
      rect.width,
      rect.height
    );
    ctx.putImageData(imgData, rect.x, rect.y);
  });
}

init();
