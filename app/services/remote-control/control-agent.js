const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const localStore = require('../local-store');
const cloudSync = require('../cloud-sync');
const windowsControl = require('./windows-control');
const quickApps = require('./quick-apps');

const RELAY_FILE_CHUNK_SIZE = 128 * 1024;
const DIRECT_FILE_CHUNK_SIZE = 5 * 1024 * 1024;
const DIRECT_MAX_PAYLOAD = 8 * 1024 * 1024;
const DIRECT_ENDPOINT_CACHE_KEY = 'control_direct_endpoint_cache';
const FILE_TRANSFER_HISTORY_KEY = 'control_file_transfer_history';
const BINARY_FILE_MAGIC = Buffer.from('RPF2');
const BINARY_FILE_HEADER_SIZE = 32;
const BINARY_SPEED_TEST_SIZE = 2 * 1024 * 1024;

function uuidBytes(id) {
  const hex = String(id).replace(/-/g, '');
  return /^[0-9a-f]{32}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

function uuidFromBytes(bytes) {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createBinaryFileFrame(id, sequence, payload) {
  const idBytes = uuidBytes(id);
  if (!idBytes) throw new Error('二进制传输 ID 无效');
  const frame = Buffer.allocUnsafe(BINARY_FILE_HEADER_SIZE + payload.length);
  BINARY_FILE_MAGIC.copy(frame, 0);
  frame[4] = 2; frame[5] = 1; frame.writeUInt16BE(0, 6);
  frame.writeUInt32BE(sequence, 8); frame.writeUInt32BE(payload.length, 12);
  idBytes.copy(frame, 16); payload.copy(frame, BINARY_FILE_HEADER_SIZE);
  return frame;
}

function parseBinaryFileFrame(raw) {
  const frame = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (frame.length < BINARY_FILE_HEADER_SIZE || !frame.subarray(0, 4).equals(BINARY_FILE_MAGIC)
    || frame[4] !== 2 || frame[5] !== 1) return null;
  const payloadLength = frame.readUInt32BE(12);
  if (payloadLength < 1 || payloadLength > 1024 * 1024 || frame.length !== BINARY_FILE_HEADER_SIZE + payloadLength) return null;
  return { id: uuidFromBytes(frame.subarray(16, 32)), sequence: frame.readUInt32BE(8), payload: frame.subarray(BINARY_FILE_HEADER_SIZE) };
}

function binaryTransferProfile(bytesPerSecond) {
  const mib = bytesPerSecond / (1024 * 1024);
  if (mib < 4) return { chunkSize: 256 * 1024, windowSize: 2 * 1024 * 1024 };
  if (mib < 15) return { chunkSize: 512 * 1024, windowSize: 4 * 1024 * 1024 };
  if (mib < 40) return { chunkSize: 1024 * 1024, windowSize: 8 * 1024 * 1024 };
  return { chunkSize: 1024 * 1024, windowSize: 12 * 1024 * 1024 };
}

function uniqueFilePath(directory, originalName, reserved = new Set()) {
  const parsed = path.parse(originalName);
  let candidate = path.join(directory, originalName);
  let index = 1;
  while (fs.existsSync(candidate) || reserved.has(candidate)) {
    candidate = path.join(directory, `${parsed.name} (${index})${parsed.ext}`);
    index += 1;
  }
  return candidate;
}

function safeReceivedFileName(name) {
  return String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 240) || 'file';
}

function isPrivateIPv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
}

function localIPv4Addresses() {
  return Object.values(os.networkInterfaces()).flat().filter((entry) =>
    entry && (entry.family === 'IPv4' || entry.family === 4) && !entry.internal && isPrivateIPv4(entry.address)
  ).map((entry) => entry.address).slice(0, 8);
}

class ControlAgent extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.stopped = true;
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.stateTimer = null;
    this.retryMs = 1000;
    this.sessions = new Set();
    this.outgoingSessions = new Map();
    this.devices = new Map();
    this.connected = false;
    this.lastError = '';
    this.lastCommandResult = null;
    this.lastState = null;
    this.pendingCommands = new Map();
    this.fileTransfers = new Map();
    this.directServer = null;
    this.directPort = 0;
    this.inboundAuthorizations = new Map();
    this.inboundDirectSockets = new Map();
    this.outgoingDirectSockets = new Map();
  }

  credentials() {
    const deviceId = localStore.getMeta('device_id');
    let deviceToken = localStore.getMeta('control_device_token');
    if (!deviceToken) {
      deviceToken = crypto.randomBytes(32).toString('base64url');
      localStore.setMeta('control_device_token', deviceToken);
    }
    return { deviceId, deviceToken };
  }

  allowRemotePowerWithoutConfirmation() {
    return localStore.getMeta('allow_remote_power_without_confirmation') === 'true';
  }

  setAllowRemotePowerWithoutConfirmation(enabled) {
    localStore.setMeta('allow_remote_power_without_confirmation', Boolean(enabled));
    this.emitState();
    return this.snapshot();
  }

  directEndpointCache() {
    try {
      const parsed = JSON.parse(localStore.getMeta(DIRECT_ENDPOINT_CACHE_KEY) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }

  cachedDirectEndpoint(deviceId) {
    const endpoint = this.directEndpointCache()[deviceId];
    return typeof endpoint === 'string' && endpoint ? endpoint : '';
  }

  cacheDirectEndpoint(deviceId, endpoint) {
    const cache = this.directEndpointCache();
    cache[deviceId] = endpoint;
    localStore.setMeta(DIRECT_ENDPOINT_CACHE_KEY, JSON.stringify(cache));
  }

  clearCachedDirectEndpoint(deviceId, expectedEndpoint = '') {
    const cache = this.directEndpointCache();
    if (!(deviceId in cache) || (expectedEndpoint && cache[deviceId] !== expectedEndpoint)) return;
    delete cache[deviceId];
    localStore.setMeta(DIRECT_ENDPOINT_CACHE_KEY, JSON.stringify(cache));
  }

  transferHistory() {
    try {
      const rows = JSON.parse(localStore.getMeta(FILE_TRANSFER_HISTORY_KEY) || '[]');
      return Array.isArray(rows) ? rows.slice(0, 200) : [];
    } catch { return []; }
  }

  recordTransferHistory(transfer) {
    const row = {
      id: transfer.id, direction: transfer.direction, deviceId: transfer.deviceId,
      deviceName: this.devices.get(transfer.deviceId)?.name || transfer.deviceId,
      name: transfer.name, size: transfer.size, path: transfer.filePath || '',
      route: transfer.route, protocol: transfer.protocol || 'json-v1', completedAt: Date.now(),
    };
    const history = [row, ...this.transferHistory().filter((item) => item.id !== row.id)].slice(0, 200);
    localStore.setMeta(FILE_TRANSFER_HISTORY_KEY, JSON.stringify(history));
  }

  async deleteTransferHistory(id) {
    const transferId = String(id || '').trim();
    const history = this.transferHistory();
    const item = history.find((row) => row.id === transferId);
    if (!item) throw new Error('传输记录不存在');
    if (item.direction === 'receive' && item.path) {
      try {
        const stat = await fs.promises.stat(item.path);
        if (!stat.isFile()) throw new Error('接收文件路径不是普通文件');
        await fs.promises.unlink(item.path);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    localStore.setMeta(FILE_TRANSFER_HISTORY_KEY, JSON.stringify(history.filter((row) => row.id !== transferId)));
    if (this.fileTransfers.get(transferId)?.status === 'completed') this.fileTransfers.delete(transferId);
    this.emitState();
    return this.snapshot();
  }

  downloadsDirectory() {
    try { return require('electron').app.getPath('downloads'); }
    catch { return path.join(os.homedir(), 'Downloads'); }
  }

  async request(path, body, method = 'POST') {
    let cfg = cloudSync.loadCloudConfig();
    if (!cfg.url || !cfg.token) throw new Error('未登录云端账号');
    const { deviceId, deviceToken } = this.credentials();
    const run = async () => fetch(`${cfg.url.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}`,
        'X-RanPak-Device-ID': deviceId, 'X-RanPak-Device-Token': deviceToken,
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body || {}) }),
    });
    let response = await run();
    let data = await response.json();
    if (data.code === 401 && cfg.refreshToken) {
      await cloudSync.refreshAccessToken();
      cfg = cloudSync.loadCloudConfig();
      response = await run();
      data = await response.json();
    }
    if (data.code !== 200) throw new Error(data.message || '远程控制服务请求失败');
    return data.data;
  }

  async connect() {
    if (this.stopped || this.socket || !cloudSync.isLoggedIn()) return;
    try {
      const { deviceId, deviceToken } = this.credentials();
      let directConnection = false;
      try { await this.ensureDirectServer(); directConnection = this.directPort > 0; }
      catch (error) { this.emit('agentError', error); }
      await this.request('/api/control/devices/register', {
        deviceId, deviceToken, name: os.hostname(), platform: 'windows', appVersion: '1.0.3',
        capabilities: {
          codex: this.codexCapabilities?.() || { enabled: false, protocolVersion: 1 },
          media: true, volume: true, exactVolume: true, keyboard: true, screenCapture: true, quickApps: true,
          power: ['lock', 'sleep', 'shutdown', 'restart'], directConnection,
          directPort: directConnection ? this.directPort : 0,
          lanAddresses: directConnection ? localIPv4Addresses() : [],
        },
      });
      const { ticket } = await this.request('/api/control/ticket');
      const cfg = cloudSync.loadCloudConfig();
      const wsBase = cfg.url.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:').replace(/\/+$/, '');
      const socket = new WebSocket(`${wsBase}/api/control/ws?ticket=${encodeURIComponent(ticket)}`);
      this.socket = socket;
      socket.on('open', () => this.onOpen());
      socket.on('message', (data) => this.onMessage(String(data)));
      socket.on('close', (code, reason) => this.onClose(code, String(reason || '')));
      socket.on('error', (error) => this.recordError(error));
    } catch (error) {
      this.recordError(error);
      this.scheduleReconnect();
    }
  }

  onOpen() {
    this.retryMs = 1000;
    this.connected = true;
    this.lastError = '';
    this.emit('status', { connected: true });
    this.emitState();
    this.refreshDevices().catch((error) => this.recordError(error));
    this.heartbeatTimer = setInterval(() => this.send({ version: 1, type: 'presence.heartbeat' }), 15000);
    this.stateTimer = setInterval(() => {
      if (this.sessions.size) this.refreshState().catch((error) => this.recordError(error));
      for (const [deviceId, session] of this.outgoingSessions) {
        if (session.status === 'connected') {
          try { this.command(deviceId, 'state.get'); }
          catch (error) { this.recordError(error); }
        }
      }
    }, 5000);
  }

  async refreshState(targetDeviceId = null, force = false) {
    const [media, system] = await Promise.all([
      windowsControl.getMediaState(), windowsControl.getSystemState(),
    ]);
    const state = { media, system, updatedAt: Date.now() };
    const currentStatus = { media, system: { ...system, updatedAt: undefined } };
    const previousStatus = this.lastState && {
      media: this.lastState.media,
      system: { ...this.lastState.system, updatedAt: undefined },
    };
    const changed = force || JSON.stringify(currentStatus) !== JSON.stringify(previousStatus);
    this.lastState = state;
    if (!changed) return;
    const targets = targetDeviceId ? [targetDeviceId] : [...this.sessions];
    targets.forEach((target) => this.sendToDevice(target, {
      version: 1, id: crypto.randomUUID(), type: 'state.update', targetDeviceId: target,
      payload: state,
    }));
  }

  async ensureDirectServer() {
    if (this.directServer) return;
    await new Promise((resolve, reject) => {
      // A 5 MiB file block is about 6.67 MiB after Base64 encoding and JSON framing.
      const server = new WebSocket.WebSocketServer({ host: '0.0.0.0', port: 0, maxPayload: DIRECT_MAX_PAYLOAD });
      const fail = (error) => { server.close(); reject(error); };
      server.once('error', fail);
      server.once('listening', () => {
        server.removeListener('error', fail);
        server.on('error', (error) => this.emit('agentError', error));
        this.directServer = server;
        this.directPort = server.address().port;
        server.on('connection', (socket) => this.authenticateDirectSocket(socket));
        resolve();
      });
    });
  }

  authenticateDirectSocket(socket) {
    const timeout = setTimeout(() => socket.close(4001, 'authentication timeout'), 3000);
    socket.once('message', (raw) => {
      let auth;
      try { auth = JSON.parse(String(raw)); } catch { socket.close(4002, 'invalid authentication'); return; }
      const sourceDeviceId = String(auth.sourceDeviceId || '');
      const expected = this.inboundAuthorizations.get(sourceDeviceId);
      const suppliedToken = Buffer.from(String(auth.token || ''));
      const expectedToken = Buffer.from(String(expected?.token || ''));
      const valid = auth.type === 'direct.auth' && expected && expected.expiresAt > Date.now()
        && expected.sessionId === auth.sessionId && suppliedToken.length === expectedToken.length
        && suppliedToken.length >= 32 && crypto.timingSafeEqual(suppliedToken, expectedToken);
      if (!valid) { socket.close(4003, 'authentication rejected'); return; }
      clearTimeout(timeout);
      this.inboundAuthorizations.delete(sourceDeviceId);
      this.inboundDirectSockets.get(sourceDeviceId)?.close(4000, 'replaced');
      this.inboundDirectSockets.set(sourceDeviceId, socket);
      socket.send(JSON.stringify({ version: 1, type: 'direct.authResult', accepted: true, sessionId: expected.sessionId }));
      socket.on('message', (message, isBinary) => {
        if (isBinary) this.onDirectBinary(sourceDeviceId, message);
        else this.onDirectMessage(sourceDeviceId, String(message));
      });
      socket.on('close', () => {
        if (this.inboundDirectSockets.get(sourceDeviceId) === socket) {
          this.inboundDirectSockets.delete(sourceDeviceId);
          this.wakeBinaryTransfers(sourceDeviceId);
        }
      });
    });
    socket.on('close', () => clearTimeout(timeout));
  }

  onDirectMessage(sourceDeviceId, raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === 'direct.authResult') return;
    message.sourceDeviceId = sourceDeviceId;
    this.onMessage(JSON.stringify(message), 'legacyDirect');
  }

  onDirectBinary(sourceDeviceId, raw) {
    const frame = parseBinaryFileFrame(raw);
    if (!frame) return;
    const transfer = this.fileTransfers.get(frame.id);
    if (!transfer || transfer.deviceId !== sourceDeviceId || transfer.direction !== 'receive'
      || transfer.status !== 'receiving' || transfer.protocol !== 'binary-v2') return;
    transfer.binaryReceiveQueue = (transfer.binaryReceiveQueue || Promise.resolve()).then(async () => {
      if (transfer.status !== 'receiving') return;
      if (frame.sequence !== (transfer.nextSequence || 0)) throw new Error('文件分块序号不连续');
      if (transfer.transferred + frame.payload.length > transfer.size) throw new Error('文件分块无效');
      if (!transfer.writeStream.write(frame.payload)) await new Promise((resolve) => transfer.writeStream.once('drain', resolve));
      transfer.nextSequence = frame.sequence + 1;
      transfer.transferred += frame.payload.length;
      this.emitState();
      this.sendToDevice(sourceDeviceId, {
        version: 1, id: transfer.id, type: 'file.ack', targetDeviceId: sourceDeviceId,
        payload: { protocol: 'binary-v2', sequence: frame.sequence, transferred: transfer.transferred },
      });
    }).catch((error) => this.failTransfer(transfer.id, error.message));
  }

  async onMessage(raw, transport = 'relay') {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type?.startsWith('codex.')) {
      if (transport === 'relay' && this.connected && message.sourceDeviceId) this.emit('codexMessage', message);
      return;
    }
    if (message.type?.startsWith('file.')) {
      await this.handleFileMessage(message);
      return;
    }
    if (message.type === 'presence.snapshot') {
      const onlineIds = new Set(message.onlineDeviceIds || []);
      this.devices.forEach((device, id) => {
        const direct = this.outgoingDirectSockets.get(id) || this.inboundDirectSockets.get(id);
        device.online = onlineIds.has(id) || direct?.readyState === WebSocket.OPEN;
      });
      this.emitState();
      await this.refreshDevices().catch((error) => this.recordError(error));
      return;
    }
    if (message.type === 'presence.changed' && message.deviceId) {
      if (!message.online) this.emit('codexPeerOffline', message.deviceId);
      const device = this.devices.get(message.deviceId);
      if (device) {
        const direct = this.outgoingDirectSockets.get(message.deviceId) || this.inboundDirectSockets.get(message.deviceId);
        const directOnline = direct?.readyState === WebSocket.OPEN;
        device.online = Boolean(message.online) || directOnline;
        if (!message.online && !directOnline) {
          this.outgoingSessions.delete(message.deviceId);
          this.closeDirectSocket(this.outgoingDirectSockets, message.deviceId);
        }
        this.emitState();
      } else {
        await this.refreshDevices().catch((error) => this.recordError(error));
      }
      return;
    }
    if (message.type === 'device.changed' && message.deviceId) {
      const device = this.devices.get(message.deviceId);
      if (device) {
        device.name = String(message.name || device.name);
        this.emitState();
      } else {
        await this.refreshDevices().catch((error) => this.recordError(error));
      }
      return;
    }
    if (message.type === 'session.offer' && message.sourceDeviceId) {
      this.sessions.add(message.sourceDeviceId);
      const requestedRoutes = message.payload?.routes || [];
      const directToken = String(message.payload?.directToken || '');
      const endpoints = this.directPort > 0
        ? localIPv4Addresses().map((address) => `ws://${address}:${this.directPort}`) : [];
      if (requestedRoutes.includes('direct') && directToken.length >= 32 && endpoints.length) {
        const authorization = {
          sessionId: message.sessionId, token: directToken, expiresAt: Date.now() + 30000,
        };
        this.inboundAuthorizations.set(message.sourceDeviceId, authorization);
        setTimeout(() => {
          if (this.inboundAuthorizations.get(message.sourceDeviceId) === authorization) {
            this.inboundAuthorizations.delete(message.sourceDeviceId);
          }
        }, 31000);
      }
      this.send({
        version: 1, id: message.id, type: 'session.answer', targetDeviceId: message.sourceDeviceId,
        sessionId: message.sessionId,
        payload: { accepted: true, route: endpoints.length && directToken ? 'direct-preferred' : 'relay', endpoints },
      });
      await this.refreshState(message.sourceDeviceId, true);
      return;
    }
    if (message.type === 'session.close') {
      this.sessions.delete(message.sourceDeviceId);
      this.outgoingSessions.delete(message.sourceDeviceId);
      this.inboundAuthorizations.delete(message.sourceDeviceId);
      this.closeDirectSocket(this.inboundDirectSockets, message.sourceDeviceId);
      this.closeDirectSocket(this.outgoingDirectSockets, message.sourceDeviceId);
      this.emitState();
      return;
    }
    if (message.type === 'session.answer' && message.sourceDeviceId) {
      const session = this.outgoingSessions.get(message.sourceDeviceId);
      if (session && (!message.sessionId || session.sessionId === message.sessionId)) {
        if (!message.payload?.accepted) {
          session.status = 'rejected'; this.emitState();
        } else {
          const endpoints = Array.isArray(message.payload?.endpoints) ? message.payload.endpoints : [];
          this.finishSessionConnection(message.sourceDeviceId, endpoints).catch((error) => this.recordError(error));
        }
      }
      return;
    }
    if (message.type === 'state.update' && message.sourceDeviceId) {
      const device = this.devices.get(message.sourceDeviceId);
      if (device) device.state = message.payload || null;
      this.emitState();
      return;
    }
    if (message.type === 'command.result' && message.sourceDeviceId) {
      this.pendingCommands.delete(message.id);
      const result = message.payload?.result;
      const state = result?.state;
      const device = this.devices.get(message.sourceDeviceId);
      if (state && device) device.state = state;
      if (result?.system && device) {
        device.state = { ...(device.state || {}), system: result.system, updatedAt: Date.now() };
      }
      if (result?.screenshot && device) device.screenshot = result.screenshot;
      if (Array.isArray(result?.apps) && device) {
        const apps = result.offset === 0 ? result.apps : [...(device.quickApps || []).slice(0, result.offset), ...result.apps];
        device.quickApps = apps;
        device.quickAppsLoaded = apps.length >= result.total;
        if (!device.quickAppsLoaded) this.command(message.sourceDeviceId, 'apps.list', { offset: apps.length });
      }
      this.lastCommandResult = {
        id: message.id, deviceId: message.sourceDeviceId,
        launchedApp: result?.accepted && result?.appId ? result.name : '',
        ok: Boolean(message.payload?.ok), error: message.payload?.error || '', timestamp: Date.now(),
      };
      this.emitState();
      return;
    }
    if (message.type === 'delivery.failed') {
      const pendingCommand = this.pendingCommands.get(message.id);
      this.pendingCommands.delete(message.id);
      const direct = this.outgoingDirectSockets.get(message.targetDeviceId) || this.inboundDirectSockets.get(message.targetDeviceId);
      if (!pendingCommand || pendingCommand === 'state.get' || direct?.readyState === WebSocket.OPEN) return;
      this.lastCommandResult = {
        id: message.id, deviceId: message.targetDeviceId,
        ok: false, error: message.message || '目标设备不可达', timestamp: Date.now(),
      };
      this.emitState();
      return;
    }
    if (message.type !== 'command.request' || !message.sourceDeviceId) return;
    const command = message.payload?.command;
    try {
      let result;
      if (command === 'state.get') {
        const [media, system] = await Promise.all([
          windowsControl.getMediaState(), windowsControl.getSystemState(),
        ]);
        const state = { media, system, updatedAt: Date.now() };
        this.lastState = state;
        result = { state };
      }
      else if (command === 'apps.list') result = quickApps.page(message.payload?.args?.offset ?? 0);
      else if (command === 'apps.launch') result = await quickApps.launch(message.payload?.args?.id);
      else {
        if (['power.shutdown', 'power.restart'].includes(command) && !this.allowRemotePowerWithoutConfirmation()) {
          const { dialog } = require('electron');
          const confirmation = await dialog.showMessageBox({
            type: 'warning', buttons: ['取消', command === 'power.shutdown' ? '关机' : '重启'], defaultId: 0, cancelId: 0,
            title: '远程电源控制', message: `设备 ${message.sourceDeviceId} 请求${command === 'power.shutdown' ? '关闭' : '重启'}此电脑`,
            detail: '系统将强制关闭正在运行的应用，未保存的内容可能丢失。',
          });
          if (confirmation.response !== 1) throw new Error('PC 端已拒绝电源操作');
        }
        result = await windowsControl.execute(command, message.payload?.args || {});
      }
      this.sendToDevice(message.sourceDeviceId, { version: 1, id: message.id, type: 'command.result', targetDeviceId: message.sourceDeviceId, payload: { ok: true, result } });
      if (command !== 'state.get' && command !== 'apps.list') setTimeout(() => this.refreshState(message.sourceDeviceId, true), 300);
    } catch (error) {
      this.sendToDevice(message.sourceDeviceId, { version: 1, id: message.id, type: 'command.result', targetDeviceId: message.sourceDeviceId, payload: { ok: false, error: error.message } });
    }
  }

  send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    if (message.type?.startsWith('codex.') && this.socket.bufferedAmount > 2 * 1024 * 1024) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  sendToDevice(targetDeviceId, message) {
    const direct = this.directSocketForDevice(targetDeviceId);
    if (direct) {
      direct.send(JSON.stringify(message));
      return true;
    }
    return this.send(message);
  }

  directSocketForDevice(deviceId) {
    const outgoing = this.outgoingDirectSockets.get(deviceId);
    if (outgoing?.readyState === WebSocket.OPEN) return outgoing;
    const inbound = this.inboundDirectSockets.get(deviceId);
    return inbound?.readyState === WebSocket.OPEN ? inbound : null;
  }

  closeDirectSocket(store, deviceId) {
    const direct = store.get(deviceId);
    store.delete(deviceId);
    if (direct && direct.readyState < WebSocket.CLOSING) direct.close(1000, 'session closed');
  }

  async finishSessionConnection(deviceId, endpoints) {
    const session = this.outgoingSessions.get(deviceId);
    if (!session) return;
    if (String(this.devices.get(deviceId)?.platform).toLowerCase() === 'android') {
      session.status = 'connected';
      session.route = this.routeForDevice(deviceId);
      this.emitState();
      return;
    }
    session.status = 'connecting';
    session.route = 'direct';
    this.emitState();
    let direct = null;
    let connectedEndpoint = '';
    const cachedEndpoint = this.cachedDirectEndpoint(deviceId);
    if (cachedEndpoint) {
      try {
        direct = await this.connectDirectEndpoint(deviceId, cachedEndpoint, session);
        connectedEndpoint = cachedEndpoint;
      } catch {
        this.clearCachedDirectEndpoint(deviceId, cachedEndpoint);
      }
    }
    if (!direct) {
      for (const endpoint of endpoints.filter((item) => item !== cachedEndpoint).slice(0, 8)) {
        try {
          direct = await this.connectDirectEndpoint(deviceId, endpoint, session);
          connectedEndpoint = endpoint;
          break;
        } catch {}
      }
    }
    if (!this.outgoingSessions.has(deviceId)) { direct?.close(); return; }
    if (direct) {
      this.outgoingDirectSockets.set(deviceId, direct);
      this.cacheDirectEndpoint(deviceId, connectedEndpoint);
      session.route = 'direct';
      direct.on('close', () => {
        if (this.outgoingDirectSockets.get(deviceId) !== direct) return;
        this.outgoingDirectSockets.delete(deviceId);
        this.wakeBinaryTransfers(deviceId);
        const current = this.outgoingSessions.get(deviceId);
        if (current) { current.route = 'relay'; current.status = 'connected'; this.emitState(); }
      });
    } else {
      session.route = 'relay';
    }
    session.status = 'connected';
    this.emitState();
    this.command(deviceId, 'state.get');
  }

  connectDirectEndpoint(deviceId, endpoint, session) {
    return new Promise((resolve, reject) => {
      let parsed;
      try { parsed = new URL(endpoint); } catch { reject(new Error('无效的局域网地址')); return; }
      if (parsed.protocol !== 'ws:' || !isPrivateIPv4(parsed.hostname)) { reject(new Error('非局域网地址')); return; }
      const socket = new WebSocket(endpoint, { handshakeTimeout: 1200 });
      let settled = false;
      const timer = setTimeout(() => fail(new Error('局域网连接超时')), 1800);
      const fail = (error) => {
        if (settled) return;
        settled = true; clearTimeout(timer); socket.close(); reject(error);
      };
      socket.on('open', () => socket.send(JSON.stringify({
        version: 1, type: 'direct.auth', sourceDeviceId: this.credentials().deviceId,
        sessionId: session.sessionId, token: session.directToken,
      })));
      socket.on('message', (raw, isBinary) => {
        if (isBinary) { this.onDirectBinary(deviceId, raw); return; }
        let message;
        try { message = JSON.parse(String(raw)); } catch { return; }
        if (!settled && message.type === 'direct.authResult' && message.accepted) {
          settled = true; clearTimeout(timer); resolve(socket); return;
        }
        if (settled) { message.sourceDeviceId = deviceId; this.onMessage(JSON.stringify(message), 'legacyDirect'); }
      });
      socket.once('error', fail);
      socket.once('close', () => { if (!settled) fail(new Error('局域网连接已关闭')); });
    });
  }

  async refreshDevices() {
    const rows = await this.request('/api/control/devices', null, 'GET');
    const selfDeviceId = this.credentials().deviceId;
    const next = new Map();
    for (const row of rows || []) {
      const previous = this.devices.get(row.deviceId);
      const direct = this.outgoingDirectSockets.get(row.deviceId) || this.inboundDirectSockets.get(row.deviceId);
      next.set(row.deviceId, {
        ...row, isSelf: row.deviceId === selfDeviceId,
        online: Boolean(row.online) || direct?.readyState === WebSocket.OPEN,
        state: previous?.state || null, screenshot: previous?.screenshot || null,
        quickApps: previous?.quickApps || [], quickAppsLoaded: previous?.quickAppsLoaded || false,
      });
    }
    this.devices = next;
    this.emitState();
    return this.snapshot();
  }

  snapshot() {
    const { deviceId } = this.credentials();
    return {
      connected: this.connected,
      selfDeviceId: deviceId,
      lastError: this.lastError,
      lastCommandResult: this.lastCommandResult,
      allowRemotePowerWithoutConfirmation: this.allowRemotePowerWithoutConfirmation(),
      quickApps: quickApps.publicApps(),
      transferHistory: this.transferHistory(),
      fileTransfers: [...this.fileTransfers.values()].map(({
        filePath, writeStream, binaryReceiveQueue, binaryInFlight, binaryAckResolve, ackResolve, nextSequence, ...transfer
      }) => transfer),
      devices: [...this.devices.values()].map((device) => ({
        ...device,
        session: this.outgoingSessions.has(device.deviceId) ? {
          sessionId: this.outgoingSessions.get(device.deviceId).sessionId,
          status: this.outgoingSessions.get(device.deviceId).status,
          route: this.outgoingSessions.get(device.deviceId).route,
        } : null,
      })),
    };
  }

  emitState() { this.emit('state', this.snapshot()); }

  recordError(error) {
    this.lastError = error?.message || String(error);
    this.emit('agentError', error);
    this.emitState();
  }

  openSession(targetDeviceId) {
    const device = this.devices.get(targetDeviceId);
    if (!device || device.isSelf) throw new Error('无法连接该设备');
    if (!device.online) throw new Error('目标设备当前离线');
    const sessionId = crypto.randomUUID();
    const directToken = crypto.randomBytes(32).toString('base64url');
    this.outgoingSessions.set(targetDeviceId, { sessionId, directToken, status: 'connecting', route: 'direct' });
    const endpoints = localIPv4Addresses().map((address) => `ws://${address}:${this.directPort}`);
    if (String(device.platform).toLowerCase() === 'android' && endpoints.length) {
      const authorization = { sessionId, token: directToken, expiresAt: Date.now() + 30000 };
      this.inboundAuthorizations.set(targetDeviceId, authorization);
      setTimeout(() => {
        if (this.inboundAuthorizations.get(targetDeviceId) === authorization) this.inboundAuthorizations.delete(targetDeviceId);
      }, 31000);
    }
    const sent = this.send({
      version: 1, id: crypto.randomUUID(), type: 'session.offer', targetDeviceId,
      sessionId, payload: { routes: ['direct', 'relay'], directToken, endpoints },
    });
    if (!sent) {
      this.outgoingSessions.delete(targetDeviceId);
      throw new Error('远程控制服务尚未连接');
    }
    this.emitState();
    return this.snapshot();
  }

  closeSession(targetDeviceId) {
    const session = this.outgoingSessions.get(targetDeviceId);
    if (session) {
      this.sendToDevice(targetDeviceId, {
        version: 1, id: crypto.randomUUID(), type: 'session.close', targetDeviceId,
        sessionId: session.sessionId, payload: {},
      });
      this.closeDirectSocket(this.outgoingDirectSockets, targetDeviceId);
      this.outgoingSessions.delete(targetDeviceId);
      this.emitState();
    }
    return this.snapshot();
  }

  command(targetDeviceId, command, args = {}) {
    if (!this.outgoingSessions.has(targetDeviceId)) throw new Error('请先连接目标电脑');
    const id = crypto.randomUUID();
    this.pendingCommands.set(id, command);
    const sent = this.sendToDevice(targetDeviceId, {
      version: 1, id, type: 'command.request', targetDeviceId,
      sessionId: this.outgoingSessions.get(targetDeviceId).sessionId,
      payload: { command, args },
    });
    if (!sent) {
      this.pendingCommands.delete(id);
      throw new Error('远程控制服务尚未连接');
    }
    setTimeout(() => this.pendingCommands.delete(id), 60000);
    return { id };
  }

  async renameDevice(targetDeviceId, name) {
    const normalized = String(name || '').trim();
    if (!normalized || normalized.length > 128) throw new Error('设备名称不能为空且不能超过 128 个字符');
    const updated = await this.request(`/api/control/devices/${encodeURIComponent(targetDeviceId)}/name`, { name: normalized }, 'PATCH');
    const device = this.devices.get(targetDeviceId);
    if (device) device.name = updated?.name || normalized;
    this.emitState();
    return this.snapshot();
  }

  async ensureSession(targetDeviceId) {
    if (!this.outgoingSessions.has(targetDeviceId)) this.openSession(targetDeviceId);
    const startedAt = Date.now();
    while (this.outgoingSessions.get(targetDeviceId)?.status !== 'connected') {
      if (Date.now() - startedAt > 8000) throw new Error('设备连接超时');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async sendFile(targetDeviceId, filePath) {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error('请选择普通文件');
    if (stat.size > 512 * 1024 * 1024) throw new Error('单个文件不能超过 512 MiB');
    await this.ensureSession(targetDeviceId);
    const id = crypto.randomUUID();
    this.fileTransfers.set(id, {
      id, deviceId: targetDeviceId, direction: 'send', name: path.basename(filePath),
      size: stat.size, transferred: 0, status: 'waiting', route: this.outgoingSessions.get(targetDeviceId)?.route || 'relay', filePath,
      protocol: 'json-v1', speedBytesPerSecond: 0, chunkSize: 0, windowSize: 0,
    });
    this.sendToDevice(targetDeviceId, {
      version: 1, id, type: 'file.offer', targetDeviceId,
      payload: { name: path.basename(filePath), size: stat.size, mimeType: 'application/octet-stream', protocols: ['binary-v2', 'json-v1'] },
    });
    const offerTimeout = setTimeout(() => {
      const transfer = this.fileTransfers.get(id);
      if (transfer?.status !== 'waiting') return;
      this.failTransfer(id, '接收端未在 5 分钟内确认');
      this.sendToDevice(targetDeviceId, { version: 1, id, type: 'file.cancel', targetDeviceId, payload: { error: '文件请求已过期' } });
    }, 5 * 60 * 1000);
    offerTimeout.unref?.();
    this.emitState();
    return this.snapshot();
  }

  async handleFileMessage(message) {
    const sourceDeviceId = String(message.sourceDeviceId || '');
    const payload = message.payload || {};
    if (message.type === 'file.offer') {
      const size = Number(payload.size);
      if (!sourceDeviceId || !Number.isSafeInteger(size) || size < 0 || size > 512 * 1024 * 1024) return;
      const name = safeReceivedFileName(path.basename(String(payload.name || 'file')).slice(0, 255));
      const binarySupported = this.routeForDevice(sourceDeviceId) === 'direct'
        && Array.isArray(payload.protocols) && payload.protocols.includes('binary-v2') && Boolean(uuidBytes(message.id));
      const downloadDirectory = this.downloadsDirectory();
      await fs.promises.mkdir(downloadDirectory, { recursive: true });
      const reserved = new Set([...this.fileTransfers.values()].map((item) => item.targetPath).filter(Boolean));
      const targetPath = uniqueFilePath(downloadDirectory, name, reserved);
      const filePath = path.join(downloadDirectory, `.${name}.${message.id}.part`);
      const writeStream = fs.createWriteStream(filePath, { flags: 'wx' });
      writeStream.on('error', (error) => this.failTransfer(message.id, error.message));
      this.fileTransfers.set(message.id, {
        id: message.id, deviceId: sourceDeviceId, direction: 'receive', name, size,
        transferred: 0, status: 'receiving', route: this.routeForDevice(sourceDeviceId), filePath, writeStream,
        protocol: binarySupported ? 'binary-v2' : 'json-v1', nextSequence: 0, targetPath,
      });
      this.sendToDevice(sourceDeviceId, {
        version: 1, id: message.id, type: 'file.accept', targetDeviceId: sourceDeviceId,
        payload: { protocol: binarySupported ? 'binary-v2' : 'json-v1' },
      });
      this.emitState();
      return;
    }
    const transfer = this.fileTransfers.get(message.id);
    if (!transfer) return;
    if (message.type === 'file.accept' && transfer.direction === 'send' && transfer.status === 'waiting') {
      transfer.protocol = payload.protocol === 'binary-v2' && this.routeForDevice(sourceDeviceId) === 'direct' ? 'binary-v2' : 'json-v1';
      transfer.status = 'sending'; this.emitState();
      const stream = transfer.protocol === 'binary-v2' ? this.streamBinaryFile(transfer) : this.streamFile(transfer);
      stream.catch((error) => this.failTransfer(transfer.id, error.message));
      return;
    }
    if (message.type === 'file.ack' && transfer.direction === 'send') {
      if (transfer.protocol === 'binary-v2' && payload.protocol === 'binary-v2') {
        const acknowledgedSequence = Number(payload.sequence);
        if (Number.isSafeInteger(acknowledgedSequence)) {
          for (const sequence of transfer.binaryInFlight?.keys() || []) {
            if (sequence <= acknowledgedSequence) transfer.binaryInFlight.delete(sequence);
          }
          transfer.transferred = Math.max(transfer.transferred, Math.min(transfer.size, Number(payload.transferred) || 0));
          transfer.binaryAckResolve?.(); delete transfer.binaryAckResolve;
          this.emitState();
        }
        return;
      }
      transfer.ackResolve?.(Number(payload.transferred) || 0);
      delete transfer.ackResolve;
      return;
    }
    if (message.type === 'file.chunk' && transfer.direction === 'receive' && transfer.status === 'receiving') {
      const chunk = Buffer.from(String(payload.data || ''), 'base64');
      if (!chunk.length || transfer.transferred + chunk.length > transfer.size) return this.failTransfer(transfer.id, '文件分块无效');
      if (!transfer.writeStream.write(chunk)) await new Promise((resolve) => transfer.writeStream.once('drain', resolve));
      transfer.transferred += chunk.length; this.emitState();
      this.sendToDevice(sourceDeviceId, { version: 1, id: transfer.id, type: 'file.ack', targetDeviceId: sourceDeviceId, payload: { transferred: transfer.transferred } });
      return;
    }
    if (message.type === 'file.complete' && transfer.direction === 'receive') {
      if (transfer.binaryReceiveQueue) await transfer.binaryReceiveQueue;
      await new Promise((resolve, reject) => transfer.writeStream.end((error) => error ? reject(error) : resolve()));
      delete transfer.writeStream;
      transfer.status = transfer.transferred === transfer.size ? 'completed' : 'failed';
      if (transfer.status === 'failed') transfer.error = '接收的文件大小不完整';
      else {
        const reserved = new Set([...this.fileTransfers.values()].filter((item) => item.id !== transfer.id).map((item) => item.targetPath).filter(Boolean));
        transfer.targetPath = uniqueFilePath(path.dirname(transfer.targetPath), path.basename(transfer.targetPath), reserved);
        await fs.promises.rename(transfer.filePath, transfer.targetPath);
        transfer.filePath = transfer.targetPath;
        this.recordTransferHistory(transfer);
      }
      this.emitState();
      return;
    }
    if (message.type === 'file.cancel') this.failTransfer(message.id, payload.error || '传输已取消');
  }

  async streamFile(transfer) {
    const file = await fs.promises.open(transfer.filePath, 'r');
    let position = 0;
    try {
      while (position < transfer.size) {
        if (transfer.status !== 'sending') return;
        const directAtRead = this.routeForDevice(transfer.deviceId) === 'direct';
        const readSize = Math.min(directAtRead ? DIRECT_FILE_CHUNK_SIZE : RELAY_FILE_CHUNK_SIZE, transfer.size - position);
        const buffer = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await file.read(buffer, 0, readSize, position);
        if (!bytesRead) break;
        let offset = 0;
        while (offset < bytesRead) {
          if (transfer.status !== 'sending') return;
          // If LAN direct disconnects after a large read, split the remaining data
          // back into relay-safe blocks instead of forwarding a 5 MiB block via cloud.
          const directSocket = this.directSocketForDevice(transfer.deviceId);
          const direct = Boolean(directSocket);
          const sendSize = Math.min(direct ? DIRECT_FILE_CHUNK_SIZE : RELAY_FILE_CHUNK_SIZE, bytesRead - offset);
          const chunk = buffer.subarray(offset, offset + sendSize);
          const sent = await this.sendFileChunk(transfer, chunk, direct ? directSocket : null);
          if (!sent) {
            if (this.outgoingDirectSockets.get(transfer.deviceId) === directSocket) this.outgoingDirectSockets.delete(transfer.deviceId);
            if (this.inboundDirectSockets.get(transfer.deviceId) === directSocket) this.inboundDirectSockets.delete(transfer.deviceId);
            transfer.route = 'relay'; this.emitState();
            continue;
          }
          offset += sendSize;
          position += sendSize;
        }
      }
    } finally {
      await file.close();
    }
    this.sendToDevice(transfer.deviceId, { version: 1, id: transfer.id, type: 'file.complete', targetDeviceId: transfer.deviceId, payload: {} });
    transfer.status = 'completed'; this.recordTransferHistory(transfer); this.emitState();
  }

  async streamBinaryFile(transfer) {
    const directSocket = this.directSocketForDevice(transfer.deviceId);
    if (!directSocket) throw new Error('二进制传输需要局域网直连');
    const file = await fs.promises.open(transfer.filePath, 'r');
    transfer.binaryInFlight = new Map();
    let position = 0;
    let sequence = 0;
    let profile = { chunkSize: 512 * 1024, windowSize: BINARY_SPEED_TEST_SIZE };
    const speedTestBytes = Math.min(transfer.size, BINARY_SPEED_TEST_SIZE);
    const speedTestStartedAt = Date.now();
    let speedMeasured = speedTestBytes === 0;
    try {
      while (position < transfer.size) {
        if (transfer.status !== 'sending') return;
        if (this.directSocketForDevice(transfer.deviceId) !== directSocket) throw new Error('局域网直连已断开，请重新传输');
        while (this.binaryInFlightBytes(transfer) >= profile.windowSize
          || (directSocket.bufferedAmount >= profile.windowSize && transfer.binaryInFlight.size > 0)) {
          await this.waitForBinaryAck(transfer, directSocket);
        }
        const availableWindow = Math.max(1, profile.windowSize - this.binaryInFlightBytes(transfer));
        const readSize = Math.min(profile.chunkSize, availableWindow, transfer.size - position);
        const chunk = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await file.read(chunk, 0, readSize, position);
        if (!bytesRead) throw new Error('读取的文件大小发生变化');
        const payload = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
        transfer.binaryInFlight.set(sequence, bytesRead);
        try { directSocket.send(createBinaryFileFrame(transfer.id, sequence, payload), { binary: true, compress: false }); }
        catch (error) { transfer.binaryInFlight.delete(sequence); throw error; }
        position += bytesRead;
        sequence += 1;
        if (!speedMeasured && position >= speedTestBytes) {
          while (transfer.binaryInFlight.size) await this.waitForBinaryAck(transfer, directSocket);
          const elapsedMs = Math.max(1, Date.now() - speedTestStartedAt);
          transfer.speedBytesPerSecond = Math.round(speedTestBytes * 1000 / elapsedMs);
          profile = binaryTransferProfile(transfer.speedBytesPerSecond);
          transfer.chunkSize = profile.chunkSize; transfer.windowSize = profile.windowSize;
          speedMeasured = true; this.emitState();
        }
      }
      while (transfer.binaryInFlight.size) await this.waitForBinaryAck(transfer, directSocket);
    } finally {
      await file.close();
      transfer.binaryInFlight?.clear(); delete transfer.binaryAckResolve;
    }
    if (!this.sendToDevice(transfer.deviceId, { version: 1, id: transfer.id, type: 'file.complete', targetDeviceId: transfer.deviceId, payload: { protocol: 'binary-v2' } })) {
      throw new Error('传输连接已断开');
    }
    transfer.transferred = transfer.size; transfer.status = 'completed'; this.recordTransferHistory(transfer); this.emitState();
  }

  binaryInFlightBytes(transfer) {
    let total = 0;
    for (const size of transfer.binaryInFlight?.values() || []) total += size;
    return total;
  }

  waitForBinaryAck(transfer, directSocket) {
    if (this.directSocketForDevice(transfer.deviceId) !== directSocket) return Promise.reject(new Error('局域网直连已断开，请重新传输'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        delete transfer.binaryAckResolve;
        reject(new Error('等待接收端累计确认超时'));
      }, 20000);
      transfer.binaryAckResolve = () => { clearTimeout(timer); resolve(); };
    });
  }

  wakeBinaryTransfers(deviceId) {
    for (const transfer of this.fileTransfers.values()) {
      if (transfer.deviceId === deviceId && transfer.protocol === 'binary-v2') transfer.binaryAckResolve?.();
    }
  }

  async sendFileChunk(transfer, chunk, directSocket = null) {
    let cancelAcknowledgement;
    const acknowledged = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { delete transfer.ackResolve; reject(new Error('等待接收端确认超时')); }, 20000);
      transfer.ackResolve = (value) => { clearTimeout(timer); resolve(value); };
      cancelAcknowledgement = () => { clearTimeout(timer); delete transfer.ackResolve; resolve(null); };
    });
    const message = { version: 1, id: transfer.id, type: 'file.chunk', targetDeviceId: transfer.deviceId, payload: { data: chunk.toString('base64') } };
    if (directSocket) {
      if (directSocket.readyState !== WebSocket.OPEN) { cancelAcknowledgement(); return false; }
      try { directSocket.send(JSON.stringify(message)); }
      catch { cancelAcknowledgement(); return false; }
    } else if (!this.send(message)) {
      cancelAcknowledgement();
      throw new Error('传输连接已断开');
    }
    await acknowledged;
    transfer.transferred += chunk.length;
    transfer.route = this.routeForDevice(transfer.deviceId);
    this.emitState();
    await new Promise((resolve) => setTimeout(resolve, 2));
    return true;
  }

  routeForDevice(deviceId) {
    return this.directSocketForDevice(deviceId) ? 'direct' : 'relay';
  }

  failTransfer(id, error) {
    const transfer = this.fileTransfers.get(id);
    if (!transfer) return;
    transfer.writeStream?.destroy(); delete transfer.writeStream;
    transfer.binaryAckResolve?.(); delete transfer.binaryAckResolve;
    if (transfer.direction === 'receive' && transfer.filePath) fs.promises.unlink(transfer.filePath).catch(() => {});
    transfer.status = 'failed'; transfer.error = String(error || '传输失败'); this.emitState();
  }

  getReceivedFile(id) {
    const transfer = this.fileTransfers.get(id);
    if (!transfer || transfer.direction !== 'receive' || transfer.status !== 'completed' || !transfer.filePath) throw new Error('接收文件不可用');
    return { filePath: transfer.filePath, name: transfer.name };
  }

  onClose(code, reason) {
    this.clearTimers();
    this.socket = null;
    this.connected = false;
    this.sessions.clear();
    this.outgoingSessions.clear();
    this.pendingCommands.clear();
    this.inboundAuthorizations.clear();
    for (const deviceId of [...this.inboundDirectSockets.keys()]) this.closeDirectSocket(this.inboundDirectSockets, deviceId);
    for (const deviceId of [...this.outgoingDirectSockets.keys()]) this.closeDirectSocket(this.outgoingDirectSockets, deviceId);
    if (!this.stopped && !this.lastError) {
      this.lastError = reason || `控制连接已断开（${code || '未知状态'}）`;
    }
    this.emit('status', { connected: false });
    this.emitState();
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30000);
  }

  clearTimers() {
    clearInterval(this.heartbeatTimer); clearInterval(this.stateTimer); clearTimeout(this.retryTimer);
    this.heartbeatTimer = null; this.stateTimer = null; this.retryTimer = null;
  }

  async refreshCodexCapabilities() {
    if (!this.connected) return;
    const { deviceId, deviceToken } = this.credentials();
    await this.request('/api/control/devices/register', {
      deviceId, deviceToken, name: os.hostname(), platform: 'windows', appVersion: '1.0.3',
      capabilities: { media: true, volume: true, exactVolume: true, keyboard: true, screenCapture: true, quickApps: true,
        power: ['lock', 'sleep', 'shutdown', 'restart'], directConnection: this.directPort > 0,
        directPort: this.directPort, lanAddresses: localIPv4Addresses(), codex: this.codexCapabilities?.() },
    });
  }

  start() { this.stopped = false; this.connect(); }
  stop() {
    this.emit('status', { connected: false });
    this.stopped = true; this.clearTimers(); this.sessions.clear(); this.outgoingSessions.clear();
    this.pendingCommands.clear();
    this.inboundAuthorizations.clear();
    for (const deviceId of [...this.inboundDirectSockets.keys()]) this.closeDirectSocket(this.inboundDirectSockets, deviceId);
    for (const deviceId of [...this.outgoingDirectSockets.keys()]) this.closeDirectSocket(this.outgoingDirectSockets, deviceId);
    this.connected = false;
    if (this.socket) { this.socket.close(); this.socket = null; }
    if (this.directServer) { this.directServer.close(); this.directServer = null; this.directPort = 0; }
    this.emitState();
  }
}

const agent = new ControlAgent();
module.exports = agent;
module.exports.isPrivateIPv4 = isPrivateIPv4;
module.exports.createBinaryFileFrame = createBinaryFileFrame;
module.exports.parseBinaryFileFrame = parseBinaryFileFrame;
module.exports.binaryTransferProfile = binaryTransferProfile;
