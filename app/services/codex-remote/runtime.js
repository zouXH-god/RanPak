const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Duplex } = require('stream');
const WebSocket = require('ws');
const localCodex = require('../local-codex');

class CodexError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}
function execute(file, args) {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => error ? reject(new CodexError('CODEX_UNAVAILABLE', String(stderr || error.message).slice(0, 1000))) : resolve(stdout)));
}
function methodsIn(schema) {
  return new Set((schema.oneOf || []).flatMap(entry => entry.properties?.method?.enum || []));
}
function cliVersion(output) {
  return String(output).match(/\b\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?/i)?.[0];
}

class CodexRuntime extends EventEmitter {
  constructor({ cacheDir, findExecutable = localCodex.findCodexExecutable, executeCommand = execute, spawnProcess = spawn } = {}) {
    super(); Object.assign(this, { cacheDir, findExecutable, executeCommand, spawnProcess });
    this.pending = new Map(); this.nextId = 1; this.child = null; this.ready = false; this.methods = new Set(); this.version = ''; this.generation = 0;
  }
  async start() {
    if (this.ready) return;
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.starting = this.open(generation).catch(error => { if (generation === this.generation) this.close(); throw error; }).finally(() => { this.starting = null; });
    return this.starting;
  }
  async open(generation) {
    const check = () => { if (generation !== this.generation) throw new CodexError('CODEX_DISCONNECTED', '网关连接已取消'); };
    this.executable = await this.findExecutable();
    check();
    this.version = (await this.executeCommand(this.executable, ['--version'])).trim();
    check();
    let daemon;
    try { daemon = JSON.parse(await this.executeCommand(this.executable, ['app-server', 'daemon', 'version'])); } catch {}
    check();
    const mismatch = () => new CodexError('CODEX_VERSION', `共享 daemon（${daemon.appServerVersion}）与本机 CLI（${cliVersion(this.version) || this.version}）版本不一致，无法使用 daemon 的同版本程序，请在电脑核对；网关不会重启正在运行的 Codex`);
    if (daemon?.status === 'running' && daemon.appServerVersion && daemon.appServerVersion !== cliVersion(this.version)) {
      // Desktop updates its managed daemon independently of the PATH CLI.
      // Verify and use its matching binary for both the schema and proxy.
      const managed = daemon.managedCodexPath;
      if (!managed || !path.isAbsolute(managed) || !fs.existsSync(managed)) throw mismatch();
      let managedVersion;
      try { managedVersion = (await this.executeCommand(managed, ['--version'])).trim(); } catch { throw mismatch(); }
      check();
      if (cliVersion(managedVersion) !== daemon.appServerVersion) throw mismatch();
      this.executable = managed; this.version = managedVersion;
    }
    const version = cliVersion(this.version)?.split('.');
    if (!version || (Number(version[0]) === 0 && Number(version[1]) < 166)) throw new CodexError('CODEX_VERSION', '需要 Codex CLI 0.166.0 或兼容更新版本，请在电脑上更新后重试');
    const dir = path.join(this.cacheDir, this.version.replace(/[^\w.-]/g, '_'));
    const schemaFile = path.join(dir, 'ClientRequest.json');
    if (!fs.existsSync(schemaFile)) {
      fs.mkdirSync(dir, { recursive: true });
      await this.executeCommand(this.executable, ['app-server', 'generate-json-schema', '--experimental', '--out', dir]);
    }
    this.methods = methodsIn(JSON.parse(fs.readFileSync(schemaFile, 'utf8')));
    check();
    for (const method of ['initialize', 'project/list', 'thread/list', 'thread/read', 'thread/loaded/list', 'thread/turns/list', 'thread/items/list', 'thread/resume', 'thread/start', 'turn/start', 'turn/steer', 'turn/interrupt']) {
      if (!this.methods.has(method)) throw new CodexError('CODEX_VERSION', `当前 Codex 不支持 ${method}，请在电脑上检查版本`);
    }
    if (daemon?.status !== 'running') daemon = JSON.parse(await this.executeCommand(this.executable, ['app-server', 'daemon', 'start']));
    if (daemon.appServerVersion && daemon.appServerVersion !== cliVersion(this.version)) throw mismatch();
    check();
    const child = this.spawnProcess(this.executable, ['app-server', 'proxy'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    // `proxy` tunnels raw control-socket bytes, whose protocol is WebSocket.
    // It is NOT the JSONL transport exposed by a standalone `app-server --stdio`.
    const tunnel = Duplex.from({ readable: child.stdout, writable: child.stdin });
    tunnel.on('error', () => {});
    const websocket = new WebSocket('ws://localhost/', { createConnection: () => tunnel, handshakeTimeout: 10000, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    this.websocket = websocket;
    websocket.on('message', raw => {
      try { this.onMessage(JSON.parse(String(raw))); } catch (error) { this.emit('diagnostic', error.message); }
    });
    let errorText = '';
    child.stderr.on('data', chunk => { errorText = (errorText + chunk.toString()).slice(-1500); });
    const disconnected = () => {
      if (this.child !== child) return;
      this.child = null; this.ready = false; this.websocket = null;
      websocket.terminate(); child.kill();
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new CodexError('CODEX_DISCONNECTED', 'Codex 连接已断开，请重新同步状态')); }
      this.pending.clear(); this.emit('disconnected', errorText || 'Codex 网关连接中断');
    };
    child.on('error', disconnected); child.on('exit', disconnected);
    child.stdin.on('error', disconnected);
    websocket.on('close', disconnected); websocket.on('error', disconnected);
    await new Promise((resolve, reject) => {
      websocket.once('open', resolve);
      websocket.once('error', error => reject(new CodexError('CODEX_DISCONNECTED', `Codex 控制连接失败：${error.message}`)));
      websocket.once('close', () => reject(new CodexError('CODEX_DISCONNECTED', 'Codex 控制连接已关闭')));
    });
    check();
    await this.rpc('initialize', { clientInfo: { name: 'ranpak_remote', title: 'RanPak Remote', version: '1.0.0' },
      capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true } });
    check();
    this.write({ method: 'initialized' }); this.ready = true;
  }
  onMessage(message) {
    if (message.method) { this.emit(message.id === undefined ? 'notification' : 'serverRequest', message); return; }
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    clearTimeout(pending.timer); this.pending.delete(String(message.id));
    if (message.error) pending.reject(new CodexError('CODEX_RPC', message.error.message || 'Codex 请求失败', message.error));
    else pending.resolve(message.result);
  }
  write(message) {
    if (this.websocket) {
      if (this.websocket.readyState !== WebSocket.OPEN) throw new CodexError('CODEX_DISCONNECTED', 'Codex 未连接');
      if (this.websocket.bufferedAmount > 2 * 1024 * 1024) throw new CodexError('BACKPRESSURE', 'Codex 正忙，请稍后重试');
      this.websocket.send(JSON.stringify(message)); return;
    }
    if (!this.child?.stdin?.writable) throw new CodexError('CODEX_DISCONNECTED', 'Codex 未连接');
    if (this.child.stdin.writableLength > 2 * 1024 * 1024) throw new CodexError('BACKPRESSURE', 'Codex 正忙，请稍后重试');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  rpc(method, params = {}) {
    if (method !== 'initialize' && !this.methods.has(method)) return Promise.reject(new CodexError('UNSUPPORTED', `当前版本不支持 ${method}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(String(id)); reject(new CodexError('CODEX_TIMEOUT', 'Codex 响应超时，请查询状态后再操作')); }, 30000);
      this.pending.set(String(id), { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(String(id)); reject(error); }
    });
  }
  respond(id, result) { this.write({ id, result }); }
  close() {
    ++this.generation;
    const child = this.child; this.child = null; this.ready = false;
    const websocket = this.websocket; this.websocket = null; websocket?.terminate();
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new CodexError('CODEX_DISCONNECTED', '网关已关闭')); }
    this.pending.clear(); child?.stdin?.end(); child?.kill();
  }
}
module.exports = { CodexRuntime, CodexError, methodsIn };
