'use strict';

const net = require('net');

/**
 * Lightweight Mock HMI VNC (RFB 3.8) Server for local testing.
 * Renders an 800x480 industrial HMI screen with a clickable "START/STOP" button
 * at (50..250, 100..180) that toggles color and logs pointer/key events.
 */
function createMockHmiVncServer({ port = 5900, width = 800, height = 480, name = 'Ohmkar-Mock-HMI' } = {}) {
  let machineRunning = false;
  let lastKey = 0;
  let lastClick = { x: 0, y: 0 };

  const framebuffer = Buffer.alloc(width * height * 4);

  function fillRect(x, y, w, h, r, g, b) {
    for (let row = y; row < y + h && row < height; row++) {
      for (let col = x; col < x + w && col < width; col++) {
        const idx = (row * width + col) * 4;
        framebuffer[idx] = r;
        framebuffer[idx + 1] = g;
        framebuffer[idx + 2] = b;
        framebuffer[idx + 3] = 255;
      }
    }
  }

  function redraw() {
    // Dark industrial background
    fillRect(0, 0, width, height, 20, 30, 45);
    // Header bar
    fillRect(0, 0, width, 56, 15, 70, 120);
    // START/STOP button (green when running, amber/red when stopped)
    if (machineRunning) {
      fillRect(50, 100, 200, 80, 34, 197, 94);
    } else {
      fillRect(50, 100, 200, 80, 220, 38, 38);
    }
    // Status indicator box
    fillRect(300, 100, 450, 80, 30, 41, 59);
  }

  redraw();

  const clients = new Set();

  const server = net.createServer((socket) => {
    clients.add(socket);
    let stage = 'WAIT_VERSION';
    let buf = Buffer.alloc(0);

    socket.write('RFB 003.008\n', 'ascii');

    function sendFramebufferUpdate() {
      const header = Buffer.alloc(16);
      header.writeUInt8(0, 0); // FramebufferUpdate
      header.writeUInt16BE(1, 2); // 1 rect
      header.writeUInt16BE(0, 4); // x
      header.writeUInt16BE(0, 6); // y
      header.writeUInt16BE(width, 8);
      header.writeUInt16BE(height, 10);
      header.writeInt32BE(0, 12); // Raw encoding
      socket.write(Buffer.concat([header, framebuffer]));
    }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'WAIT_VERSION' && buf.length >= 12) {
        buf = buf.subarray(12);
        // Offer Security Type 1 (None)
        socket.write(Buffer.from([1, 1]));
        stage = 'WAIT_SEC_CHOICE';
      }

      if (stage === 'WAIT_SEC_CHOICE' && buf.length >= 1) {
        buf = buf.subarray(1);
        // SecurityResult = 0 (OK)
        socket.write(Buffer.alloc(4, 0));
        stage = 'WAIT_CLIENT_INIT';
      }

      if (stage === 'WAIT_CLIENT_INIT' && buf.length >= 1) {
        buf = buf.subarray(1);
        const nameBuf = Buffer.from(name, 'utf8');
        const init = Buffer.alloc(24 + nameBuf.length);
        init.writeUInt16BE(width, 0);
        init.writeUInt16BE(height, 2);
        init.writeUInt8(32, 4);
        init.writeUInt8(24, 5);
        init.writeUInt8(0, 6);
        init.writeUInt8(1, 7);
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        init.writeUInt8(0, 14);
        init.writeUInt8(8, 15);
        init.writeUInt8(16, 16);
        init.writeUInt32BE(nameBuf.length, 20);
        nameBuf.copy(init, 24);
        socket.write(init);
        stage = 'CONNECTED';
      }

      while (stage === 'CONNECTED' && buf.length >= 1) {
        const type = buf.readUInt8(0);
        if (type === 0) {
          // SetPixelFormat (20 bytes)
          if (buf.length < 20) break;
          buf = buf.subarray(20);
        } else if (type === 2) {
          // SetEncodings (4 + 4*N)
          if (buf.length < 4) break;
          const count = buf.readUInt16BE(2);
          if (buf.length < 4 + count * 4) break;
          buf = buf.subarray(4 + count * 4);
        } else if (type === 3) {
          // FramebufferUpdateRequest (10 bytes)
          if (buf.length < 10) break;
          const incremental = buf.readUInt8(1);
          buf = buf.subarray(10);
          if (!incremental) {
            sendFramebufferUpdate();
          }
        } else if (type === 4) {
          // KeyEvent (8 bytes)
          if (buf.length < 8) break;
          const down = buf.readUInt8(1);
          const keySym = buf.readUInt32BE(4);
          buf = buf.subarray(8);
          if (down) lastKey = keySym;
        } else if (type === 5) {
          // PointerEvent (6 bytes)
          if (buf.length < 6) break;
          const mask = buf.readUInt8(1);
          const x = buf.readUInt16BE(2);
          const y = buf.readUInt16BE(4);
          buf = buf.subarray(6);
          if ((mask & 1) && x >= 50 && x <= 250 && y >= 100 && y <= 180) {
            machineRunning = !machineRunning;
            lastClick = { x, y };
            redraw();
            sendFramebufferUpdate();
          }
        } else {
          break;
        }
      }
    });

    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });

  return {
    server,
    getState: () => ({ machineRunning, lastKey, lastClick }),
    start: () =>
      new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          resolve({ port: server.address().port });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        for (const c of clients) c.destroy();
        server.close(() => resolve());
      }),
  };
}

if (require.main === module) {
  const mock = createMockHmiVncServer();
  mock.start().then(({ port }) => {
    console.log(`[Mock HMI VNC] Listening on 127.0.0.1:${port}`);
  });
}

module.exports = { createMockHmiVncServer };
