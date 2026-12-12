'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocket } = require('ws');
const { VncClient } = require('./vncClient');
const {
  MSG,
  BINARY_TYPE,
  PIXEL_ENCODING,
  normalizeDeviceId,
  encodeFrameRect,
} = require('./protocol');

const subtle = crypto.webcrypto.subtle;

class HostService extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = {
      hmiHost: config.hmiHost || '192.168.0.221',
      hmiPort: Number(config.hmiPort || 5900),
      hmiPassword: config.hmiPassword || '',
      relayUrl: config.relayUrl || 'ws://127.0.0.1:8443',
      deviceId: normalizeDeviceId(config.deviceId || ''),
      accessPassword: config.accessPassword || '',
    };

    this.running = false;
    this.vnc = null;
    this.relayWs = null;

    this.hmiConnected = false;
    this.hmiError = null;
    this.relayConnected = false;
    this.relayError = null;
    this.activeController = null; // { clientId, sessionToken, connectedAt }
    this._e2eKeyPair = null;
    this._e2eAesKey = null;

    this._vncReconnectTimer = null;
    this._relayReconnectTimer = null;
    this._pingTimer = null;
  }

  updateConfig(newConfig) {
    const wasRunning = this.running;
    if (wasRunning) this.stop();
    this.config = {
      ...this.config,
      ...newConfig,
      hmiPort: Number(newConfig.hmiPort || this.config.hmiPort || 5900),
      deviceId: normalizeDeviceId(newConfig.deviceId ?? this.config.deviceId),
    };
    if (wasRunning) this.start();
  }

  getStatus() {
    return {
      running: this.running,
      hmiConnected: this.hmiConnected,
      hmiError: this.hmiError,
      hmiInfo: this.vnc
        ? { width: this.vnc.width, height: this.vnc.height, name: this.vnc.name }
        : null,
      relayConnected: this.relayConnected,
      relayError: this.relayError,
      activeController: this.activeController,
      deviceId: this.config.deviceId,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.emitStatus();
    this._connectVnc();
    this._connectRelay();
  }

  stop() {
    this.running = false;
    clearTimeout(this._vncReconnectTimer);
    clearTimeout(this._relayReconnectTimer);
    clearInterval(this._pingTimer);

    if (this.vnc) {
      this.vnc.disconnect();
      this.vnc = null;
    }
    if (this.relayWs) {
      try {
        this.relayWs.close(1000, 'Host stopped');
      } catch {
        // ignore
      }
      this.relayWs = null;
    }

    this.hmiConnected = false;
    this.relayConnected = false;
    this.activeController = null;
    this._e2eKeyPair = null;
    this._e2eAesKey = null;
    this.emitStatus();
  }

  disconnectRemoteController() {
    if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN && this.activeController) {
      this._sendRelayJson({
        type: MSG.SESSION_END,
        reason: 'Disconnected locally by Office Host operator',
      });
      this.activeController = null;
      this._e2eKeyPair = null;
      this._e2eAesKey = null;
      this.emitStatus();
    }
  }

  emitStatus() {
    this.emit('status', this.getStatus());
  }

  _sendRelayJson(obj) {
    if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
      this.relayWs.send(JSON.stringify(obj));
    }
  }

  async _startE2EHandshake() {
    try {
      this._e2eAesKey = null;
      this._e2eKeyPair = await subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey']
      );
      const jwk = await subtle.exportKey('jwk', this._e2eKeyPair.publicKey);
      this._sendRelayJson({ type: MSG.E2E_KEY_EXCHANGE, jwk });
    } catch {
      this._e2eKeyPair = null;
      this._e2eAesKey = null;
    }
  }

  async _completeE2EHandshake(remoteJwk) {
    if (!this._e2eKeyPair || !remoteJwk) return;
    try {
      const remotePub = await subtle.importKey(
        'jwk',
        remoteJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      this._e2eAesKey = await subtle.deriveKey(
        { name: 'ECDH', public: remotePub },
        this._e2eKeyPair.privateKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      this.emitStatus();
      if (this.vnc && this.hmiConnected) {
        const full = this.vnc.getFullFramebufferRect();
        if (full) this._sendFrameRectToRelay(full);
      }
    } catch {
      this._e2eAesKey = null;
    }
  }

  _sendFrameRectToRelay(rect) {
    if (
      !this.activeController ||
      !this.relayWs ||
      this.relayWs.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const compressed = zlib.deflateSync(rect.rgba, { level: 1 });
    const useZlib = compressed.length < rect.rgba.length;
    const packet = encodeFrameRect({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      encoding: useZlib ? PIXEL_ENCODING.ZLIB_RGBA : PIXEL_ENCODING.RAW_RGBA,
      payload: useZlib ? compressed : rect.rgba,
    });

    if (this._e2eAesKey) {
      const iv = crypto.randomBytes(12);
      subtle
        .encrypt({ name: 'AES-GCM', iv }, this._e2eAesKey, packet)
        .then((cipherBuf) => {
          if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN && this.activeController) {
            const out = Buffer.concat([
              Buffer.from([BINARY_TYPE.E2E_FRAME]),
              iv,
              Buffer.from(cipherBuf),
            ]);
            this.relayWs.send(out, { binary: true });
          }
        })
        .catch(() => {});
      return;
    }

    this.relayWs.send(packet, { binary: true });
  }

  _connectVnc() {
    if (!this.running) return;
    if (this.vnc) {
      this.vnc.disconnect();
    }

    this.hmiError = null;
    const vnc = new VncClient({
      host: this.config.hmiHost,
      port: this.config.hmiPort,
      password: this.config.hmiPassword,
    });
    this.vnc = vnc;

    vnc.on('connect', (info) => {
      if (this.vnc !== vnc) return;
      this.hmiConnected = true;
      this.hmiError = null;
      this.emitStatus();
      this._sendRelayJson({
        type: MSG.HMI_SCREEN_INFO,
        width: info.width,
        height: info.height,
        name: info.name,
      });
      this._sendRelayJson({
        type: MSG.HMI_STATUS,
        connected: true,
        error: null,
      });
    });

    vnc.on('resize', (info) => {
      if (this.vnc !== vnc) return;
      this._sendRelayJson({
        type: MSG.HMI_SCREEN_INFO,
        width: info.width,
        height: info.height,
        name: vnc.name,
      });
    });

    vnc.on('rect', (rect) => {
      if (this.vnc !== vnc) return;
      this._sendFrameRectToRelay(rect);
    });

    vnc.on('error', (err) => {
      if (this.vnc !== vnc) return;
      this.hmiError = err.message;
      this.emitStatus();
    });

    vnc.on('close', () => {
      if (this.vnc !== vnc) return;
      const wasConnected = this.hmiConnected;
      this.hmiConnected = false;
      if (!this.hmiError && wasConnected) {
        this.hmiError = 'HMI VNC connection closed';
      }
      this.emitStatus();
      this._sendRelayJson({
        type: MSG.HMI_STATUS,
        connected: false,
        error: this.hmiError || 'HMI disconnected',
      });
      if (this.running) {
        clearTimeout(this._vncReconnectTimer);
        this._vncReconnectTimer = setTimeout(() => this._connectVnc(), 3000);
      }
    });

    vnc.connect();
  }

  _connectRelay() {
    if (!this.running) return;
    if (!this.config.deviceId || !this.config.accessPassword) {
      this.relayError = 'Device ID and Access Password are required';
      this.emitStatus();
      return;
    }

    this.relayError = null;
    const ws = new WebSocket(this.config.relayUrl);
    this.relayWs = ws;

    ws.on('open', () => {
      if (this.relayWs !== ws) return;
      this._sendRelayJson({
        type: MSG.HOST_REGISTER,
        deviceId: this.config.deviceId,
        password: this.config.accessPassword,
        hmiInfo:
          this.vnc && this.hmiConnected
            ? { width: this.vnc.width, height: this.vnc.height, name: this.vnc.name }
            : null,
      });

      clearInterval(this._pingTimer);
      this._pingTimer = setInterval(() => {
        this._sendRelayJson({ type: MSG.PING, ts: Date.now() });
      }, 15000);
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary || this.relayWs !== ws) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === MSG.HOST_REGISTERED) {
        this.relayConnected = true;
        this.relayError = null;
        if (this.vnc && this.hmiConnected) {
          this._sendRelayJson({
            type: MSG.HMI_SCREEN_INFO,
            width: this.vnc.width,
            height: this.vnc.height,
            name: this.vnc.name,
          });
          this._sendRelayJson({
            type: MSG.HMI_STATUS,
            connected: true,
            error: null,
          });
        }
        this.emitStatus();
        return;
      }

      if (msg.type === MSG.HOST_ERROR) {
        this.relayError = msg.message;
        this.emitStatus();
        return;
      }

      if (msg.type === MSG.SESSION_START) {
        this.activeController = {
          clientId: msg.clientId,
          sessionToken: msg.sessionToken,
          connectedAt: Date.now(),
        };
        this.emitStatus();
        this._startE2EHandshake();
        if (this.vnc && this.hmiConnected) {
          this._sendRelayJson({
            type: MSG.HMI_SCREEN_INFO,
            width: this.vnc.width,
            height: this.vnc.height,
            name: this.vnc.name,
          });
          this._sendRelayJson({
            type: MSG.HMI_STATUS,
            connected: true,
            error: null,
          });
          const full = this.vnc.getFullFramebufferRect();
          if (full) {
            this._sendFrameRectToRelay(full);
          }
          this.vnc.requestUpdate(false);
        }
        return;
      }

      if (msg.type === MSG.SESSION_END) {
        this.activeController = null;
        this._e2eKeyPair = null;
        this._e2eAesKey = null;
        this.emitStatus();
        return;
      }

      if (msg.type === MSG.E2E_KEY_EXCHANGE) {
        this._completeE2EHandshake(msg.jwk);
        return;
      }

      if (msg.type === MSG.E2E_ENCRYPTED && this._e2eAesKey) {
        const iv = Buffer.from(msg.iv, 'base64');
        const ct = Buffer.from(msg.ciphertext, 'base64');
        subtle
          .decrypt({ name: 'AES-GCM', iv }, this._e2eAesKey, ct)
          .then((plainBuf) => {
            const inner = JSON.parse(Buffer.from(plainBuf).toString('utf8'));
            this._handleRemoteControlMsg(inner);
          })
          .catch(() => {});
        return;
      }

      this._handleRemoteControlMsg(msg);
    });

    ws.on('error', (err) => {
      if (this.relayWs !== ws) return;
      this.relayError = err.message;
      this.emitStatus();
    });

    ws.on('close', () => {
      if (this.relayWs !== ws) return;
      clearInterval(this._pingTimer);
      this.relayConnected = false;
      this.activeController = null;
      this._e2eKeyPair = null;
      this._e2eAesKey = null;
      this.emitStatus();
      if (this.running) {
        clearTimeout(this._relayReconnectTimer);
        this._relayReconnectTimer = setTimeout(() => this._connectRelay(), 3000);
      }
    });
  }

  _handleRemoteControlMsg(msg) {
    if (!this.vnc || !this.hmiConnected) return;
    if (msg.type === MSG.POINTER_EVENT) {
      this.vnc.sendPointerEvent(msg.x, msg.y, msg.buttonMask);
      return;
    }
    if (msg.type === MSG.KEY_EVENT) {
      this.vnc.sendKeyEvent(msg.down, msg.keySym);
      return;
    }
    if (msg.type === MSG.REQUEST_FULL_FRAME) {
      const full = this.vnc.getFullFramebufferRect();
      if (full) this._sendFrameRectToRelay(full);
      this.vnc.requestUpdate(false);
    }
  }
}

module.exports = { HostService };
