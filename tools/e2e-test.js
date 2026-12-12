'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockHmiVncServer } = require('./mock-hmi-vnc');
const { createRelayServer } = require('../relay-server/server');
const { HostService } = require('../host-app/src/hostService');
const { RemoteClient } = require('../remote-app/src/remoteClient');
const { REJECT_CODE } = require('../shared/protocol');

function waitForEvent(emitter, event, predicate = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, handler);
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);

    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(timer);
        emitter.off(event, handler);
        resolve(payload);
      }
    }
    emitter.on(event, handler);
  });
}

test('End-to-End: Mock HMI -> HostService -> Relay -> RemoteClient (HMI-only + Single-Controller Lock)', async (t) => {
  const mockHmi = createMockHmiVncServer({ port: 0 });
  const { port: vncPort } = await mockHmi.start();

  const relay = createRelayServer({ port: 0 });
  const { port: relayPort } = await relay.start();

  const host = new HostService({
    hmiHost: '127.0.0.1',
    hmiPort: vncPort,
    hmiPassword: '',
    relayUrl: `ws://127.0.0.1:${relayPort}`,
    deviceId: 'OHM-TEST-1001',
    accessPassword: 'hmi-password-123',
  });

  t.after(async () => {
    host.stop();
    await relay.stop();
    await mockHmi.stop();
  });

  const hostReady = waitForEvent(
    host,
    'status',
    (s) => s.hmiConnected && s.relayConnected
  );
  host.start();
  await hostReady;

  // Remote 1 connects and receives HMI framebuffer
  const r1 = new RemoteClient();
  const r1Connected = waitForEvent(r1, 'state', (s) => s.status === 'connected');
  const r1Frame = waitForEvent(r1, 'frame', (f) => f.width === 800 && f.height === 480);

  r1.connect({
    relayUrl: `ws://127.0.0.1:${relayPort}`,
    deviceId: 'OHM-TEST-1001',
    password: 'hmi-password-123',
    clientId: 'Remote-Engineer-1',
  });

  const connState = await r1Connected;
  assert.equal(connState.hmiInfo.width, 800);
  const frame1 = await r1Frame;
  assert.equal(frame1.rgba.length, 800 * 480 * 4);
  // Button at (100, 140) starts red (220, 38, 38)
  const btnOffset = (140 * 800 + 100) * 4;
  assert.equal(frame1.rgba[btnOffset], 220);

  // Remote 2 is blocked because Remote 1 occupies the HMI
  const r2 = new RemoteClient();
  const r2Rejected = waitForEvent(r2, 'rejected');
  r2.connect({
    relayUrl: `ws://127.0.0.1:${relayPort}`,
    deviceId: 'OHM-TEST-1001',
    password: 'hmi-password-123',
    clientId: 'Remote-Engineer-2',
  });
  const rej = await r2Rejected;
  assert.equal(rej.code, REJECT_CODE.OCCUPIED);
  r2.disconnect(true);

  // Remote 1 clicks the HMI START/STOP button at (120, 140) -> turns green (34, 197, 94)
  const r1UpdatedFrame = waitForEvent(
    r1,
    'frame',
    (f) => f.rgba[(140 * 800 + 100) * 4] === 34
  );
  r1.sendPointerEvent(120, 140, 1);
  const frame2 = await r1UpdatedFrame;
  assert.equal(frame2.rgba[btnOffset], 34);
  assert.equal(mockHmi.getState().machineRunning, true);

  r1.disconnect(true);
});
