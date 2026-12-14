'use strict';

(function () {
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
  const mobileKbdInput = el('mobileKbdInput');
  const dockToggle = el('dockToggle');
  const dockMenu = el('dockMenu');
  const rotateBtn = el('rotateBtn');
  const scaleBtn = el('scaleBtn');

  const BINARY_HMI_FRAME_RECT = 0x01;
  const BINARY_E2E_FRAME = 0x02;
  const PIXEL_ZLIB_RGBA = 0x01;

  let ws = null;
  let connected = false;
  let manualDisconnect = false;
  let fillScreen = true;
  let rotated = false; // 90deg game-mode landscape rotation
  let userOverrodeRotate = false;
  let hmiWidth = 800;
  let hmiHeight = 480;
  let buttonMask = 0;
  let e2eAesKey = null;
  let pingTimer = null;

  const isMobileDevice =
    window.matchMedia('(pointer: coarse)').matches ||
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  // Pre-fill Device ID from ?device=OHM-XXXX-XXXX
  const params = new URLSearchParams(window.location.search);
  const urlDevice = params.get('device');
  if (urlDevice) {
    el('deviceId').value = urlDevice.trim().toUpperCase();
  }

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

  function updateCanvasLayout() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Auto game-mode rotation on mobile portrait if user hasn't manually toggled
    if (isMobileDevice && !userOverrodeRotate) {
      rotated = vh > vw;
    }

    rotateBtn.classList.toggle('active', rotated);
    scaleBtn.textContent = fillScreen ? 'Fill: On' : 'Fit: Aspect';
    scaleBtn.classList.toggle('active', fillScreen);

    // Available space (when rotated 90deg, canvas CSS width maps to vh and CSS height maps to vw)
    const availW = rotated ? vh : vw;
    const availH = rotated ? vw : vh;

    let cssW;
    let cssH;
    if (fillScreen) {
      // Maximize container edge-to-edge while preserving aspect ratio (or full stretch on mobile)
      const scale = Math.min(availW / hmiWidth, availH / hmiHeight);
      cssW = Math.floor(hmiWidth * scale);
      cssH = Math.floor(hmiHeight * scale);
      // If aspect ratio is very close, stretch cleanly to fill 100% of screen
      if (availW / cssW < 1.18 && availH / cssH < 1.18) {
        cssW = availW;
        cssH = availH;
      }
    } else {
      const scale = Math.min(availW / hmiWidth, availH / hmiHeight);
      cssW = Math.floor(hmiWidth * scale);
      cssH = Math.floor(hmiHeight * scale);
    }

    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.style.transform = rotated ? 'rotate(90deg)' : 'none';
  }

  async function enterMobileGameMode() {
    if (!isMobileDevice) return;
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Ignore if browser blocks fullscreen
    }
    try {
      if (screen.orientation && screen.orientation.lock) {
        await screen.orientation.lock('landscape');
        rotated = false;
      }
    } catch {
      // Fallback to CSS 90deg game rotation in updateCanvasLayout()
    }
    updateCanvasLayout();
  }

  function switchToViewer(deviceId) {
    loginView.style.display = 'none';
    viewerView.style.display = 'block';
    deviceLabel.textContent = deviceId;
    dockMenu.classList.remove('open');
    updateCanvasLayout();
    canvas.focus();
  }

  function switchToLogin(errMsg) {
    viewerView.style.display = 'none';
    loginView.style.display = 'flex';
    connectBtn.disabled = false;
    connectBtn.textContent = 'Connect Securely';
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    if (errMsg) showError(errMsg);
  }

  function setCanvasSize(w, h) {
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) {
      hmiWidth = w;
      hmiHeight = h;
      canvas.width = w;
      canvas.height = h;
    }
    resLabel.textContent = `${w}×${h}`;
    updateCanvasLayout();
  }

  function getHmiCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };

    let normX;
    let normY;
    if (rotated) {
      // 90deg clockwise rotation: screen Y -> HMI X, screen right->left -> HMI Y
      normX = (clientY - rect.top) / rect.height;
      normY = (rect.right - clientX) / rect.width;
    } else {
      normX = (clientX - rect.left) / rect.width;
      normY = (clientY - rect.top) / rect.height;
    }

    const x = Math.max(0, Math.min(hmiWidth - 1, Math.round(normX * hmiWidth)));
    const y = Math.max(0, Math.min(hmiHeight - 1, Math.round(normY * hmiHeight)));
    return { x, y };
  }

  async function inflateZlib(uint8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('DecompressionStream not supported in this browser');
    }
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(uint8);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  function bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  async function handleE2EKeyExchange(hostJwk) {
    if (!window.crypto || !window.crypto.subtle) return;
    try {
      const pair = await window.crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey']
      );
      const hostPub = await window.crypto.subtle.importKey(
        'jwk',
        hostJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      e2eAesKey = await window.crypto.subtle.deriveKey(
        { name: 'ECDH', public: hostPub },
        pair.privateKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      const myJwk = await window.crypto.subtle.exportKey('jwk', pair.publicKey);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'E2E_KEY_EXCHANGE', jwk: myJwk }));
        connPill.textContent = 'E2E';
      }
    } catch {
      e2eAesKey = null;
    }
  }

  async function sendControl(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !connected) return;
    const jsonStr = JSON.stringify(obj);
    if (e2eAesKey && window.crypto && window.crypto.subtle) {
      const iv = window.crypto.getRandomValues(new Uint8Array(12));
      const encoded = new TextEncoder().encode(jsonStr);
      const cipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        e2eAesKey,
        encoded
      );
      ws.send(
        JSON.stringify({
          type: 'E2E_ENCRYPTED',
          iv: bytesToBase64(iv),
          ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
        })
      );
      return;
    }
    ws.send(jsonStr);
  }

  async function renderBinaryFrame(arrayBuffer) {
    let view = new Uint8Array(arrayBuffer);
    if (view.length > 13 && view[0] === BINARY_E2E_FRAME && e2eAesKey) {
      const iv = view.subarray(1, 13);
      const ct = view.subarray(13);
      try {
        const plain = await window.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv },
          e2eAesKey,
          ct
        );
        view = new Uint8Array(plain);
      } catch {
        return;
      }
    }

    if (view.length < 10 || view[0] !== BINARY_HMI_FRAME_RECT) return;
    const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    const x = dv.getUint16(1);
    const y = dv.getUint16(3);
    const width = dv.getUint16(5);
    const height = dv.getUint16(7);
    const encoding = dv.getUint8(9);
    let rgba = view.subarray(10);

    if (encoding === PIXEL_ZLIB_RGBA) {
      try {
        rgba = await inflateZlib(rgba);
      } catch {
        return;
      }
    }
    if (!width || !height || rgba.length < width * height * 4) return;
    showOverlay(null);
    const imgData = new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, width * height * 4), width, height);
    ctx.putImageData(imgData, x, y);
  }

  function connectRelay({ deviceId, password, clientId }) {
    manualDisconnect = false;
    e2eAesKey = null;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}`;

    ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'REMOTE_CONNECT',
          deviceId,
          password,
          clientId: clientId || 'Android-Web',
        })
      );
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
        }
      }, 15000);
    };

    ws.onmessage = (evt) => {
      if (evt.data instanceof ArrayBuffer) {
        renderBinaryFrame(evt.data);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (msg.type === 'REMOTE_CONNECTED') {
        connected = true;
        switchToViewer(msg.deviceId);
        connPill.textContent = 'Locked';
        if (msg.hmiInfo) setCanvasSize(msg.hmiInfo.width, msg.hmiInfo.height);
        if (msg.hmiStatus && !msg.hmiStatus.connected) {
          showOverlay(msg.hmiStatus.error || 'Waiting for local HMI VNC connection...');
        } else {
          showOverlay(null);
        }
        return;
      }

      if (msg.type === 'REMOTE_REJECTED') {
        manualDisconnect = true;
        switchToLogin(msg.message || `Rejected (${msg.code})`);
        ws.close();
        return;
      }

      if (msg.type === 'E2E_KEY_EXCHANGE' && msg.jwk) {
        handleE2EKeyExchange(msg.jwk);
        return;
      }

      if (msg.type === 'HMI_SCREEN_INFO') {
        setCanvasSize(msg.width, msg.height);
        return;
      }

      if (msg.type === 'HMI_STATUS') {
        showOverlay(msg.connected ? null : msg.error || 'HMI disconnected');
        return;
      }

      if (msg.type === 'SESSION_END') {
        connected = false;
        manualDisconnect = true;
        e2eAesKey = null;
        switchToLogin(msg.reason || 'Session ended');
      }
    };

    ws.onerror = () => {
      if (!connected) {
        switchToLogin('Unable to connect to secure relay server.');
      }
    };

    ws.onclose = () => {
      clearInterval(pingTimer);
      connected = false;
      e2eAesKey = null;
      if (!manualDisconnect) {
        switchToLogin('Connection closed. Please reconnect.');
      }
    };
  }

  loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearError();
    connectBtn.disabled = true;
    connectBtn.textContent = 'Authenticating...';
    enterMobileGameMode();
    connectRelay({
      deviceId: el('deviceId').value.trim().toUpperCase(),
      password: el('password').value,
      clientId: el('clientId').value.trim(),
    });
  });

  dockToggle.addEventListener('click', () => {
    dockMenu.classList.toggle('open');
  });

  rotateBtn.addEventListener('click', () => {
    userOverrodeRotate = true;
    rotated = !rotated;
    updateCanvasLayout();
  });

  scaleBtn.addEventListener('click', () => {
    fillScreen = !fillScreen;
    updateCanvasLayout();
  });

  el('disconnectBtn').addEventListener('click', () => {
    manualDisconnect = true;
    if (ws) ws.close(1000, 'Disconnected by user');
    switchToLogin();
  });

  el('refreshBtn').addEventListener('click', () => {
    sendControl({ type: 'REQUEST_FULL_FRAME' });
    dockMenu.classList.remove('open');
  });

  el('fsBtn').addEventListener('click', async () => {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen?.().catch(() => {});
      await screen.orientation?.lock?.('landscape').catch(() => {});
    } else {
      await document.exitFullscreen?.().catch(() => {});
    }
    dockMenu.classList.remove('open');
    updateCanvasLayout();
  });

  el('kbdBtn').addEventListener('click', () => {
    mobileKbdInput.focus();
    dockMenu.classList.remove('open');
  });

  window.addEventListener('resize', updateCanvasLayout);
  window.addEventListener('orientationchange', updateCanvasLayout);

  // Mouse events
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('mousemove', (e) => {
    const { x, y } = getHmiCoords(e.clientX, e.clientY);
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask });
  });
  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    dockMenu.classList.remove('open');
    buttonMask = (e.buttons & 1 ? 1 : 0) | (e.buttons & 4 ? 2 : 0) | (e.buttons & 2 ? 4 : 0);
    const { x, y } = getHmiCoords(e.clientX, e.clientY);
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask });
  });
  canvas.addEventListener('mouseup', (e) => {
    buttonMask = (e.buttons & 1 ? 1 : 0) | (e.buttons & 4 ? 2 : 0) | (e.buttons & 2 ? 4 : 0);
    const { x, y } = getHmiCoords(e.clientX, e.clientY);
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask });
  });

  // Touch events for Android
  canvas.addEventListener('touchstart', (e) => {
    e.preventDefault();
    dockMenu.classList.remove('open');
    if (!e.touches.length) return;
    const t = e.touches[0];
    const { x, y } = getHmiCoords(t.clientX, t.clientY);
    buttonMask = 1;
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask: 1 });
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (!e.touches.length) return;
    const t = e.touches[0];
    const { x, y } = getHmiCoords(t.clientX, t.clientY);
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask: 1 });
  }, { passive: false });

  canvas.addEventListener('touchend', (e) => {
    e.preventDefault();
    const t = e.changedTouches[0];
    if (!t) return;
    const { x, y } = getHmiCoords(t.clientX, t.clientY);
    buttonMask = 0;
    sendControl({ type: 'POINTER_EVENT', x, y, buttonMask: 0 });
  }, { passive: false });

  function forwardKey(e) {
    const sym = window.keyEventToKeySym(e);
    if (sym !== null) {
      e.preventDefault();
      sendControl({ type: 'KEY_EVENT', down: e.type === 'keydown', keySym: sym });
    }
  }
  canvas.addEventListener('keydown', forwardKey);
  canvas.addEventListener('keyup', forwardKey);
  mobileKbdInput.addEventListener('keydown', forwardKey);
  mobileKbdInput.addEventListener('keyup', forwardKey);
})();
