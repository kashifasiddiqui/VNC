'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createRelayServer } = require('../server');
const { MSG, REJECT_CODE } = require('../protocol');

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMsg = (data, isBinary) => {
      cleanup();
      if (isBinary) {
        resolve({ isBinary: true, data });
      } else {
        resolve({ isBinary: false, data: JSON.parse(data.toString('utf8')) });
      }
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

test('Relay Server: auth, single-controller lock, and frame/input forwarding', async (t) => {
  const server = createRelayServer({ port: 0 });
  const { port } = await server.start();
  const url = `ws://127.0.0.1:${port}`;

  t.after(async () => {
    await server.stop();
  });

  // 1. Remote fails when host is offline
  const rOffline = await connectWs(url);
  rOffline.send(
    JSON.stringify({
      type: MSG.REMOTE_CONNECT,
      deviceId: 'HMI-001',
      password: 'secret',
    })
  );
  const offlineResp = await nextMessage(rOffline);
  assert.equal(offlineResp.data.type, MSG.REMOTE_REJECTED);
  assert.equal(offlineResp.data.code, REJECT_CODE.HOST_OFFLINE);
  rOffline.close();

  // 2. Host registers
  const host = await connectWs(url);
  host.send(
    JSON.stringify({
      type: MSG.HOST_REGISTER,
      deviceId: 'hmi-001',
      password: 'secret',
      hmiInfo: { width: 800, height: 480, name: 'Press-1 HMI' },
    })
  );
  const hostReg = await nextMessage(host);
  assert.equal(hostReg.data.type, MSG.HOST_REGISTERED);
  assert.equal(hostReg.data.deviceId, 'HMI-001');

  // 3. Wrong password rejected
  const rBad = await connectWs(url);
  rBad.send(
    JSON.stringify({
      type: MSG.REMOTE_CONNECT,
      deviceId: 'HMI-001',
      password: 'wrong',
    })
  );
  const badResp = await nextMessage(rBad);
  assert.equal(badResp.data.type, MSG.REMOTE_REJECTED);
  assert.equal(badResp.data.code, REJECT_CODE.INVALID_CREDENTIALS);
  rBad.close();

  // 4. First valid remote connects and acquires exclusive lock
  const r1 = await connectWs(url);
  const hostSessionStartPromise = nextMessage(host);
  r1.send(
    JSON.stringify({
      type: MSG.REMOTE_CONNECT,
      deviceId: 'HMI-001',
      password: 'secret',
      clientId: 'Operator-A',
    })
  );
  const r1Resp = await nextMessage(r1);
  assert.equal(r1Resp.data.type, MSG.REMOTE_CONNECTED);
  assert.equal(r1Resp.data.hmiInfo.width, 800);

  const hostSessionStart = await hostSessionStartPromise;
  assert.equal(hostSessionStart.data.type, MSG.SESSION_START);
  assert.equal(hostSessionStart.data.clientId, 'Operator-A');

  // 5. Second valid remote is rejected as OCCUPIED
  const r2 = await connectWs(url);
  r2.send(
    JSON.stringify({
      type: MSG.REMOTE_CONNECT,
      deviceId: 'HMI-001',
      password: 'secret',
      clientId: 'Operator-B',
    })
  );
  const r2Resp = await nextMessage(r2);
  assert.equal(r2Resp.data.type, MSG.REMOTE_REJECTED);
  assert.equal(r2Resp.data.code, REJECT_CODE.OCCUPIED);
  r2.close();

  // 6. Binary frame Host -> Remote 1, and PointerEvent Remote 1 -> Host
  const framePromise = nextMessage(r1);
  host.send(Buffer.from([0x01, 0x00, 0x00, 0x00, 0x00]), { binary: true });
  const receivedFrame = await framePromise;
  assert.equal(receivedFrame.isBinary, true);
  assert.equal(receivedFrame.data[0], 0x01);

  const ptrPromise = nextMessage(host);
  r1.send(
    JSON.stringify({
      type: MSG.POINTER_EVENT,
      x: 120,
      y: 240,
      buttonMask: 1,
    })
  );
  const ptrMsg = await ptrPromise;
  assert.equal(ptrMsg.data.type, MSG.POINTER_EVENT);
  assert.equal(ptrMsg.data.x, 120);

  // 7. Remote 1 disconnects -> Host receives SESSION_END -> Remote 2 can now connect
  const hostEndPromise = nextMessage(host);
  r1.close();
  const hostEnd = await hostEndPromise;
  assert.equal(hostEnd.data.type, MSG.SESSION_END);

  const r3 = await connectWs(url);
  r3.send(
    JSON.stringify({
      type: MSG.REMOTE_CONNECT,
      deviceId: 'HMI-001',
      password: 'secret',
      clientId: 'Operator-B',
    })
  );
  const r3Resp = await nextMessage(r3);
  assert.equal(r3Resp.data.type, MSG.REMOTE_CONNECTED);

  r3.close();
  host.close();
});
