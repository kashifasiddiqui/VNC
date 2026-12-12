'use strict';

const zlib = require('zlib');
const { EventEmitter } = require('events');
const { WebSocket } = require('ws');
const {
  MSG,
  REJECT_CODE,
  PIXEL_ENCODING,
  normalizeDeviceId,
  decodeFrameRect,
} = require('./protocol');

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
        const frame = decodeFrameRect(Buffer.from(data));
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
        this.emit('state', {
          status: 'disconnected',
          reason: msg.reason || 'Session ended',
        });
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

  sendPointerEvent(x, y, buttonMask) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
      this.ws.send(
        JSON.stringify({
          type: MSG.POINTER_EVENT,
          x: Math.round(x),
          y: Math.round(y),
          buttonMask: buttonMask & 0xff,
        })
      );
    }
  }

  sendKeyEvent(down, keySym) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
      this.ws.send(
        JSON.stringify({
          type: MSG.KEY_EVENT,
          down: Boolean(down),
          keySym: keySym >>> 0,
        })
      );
    }
  }

  requestFullFrame() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
      this.ws.send(JSON.stringify({ type: MSG.REQUEST_FULL_FRAME }));
    }
  }
}

module.exports = { RemoteClient };
