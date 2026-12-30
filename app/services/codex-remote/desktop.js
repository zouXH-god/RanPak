const { EventEmitter } = require('events');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CodexError } = require('./runtime');
const { userInput } = require('./media');
const { collaborationMode, assertSteerMode } = require('./collaboration');
const { CodexAppTools } = require('./app-tools');

// Local Codex desktop client-coordination protocol. Never start a second owner.
const VERSIONS = {
  'thread-owner-discovery': 1, 'thread-follower-start-turn': 2,
  'thread-follower-steer-turn': 1, 'thread-follower-interrupt-turn': 4,
  'thread-follower-command-approval-decision': 1, 'thread-follower-file-approval-decision': 1,
  'thread-follower-permissions-request-approval-response': 1, 'thread-follower-submit-user-input': 1,
  'thread-follower-submit-mcp-server-elicitation-response': 1,
};
const APPROVALS = {
  'item/commandExecution/requestApproval': ['thread-follower-command-approval-decision', 'decision'],
  'item/fileChange/requestApproval': ['thread-follower-file-approval-decision', 'decision'],
  'item/permissions/requestApproval': ['thread-follower-permissions-request-approval-response', 'response'],
  'item/tool/requestUserInput': ['thread-follower-submit-user-input', 'response'],
  'tool/requestUserInput': ['thread-follower-submit-user-input', 'response'],
  'mcpServer/elicitation/request': ['thread-follower-submit-mcp-server-elicitation-response', 'response'],
};
const { desktopTurns, applyPatches, requireShape, object } = require('./desktop-state');

class CodexDesktop extends EventEmitter {
  constructor({ endpoint, connect = net.connect, timeout = 5000, appTools = endpoint || connect !== net.connect ? null : new CodexAppTools() } = {}) {
    super(); this.endpoint = endpoint || (process.platform === 'win32' ? '\\\\.\\pipe\\codex-ipc' : path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'ipc', 'ipc.sock'));
    this.connectSocket = connect; this.timeout = timeout; this.pending = new Map(); this.threads = new Map(); this.discoveries = new Map();
    this.appTools = appTools; this.appReads = new Map(); this.appPolls = new Map(); this.appGeneration = 0;
    appTools?.on('disconnected', () => {
      for (const [id, row] of this.threads) if (row.appTools) { this.threads.delete(id); this.emit('lost', id); }
    });
  }
  async open() {
    if (this.clientId) return;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const socket = this.connectSocket(this.endpoint); this.socket = socket;
      this.buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        if (this.socket !== socket) return;
        try {
          this.buffer = Buffer.concat([this.buffer, chunk]);
          while (this.buffer.length >= 4) {
            const length = this.buffer.readUInt32LE(0);
            if (!length || length > 64 * 1024 * 1024) throw new Error('Invalid desktop frame length');
            if (this.buffer.length < length + 4) break;
            const message = JSON.parse(this.buffer.subarray(4, length + 4).toString());
            this.buffer = this.buffer.subarray(length + 4); this.onMessage(message);
          }
        } catch (error) { this.disconnect(error); }
      });
      socket.on('error', error => { if (this.socket === socket) this.disconnect(error); });
      socket.on('close', () => { if (this.socket === socket) this.disconnect(); });
      const response = await this.request('initialize', { clientType: 'ranpak_remote' });
      this.clientId = response.result.clientId;
    })().finally(() => { this.opening = null; });
    return this.opening;
  }
  write(message) {
    if (!this.socket || this.socket.destroyed) throw new CodexError('CODEX_DISCONNECTED', '电脑桌面版连接已断开，请重新同步');
    if (this.socket.writableLength > 2 * 1024 * 1024) throw new CodexError('BACKPRESSURE', '电脑桌面版正忙，请稍后重试');
    const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4); header.writeUInt32LE(body.length);
    this.socket.write(Buffer.concat([header, body]));
  }
  request(method, params, targetClientId) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new CodexError('CODEX_TIMEOUT', '电脑桌面版响应超时，请先同步状态')); }, this.timeout);
      this.pending.set(requestId, { resolve, reject, timer });
      try { this.write({ type: 'request', requestId, sourceClientId: this.clientId, method, params, version: VERSIONS[method] || 0, targetClientId, timeoutMs: this.timeout }); }
      catch (error) { clearTimeout(timer); this.pending.delete(requestId); reject(error); }
    });
  }
  broadcast(method, params, owner) {
    this.write({ type: 'broadcast', method, params, sourceClientId: this.clientId, targetClientIds: [owner], version: 1 });
  }
  onMessage(message) {
    if (!object(message)) return;
    if (message.type === 'response') {
      const pending = this.pending.get(message.requestId); if (!pending) return;
      this.pending.delete(message.requestId); clearTimeout(pending.timer);
      if (message.resultType === 'success') pending.resolve(message);
      else {
        const code = message.error === 'no-client-found' ? 'DESKTOP_NO_OWNER' : message.error === 'request-timeout' ? 'CODEX_TIMEOUT'
          : ['client-disconnected', 'server-closed'].includes(message.error) ? 'CODEX_DISCONNECTED' : 'CODEX_RPC';
        pending.reject(new CodexError(code, message.error || '电脑桌面版请求失败'));
      }
    } else if (message.type === 'client-discovery-request') {
      this.write({ type: 'client-discovery-response', requestId: message.requestId, response: { canHandle: false } });
    } else if (message.type === 'broadcast') {
      if (message.targetClientIds != null && (!Array.isArray(message.targetClientIds) || !message.targetClientIds.includes(this.clientId))) return;
      if (message.method === 'thread-stream-following-status-requested' && message.params?.hostId === 'local') {
        const row = this.threads.get(message.params.conversationId);
        if (row?.following && row.owner === message.sourceClientId) this.broadcast('thread-stream-following-changed', { ...message.params, following: true }, row.owner);
        return;
      }
      if (message.method === 'client-status-changed' && message.params?.status === 'disconnected') {
        for (const [id, row] of this.threads) if (row.owner === message.params.clientId) { clearTimeout(row.resnapshotTimer); this.threads.delete(id); this.emit('snapshotError', id, new CodexError('CODEX_DISCONNECTED', '原会话的电脑实例已断开')); this.emit('lost', id); }
      }
      if (message.method !== 'thread-stream-state-changed' || message.params?.hostId !== 'local') return;
      const { conversationId, change } = message.params; const row = this.threads.get(conversationId);
      if (!row || row.owner !== message.sourceClientId) return;
      try {
        requireShape(object(change), 'change', 'object', change);
        requireShape(Number.isSafeInteger(change.revision) && change.revision >= 0, 'change.revision', 'nonnegative integer', change.revision);
        requireShape(['snapshot', 'patches'].includes(change.type), 'change.type', 'snapshot or patches', change.type);
        if (change.type === 'snapshot' && row.state && change.revision < row.revision) return;
        // Revision gaps are transport recovery, not schema incompatibility. Ignore
        // stale duplicates and request one fresh snapshot for a missing baseline.
        if (change.type === 'patches') {
          requireShape(Number.isSafeInteger(change.baseRevision) && change.baseRevision >= 0, 'change.baseRevision', 'nonnegative integer', change.baseRevision);
          requireShape(Array.isArray(change.patches), 'change.patches', 'array', change.patches);
          if (row.structureError) return;
          if (row.state && change.revision <= row.revision) return;
          if (!row.state || row.revision !== change.baseRevision) { this.resnapshot(conversationId, row); return; }
        }
        const state = change.type === 'snapshot' ? change.conversationState : applyPatches(row.state, change.patches);
        const turns = desktopTurns(state); const previous = row.turns || [];
        row.state = state; row.revision = change.revision; row.resnapshotting = false; row.following = true;
        row.structureError = null; row.retryAfter = 0; row.stateVersion = message.version; row.lastDiagnostic = null;
        clearTimeout(row.resnapshotTimer); row.resnapshotTimer = null;
        row.turns = turns; this.emit('snapshot', conversationId);
        for (const turn of turns) {
          const oldTurn = previous.find(old => old.id === turn.id);
          if (oldTurn?.status !== turn.status) this.emit('notification', { method: turn.status === 'inProgress' ? 'turn/started' : 'turn/completed', params: { threadId: conversationId, turn: { id: turn.id, status: turn.status, error: turn.error } } });
          for (const item of turn.items) {
            const oldItem = oldTurn?.items.find(old => old.id === item.id);
            if (JSON.stringify(oldItem) !== JSON.stringify(item)) this.emit('notification', { method: oldItem ? 'item/completed' : 'item/started', params: { threadId: conversationId, turnId: turn.id, item } });
          }
        }
        this.emit('requests', conversationId, row.state.requests || []);
      } catch (error) { this.markStructureError(conversationId, row, message, error); }
    }
  }
  markStructureError(id, row, message, error) {
    const details = error.code === 'DESKTOP_STATE_INVALID' ? error.details : { location: 'state.processing', expected: 'processable state', actualType: 'processing failure' };
    row.structureError = new CodexError('DESKTOP_STATE_INVALID', '电脑实时会话数据结构异常，已记录诊断，等待适配修复', details);
    const safeId = value => typeof value === 'string' && /^[\w:-]{1,100}$/.test(value) ? value : undefined;
    const change = message.params?.change;
    const diagnostic = { code: row.structureError.code, threadId: safeId(id), owner: safeId(row.owner),
      sourceClientId: safeId(message.sourceClientId), version: Number.isSafeInteger(message.version) ? message.version : typeof message.version,
      changeType: ['snapshot', 'patches'].includes(change?.type) ? change.type : 'unknown',
      revision: Number.isSafeInteger(change?.revision) ? change.revision : undefined,
      baseRevision: Number.isSafeInteger(change?.baseRevision) ? change.baseRevision : undefined, ...details };
    const signature = JSON.stringify({ code: diagnostic.code, version: diagnostic.version, changeType: diagnostic.changeType,
      location: diagnostic.location, expected: diagnostic.expected, actualType: diagnostic.actualType });
    if (signature !== row.lastDiagnostic) {
      row.lastDiagnostic = signature; this.emit('diagnostic', { timestamp: new Date().toISOString(), ...diagnostic });
    }
    // A bad update is isolated to that payload. Keep the last verified state
    // usable while recording the schema issue and waiting for a valid snapshot.
    this.emit('snapshot', id);
  }
  waitForSnapshot(id, row, start) {
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.off('snapshot', done); this.off('snapshotError', failed); };
      const done = threadId => { if (threadId !== id || (!row.state && !row.structureError)) return; cleanup(); resolve(); };
      const failed = (threadId, error) => { if (threadId !== id) return; cleanup(); reject(error); };
      const timer = setTimeout(() => { cleanup(); reject(new CodexError('CODEX_TIMEOUT', '等待电脑会话状态超时，请重试')); }, this.timeout);
      this.on('snapshot', done); this.on('snapshotError', failed);
      try { start(); } catch (error) { cleanup(); reject(error); }
    });
  }
  resnapshot(id, row) {
    if (row.resnapshotting) return;
    row.resnapshotting = true;
    row.resnapshotTimer = setTimeout(() => {
      row.resnapshotting = false; row.resnapshotTimer = null; row.following = false;
      row.retryAfter = Date.now() + 10000;
      try { this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: false }, row.owner); } catch {}
      this.emit('snapshotError', id, new CodexError('CODEX_TIMEOUT', '等待电脑会话状态超时，请重试'));
    }, this.timeout);
    this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: false }, row.owner);
    row.following = true;
    this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: true }, row.owner);
  }
  async discover(id, follow = false, thread) {
    const eligible = !thread || (thread.originator === 'Codex Desktop' && thread.canAcceptDirectInput !== true && thread.threadSource !== 'subAgent');
    if (this.appMode) return eligible ? this.discoverApp(id, follow) : null;
    try { await this.open(); } catch {
      if (!this.appTools || !eligible) return null;
      try { const row = await this.discoverApp(id, follow); this.appMode = true; return row; }
      catch (error) { if (error.code === 'DESKTOP_NO_OWNER' || error.code === 'ENOENT') return null; throw error; }
    }
    let row = this.threads.get(id);
    if (!row) {
      if (!this.discoveries.has(id)) this.discoveries.set(id, this.request('thread-owner-discovery', { hostId: 'local', conversationId: id }).then(response => {
        const row = { owner: response.handledByClientId, state: null, turns: [] };
        this.threads.set(id, row); return row;
      }).catch(error => { if (error.code !== 'DESKTOP_NO_OWNER') throw error; return null; }).finally(() => this.discoveries.delete(id)));
      row = await this.discoveries.get(id);
    }
    if (row && follow && row.structureError) {
      if (!row.following) {
        row.following = true;
        this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: true }, row.owner);
      }
      return row;
    }
    if (row && follow && (row.resnapshotting || !row.state || !row.following)) {
      if (row.retryAfter > Date.now()) throw new CodexError('CODEX_TIMEOUT', '电脑实时会话连接尚未恢复，请稍后重试');
      if (!row.snapshotPromise) {
        row.snapshotPromise = this.waitForSnapshot(id, row, () => {
          if (row.resnapshotting) return;
          if (row.following) this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: false }, row.owner);
          row.following = true;
          this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: true }, row.owner);
        }).catch(error => {
          if (error.code !== 'DESKTOP_STATE_INVALID') {
            const wasFollowing = row.following;
            row.following = false; row.resnapshotting = false; row.retryAfter = Date.now() + 10000;
            if (wasFollowing) {
              try { this.broadcast('thread-stream-following-changed', { conversationId: id, hostId: 'local', following: false }, row.owner); } catch {}
            }
          }
          throw error;
        }).finally(() => { row.snapshotPromise = null; });
      }
      await row.snapshotPromise;
    }
    return row;
  }
  async discoverApp(id, follow) {
    const cached = this.threads.get(id);
    if (cached?.appTools && Date.now() - cached.checkedAt < (follow ? 750 : 10000) && (!follow || cached.following)) return cached;
    // A metadata request and a following request have different completeness.
    const key = `${id}:${follow}`;
    if (this.appReads.has(key)) return this.appReads.get(key);
    const generation = this.appGeneration;
    const pending = this.appTools.read(id, follow).then(result => {
      if (generation !== this.appGeneration) throw new CodexError('CODEX_DISCONNECTED', '桌面连接已关闭');
      const previous = this.threads.get(id), oldTurns = previous?.turns || [];
      const turns = follow ? [...result.turns].reverse().map(turn => ({ ...turn, ...(turn.nextItemCursor ? { itemsPartial: true } : {}) })) : oldTurns;
      const row = { ...previous, appTools: true, owner: 'app-tools:local', following: follow || previous?.following,
        checkedAt: Date.now(), turns,
        state: { title: result.thread.title, cwd: result.thread.cwd, threadRuntimeStatus: result.thread.status,
          // Persisted history is still paged by the daemon; the app supplies only the live tail.
          turnsPagination: { olderCursor: 'app-tools' } } };
      this.threads.set(id, row);
      if (follow) {
        this.emit('snapshot', id);
        if (JSON.stringify(turns) !== JSON.stringify(oldTurns)) this.emit('resync', id);
      }
      return row;
    }).finally(() => this.appReads.delete(key));
    this.appReads.set(key, pending); return pending;
  }
  followApp(id) {
    if (this.appPolls.has(id)) return;
    const poll = async () => {
      if (!this.appPolls.has(id)) return;
      try { await this.discoverApp(id, true); }
      catch { const row = this.threads.get(id); if (row?.appTools) { this.threads.delete(id); this.emit('lost', id); } }
      if (this.appPolls.has(id)) { const timer = setTimeout(poll, 1500); timer.unref?.(); this.appPolls.set(id, timer); }
    };
    const timer = setTimeout(poll, 1500); timer.unref?.(); this.appPolls.set(id, timer);
  }
  unfollowApp(id) { clearTimeout(this.appPolls.get(id)); this.appPolls.delete(id); }
  view(thread) {
    const row = this.threads.get(thread.id); if (!row) return null;
    if (row.appTools && (thread.originator !== 'Codex Desktop' || thread.canAcceptDirectInput === true)) return null;
    const state = row.state;
    return { ...thread, name: state?.title || thread.name, cwd: state?.cwd || thread.cwd,
      status: state?.threadRuntimeStatus || thread.status, connected: Boolean(state || row.following),
      collaborationMode: (state?.latestThreadSettings?.collaborationMode ?? state?.latestCollaborationMode)?.mode,
      ...(row.structureError ? { desktopSyncError: { code: row.structureError.code, ...row.structureError.details }, desktopSyncWarning: row.structureError.message } : {}),
      ...(row.appTools ? { controlTransport: 'appTools', supportedControls: { send: true, steer: true, interrupt: false, images: false, planMode: false, approvals: false },
        controlWarning: '当前 Codex 桌面接口支持文字发送；停止、图片、计划切换及审批请在电脑处理' } : {}),
      control: (!state && thread.canAcceptDirectInput !== true) || (!row.appTools && thread.canAcceptDirectInput === false) || (thread.threadSource || state?.threadSource) === 'subAgent' || thread.attachedToThreadId || thread.parentThreadId || state?.sideConversation ? 'readOnly' : 'live', desktop: true };
  }
  history(id, params) {
    const turns = [...(this.threads.get(id)?.turns || [])].reverse();
    const offset = Math.max(0, Number(String(params.cursor || '').replace(/^desktop:/, '')) || 0), limit = Math.min(100, Math.max(1, Number(params.limit) || 30));
    const data = turns.slice(offset, offset + limit); const row = this.threads.get(id);
    // The daemon holds older persisted history; the desktop snapshot supplies live turns.
    return { data, nextCursor: offset + limit < turns.length ? `desktop:${offset + limit}` : null,
      incomplete: row?.state?.turnHistory?.history?.isComplete === false || Boolean(row?.state?.turnsPagination?.olderCursor) };
  }
  async operate(id, method, params) {
    const row = await this.discover(id, true);
    if (!row) throw new CodexError('CODEX_DISCONNECTED', '原会话的电脑实例已断开，请重新同步');
    if (row.appTools) {
      if (method === 'turns.interrupt') throw new CodexError('UNSUPPORTED', '当前 Codex 桌面接口不支持远程停止，请在电脑停止任务');
      const input = userInput(params);
      if (input.some(item => item.type !== 'text') || params.planMode === true) throw new CodexError('UNSUPPORTED', '当前 Codex 桌面接口仅支持文字发送；图片及计划切换请在电脑处理');
      if (method === 'turns.steer' && !row.turns.some(turn => turn.id === params.turnId && turn.status === 'inProgress'))
        throw new CodexError('INVALID_ARGUMENT', '当前任务已变化，请刷新后再追加指令');
      await this.appTools.call('send_message_to_thread', { threadId: id, hostId: 'local', prompt: input.map(item => item.text).join('\n') }, id);
      this.threads.get(id).checkedAt = 0; this.followApp(id);
      return { accepted: true };
    }
    // Desktop retains this input before app-server can normalize optional fields.
    const input = method === 'turns.interrupt' ? [] : userInput(params);
    const state = row.state || {};
    const current = state.latestThreadSettings?.collaborationMode ?? state.latestCollaborationMode ?? {};
    let operation, args;
    if (method === 'turns.start') {
      const mode = collaborationMode(params, {
        model: state.latestThreadSettings?.model || state.latestModel || current.settings?.model,
        reasoningEffort: state.latestThreadSettings?.effort !== undefined ? state.latestThreadSettings.effort
          : state.latestReasoningEffort !== undefined ? state.latestReasoningEffort : current.settings?.reasoning_effort });
      operation = 'thread-follower-start-turn'; args = { conversationId: id, turnStart: {
        request: { threadId: id, input, ...(mode ? { collaborationMode: mode } : {}) }, context: { inheritThreadSettings: true } } };
    } else if (method === 'turns.steer') {
      const turn = (row.turns || []).find(turn => turn.status === 'inProgress');
      if (!turn || turn.id !== params.turnId) throw new CodexError('INVALID_ARGUMENT', '当前任务已变化，请刷新后再追加指令');
      assertSteerMode(params, current.mode);
      operation = 'thread-follower-steer-turn'; args = { conversationId: id, input, clientUserMessageId: crypto.randomUUID(), attachments: [],
        restoreMessage: { cwd: state.cwd, input, context: { commentAttachments: [], collaborationMode: current } } };
    } else { operation = 'thread-follower-interrupt-turn'; args = { conversationId: id, mode: 'user-stop', expectedTurnId: params.turnId }; }
    const response = await this.request(operation, args, row.owner);
    const result = response.result?.result;
    return { ...(result && typeof result === 'object' ? result : {}),
      ...(method !== 'turns.interrupt' ? { collaborationMode: params.planMode === undefined ? current.mode : params.planMode ? 'plan' : 'default' } : {}) };
  }
  async respond(request, result) {
    const route = APPROVALS[request.method];
    if (!route) throw new CodexError('UNSUPPORTED', '此交互请在电脑端处理');
    const row = this.threads.get(request.params.threadId);
    if (!row) throw new CodexError('CODEX_DISCONNECTED', '原会话的电脑实例已断开');
    await this.request(route[0], { conversationId: request.params.threadId, requestId: request.desktopRequestId,
      [route[1]]: route[1] === 'decision' ? result.decision : result }, row.owner);
  }
  disconnect(error) {
    const socket = this.socket; this.socket = null; this.clientId = null; socket?.destroy();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new CodexError('CODEX_DISCONNECTED', '电脑桌面版连接已断开，请重新同步')); }
    this.pending.clear();
    for (const [id, row] of this.threads) {
      clearTimeout(row.resnapshotTimer);
      this.emit('snapshotError', id, new CodexError('CODEX_DISCONNECTED', '电脑桌面版连接已断开，请重新同步'));
      this.emit('lost', id);
    }
    this.threads.clear(); this.buffer = Buffer.alloc(0);
    if (error) this.emit('diagnostic', { timestamp: new Date().toISOString(), code: 'DESKTOP_CONNECTION_ERROR' });
  }
  close() {
    this.appGeneration++; for (const id of this.appPolls.keys()) this.unfollowApp(id);
    this.appTools?.close(); this.appMode = false; this.disconnect();
  }
}
module.exports = { CodexDesktop, desktopTurns, applyPatches };
