'use strict';

/**
 * Shared protocol constants, error codes, and binary frame codecs
 * for Ohmkar Remote HMI.
 */

const MSG = Object.freeze({
  // Host <-> Relay
  HOST_REGISTER: 'HOST_REGISTER',
  HOST_REGISTERED: 'HOST_REGISTERED',
  HOST_ERROR: 'HOST_ERROR',

  // Remote <-> Relay
  REMOTE_CONNECT: 'REMOTE_CONNECT',
  REMOTE_CONNECTED: 'REMOTE_CONNECTED',
  REMOTE_REJECTED: 'REMOTE_REJECTED',

  // Session lifecycle (Relay -> Host / Remote)
  SESSION_START: 'SESSION_START',
  SESSION_END: 'SESSION_END',

  // HMI Screen & Input (Host <-> Relay <-> Remote)
  HMI_SCREEN_INFO: 'HMI_SCREEN_INFO',
  HMI_STATUS: 'HMI_STATUS',
  POINTER_EVENT: 'POINTER_EVENT',
  KEY_EVENT: 'KEY_EVENT',
  REQUEST_FULL_FRAME: 'REQUEST_FULL_FRAME',

  // End-to-End Encryption (Host <-> Remote via Relay)
  E2E_KEY_EXCHANGE: 'E2E_KEY_EXCHANGE',
  E2E_ENCRYPTED: 'E2E_ENCRYPTED',

  // Keepalive
  PING: 'PING',
  PONG: 'PONG',
});

const REJECT_CODE = Object.freeze({
  INVALID_DEVICE_ID: 'INVALID_DEVICE_ID',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  HOST_OFFLINE: 'HOST_OFFLINE',
  OCCUPIED: 'OCCUPIED',
  RATE_LIMITED: 'RATE_LIMITED',
});

const BINARY_TYPE = Object.freeze({
  HMI_FRAME_RECT: 0x01,
  E2E_FRAME: 0x02,
});

const PIXEL_ENCODING = Object.freeze({
  RAW_RGBA: 0x00,
  ZLIB_RGBA: 0x01,
});

const FRAME_HEADER_BYTES = 10;

/**
 * Normalize a Device ID (uppercase, trim spaces/dashes optional).
 * Valid format: 6 to 24 alphanumeric/hyphen characters.
 */
function normalizeDeviceId(deviceId) {
  if (typeof deviceId !== 'string') return '';
  return deviceId.trim().toUpperCase();
}

function isValidDeviceId(deviceId) {
  const norm = normalizeDeviceId(deviceId);
  return /^[A-Z0-9-]{4,32}$/.test(norm);
}

/**
 * Encode an HMI framebuffer rectangle into a binary Buffer.
 * Layout: [type:1][x:2][y:2][w:2][h:2][encoding:1][payload...]
 */
function encodeFrameRect({ x, y, width, height, encoding, payload }) {
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt8(BINARY_TYPE.HMI_FRAME_RECT, 0);
  header.writeUInt16BE(x & 0xffff, 1);
  header.writeUInt16BE(y & 0xffff, 3);
  header.writeUInt16BE(width & 0xffff, 5);
  header.writeUInt16BE(height & 0xffff, 7);
  header.writeUInt8(encoding & 0xff, 9);
  return Buffer.concat([header, payload]);
}

/**
 * Decode a binary Buffer into an HMI framebuffer rectangle.
 */
function decodeFrameRect(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < FRAME_HEADER_BYTES) {
    return null;
  }
  const type = buf.readUInt8(0);
  if (type !== BINARY_TYPE.HMI_FRAME_RECT) {
    return null;
  }
  return {
    type,
    x: buf.readUInt16BE(1),
    y: buf.readUInt16BE(3),
    width: buf.readUInt16BE(5),
    height: buf.readUInt16BE(7),
    encoding: buf.readUInt8(9),
    payload: buf.subarray(FRAME_HEADER_BYTES),
  };
}

module.exports = {
  MSG,
  REJECT_CODE,
  BINARY_TYPE,
  PIXEL_ENCODING,
  FRAME_HEADER_BYTES,
  normalizeDeviceId,
  isValidDeviceId,
  encodeFrameRect,
  decodeFrameRect,
};
