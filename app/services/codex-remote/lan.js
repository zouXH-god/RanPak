const https = require('https');
const crypto = require('crypto');
const os = require('os');
const WebSocket = require('ws');
const { CodexError } = require('./runtime');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function secretEquals(value, hash) {
  if (typeof value !== 'string' || !hash || value.length > 512) return false;
  return crypto.timingSafeEqual(Buffer.from(digest(value)), Buffer.from(hash));
}
function addresses() {
  return [...new Set(Object.values(os.networkInterfaces()).flat().filter(entry => entry && !entry.internal && entry.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)).map(entry => entry.address))];
}

class CodexLan {
  constructor(gateway) {
    this.gateway = gateway; this.accountTokens = new Map(); this.accountSockets = new Set(); this.attempts = new Map(); this.sockets = new Set();
    this.server = null; this.port = 0; this.discoveryError = '';
  }
  snapshot() { return { available: Boolean(this.server), port: this.port, endpoints: addresses().map(address => `wss://${address}:${this.port}/codex`), fingerprint: this.fingerprint || '', discoveryError: this.discoveryError }; }
  async start() {
    if (this.server) return;
    this.discoveryError = '';
    const gateway = this.gateway;
    if (!gateway.data.tls) {
      const { generate } = require('selfsigned');
      gateway.data.tls = await generate([{ name: 'commonName', value: 'RanPak Codex' }], { keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 2 * 365 * 86400000) });
      gateway.save();
    }
    this.fingerprint = new crypto.X509Certificate(gateway.data.tls.cert).fingerprint256.replace(/:/g, '').toLowerCase();
    const server = https.createServer({ key: gateway.data.tls.private, cert: gateway.data.tls.cert }, (_request, response) => { response.writeHead(404); response.end(); });
    const websocket = new WebSocket.WebSocketServer({ server, path: '/codex', maxPayload: 1024 * 1024 });
    websocket.on('connection', (socket, request) => this.authenticate(socket, request));
    await new Promise((resolve, reject) => {
      server.once('error', reject); server.listen(0, '0.0.0.0', resolve);
    });
    this.server = server; this.websocket = websocket; this.port = server.address().port;
    server.on('error', error => { this.discoveryError = error.message; gateway.emitState(); });
    try {
      const { Bonjour } = require('bonjour-service');
      const discoveryFailed = error => { this.discoveryError = error.message; gateway.emitState(); };
      // Bonjour is not an EventEmitter; its constructor accepts the error callback.
      this.bonjour = new Bonjour({}, discoveryFailed);
      this.service = this.bonjour.publish({ name: `RanPak ${gateway.deviceId.slice(0, 16)}`, type: 'ranpak-codex', protocol: 'tcp', port: this.port,
        txt: { deviceId: gateway.deviceId, name: gateway.deviceName, version: '1', path: '/codex' } });
      this.service.on('error', discoveryFailed);
    } catch (error) { this.discoveryError = error.message; }
    this.pingTimer = setInterval(() => {
      for (const socket of this.sockets) { if (socket.isAlive === false) socket.terminate(); else { socket.isAlive = false; socket.ping(); } }
    }, 20000);
    this.pingTimer.unref?.();
  }
  createPairing() {
    if (!this.server || !this.gateway.data.enabled) throw new CodexError('DISABLED', '请先开启 Codex 远程管理');
    const secret = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 5 * 60000; this.pairing = { hash: digest(secret), expiresAt };
    const payload = { version: 1, deviceId: this.gateway.deviceId, name: this.gateway.deviceName, endpoints: this.snapshot().endpoints, fingerprint: this.fingerprint, secret, expiresAt };
    if (!payload.endpoints.length) throw new CodexError('LAN_UNAVAILABLE', '未找到局域网 IPv4 地址，请检查网络');
    return { uri: `ranpak-codex://pair?data=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`, expiresAt };
  }
  issueAccountConnection(deviceId) {
    if (!this.server || !this.gateway.isCloudConnected()) throw new CodexError('CLOUD_UNAVAILABLE', '账号控制通道未连接');
    const token = crypto.randomBytes(32).toString('base64url');
    for (const [key, value] of this.accountTokens) if (value.expiresAt < Date.now()) this.accountTokens.delete(key);
    this.accountTokens.set(digest(token), { deviceId, expiresAt: Date.now() + 30000 });
    return { ...this.snapshot(), deviceId: this.gateway.deviceId, name: this.gateway.deviceName, token };
  }
  authenticate(socket, request) {
    if (this.sockets.size >= 100) { socket.close(4008, 'connection limit'); return; }
    this.sockets.add(socket); socket.isAlive = true; socket.on('pong', () => { socket.isAlive = true; });
    const timeout = setTimeout(() => socket.close(4001, 'authentication timeout'), 5000);
    socket.on('close', () => { clearTimeout(timeout); this.sockets.delete(socket); this.accountSockets.delete(socket); });
    socket.once('message', raw => {
      try {
        const ip = request.socket.remoteAddress;
        let attempts = this.attempts.get(ip);
        if (!attempts || attempts.reset < Date.now()) { attempts = { count: 0, reset: Date.now() + 60000 }; this.attempts.set(ip, attempts); }
        if (++attempts.count > 10) throw new Error('too many authentication attempts');
        for (const [key, entry] of this.attempts) if (entry.reset < Date.now()) this.attempts.delete(key);
        const auth = JSON.parse(String(raw)); const deviceId = auth.deviceId;
        if (typeof deviceId !== 'string' || !/^[\w-]{1,100}$/.test(deviceId)) throw new Error('invalid device');
        this.gateway.authorize(deviceId);
        let token;
        if (auth.type === 'codex.pair') {
          if (!this.pairing || this.pairing.expiresAt < Date.now() || !secretEquals(auth.secret, this.pairing.hash)) throw new Error('pairing expired or invalid');
          this.pairing = null; token = crypto.randomBytes(32).toString('base64url');
          this.gateway.data.pairedDevices[deviceId] = { name: String(auth.name || 'Android').slice(0, 128), tokenHash: digest(token), createdAt: Date.now() };
          this.gateway.save();
        } else if (auth.type === 'codex.auth') {
          if (!secretEquals(auth.token, this.gateway.data.pairedDevices[deviceId]?.tokenHash)) throw new Error('pairing revoked or invalid');
        } else if (auth.type === 'codex.account') {
          const key = digest(String(auth.token || '')); const entry = this.accountTokens.get(key); this.accountTokens.delete(key);
          if (!this.gateway.isCloudConnected() || !entry || entry.deviceId !== deviceId || entry.expiresAt < Date.now()) throw new Error('account authorization expired');
          this.accountSockets.add(socket);
        } else throw new Error('authentication required');
        clearTimeout(timeout); attempts.count = 0;
        this.gateway.attachDirect(deviceId, socket);
        socket.codexDeviceId = deviceId;
        socket.send(JSON.stringify({ version: 1, type: 'codex.authResult', sourceDeviceId: this.gateway.deviceId, payload: { accepted: true, token, name: this.gateway.deviceName, epoch: this.gateway.epoch } }));
        socket.on('message', message => {
          try {
            const envelope = JSON.parse(String(message));
            if (auth.type !== 'codex.account' && !this.gateway.data.pairedDevices[deviceId]) { socket.close(4003, 'pairing revoked'); return; }
            this.gateway.receive(deviceId, envelope).catch(() => socket.close(1011, 'request failed'));
          } catch { socket.close(4002, 'invalid message'); }
        });
        this.gateway.emitState();
      } catch { socket.close(4003, 'authentication rejected'); }
    });
  }
  closeAccountConnections() { this.accountTokens.clear(); for (const socket of this.accountSockets) socket.close(4003, 'account disconnected'); this.accountSockets.clear(); }
  closeAccountDevice(deviceId) { for (const socket of this.accountSockets) if (socket.codexDeviceId === deviceId) socket.close(4003, 'account device offline'); }
  async stop() {
    clearInterval(this.pingTimer); this.pairing = null; this.accountTokens.clear();
    for (const socket of this.sockets) socket.terminate(); this.sockets.clear(); this.accountSockets.clear();
    this.service?.stop(); this.bonjour?.destroy(); this.service = null; this.bonjour = null;
    this.websocket?.close(); const server = this.server; this.server = null; this.port = 0;
    if (server) await new Promise(resolve => server.close(resolve));
  }
}
module.exports = { CodexLan, digest, secretEquals, addresses };
