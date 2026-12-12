'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const { encryptVncChallenge } = require('./vncDes');

const STATE = {
  WAIT_VERSION: 'WAIT_VERSION',
  WAIT_SEC_TYPES_COUNT: 'WAIT_SEC_TYPES_COUNT',
  WAIT_SEC_TYPES: 'WAIT_SEC_TYPES',
  WAIT_SEC_TYPE_33: 'WAIT_SEC_TYPE_33',
  WAIT_VNC_CHALLENGE: 'WAIT_VNC_CHALLENGE',
  WAIT_SEC_RESULT: 'WAIT_SEC_RESULT',
  WAIT_SEC_REASON_LEN: 'WAIT_SEC_REASON_LEN',
  WAIT_SEC_REASON: 'WAIT_SEC_REASON',
  WAIT_SERVER_INIT: 'WAIT_SERVER_INIT',
  WAIT_SERVER_NAME: 'WAIT_SERVER_NAME',
  CONNECTED: 'CONNECTED',
};

const ENCODING_RAW = 0;
const ENCODING_COPYRECT = 1;
const ENCODING_DESKTOP_SIZE = -223;

class VncClient extends EventEmitter {
  constructor({ host, port = 5900, password = '' }) {
    super();
    this.host = host;
    this.port = Number(port) || 5900;
    this.password = password || '';

    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.state = STATE.WAIT_VERSION;
    this.rfbMinor = 8;
    this.secTypesCount = 0;
    this.reasonLen = 0;
    this.serverNameLen = 0;

    this.width = 0;
    this.height = 0;
    this.name = 'HMI';
    this.framebuffer = null;

    this.destroyed = false;
    this._updateTimer = null;
  }

  connect() {
    if (this.destroyed) return;
    this.socket = net.createConnection({ host: this.host, port: this.port });
    this.socket.setNoDelay(true);

    this.socket.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      try {
        this._processBuffer();
      } catch (err) {
        this.emit('error', err);
        this.disconnect();
      }
    });

    this.socket.on('error', (err) => {
      this.emit('error', err);
    });

    this.socket.on('close', () => {
      if (this._updateTimer) {
        clearInterval(this._updateTimer);
        this._updateTimer = null;
      }
      this.emit('close');
    });
  }

  disconnect() {
    this.destroyed = true;
    if (this._updateTimer) {
      clearInterval(this._updateTimer);
      this._updateTimer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  _consume(n) {
    const slice = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return slice;
  }

  _processBuffer() {
    let progress = true;
    while (progress && !this.destroyed) {
      progress = false;

      if (this.state === STATE.WAIT_VERSION) {
        if (this.buf.length < 12) return;
        const verStr = this._consume(12).toString('ascii');
        const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(verStr);
        if (!match) {
          throw new Error(`Invalid RFB version string: ${verStr.trim()}`);
        }
        const serverMinor = parseInt(match[2], 10);
        this.rfbMinor = serverMinor >= 8 ? 8 : serverMinor >= 7 ? 7 : 3;
        const reply = `RFB 003.00${this.rfbMinor}\n`;
        this.socket.write(reply, 'ascii');

        if (this.rfbMinor === 3) {
          this.state = STATE.WAIT_SEC_TYPE_33;
        } else {
          this.state = STATE.WAIT_SEC_TYPES_COUNT;
        }
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_SEC_TYPE_33) {
        if (this.buf.length < 4) return;
        const secType = this._consume(4).readUInt32BE(0);
        if (secType === 0) {
          this.state = STATE.WAIT_SEC_REASON_LEN;
          progress = true;
          continue;
        }
        if (secType === 1) {
          this._sendClientInit();
          progress = true;
          continue;
        }
        if (secType === 2) {
          this.state = STATE.WAIT_VNC_CHALLENGE;
          progress = true;
          continue;
        }
        throw new Error(`Unsupported RFB 3.3 security type: ${secType}`);
      }

      if (this.state === STATE.WAIT_SEC_TYPES_COUNT) {
        if (this.buf.length < 1) return;
        this.secTypesCount = this._consume(1).readUInt8(0);
        if (this.secTypesCount === 0) {
          this.state = STATE.WAIT_SEC_REASON_LEN;
        } else {
          this.state = STATE.WAIT_SEC_TYPES;
        }
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_SEC_TYPES) {
        if (this.buf.length < this.secTypesCount) return;
        const types = Array.from(this._consume(this.secTypesCount));
        if (types.includes(1)) {
          this.socket.write(Buffer.from([1]));
          if (this.rfbMinor >= 8) {
            this.state = STATE.WAIT_SEC_RESULT;
          } else {
            this._sendClientInit();
          }
        } else if (types.includes(2)) {
          this.socket.write(Buffer.from([2]));
          this.state = STATE.WAIT_VNC_CHALLENGE;
        } else {
          throw new Error(`No supported VNC security types (server offered: ${types.join(', ')})`);
        }
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_VNC_CHALLENGE) {
        if (this.buf.length < 16) return;
        const challenge = this._consume(16);
        const response = encryptVncChallenge(challenge, this.password);
        this.socket.write(response);
        this.state = STATE.WAIT_SEC_RESULT;
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_SEC_RESULT) {
        if (this.buf.length < 4) return;
        const result = this._consume(4).readUInt32BE(0);
        if (result === 0) {
          this._sendClientInit();
          progress = true;
          continue;
        }
        if (this.rfbMinor >= 8) {
          this.state = STATE.WAIT_SEC_REASON_LEN;
          progress = true;
          continue;
        }
        throw new Error('VNC authentication failed');
      }

      if (this.state === STATE.WAIT_SEC_REASON_LEN) {
        if (this.buf.length < 4) return;
        this.reasonLen = this._consume(4).readUInt32BE(0);
        this.state = STATE.WAIT_SEC_REASON;
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_SEC_REASON) {
        if (this.buf.length < this.reasonLen) return;
        const reason = this._consume(this.reasonLen).toString('utf8');
        throw new Error(`VNC security error: ${reason}`);
      }

      if (this.state === STATE.WAIT_SERVER_INIT) {
        if (this.buf.length < 24) return;
        const init = this._consume(24);
        this.width = init.readUInt16BE(0);
        this.height = init.readUInt16BE(2);
        this.serverNameLen = init.readUInt32BE(20);
        this.framebuffer = Buffer.alloc(this.width * this.height * 4);
        this.state = STATE.WAIT_SERVER_NAME;
        progress = true;
        continue;
      }

      if (this.state === STATE.WAIT_SERVER_NAME) {
        if (this.buf.length < this.serverNameLen) return;
        this.name = this._consume(this.serverNameLen).toString('utf8') || 'HMI';
        this.state = STATE.CONNECTED;
        this._sendSetPixelFormat();
        this._sendSetEncodings();
        this.emit('connect', {
          width: this.width,
          height: this.height,
          name: this.name,
        });
        this.requestUpdate(false);
        this._updateTimer = setInterval(() => {
          this.requestUpdate(true);
        }, 50);
        progress = true;
        continue;
      }

      if (this.state === STATE.CONNECTED) {
        const consumed = this._parseServerMessage();
        if (!consumed) return;
        progress = true;
      }
    }
  }

  _sendClientInit() {
    // shared-flag = 1
    this.socket.write(Buffer.from([1]));
    this.state = STATE.WAIT_SERVER_INIT;
  }

  _sendSetPixelFormat() {
    // Request 32-bit little-endian RGBA (R at byte 0, G at byte 1, B at byte 2)
    const msg = Buffer.alloc(20, 0);
    msg.writeUInt8(0, 0); // SetPixelFormat
    msg.writeUInt8(32, 4); // bits-per-pixel
    msg.writeUInt8(24, 5); // depth
    msg.writeUInt8(0, 6); // big-endian-flag = 0 (little endian)
    msg.writeUInt8(1, 7); // true-colour-flag = 1
    msg.writeUInt16BE(255, 8); // red-max
    msg.writeUInt16BE(255, 10); // green-max
    msg.writeUInt16BE(255, 12); // blue-max
    msg.writeUInt8(0, 14); // red-shift
    msg.writeUInt8(8, 15); // green-shift
    msg.writeUInt8(16, 16); // blue-shift
    this.socket.write(msg);
  }

  _sendSetEncodings() {
    const encodings = [ENCODING_COPYRECT, ENCODING_RAW, ENCODING_DESKTOP_SIZE];
    const msg = Buffer.alloc(4 + encodings.length * 4, 0);
    msg.writeUInt8(2, 0); // SetEncodings
    msg.writeUInt16BE(encodings.length, 2);
    encodings.forEach((enc, idx) => {
      msg.writeInt32BE(enc, 4 + idx * 4);
    });
    this.socket.write(msg);
  }

  requestUpdate(incremental = true) {
    if (this.state !== STATE.CONNECTED || !this.socket || this.socket.destroyed) return;
    const msg = Buffer.alloc(10);
    msg.writeUInt8(3, 0); // FramebufferUpdateRequest
    msg.writeUInt8(incremental ? 1 : 0, 1);
    msg.writeUInt16BE(0, 2);
    msg.writeUInt16BE(0, 4);
    msg.writeUInt16BE(this.width, 6);
    msg.writeUInt16BE(this.height, 8);
    this.socket.write(msg);
  }

  sendPointerEvent(x, y, buttonMask) {
    if (this.state !== STATE.CONNECTED || !this.socket || this.socket.destroyed) return;
    const clampedX = Math.max(0, Math.min(this.width - 1, Math.round(x)));
    const clampedY = Math.max(0, Math.min(this.height - 1, Math.round(y)));
    const msg = Buffer.alloc(6);
    msg.writeUInt8(5, 0); // PointerEvent
    msg.writeUInt8(buttonMask & 0xff, 1);
    msg.writeUInt16BE(clampedX, 2);
    msg.writeUInt16BE(clampedY, 4);
    this.socket.write(msg);
  }

  sendKeyEvent(down, keySym) {
    if (this.state !== STATE.CONNECTED || !this.socket || this.socket.destroyed) return;
    const msg = Buffer.alloc(8);
    msg.writeUInt8(4, 0); // KeyEvent
    msg.writeUInt8(down ? 1 : 0, 1);
    msg.writeUInt16BE(0, 2);
    msg.writeUInt32BE(keySym >>> 0, 4);
    this.socket.write(msg);
  }

  getFullFramebufferRect() {
    if (!this.framebuffer || this.width === 0 || this.height === 0) return null;
    return {
      x: 0,
      y: 0,
      width: this.width,
      height: this.height,
      rgba: Buffer.from(this.framebuffer),
    };
  }

  _parseServerMessage() {
    if (this.buf.length < 1) return false;
    const msgType = this.buf.readUInt8(0);

    // 0: FramebufferUpdate
    if (msgType === 0) {
      if (this.buf.length < 4) return false;
      const numRects = this.buf.readUInt16BE(2);
      let offset = 4;
      const rects = [];

      for (let i = 0; i < numRects; i++) {
        if (this.buf.length < offset + 12) return false;
        const x = this.buf.readUInt16BE(offset);
        const y = this.buf.readUInt16BE(offset + 2);
        const w = this.buf.readUInt16BE(offset + 4);
        const h = this.buf.readUInt16BE(offset + 6);
        const enc = this.buf.readInt32BE(offset + 8);
        offset += 12;

        if (enc === ENCODING_RAW) {
          const byteLen = w * h * 4;
          if (this.buf.length < offset + byteLen) return false;
          const raw = this.buf.subarray(offset, offset + byteLen);
          offset += byteLen;
          rects.push({ enc, x, y, w, h, raw });
        } else if (enc === ENCODING_COPYRECT) {
          if (this.buf.length < offset + 4) return false;
          const srcX = this.buf.readUInt16BE(offset);
          const srcY = this.buf.readUInt16BE(offset + 2);
          offset += 4;
          rects.push({ enc, x, y, w, h, srcX, srcY });
        } else if (enc === ENCODING_DESKTOP_SIZE) {
          rects.push({ enc, x, y, w, h });
        } else {
          throw new Error(`Unsupported VNC encoding: ${enc}`);
        }
      }

      // Consume the entire FramebufferUpdate now that we know all bytes arrived
      const fullMsg = this._consume(offset);
      void fullMsg;

      for (const r of rects) {
        if (r.enc === ENCODING_DESKTOP_SIZE) {
          this.width = r.w;
          this.height = r.h;
          this.framebuffer = Buffer.alloc(this.width * this.height * 4);
          this.emit('resize', { width: this.width, height: this.height });
          continue;
        }

        if (r.enc === ENCODING_RAW) {
          const rgba = Buffer.from(r.raw);
          // Ensure opaque alpha (255) since VNC 32-bit padding byte is often 0
          for (let i = 3; i < rgba.length; i += 4) {
            rgba[i] = 255;
          }
          this._blitToFramebuffer(r.x, r.y, r.w, r.h, rgba);
          this.emit('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rgba });
          continue;
        }

        if (r.enc === ENCODING_COPYRECT) {
          const rgba = this._copyFramebufferRect(r.srcX, r.srcY, r.x, r.y, r.w, r.h);
          this.emit('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rgba });
        }
      }
      return true;
    }

    // 1: SetColourMapEntries
    if (msgType === 1) {
      if (this.buf.length < 6) return false;
      const numColors = this.buf.readUInt16BE(4);
      const total = 6 + numColors * 6;
      if (this.buf.length < total) return false;
      this._consume(total);
      return true;
    }

    // 2: Bell
    if (msgType === 2) {
      this._consume(1);
      return true;
    }

    // 3: ServerCutText
    if (msgType === 3) {
      if (this.buf.length < 8) return false;
      const len = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + len) return false;
      this._consume(8 + len);
      return true;
    }

    throw new Error(`Unknown RFB server message type: ${msgType}`);
  }

  _blitToFramebuffer(x, y, w, h, rgba) {
    if (!this.framebuffer) return;
    const stride = this.width * 4;
    const rowBytes = w * 4;
    for (let row = 0; row < h; row++) {
      const dstY = y + row;
      if (dstY < 0 || dstY >= this.height) continue;
      const dstOff = dstY * stride + x * 4;
      const srcOff = row * rowBytes;
      rgba.copy(this.framebuffer, dstOff, srcOff, srcOff + rowBytes);
    }
  }

  _copyFramebufferRect(srcX, srcY, dstX, dstY, w, h) {
    const out = Buffer.alloc(w * h * 4);
    if (!this.framebuffer) return out;
    const stride = this.width * 4;
    const rowBytes = w * 4;
    for (let row = 0; row < h; row++) {
      const sy = srcY + row;
      if (sy < 0 || sy >= this.height) continue;
      const srcOff = sy * stride + srcX * 4;
      this.framebuffer.copy(out, row * rowBytes, srcOff, srcOff + rowBytes);
    }
    this._blitToFramebuffer(dstX, dstY, w, h, out);
    return out;
  }
}

module.exports = { VncClient };
