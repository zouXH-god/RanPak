const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { CodexError } = require('./runtime');

const MAX_FRAME = 8 * 1024 * 1024;
class CodexAppTools extends EventEmitter {
  constructor({ endpoint, connect = net.connect, endpoints, timeout = 15000 } = {}) {
    super(); Object.assign(this, { endpoint, connectSocket: connect, timeout });
    this.endpoints = endpoints || (() => process.platform !== 'win32' ? [] : fs.readdirSync('\\\\.\\pipe\\')
      .filter(name => /^codex-app-tools-[\da-f-]+$/i.test(name)).map(name => `\\\\.\\pipe\\${name}`));
    this.pending = new Map(); this.nextId = 0; this.generation = 0;
  }
  async open() {
    if (this.socket && !this.socket.destroyed) return;
    if (this.opening) return this.opening;
    const generation = this.generation;
    this.opening = (async () => {
      const candidates = this.endpoint ? [this.endpoint] : this.endpoints();
      // Never guess which desktop instance owns a thread when several are open.
      if (candidates.length !== 1) throw new CodexError('DESKTOP_NO_OWNER', candidates.length ? '检测到多个 Codex 桌面实例，无法确认控制目标' : '请先打开 Codex 桌面应用');
      const socket = this.connectSocket(candidates[0]);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.destroy(); reject(new CodexError('CODEX_TIMEOUT', '连接 Codex 桌面应用超时')); }, this.timeout);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', error => { clearTimeout(timer); reject(error); });
      });
      if (generation !== this.generation) { socket.destroy(); throw new CodexError('CODEX_DISCONNECTED', 'Codex 桌面连接已取消'); }
      this.socket = socket; this.buffer = Buffer.alloc(0);
      socket.on('data', bytes => {
        if (this.socket !== socket) return;
        try {
          this.buffer = Buffer.concat([this.buffer, bytes]);
          while (this.buffer.length >= 4) {
            const size = this.buffer.readUInt32LE();
            if (!size || size > MAX_FRAME) throw new CodexError('DESKTOP_STATE_INVALID', 'Codex 桌面返回了无效帧');
            if (this.buffer.length < size + 4) break;
            const message = JSON.parse(this.buffer.subarray(4, size + 4)); this.buffer = this.buffer.subarray(size + 4);
            const entry = this.pending.get(message.id); if (!entry) continue;
            this.pending.delete(message.id); clearTimeout(entry.timer);
            if (message.error) entry.reject(new CodexError('CODEX_RPC', message.error.message || 'Codex 桌面请求失败'));
            else entry.resolve(message.result);
          }
        } catch (error) { this.close(error); }
      });
      socket.on('error', () => { if (this.socket === socket) this.close(); });
      socket.on('close', () => { if (this.socket === socket) this.close(); });
    })().finally(() => { this.opening = null; });
    return this.opening;
  }
  async request(method, params) {
    await this.open();
    const id = ++this.nextId, bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (bytes.length > MAX_FRAME) throw new CodexError('INVALID_ARGUMENT', '请求内容过大');
    if (this.socket.writableLength > 2 * 1024 * 1024) throw new CodexError('BACKPRESSURE', 'Codex 桌面正忙，请稍后重试');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CodexError('CODEX_TIMEOUT', 'Codex 桌面响应超时；请核对结果后再操作')); }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
      try { this.socket.write(Buffer.concat([header, bytes])); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  async call(tool, args, threadId) {
    const result = await this.request('tools/call', { namespace: 'codex_app', tool, arguments: args,
      callerSource: 'codex', hostId: 'local', threadId, turnId: 'ranpak-remote', callId: `ranpak-${crypto.randomUUID()}` });
    const contents = result?.contentItems?.filter(item => item.type === 'inputText').map(item => item.text).join('\n');
    if (result?.success !== true) throw new CodexError('CODEX_RPC', contents || 'Codex 桌面拒绝了操作');
    try { return JSON.parse(contents); }
    catch { if (tool === 'send_message_to_thread') return { message: contents }; throw new CodexError('DESKTOP_STATE_INVALID', 'Codex 桌面返回的数据无法识别'); }
  }
  async read(threadId, follow) {
    const result = await this.call('read_thread', { threadId, hostId: 'local', includeTurns: follow,
      turnLimit: 1, itemLimit: 100, includeOutputs: true, maxOutputCharsPerItem: 20000 }, threadId);
    if (result?.schemaVersion !== 1 || result.thread?.id !== threadId || result.thread?.kind !== 'codex' || result.thread?.hostId !== 'local' || !Array.isArray(result.turns))
      throw new CodexError('DESKTOP_STATE_INVALID', 'Codex 桌面会话标识或数据结构不匹配');
    return result;
  }
  close(error = new CodexError('CODEX_DISCONNECTED', 'Codex 桌面连接已断开，请重新同步')) {
    this.generation++;
    const socket = this.socket; this.socket = null; socket?.destroy();
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear(); this.emit('disconnected');
  }
}

module.exports = { CodexAppTools };
