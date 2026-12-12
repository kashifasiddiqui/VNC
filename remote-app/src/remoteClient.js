'use strict';

const zlib = require('zlib');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WebSocket } = require('ws');
const {
  MSG,
  REJECT_CODE,
  BINARY_TYPE,
  PIXEL_ENCODING,
  normalizeDeviceId,
  decodeFrameRect,
} = require('./protocol');

const subtle = crypto.webcrypto.subtle;

class RemoteClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.params = null;
    this.manualDisconnect = false;
    this.connected = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.reconnectAttempts = 0;
    this._e2eAesKey = null;
  }

  connect({ relayUrl, deviceId, password, clientId }) {
    this.disconnect(true);
    this.manualDisconnect = false;
    this.reconnectAttempts = 0;
    this.params = {
      relayUrl: relayUrl.trim(),
      deviceId: normalizeDeviceId(deviceId),
      password,
      clientId: (clientId || '').trim() || undefined,
    };
    this._openSocket();
  }

  disconnect(silent = false) {
    this.manualDisconnect = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.connected = false;
    if (this.ws) {
      try {
        this.ws.close(1000, 'User disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (!silent) {
      this.emit('state', { status: 'disconnected', reason: 'Disconnected by user' });
    }
  }

  _openSocket() {
    if (this.manualDisconnect || !this.params) return;

    this.emit('state', {
      status: this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      attempt: this.reconnectAttempts,
    });

    const ws = new WebSocket(this.params.relayUrl);
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      ws.send(
        JSON.stringify({
          type: MSG.REMOTE_CONNECT,
          deviceId: this.params.deviceId,
          password: this.params.password,
          clientId: this.params.clientId,
        })
      );

      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: MSG.PING, ts: Date.now() }));
        }
      }, 15000);
    });

    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return;

      if (isBinary) {
        const rawBuf = Buffer.from(data);
        if (rawBuf.length > 13 && rawBuf.readUInt8(0) === BINARY_TYPE.E2E_FRAME && this._e2eAesKey) {
          const iv = rawBuf.subarray(1, 13);
          const ct = rawBuf.subarray(13);
          subtle
            .decrypt({ name: 'AES-GCM', iv }, this._e2eAesKey, ct)
            .then((plainBuf) => this._emitDecodedFrame(Buffer.from(plainBuf)))
            .catch(() => {});
          return;
        }
        this._emitDecodedFrame(rawBuf);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === MSG.REMOTE_CONNECTED) {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.emit('state', {
          status: 'connected',
          deviceId: msg.deviceId,
          sessionToken: msg.sessionToken,
          hmiInfo: msg.hmiInfo,
          hmiStatus: msg.hmiStatus,
        });
        return;
      }

      if (msg.type === MSG.REMOTE_REJECTED) {
        // Do not auto-reconnect on auth/occupied rejection
        this.manualDisconnect =
          msg.code === REJECT_CODE.INVALID_CREDENTIALS ||
          msg.code === REJECT_CODE.INVALID_DEVICE_ID ||
          msg.code === REJECT_CODE.OCCUPIED ||
          msg.code === REJECT_CODE.RATE_LIMITED;

        this.emit('rejected', {
          code: msg.code,
          message: msg.message,
        });
        ws.close(1000, msg.code);
        return;
      }

      if (msg.type === MSG.HMI_SCREEN_INFO) {
        this.emit('screenInfo', {
          width: msg.width,
          height: msg.height,
          name: msg.name,
        });
        return;
      }

      if (msg.type === MSG.HMI_STATUS) {
        this.emit('hmiStatus', {
          connected: msg.connected,
          error: msg.error,
        });
        return;
      }

      if (msg.type === MSG.SESSION_END) {
        this.connected = false;
        this.manualDisconnect = true;
        this._e2eAesKey = null;
        this.emit('state', {
          status: 'disconnected',
          reason: msg.reason || 'Session ended',
        });
        return;
      }

      if (msg.type === MSG.E2E_KEY_EXCHANGE && msg.jwk) {
        this._handleE2EKeyExchange(msg.jwk, ws);
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.emit('error', err.message);
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      clearInterval(this.pingTimer);
      const wasConnected = this.connected;
      this.connected = false;
      this._e2eAesKey = null;

      if (!this.manualDisconnect) {
        this.reconnectAttempts += 1;
        const delayMs = Math.min(10000, 1500 * this.reconnectAttempts);
        this.emit('state', {
          status: 'reconnecting',
          attempt: this.reconnectAttempts,
          reason: wasConnected ? 'Connection lost, reconnecting...' : 'Retrying connection...',
        });
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this._openSocket(), delayMs);
      }
    });
  }

  _emitDecodedFrame(buf) {
    const frame = decodeFrameRect(buf);
    if (!frame) return;
    let rgba = frame.payload;
    if (frame.encoding === PIXEL_ENCODING.ZLIB_RGBA) {
      try {
        rgba = zlib.inflateSync(frame.payload);
      } catch {
        return;
      }
    }
    this.emit('frame', {
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
      rgba,
    });
  }

  async _handleE2EKeyExchange(hostJwk, ws) {
    try {
      const pair = await subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey']
      );
      const hostPub = await subtle.importKey(
        'jwk',
        hostJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      this._e2eAesKey = await subtle.deriveKey(
        { name: 'ECDH', public: hostPub },
        pair.privateKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      const myJwk = await subtle.exportKey('jwk', pair.publicKey);
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: MSG.E2E_KEY_EXCHANGE, jwk: myJwk }));
      }
    } catch {
      this._e2eAesKey = null;
    }
  }

  _sendControl(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.connected) return;
    const jsonStr = JSON.stringify(obj);
    if (this._e2eAesKey) {
      const iv = crypto.randomBytes(12);
      const plain = Buffer.from(jsonStr, 'utf8');
      subtle
        .encrypt({ name: 'AES-GCM', iv }, this._e2eAesKey, plain)
        .then((cipherBuf) => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
            this.ws.send(
              JSON.stringify({
                type: MSG.E2E_ENCRYPTED,
                iv: iv.toString('base64'),
                ciphertext: Buffer.from(cipherBuf).toString('base64'),
              })
            );
          }
        })
        .catch(() => {});
      return;
    }
    this.ws.send(jsonStr);
  }

  sendPointerEvent(x, y, buttonMask) {
    this._sendControl({
      type: MSG.POINTER_EVENT,
      x: Math.round(x),
      y: Math.round(y),
      buttonMask: buttonMask & 0xff,
    });
  }

  sendKeyEvent(down, keySym) {
    this._sendControl({
      type: MSG.KEY_EVENT,
      down: Boolean(down),
      keySym: keySym >>> 0,
    });
  }

  requestFullFrame() {
    this._sendControl({ type: MSG.REQUEST_FULL_FRAME });
  }
}

module.exports = { RemoteClient };
