'use strict';

const el = (id) => document.getElementById(id);

function readForm() {
  return {
    hmiHost: el('hmiHost').value.trim(),
    hmiPort: Number(el('hmiPort').value) || 5900,
    hmiPassword: el('hmiPassword').value,
    relayUrl: el('relayUrl').value.trim(),
    deviceId: el('deviceId').value.trim().toUpperCase(),
    accessPassword: el('accessPassword').value,
    autoStart: el('autoStart').checked,
    autoConnect: el('autoConnect').checked,
  };
}

function writeForm(cfg) {
  el('hmiHost').value = cfg.hmiHost || '';
  el('hmiPort').value = cfg.hmiPort || 5900;
  el('hmiPassword').value = cfg.hmiPassword || '';
  el('relayUrl').value = cfg.relayUrl || '';
  el('deviceId').value = cfg.deviceId || '';
  el('accessPassword').value = cfg.accessPassword || '';
  el('autoStart').checked = Boolean(cfg.autoStart);
  el('autoConnect').checked = Boolean(cfg.autoConnect);
}

function renderStatus(s) {
  const badge = el('serviceBadge');
  badge.textContent = s.running ? 'Running' : 'Stopped';
  badge.style.color = s.running ? '#22c55e' : '#94a3b8';

  el('startBtn').style.display = s.running ? 'none' : 'inline-block';
  el('stopBtn').style.display = s.running ? 'inline-block' : 'none';

  // HMI
  const hmiDot = el('hmiDot');
  const hmiText = el('hmiStatusText');
  if (s.hmiConnected) {
    hmiDot.className = 'dot ok';
    const dim = s.hmiInfo ? `${s.hmiInfo.width}x${s.hmiInfo.height} (${s.hmiInfo.name})` : 'Connected';
    hmiText.textContent = dim;
  } else if (s.hmiError) {
    hmiDot.className = 'dot err';
    hmiText.textContent = s.hmiError;
  } else {
    hmiDot.className = 'dot';
    hmiText.textContent = s.running ? 'Connecting to HMI...' : 'Disconnected';
  }

  // Relay
  const relayDot = el('relayDot');
  const relayText = el('relayStatusText');
  if (s.relayConnected) {
    relayDot.className = 'dot ok';
    relayText.textContent = `Online (${s.deviceId})`;
  } else if (s.relayError) {
    relayDot.className = 'dot err';
    relayText.textContent = s.relayError;
  } else {
    relayDot.className = 'dot';
    relayText.textContent = s.running ? 'Connecting to Relay...' : 'Disconnected';
  }

  // Controller
  const ctrlDot = el('ctrlDot');
  const ctrlText = el('ctrlStatusText');
  const kickBtn = el('kickBtn');
  if (s.activeController) {
    ctrlDot.className = 'dot warn';
    ctrlText.textContent = `Occupied by ${s.activeController.clientId}`;
    kickBtn.style.display = 'inline-block';
  } else {
    ctrlDot.className = 'dot';
    ctrlText.textContent = 'Free (No controller)';
    kickBtn.style.display = 'none';
  }
}

async function init() {
  const cfg = await window.hostApi.getConfig();
  writeForm(cfg);
  const status = await window.hostApi.getStatus();
  renderStatus(status);
  window.hostApi.onStatus(renderStatus);

  el('genIdBtn').addEventListener('click', async () => {
    el('deviceId').value = await window.hostApi.generateDeviceId();
  });

  el('saveBtn').addEventListener('click', async () => {
    const saved = await window.hostApi.saveConfig(readForm());
    writeForm(saved);
  });

  el('startBtn').addEventListener('click', async () => {
    const statusNow = await window.hostApi.start(readForm());
    renderStatus(statusNow);
  });

  el('stopBtn').addEventListener('click', async () => {
    const statusNow = await window.hostApi.stop();
    renderStatus(statusNow);
  });

  el('kickBtn').addEventListener('click', async () => {
    const statusNow = await window.hostApi.disconnectRemote();
    renderStatus(statusNow);
  });

  el('copyAndroidBtn').addEventListener('click', async () => {
    const relay = el('relayUrl').value.trim().replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/+$/, '');
    const dev = el('deviceId').value.trim().toUpperCase();
    const link = `${relay}/?device=${encodeURIComponent(dev)}`;
    try {
      await navigator.clipboard.writeText(link);
      el('noteBox').textContent = `Copied Android / Web Access Link: ${link}`;
    } catch {
      el('noteBox').textContent = `Android / Web Access Link: ${link}`;
    }
  });
}

init();
