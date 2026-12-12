'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const {
  MSG,
  REJECT_CODE,
  normalizeDeviceId,
  isValidDeviceId,
} = require('./protocol');

const DEFAULT_PORT = Number(process.env.PORT || 8443);
const HEARTBEAT_INTERVAL_MS = 15000;
const MAX_AUTH_FAILURES = 5;
const AUTH_LOCKOUT_MS = 60000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/mobile': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/keysym.js': { file: 'keysym.js', type: 'application/javascript; charset=utf-8' },
};

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHashHex) {
  const actual = crypto.scryptSync(String(password), salt, 32);
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function createRelayServer(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const hostRegistry = new Map(); // deviceId -> hostEntry
  const authFailures = new Map(); // key -> { count, resetAt }

  const httpServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && reqPath === '/health') {
      let activeSessions = 0;
      for (const h of hostRegistry.values()) {
        if (h.activeRemote) activeSessions += 1;
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptimeSeconds: Math.floor(process.uptime()),
          hostsOnline: hostRegistry.size,
          activeSessions,
        })
      );
      return;
    }

    // Force HTTPS when behind Render / TLS reverse proxy
    if (req.headers['x-forwarded-proto'] === 'http' && req.headers.host) {
      res.writeHead(301, {
        Location: `https://${req.headers.host}${req.url || '/'}`,
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && STATIC_FILES[reqPath]) {
      const entry = STATIC_FILES[reqPath];
      const filePath = path.join(PUBLIC_DIR, entry.file);
      try {
        const content = fs.readFileSync(filePath);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': entry.type,
        });
        res.end(content);
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end('Not found');
      }
      return;
    }

    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: 16 * 1024 * 1024, // 16 MB max frame
  });

  function checkRateLimit(key) {
    const entry = authFailures.get(key);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      authFailures.delete(key);
      return false;
    }
    return entry.count >= MAX_AUTH_FAILURES;
  }

  function recordAuthFailure(key) {
    const now = Date.now();
    const entry = authFailures.get(key);
    if (!entry || now > entry.resetAt) {
      authFailures.set(key, { count: 1, resetAt: now + AUTH_LOCKOUT_MS });
    } else {
      entry.count += 1;
    }
  }

  function clearRemoteSession(hostEntry, reason) {
    const remote = hostEntry.activeRemote;
    if (!remote) return;
    hostEntry.activeRemote = null;

    if (remote.ws.readyState === WebSocket.OPEN) {
      sendJson(remote.ws, { type: MSG.SESSION_END, reason });
      remote.ws.close(1000, reason);
    }
    if (hostEntry.ws.readyState === WebSocket.OPEN) {
      sendJson(hostEntry.ws, { type: MSG.SESSION_END, reason });
    }
  }

  wss.on('connection', (ws, req) => {
    const clientIp = req.socket.remoteAddress || 'unknown';
    ws.isAlive = true;
    ws.role = null; // 'host' | 'remote'
    ws.deviceId = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      // Binary frames: only Host -> active Remote
      if (isBinary) {
        if (ws.role !== 'host' || !ws.deviceId) return;
        const hostEntry = hostRegistry.get(ws.deviceId);
        if (!hostEntry || hostEntry.ws !== ws) return;
        const remote = hostEntry.activeRemote;
        if (remote && remote.ws.readyState === WebSocket.OPEN) {
          remote.ws.send(data, { binary: true });
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === MSG.PING) {
        sendJson(ws, { type: MSG.PONG, ts: msg.ts });
        return;
      }

      // 1. Host Registration
      if (msg.type === MSG.HOST_REGISTER) {
        const deviceId = normalizeDeviceId(msg.deviceId);
        if (!isValidDeviceId(deviceId)) {
          sendJson(ws, {
            type: MSG.HOST_ERROR,
            message: 'Invalid Device ID format (use 4-32 alphanumeric/hyphen chars).',
          });
          return;
        }
        if (typeof msg.password !== 'string' || msg.password.length < 4) {
          sendJson(ws, {
            type: MSG.HOST_ERROR,
            message: 'Access password must be at least 4 characters.',
          });
          return;
        }

        // If an older host socket exists for this Device ID (e.g. brief reconnect),
        // transfer any active remote controller seamlessly instead of kicking them.
        const existing = hostRegistry.get(deviceId);
        let transferredRemote = null;
        if (existing && existing.ws !== ws) {
          transferredRemote = existing.activeRemote;
          existing.activeRemote = null;
          try {
            existing.ws.close(1000, 'Replaced by new host connection');
          } catch {
            // ignore
          }
        }

        const { salt, hash } = hashPassword(msg.password);
        const entry = {
          deviceId,
          ws,
          passwordSalt: salt,
          passwordHash: hash,
          hmiInfo: msg.hmiInfo || (existing ? existing.hmiInfo : null),
          hmiStatus: existing ? existing.hmiStatus : { connected: false, error: null },
          activeRemote: transferredRemote,
        };
        hostRegistry.set(deviceId, entry);
        ws.role = 'host';
        ws.deviceId = deviceId;

        sendJson(ws, { type: MSG.HOST_REGISTERED, deviceId });
        if (transferredRemote) {
          sendJson(ws, {
            type: MSG.SESSION_START,
            sessionToken: transferredRemote.sessionToken,
            clientId: transferredRemote.clientId,
          });
        }
        return;
      }

      // 2. Remote Client Connection (Device ID + Password, Single-Controller Lock)
      if (msg.type === MSG.REMOTE_CONNECT) {
        const deviceId = normalizeDeviceId(msg.deviceId);
        if (!isValidDeviceId(deviceId)) {
          sendJson(ws, {
            type: MSG.REMOTE_REJECTED,
            code: REJECT_CODE.INVALID_DEVICE_ID,
            message: 'Invalid Device ID format.',
          });
          return;
        }

        const rateKey = `${clientIp}:${deviceId}`;
        if (checkRateLimit(rateKey)) {
          sendJson(ws, {
            type: MSG.REMOTE_REJECTED,
            code: REJECT_CODE.RATE_LIMITED,
            message: 'Too many failed attempts. Please wait 60 seconds.',
          });
          return;
        }

        const hostEntry = hostRegistry.get(deviceId);
        if (!hostEntry || hostEntry.ws.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: MSG.REMOTE_REJECTED,
            code: REJECT_CODE.HOST_OFFLINE,
            message: 'Target Office Host is offline or unreachable.',
          });
          return;
        }

        if (
          typeof msg.password !== 'string' ||
          !verifyPassword(msg.password, hostEntry.passwordSalt, hostEntry.passwordHash)
        ) {
          recordAuthFailure(rateKey);
          sendJson(ws, {
            type: MSG.REMOTE_REJECTED,
            code: REJECT_CODE.INVALID_CREDENTIALS,
            message: 'Incorrect Device ID or Password.',
          });
          return;
        }

        // Enforce single-controller lock: cannot take control while occupied
        if (hostEntry.activeRemote !== null) {
          sendJson(ws, {
            type: MSG.REMOTE_REJECTED,
            code: REJECT_CODE.OCCUPIED,
            message:
              'This HMI is currently occupied by another controller. Try again after they disconnect.',
          });
          return;
        }

        // Acquire exclusive lock
        const sessionToken = crypto.randomUUID();
        const clientId =
          typeof msg.clientId === 'string' && msg.clientId.trim()
            ? msg.clientId.trim().slice(0, 64)
            : `remote-${sessionToken.slice(0, 8)}`;

        hostEntry.activeRemote = {
          ws,
          clientId,
          sessionToken,
          connectedAt: Date.now(),
        };
        ws.role = 'remote';
        ws.deviceId = deviceId;

        sendJson(ws, {
          type: MSG.REMOTE_CONNECTED,
          deviceId,
          sessionToken,
          hmiInfo: hostEntry.hmiInfo,
          hmiStatus: hostEntry.hmiStatus,
        });

        sendJson(hostEntry.ws, {
          type: MSG.SESSION_START,
          sessionToken,
          clientId,
        });
        return;
      }

      // 3. Host -> Remote control messages
      if (ws.role === 'host' && ws.deviceId) {
        const hostEntry = hostRegistry.get(ws.deviceId);
        if (!hostEntry || hostEntry.ws !== ws) return;

        if (msg.type === MSG.HMI_SCREEN_INFO) {
          hostEntry.hmiInfo = {
            width: msg.width,
            height: msg.height,
            name: msg.name || 'HMI',
          };
          if (hostEntry.activeRemote) {
            sendJson(hostEntry.activeRemote.ws, msg);
          }
          return;
        }

        if (msg.type === MSG.HMI_STATUS) {
          hostEntry.hmiStatus = {
            connected: Boolean(msg.connected),
            error: msg.error || null,
          };
          if (hostEntry.activeRemote) {
            sendJson(hostEntry.activeRemote.ws, msg);
          }
          return;
        }

        if (msg.type === MSG.SESSION_END) {
          clearRemoteSession(hostEntry, msg.reason || 'Session ended by host');
          return;
        }

        if (
          (msg.type === MSG.E2E_KEY_EXCHANGE || msg.type === MSG.E2E_ENCRYPTED) &&
          hostEntry.activeRemote
        ) {
          sendJson(hostEntry.activeRemote.ws, msg);
          return;
        }
        return;
      }

      // 4. Remote -> Host input/control messages
      if (ws.role === 'remote' && ws.deviceId) {
        const hostEntry = hostRegistry.get(ws.deviceId);
        if (
          !hostEntry ||
          !hostEntry.activeRemote ||
          hostEntry.activeRemote.ws !== ws
        ) {
          return;
        }

        if (
          msg.type === MSG.POINTER_EVENT ||
          msg.type === MSG.KEY_EVENT ||
          msg.type === MSG.REQUEST_FULL_FRAME ||
          msg.type === MSG.E2E_KEY_EXCHANGE ||
          msg.type === MSG.E2E_ENCRYPTED
        ) {
          sendJson(hostEntry.ws, msg);
        }
      }
    });

    ws.on('close', () => {
      if (ws.role === 'host' && ws.deviceId) {
        const hostEntry = hostRegistry.get(ws.deviceId);
        if (hostEntry && hostEntry.ws === ws) {
          clearRemoteSession(hostEntry, 'Office Host disconnected');
          hostRegistry.delete(ws.deviceId);
        }
      } else if (ws.role === 'remote' && ws.deviceId) {
        const hostEntry = hostRegistry.get(ws.deviceId);
        if (
          hostEntry &&
          hostEntry.activeRemote &&
          hostEntry.activeRemote.ws === ws
        ) {
          hostEntry.activeRemote = null;
          sendJson(hostEntry.ws, {
            type: MSG.SESSION_END,
            reason: 'Remote controller disconnected',
          });
        }
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
  });

  function start() {
    return new Promise((resolve) => {
      httpServer.listen(port, () => {
        const addr = httpServer.address();
        resolve({ port: addr.port });
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      clearInterval(heartbeatTimer);
      for (const ws of wss.clients) {
        ws.terminate();
      }
      wss.close(() => {
        httpServer.close(() => resolve());
      });
    });
  }

  return { httpServer, wss, hostRegistry, start, stop };
}

function startAutoAwake() {
  if (process.env.DISABLE_KEEPALIVE === 'true') return null;
  const baseUrl = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!baseUrl) return null;

  const healthUrl = `${baseUrl.replace(/\/+$/, '')}/health`;
  const intervalMs = Number(process.env.KEEPALIVE_INTERVAL_MS || 10 * 60 * 1000);
  const client = healthUrl.startsWith('https://') ? https : http;

  const pingHealth = () => {
    const req = client.get(healthUrl, (res) => {
      res.resume();
    });
    req.on('error', () => {
      // Ignore transient network errors during keepalive
    });
    req.setTimeout(10000, () => req.destroy());
  };

  console.log(`[Ohmkar Relay] Auto-awake enabled -> ${healthUrl} every ${Math.round(intervalMs / 1000)}s`);
  return setInterval(pingHealth, intervalMs);
}

if (require.main === module) {
  const server = createRelayServer();
  server.start().then(({ port }) => {
    console.log(`[Ohmkar Relay] Listening on ws://0.0.0.0:${port}`);
    console.log(`[Ohmkar Relay] Health check at http://0.0.0.0:${port}/health`);
    startAutoAwake();
  });
}

module.exports = { createRelayServer };
