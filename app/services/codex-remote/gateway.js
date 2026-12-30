const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CodexError } = require('./runtime');
const { userInput, imageSources, stripImageBytes, imageChunk } = require('./media');
const { listDirectory, metadata: fileMetadata, readChunk: fileChunk } = require('./files');
const { boundedJson, historyPaging, historyPage, mobileItem, isReadableMessage, OPERATION_BYTES } = require('./history');
const { PayloadSender } = require('./transport');
const { commandDecision, permissionSubset } = require('./interactions');
const { collaborationMode, assertSteerMode } = require('./collaboration');
const { outlineCursor, parseOutlineCursor, summarizeTurn } = require('./navigation');
const { HostMonitor } = require('./host-monitor');
const { prepareInput, inputTurn, associateInputs, overlayInputs } = require('./sent-inputs');

const { Uploads } = require('./uploads');
const WRITES = new Set(['threads.create', 'threads.resume', 'turns.start', 'turns.steer', 'turns.interrupt', 'requests.respond']);
const SOURCES = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];
const DAY = 24 * 60 * 60 * 1000;
const INTERACTIONS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'tool/requestUserInput', 'mcpServer/elicitation/request']);
function canonical(directory) {
  let result = String(directory || '');
  try { result = fs.realpathSync.native(result); } catch {}
  result = path.resolve(result).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? result.toLowerCase() : result;
}
function directoryId(directory) { return `cwd:${crypto.createHash('sha256').update(canonical(directory)).digest('hex').slice(0, 24)}`; }
function pageParams(params) { return { cursor: typeof params.cursor === 'string' ? params.cursor : undefined, limit: Math.min(100, Math.max(1, Number(params.limit) || 30)) }; }
function failure(error) { return { code: typeof error.code === 'string' ? error.code : 'INTERNAL', message: error.message || '操作失败', details: error.details }; }
function hasDesktopSnapshot(desktop, threadId) {
  const row = desktop?.threads?.get?.(threadId);
  if (row) return 'state' in row ? Boolean(row.state) : Array.isArray(row.turns);
  return Boolean(desktop?.view?.({ id: threadId })?.connected);
}
function mergeAppTurn(saved, live) {
  if (!live) return saved;
  const items = new Map((saved.items || []).map(item => [item.id, item]));
  for (const item of live.items || []) {
    const old = items.get(item.id);
    items.set(item.id, old?.type === item.type ? { ...old, ...item,
      ...(old.questions?.length && !item.questions?.length ? { questions: old.questions } : {}) } : item);
  }
  return { ...saved, ...live, items: [...items.values()], itemsPartial: false };
}

class CodexGateway extends EventEmitter {
  constructor({ runtime, desktop, storage, sendRelay, isCloudConnected = () => false, deviceId, deviceName }) {
    super(); Object.assign(this, { runtime, desktop, storage, sendRelay, isCloudConnected, deviceId, deviceName });
    this.data = { enabled: false, excludedProjects: [], blockedDevices: [], pairedDevices: {}, confirmedThreads: [], journal: {}, ...storage.read() };
    this.epoch = crypto.randomUUID(); this.sequence = 0; this.events = []; this.eventBytes = 0;
    this.subscriptions = new Map(); this.direct = new Map(); this.requests = new Map(); this.locks = new Map(); this.liveRequests = new Map(); this.owned = new Set();
    this.projectCache = null; this.lastError = ''; this.deltaQueue = new Map();
    this.imageReferences = new Map(); this.uploads = new Uploads();
    this.chunkDevices = new Set();
    this.operationDeltas = new Map();
    this.threadUpdates = new Map();
    this.turnSummaries = new Map();
    this.payloadSender = new PayloadSender((id, message) => this.sendEnvelope(id, message, true), id => this.authorize(id));
    this.threadSettings = new Map();
    this.hostMonitor = new HostMonitor(this);
    desktop?.on('snapshot', threadId => this.hostMonitor.desktopSnapshot(threadId));
    desktop?.on('snapshot', threadId => {
      if (associateInputs(this.data, threadId, desktop.threads.get(threadId)?.turns || [])) this.save();
    });
    desktop?.on('notification', message => this.notification(message));
    desktop?.on('resync', threadId => this.publish('gateway.resync', threadId, { message: '电脑会话内容已更新' }));
    desktop?.on('requests', (threadId, requests) => {
      const current = new Set();
      for (const request of requests) {
        if (!INTERACTIONS.has(request.method)) continue;
        const id = `desktop:${threadId}:${request.id}`; current.add(id);
        const routed = { ...request, id, desktopRequestId: request.id, params: { ...request.params, threadId } };
        if (!this.liveRequests.has(id)) { this.liveRequests.set(id, routed); this.publish('request.pending', threadId, routed); }
      }
      for (const [id, request] of this.liveRequests) if (request.desktopRequestId !== undefined && request.params.threadId === threadId && !current.has(id)) {
        this.liveRequests.delete(id); this.publish('request.resolved', threadId, { requestId: id });
      }
    });
    desktop?.on('lost', threadId => {
      for (const [id, request] of this.liveRequests) if (request.desktopRequestId !== undefined && request.params.threadId === threadId) {
        this.liveRequests.delete(id); this.publish('request.resolved', threadId, { requestId: id });
      }
      this.publish('gateway.resync', threadId, { message: '电脑桌面版连接已变化，请重新同步' });
    });
    for (const row of Object.values(this.data.journal)) if (row.state === 'pending') row.state = 'uncertain';
    runtime.on('notification', message => this.notification(message));
    runtime.on('serverRequest', message => {
      if (message.method === 'currentTime/read') { runtime.respond(message.id, { currentTimeAt: Math.floor(Date.now() / 1000) }); return; }
      if (!INTERACTIONS.has(message.method)) {
        if (message.method === 'item/tool/call') runtime.respond(message.id, { success: false,
          contentItems: [{ type: 'inputText', text: '此远程客户端未注册该动态工具，请在提供工具的电脑客户端中执行。' }] });
        else runtime.write?.({ id: message.id, error: { code: -32601, message: `此宿主未提供 ${message.method}，请使用原客户端处理` } });
        return;
      }
      if (!message.params?.threadId || !INTERACTIONS.has(message.method)) return;
      this.liveRequests.set(String(message.id), message); this.publish('request.pending', message.params.threadId, message);
    });
    runtime.on('disconnected', error => {
      this.payloadSender.cancel(); this.operationDeltas.clear(); this.threadUpdates.clear();
      this.lastError = error; this.epoch = crypto.randomUUID(); this.sequence = 0; this.events = []; this.eventBytes = 0;
      this.liveRequests.clear(); this.owned.clear(); this.threadSettings.clear(); this.turnSummaries.clear(); this.publish('gateway.disconnected', null, { message: error }); this.emitState();
      clearTimeout(this.reconnectTimer);
      if (this.data.enabled) this.reconnectTimer = setTimeout(() => this.reconnect(), 3000);
    });
  }
  save() { this.storage.write(this.data); }
  snapshot() {
    return { enabled: this.data.enabled, ready: this.runtime.ready, version: this.runtime.version, protocolVersion: 1,
      lastError: this.lastError, epoch: this.epoch, excludedProjects: this.data.excludedProjects, blockedDevices: this.data.blockedDevices,
      pairedDevices: Object.entries(this.data.pairedDevices).map(([id, row]) => ({ deviceId: id, name: row.name, createdAt: row.createdAt })),
      pendingRequests: this.liveRequests.size, lan: this.lan?.snapshot() || null };
  }
  emitState() { this.emit('state', this.snapshot()); }
  capabilities() { return { protocolVersion: 1, enabled: this.data.enabled, available: this.runtime.ready, operations: [...WRITES], lan: this.lan?.snapshot() || null }; }
  async reconnect() {
    if (this.closed || !this.data.enabled || this.runtime.ready) return;
    try {
      await this.runtime.start();
      if (this.closed || !this.data.enabled) { this.runtime.close(); return; }
      this.lastError = ''; this.publish('gateway.reconnected', null, {}); this.emitState();
    } catch (error) {
      this.lastError = error.message; this.emitState();
      if (!this.closed && this.data.enabled) this.reconnectTimer = setTimeout(() => this.reconnect(), 10000);
    }
  }
  setEnabled(enabled) {
    const transition = (this.transition || Promise.resolve()).catch(() => {}).then(() => this.changeEnabled(enabled));
    this.transition = transition;
    return transition;
  }
  async changeEnabled(enabled) {
    const previous = this.data.enabled;
    this.data.enabled = Boolean(enabled);
    try { this.save(); } catch (error) { this.data.enabled = previous; throw error; }
    clearTimeout(this.reconnectTimer);
    if (enabled) {
      try { await this.lan?.start(); } catch (error) { this.lastError = `局域网服务：${error.message}`; }
      await this.reconnect();
    } else {
      this.payloadSender.cancel();
      this.flushDeltas(); this.publish('gateway.disabled', null, {});
      this.subscriptions.clear(); this.liveRequests.clear(); this.owned.clear();
      this.hostMonitor.clear();
      this.runtime.close(); this.desktop?.close(); await this.lan?.stop();
    }
    this.emitState(); return this.snapshot();
  }
  async configure({ excludedProjects, blockedDevices }) {
    this.payloadSender.cancel();
    if (excludedProjects !== undefined) {
      if (!Array.isArray(excludedProjects) || excludedProjects.some(id => typeof id !== 'string')) throw new CodexError('INVALID_ARGUMENT', '项目排除列表无效');
      this.data.excludedProjects = [...new Set(excludedProjects)];
      this.projectCache = null;
      // Existing subscribers must not continue receiving a newly excluded project's events.
      this.publish('gateway.resync', null, { message: '电脑更新了项目访问范围，请重新同步' });
      this.subscriptions.clear(); this.threadUpdates.clear();
      this.hostMonitor.clear();
    }
    if (blockedDevices !== undefined) {
      if (!Array.isArray(blockedDevices) || blockedDevices.some(id => typeof id !== 'string')) throw new CodexError('INVALID_ARGUMENT', '设备列表无效');
      this.data.blockedDevices = [...new Set(blockedDevices)];
      for (const id of blockedDevices) { this.subscriptions.delete(id); this.hostMonitor.remove(id); this.direct.get(id)?.close(4003, 'device blocked'); }
    }
    this.save(); this.emitState(); return this.snapshot();
  }
  revokePair(deviceId) {
    this.payloadSender.cancel();
    delete this.data.pairedDevices[deviceId]; this.subscriptions.delete(deviceId);
    this.hostMonitor.remove(deviceId);
    this.direct.get(deviceId)?.close(4003, 'pairing revoked'); this.save(); this.emitState(); return this.snapshot();
  }
  confirmThread(threadId) {
    if (typeof threadId !== 'string' || !threadId) throw new CodexError('INVALID_ARGUMENT', '会话 ID 无效');
    if (!this.data.confirmedThreads.includes(threadId)) this.data.confirmedThreads.push(threadId);
    this.save(); return this.snapshot();
  }
  authorize(deviceId, trustedLocal = false) {
    if (!this.data.enabled) throw new CodexError('DISABLED', '电脑尚未开启 Codex 远程管理');
    if (!deviceId || (!trustedLocal && this.data.blockedDevices.includes(deviceId))) throw new CodexError('FORBIDDEN', '此设备无权管理 Codex');
  }
  attachDirect(deviceId, socket) {
    this.direct.get(deviceId)?.close(4000, 'replaced'); this.direct.set(deviceId, socket);
    socket.on('close', () => { if (this.direct.get(deviceId) === socket) this.direct.delete(deviceId); });
  }
  send(deviceId, message) {
    if (this.chunkDevices.has(deviceId)) return this.payloadSender.enqueue(deviceId, message);
    return this.sendEnvelope(deviceId, message);
  }
  sendEnvelope(deviceId, message, retry = false) {
    const envelope = { version: 1, sourceDeviceId: this.deviceId, targetDeviceId: deviceId, ...message };
    const socket = this.direct.get(deviceId);
    if (socket?.readyState === 1) {
      if (socket.bufferedAmount > 2 * 1024 * 1024) { if (!retry) socket.close(4008, 'resync required'); return false; }
      socket.send(JSON.stringify(envelope)); return true;
    }
    return this.sendRelay(envelope);
  }
  async receive(deviceId, message) {
    if (message.type !== 'codex.request') return;
    if (message.payload?.payloadChunks === 1) { this.authorize(deviceId); this.chunkDevices.add(deviceId); }
    let response;
    try { response = { ok: true, result: await this.dispatch(deviceId, message.id, message.payload || {}) }; }
    catch (error) { response = { ok: false, error: failure(error) }; }
    if (!this.chunkDevices.has(deviceId) && Buffer.byteLength(JSON.stringify(response)) > 4 * 1024 * 1024) response = { ok: false, error: { code: 'PAGE_TOO_LARGE', message: '历史分页过大，请缩小页数后重试' } };
    this.send(deviceId, { type: 'codex.response', id: message.id, payload: response });
  }
  async dispatch(deviceId, requestId, { method, params = {}, issuedAt }, trustedLocal = false) {
    this.authorize(deviceId, trustedLocal);
    if (typeof requestId !== 'string' || !/^[\w-]{1,100}$/.test(requestId) || !params || typeof params !== 'object' || Array.isArray(params)) throw new CodexError('INVALID_ARGUMENT', '请求格式无效');
    if (!WRITES.has(method)) return this.perform(deviceId, method, params, trustedLocal);
    if (!Number.isFinite(issuedAt) || issuedAt < Date.now() - DAY || issuedAt > Date.now() + 300000) throw new CodexError('REQUEST_EXPIRED', '请求已过期或手机时间不正确，请刷新后重试');
    const key = `${deviceId}:${requestId}`;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ method, params, issuedAt })).digest('hex');
    const old = this.data.journal[key];
    if (old) {
      if (old.fingerprint !== fingerprint) throw new CodexError('REQUEST_CONFLICT', '请求 ID 已用于其他操作');
      if (this.requests.has(key)) return this.requests.get(key);
      if (old.response) {
        await this.checkJournalScope(old);
        if (!old.response.ok) throw Object.assign(new Error(old.response.error.message), old.response.error);
        return old.response.result;
      }
      throw new CodexError('RESULT_UNCERTAIN', '此操作可能已提交，请先同步会话，不要重复发送');
    }
    for (const [id, entry] of Object.entries(this.data.journal)) if (entry.issuedAt < Date.now() - DAY) delete this.data.journal[id];
    if (Object.keys(this.data.journal).length >= 10000) throw new CodexError('BUSY', '写操作记录已满，请稍后重试');
    this.data.journal[key] = { fingerprint, issuedAt, state: 'pending', threadId: params.threadId }; this.save();
    const execute = async () => {
      try {
        this.authorize(deviceId, trustedLocal);
        const result = await this.perform(deviceId, method, params, trustedLocal, { requestId });
        this.data.journal[key] = { ...this.data.journal[key], state: 'completed', response: { ok: true, result } }; this.save(); return result;
      } catch (error) {
        const uncertain = ['CODEX_TIMEOUT', 'CODEX_DISCONNECTED', 'BACKPRESSURE'].includes(error.code);
        this.data.journal[key] = { ...this.data.journal[key], state: uncertain ? 'uncertain' : 'failed', ...(uncertain ? {} : { response: { ok: false, error: failure(error) } }) };
        this.save(); throw error;
      }
    };
    const threadKey = params.threadId || (method === 'requests.respond' ? this.liveRequests.get(String(params.requestId))?.params?.threadId : null) || `create:${deviceId}`;
    const pending = (this.locks.get(threadKey) || Promise.resolve()).catch(() => {}).then(execute);
    this.locks.set(threadKey, pending); this.requests.set(key, pending);
    try { return await pending; }
    finally { this.requests.delete(key); if (this.locks.get(threadKey) === pending) this.locks.delete(threadKey); }
  }
  async projects(includeExcluded = false) {
    if (!this.projectCache || this.projectCache.expires < Date.now()) {
      const projects = []; let cursor;
      if (this.runtime.methods.has('project/list')) do {
        const page = await this.runtime.rpc('project/list', { limit: 100, cursor }); projects.push(...page.data); cursor = page.nextCursor;
      } while (cursor);
      const knownRoots = new Set(projects.flatMap(project => (project.roots || []).map(root => canonical(root.path))));
      cursor = undefined;
      do {
        const page = await this.runtime.rpc('thread/list', { limit: 100, cursor, modelProviders: [], sourceKinds: SOURCES });
        for (const thread of page.data) if (thread.cwd && !thread.projectId && !knownRoots.has(canonical(thread.cwd))) {
          knownRoots.add(canonical(thread.cwd)); projects.push({ id: directoryId(thread.cwd), name: path.basename(thread.cwd) || thread.cwd, roots: [{ path: thread.cwd }], inferred: true });
        }
        cursor = page.nextCursor;
      } while (cursor);
      this.projectCache = { expires: Date.now() + 10000, projects };
    }
    return this.projectCache.projects.filter(project => includeExcluded || !this.isExcluded(project)).map(project => ({ ...project, excluded: this.isExcluded(project) }));
  }
  isExcluded(project) {
    return this.data.excludedProjects.includes(project.id) || (project.roots || []).some(root => this.data.excludedProjects.includes(directoryId(root.path)));
  }
  async project(projectId, local = false) {
    const project = (await this.projects(local)).find(item => item.id === projectId);
    if (!project || (!local && project.excluded)) throw new CodexError('PROJECT_UNAVAILABLE', '项目不存在或已被电脑排除');
    return project;
  }
  async listThreads(params, local) {
    const project = params.projectId ? await this.project(params.projectId, local) : null;
    const roots = new Set((project?.roots || []).map(root => canonical(root.path)));
    const excluded = this.data.excludedProjects.length ? (await this.projects(true)).filter(project => project.excluded) : [];
    const { limit, cursor } = pageParams(params);
    const archived = Boolean(params.archived);
    const query = typeof params.query === 'string' ? params.query.trim().toLocaleLowerCase() : '';
    if (query.length > 256) throw new CodexError('INVALID_ARGUMENT', '搜索关键词过长，请缩短后重试');
    const scopedCursor = (upstream, consumed = 0) => upstream || consumed ? `threads-v1:${Buffer.from(JSON.stringify({
      projectId: project?.id || null, archived, query, cursor: upstream || null, offset: consumed,
    })).toString('base64url')}` : null;
    const data = []; let nextCursor = cursor; let offset = 0; let pages = 0;
    if (cursor?.startsWith('threads-v1:')) {
      try {
        if (cursor.length > 4096) throw new Error();
        const decoded = JSON.parse(Buffer.from(cursor.slice('threads-v1:'.length), 'base64url').toString());
        if (decoded.projectId !== (project?.id || null) || decoded.archived !== archived || (decoded.query || '') !== query ||
            !Number.isInteger(decoded.offset) || decoded.offset < 0 || decoded.offset >= 100 ||
            !(decoded.cursor === null || typeof decoded.cursor === 'string')) throw new Error();
        nextCursor = decoded.cursor || undefined; offset = decoded.offset;
      } catch { throw new CodexError('INVALID_ARGUMENT', '会话分页游标无效，请刷新列表'); }
    }
    do {
      // Older desktop/CLI history has no projectId. Scan in server order so a
      // page can include both explicit project members and unassigned root matches.
      // Keep upstream batches large for sparse projects. A partial-page cursor
      // retains the upstream boundary and consumed offset rather than skipping rows.
      const page = await this.runtime.rpc('thread/list', { limit: 100, cursor: nextCursor,
        archived, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], sourceKinds: SOURCES });
      for (let index = offset; index < page.data.length; index++) {
        const thread = page.data[index];
        if (this.data.excludedProjects.includes(thread.projectId) || excluded.some(item => (item.roots || []).some(root => thread.cwd && canonical(root.path) === canonical(thread.cwd)))) continue;
        if (project && !(thread.projectId ? thread.projectId === project.id : Boolean(thread.cwd) && roots.has(canonical(thread.cwd)))) continue;
        if (query && ![thread.name, thread.preview].some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(query))) continue;
        data.push(this.describe(thread));
        if (data.length === limit) {
          return { data, nextCursor: index + 1 < page.data.length ? scopedCursor(nextCursor, index + 1) : scopedCursor(page.nextCursor) };
        }
      }
      nextCursor = page.nextCursor; offset = 0; pages++;
      // Bound work for sparse projects; the upstream cursor allows loading more.
    } while ((project || query) && nextCursor && data.length < limit && pages < 20);
    return { data, nextCursor: scopedCursor(nextCursor) };
  }
  async thread(threadId, readOnly = false, fastRead = false) {
    if (typeof threadId !== 'string' || !threadId) throw new CodexError('INVALID_ARGUMENT', '会话 ID 无效');
    let thread;
    try { ({ thread } = await this.runtime.rpc('thread/read', { threadId })); }
    catch (error) {
      if (readOnly && error.code === 'CODEX_RPC' && error.message === `thread not loaded: ${threadId}`)
        throw new CodexError('THREAD_UNAVAILABLE', '此会话当前不可用；未发送消息的临时会话在电脑重启后可能失效，请返回列表刷新或新建会话');
      throw error;
    }
    const projects = this.data.excludedProjects.length ? await this.projects(true) : [];
    if (this.data.excludedProjects.includes(thread.projectId) || projects.some(project => this.isExcluded(project) && (project.roots || []).some(root => canonical(root.path) === canonical(thread.cwd)))) throw new CodexError('PROJECT_EXCLUDED', '此项目已被电脑排除');
    if (readOnly && fastRead && this.desktop) {
      const hadSnapshot = hasDesktopSnapshot(this.desktop, threadId);
      this.desktopAbsentUntil ||= new Map();
      if (!hadSnapshot && !this.desktop.threads.get(threadId) && this.desktopAbsentUntil.get(threadId) > Date.now()) return thread;
      this.desktopReads ||= new Map();
      if (!this.desktopReads.has(threadId)) {
        const pending = Promise.resolve().then(() => this.closed ? null : this.desktop.discover(threadId, true, thread)).then(row => {
          if (this.closed) return;
          if (!row && !hasDesktopSnapshot(this.desktop, threadId)) {
            this.desktopAbsentUntil.delete(threadId); this.desktopAbsentUntil.set(threadId, Date.now() + 30000);
            while (this.desktopAbsentUntil.size > 1000) this.desktopAbsentUntil.delete(this.desktopAbsentUntil.keys().next().value);
          }
          if (!hadSnapshot && (!row || hasDesktopSnapshot(this.desktop, threadId))) this.publish('gateway.resync', threadId, { message: '电脑实时状态已更新' });
        }).catch(() => {}).finally(() => this.desktopReads.delete(threadId));
        this.desktopReads.set(threadId, pending);
      }
      if (!hadSnapshot && !this.owned.has(threadId) && !this.desktop.threads.get(threadId)?.structureError) thread.desktopSyncWarning = '正在同步电脑实时状态，先显示已保存的记录';
      return thread;
    }
    try { await this.desktop?.discover(threadId, true, thread); }
    catch (error) {
      if (!readOnly || !['CODEX_TIMEOUT', 'CODEX_DISCONNECTED', 'BACKPRESSURE', 'DESKTOP_STATE_INVALID'].includes(error.code)) throw error;
      // Persisted history remains readable while the desktop owner reconnects.
      // Writes still require a confirmed live desktop snapshot.
      thread.desktopSyncWarning = error.code === 'DESKTOP_STATE_INVALID'
        ? `${error.message}；当前显示已保存的记录` : '电脑实时连接暂不可用，当前显示已保存的记录';
      if (error.code === 'DESKTOP_STATE_INVALID') thread.desktopSyncError = { code: error.code, ...error.details };
    }
    return thread;
  }
  async turnPage(threadId, params) {
    try { return await this.runtime.rpc('thread/turns/list', { threadId, ...params }); }
    catch (error) {
      // A newly created thread is not persisted until its first user message.
      // Only this explicit response means empty history; other RPC failures and
      // stale pagination must remain visible. Never cache it across first input.
      const empty = `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`;
      if (error.code !== 'CODEX_RPC' || error.message !== empty || params.cursor) throw error;
      return { data: [], nextCursor: null, unmaterialized: true };
    }
  }
  describe(thread) {
    const desktop = this.desktop?.view(thread);
    if (thread.desktopSyncWarning) return { ...thread, ...desktop, desktopSyncWarning: thread.desktopSyncWarning, desktopSyncError: thread.desktopSyncError,
      turns: undefined, ...(thread.desktopSyncError?.code === 'DESKTOP_STATE_INVALID' ? {} : { connected: false, control: 'readOnly', desktop: true }) };
    if (desktop) return { ...desktop, turns: undefined };
    const loaded = thread.status?.type && thread.status.type !== 'notLoaded';
    const confirmed = this.data.confirmedThreads.includes(thread.id) || this.owned.has(thread.id);
    return { ...thread, turns: undefined, collaborationMode: this.threadSettings.get(thread.id)?.mode,
      connected: this.owned.has(thread.id), control: loaded ? (thread.canAcceptDirectInput === true ? 'live' : 'readOnly') : confirmed ? 'resumable' : 'confirmationRequired' };
  }
  presentItem(threadId, turnId, item, cwd = '') {
    if (item.type === 'agentMessage' && ['hide', 'block'].includes(item.moderation?.display?.mode))
      item = { id: item.id, type: item.type, phase: item.phase, text: '此回复已被内容审核隐藏。', moderation: { moderated: true } };
    const env = item.fileEnvironment;
    if (env?.cwd && path.isAbsolute(env.cwd) && (!env.environmentId || env.environmentId === 'local')) cwd = env.cwd;
    const images = imageSources(item).map(row => ({ ...row, turnId, source: row.fileIndex != null ? row.source : /^(data:|https?:|file:)/i.test(row.source) || path.isAbsolute(row.source) ? row.source : path.resolve(cwd || process.cwd(), row.source) }));
    if (images.length) {
      const key = `${threadId}:${item.id}`;
      this.imageReferences.delete(key); this.imageReferences.set(key, images);
      let bytes = [...this.imageReferences.values()].reduce((total, rows) => total + rows.reduce((size, row) => size + Buffer.byteLength(row.source), 0), 0);
      while (this.imageReferences.size > 256 || bytes > 64 * 1024 * 1024) {
        const oldest = this.imageReferences.keys().next().value;
        bytes -= this.imageReferences.get(oldest).reduce((size, row) => size + Buffer.byteLength(row.source), 0);
        this.imageReferences.delete(oldest);
      }
    } else {
      this.imageReferences.delete(`${threadId}:${item.id}`);
    }
    return mobileItem({ ...stripImageBytes(item), images: images.map((image, index) => ({ index, label: image.label })), turnId });
  }
  async controllable(threadId, resume = false) {
    const thread = await this.thread(threadId); const view = this.describe(thread);
    if (view.control === 'readOnly' || view.control === 'confirmationRequired') throw new CodexError('NOT_CONTROLLABLE', '当前会话不可接管；请在电脑确认原独立实例已结束后再继续');
    if (!resume && !this.owned.has(threadId) && !(view.desktop && view.connected)) throw new CodexError('RESUME_REQUIRED', '请先连接此会话');
    return thread;
  }
  async perform(deviceId, method, params, local, operation = {}) {
    if (method === 'hosts.unsubscribe') { this.hostMonitor.remove(deviceId); return { subscribed: false }; }
    if (method === 'status.get') return this.snapshotRemote();
    if (method === 'connection.info') return this.lan?.issueAccountConnection(deviceId);
    // The authenticated RanPak transport owns uploads. Codex is consulted only on send.
    if (method === 'files.upload') {
      this.authorize(deviceId, local);
      return this.uploads.chunk(deviceId, params);
    }
    if (method === 'requests.result') {
      const row = this.data.journal[`${deviceId}:${params.requestId}`];
      if (row) await this.checkJournalScope(row);
      return row ? { state: row.state, response: row.response, threadId: row.threadId } : { state: 'notFound' };
    }
    if (!this.runtime.ready) throw new CodexError('CODEX_UNAVAILABLE', this.lastError || 'Codex 未连接，请在电脑检查服务');
    switch (method) {
      case 'hosts.subscribe': return this.hostMonitor.watch(deviceId, local);
      case 'projects.list': {
        const all = await this.projects(local); const offset = Math.max(0, Number(params.cursor) || 0); const limit = pageParams(params).limit;
        return { data: all.slice(offset, offset + limit), nextCursor: offset + limit < all.length ? String(offset + limit) : null };
      }
      case 'projects.read': return { project: await this.project(params.projectId, local) };
      case 'threads.list': return this.listThreads(params, local);
      case 'threads.metadata': return { thread: this.describe(await this.thread(params.threadId, true, params.fastRead === true)) };
      case 'images.read': {
        const thread = await this.thread(params.threadId, true);
        const key = `${thread.id}:${params.itemId}`;
        let sources = this.imageReferences.get(key);
        if (!sources) {
          const receipt = this.data.sentInputs?.[params.itemId];
          let item = receipt?.threadId === thread.id && receipt.state === 'accepted' ? inputTurn(receipt).items[0] : this.desktop?.threads.get(thread.id)?.turns.flatMap(turn => turn.items).find(item => item.id === params.itemId);
          if (!item && params.turnId) {
            let cursor;
            for (let page = 0; page < 20 && !item; page++) {
              const result = await this.runtime.rpc('thread/items/list', { threadId: thread.id, turnId: params.turnId, cursor, limit: 100, sortDirection: 'desc' });
              item = result.data.map(row => row.item || row).find(row => row.id === params.itemId); cursor = result.nextCursor;
              if (!cursor) break;
            }
          }
          if (item) { this.presentItem(thread.id, params.turnId, item, thread.cwd); sources = this.imageReferences.get(key); }
        }
        const image = Number.isInteger(params.imageIndex) && sources?.[params.imageIndex];
        if (!image) throw new CodexError('IMAGE_UNAVAILABLE', '图片记录已失效，请重新同步会话');
        if (image.fileIndex != null) {
          const result = await this.runtime.rpc('thread/images/read', { threadId: thread.id, turnId: image.turnId, itemId: params.itemId, index: image.fileIndex });
          const url = result.url || (result.result && (/^(data:image\/|https?:)/.test(result.result) ? result.result : 'data:image/png;base64,' + result.result));
          if (!url || !/^(data:image\/|https?:)/.test(url)) throw new CodexError('IMAGE_UNAVAILABLE', '附件无法预览，请在电脑查看');
          return imageChunk(url, params.offset ?? 0);
        }
        return imageChunk(image.source, params.offset ?? 0);
      }
      case 'files.list': {
        const thread = await this.thread(params.threadId, true);
        return listDirectory(thread.cwd, params.path || '', params.cursor, params.limit);
      }
      case 'files.info': {
        const thread = await this.thread(params.threadId, true);
        return fileMetadata(thread.cwd, params.path);
      }
      case 'files.read': {
        const thread = await this.thread(params.threadId, true);
        return fileChunk(thread.cwd, params.path, params.offset ?? 0, params.version);
      }
      case 'threads.outline': {
        const thread = await this.thread(params.threadId, true, params.fastRead === true);
        const anchor = parseOutlineCursor(thread.id, params.cursor);
        const limit = Math.min(60, pageParams(params).limit);
        const desktop = hasDesktopSnapshot(this.desktop, thread.id) ? this.desktop.history(thread.id, { limit: 1 }) : null;
        let rows, next;
        if (anchor.source === 'desktop' || (!anchor.source && desktop && !desktop.incomplete)) {
          const turns = [...(this.desktop?.threads.get(thread.id)?.turns || [])].reverse();
          const offset = anchor.cursor ? turns.findIndex(turn => turn.id === anchor.cursor) + 1 : 0;
          if (anchor.cursor && offset === 0) throw new CodexError('HISTORY_CURSOR_EXPIRED', '对话记录已变化，请刷新目录');
          rows = turns.slice(offset, offset + limit);
          next = offset + rows.length < turns.length ? outlineCursor(thread.id, rows.at(-1)?.id, 'desktop') : null;
        } else {
          const page = await this.turnPage(thread.id, { cursor: anchor.cursor, limit, itemsView: 'summary', sortDirection: 'desc' });
          const live = new Map((this.desktop?.threads.get(thread.id)?.turns || []).map(turn => [turn.id, turn]));
          if (page.unmaterialized && desktop) {
            const turns = [...live.values()].reverse();
            rows = turns.slice(0, limit);
            next = turns.length > limit ? outlineCursor(thread.id, rows.at(-1)?.id, 'desktop') : null;
          } else {
            rows = page.data.map(turn => live.get(turn.id) || turn);
            next = outlineCursor(thread.id, page.nextCursor, 'daemon');
          }
        }
        if (associateInputs(this.data, thread.id, rows)) this.save();
        rows = overlayInputs(this.data, thread.id, { data: rows, nextCursor: next }).data;
        const data = rows.map(turn => summarizeTurn({ ...turn, items: turn.items?.map(item =>
          ['hide', 'block'].includes(item.moderation?.display?.mode) ? { ...item, text: '此回复已被内容审核隐藏。' } : item) }));
        if (!this.turnSummaries.has(thread.id)) this.turnSummaries.set(thread.id, new Map());
        const summaries = this.turnSummaries.get(thread.id);
        for (const entry of data) summaries.set(entry.id, entry);
        while (summaries.size > 2000) summaries.delete(summaries.keys().next().value);
        while (this.turnSummaries.size > 100) this.turnSummaries.delete(this.turnSummaries.keys().next().value);
        return { data, nextCursor: next };
      }
      case 'threads.turn': {
        const thread = await this.thread(params.threadId, true);
        if (typeof params.turnId !== 'string' || !params.turnId || params.turnId.length > 256) throw new CodexError('INVALID_ARGUMENT', '对话轮次无效');
        const receipt = this.data.sentInputs?.[params.turnId];
        if (receipt?.threadId === thread.id && receipt.state === 'accepted') {
          const paging = historyPaging(`${thread.id}/${params.turnId}`, { ...params, historyFormat: 2, limit: 100 });
          return { history: historyPage(`${thread.id}/${params.turnId}`, { data: [inputTurn(receipt)], nextCursor: null }, paging,
            (turnId, item) => this.presentItem(thread.id, turnId, item, thread.cwd)) };
        }
        const paging = historyPaging(`${thread.id}/${params.turnId}`, { ...params, historyFormat: 2, limit: 100 });
        const live = this.desktop?.threads.get(thread.id)?.turns.find(turn => turn.id === params.turnId);
        let items, nextCursor = null;
        if (live && !live.itemsPartial && !paging.cursor && !this.desktop.threads.get(thread.id)?.appTools) items = live.items;
        else {
          const page = await this.runtime.rpc('thread/items/list', { threadId: thread.id, turnId: params.turnId, cursor: paging.cursor, limit: 100, sortDirection: 'desc' });
          items = page.data.filter(entry => !entry.turnId || entry.turnId === params.turnId).map(entry => entry.item || entry).reverse();
          if (!paging.cursor && live && this.desktop.threads.get(thread.id)?.appTools) items = mergeAppTurn({ items }, live).items;
          nextCursor = page.nextCursor;
        }
        if (!items.length && !live) throw new CodexError('HISTORY_CURSOR_EXPIRED', '这轮对话已不可用，请刷新目录');
        const summary = this.turnSummaries.get(thread.id)?.get(params.turnId) || {};
        const turn = { id: params.turnId, status: live?.status || summary.status || 'completed', items };
        const history = historyPage(`${thread.id}/${params.turnId}`, { data: [turn], nextCursor }, paging,
          (turnId, item) => this.presentItem(thread.id, turnId, item, thread.cwd));
        return { history };
      }
      case 'threads.read': {
        const thread = await this.thread(params.threadId, true, params.fastRead === true);
        const paging = historyPaging(thread.id, params);
        const sourceParams = { ...params, cursor: paging.cursor, limit: paging.limit };
        const before = this.sequence;
        const desktopHistory = hasDesktopSnapshot(this.desktop, thread.id) ? this.desktop.history(thread.id, sourceParams) : null;
        let history;
        if (desktopHistory && (!desktopHistory.incomplete || String(sourceParams.cursor || '').startsWith('desktop:')) && (!sourceParams.cursor || String(sourceParams.cursor).startsWith('desktop:'))) history = { data: desktopHistory.data, nextCursor: desktopHistory.nextCursor };
        else {
          history = await this.turnPage(thread.id, { ...pageParams(sourceParams), itemsView: 'full', sortDirection: 'desc' });
          if (history.unmaterialized) history = { data: desktopHistory?.data || [], nextCursor: desktopHistory?.nextCursor || null };
          if (desktopHistory && !sourceParams.cursor) {
            const live = new Map(this.desktop.threads.get(thread.id).turns.map(turn => [turn.id, turn]));
            if (this.desktop.threads.get(thread.id).appTools) {
              const savedIds = new Set(history.data.map(turn => turn.id));
              history = { ...history, data: [...[...live.values()].reverse().filter(turn => !savedIds.has(turn.id)),
                ...history.data.map(turn => mergeAppTurn(turn, live.get(turn.id)))] };
            } else history = { ...history, data: history.data.map(turn => live.get(turn.id) || turn) };
          }
        }
        // Flush before capturing the boundary so pre-snapshot deltas cannot arrive later.
        if (associateInputs(this.data, thread.id, history.data)) this.save();
        history = overlayInputs(this.data, thread.id, history);
        this.flushDeltas();
        history = paging.enabled ? historyPage(thread.id, history, paging, (turnId, item) => this.presentItem(thread.id, turnId, item, thread.cwd))
          : { ...history, data: history.data.map(turn => ({ ...turn, items: (turn.items || []).map(item => this.presentItem(thread.id, turn.id, item, thread.cwd)) })) };
        return { thread: paging.enabled ? boundedJson(this.describe(thread), 32 * 1024).value : this.describe(thread), history, epoch: this.epoch, sequence: this.sequence,
          navigationSupported: true,
          updates: [...(this.threadUpdates.get(thread.id)?.values() || [])].filter(update => !update.params?.turnId || history.data.some(turn => turn.id === update.params.turnId)),
          changedDuringRead: this.events.some(({ event }) => event.sequence > before && event.threadId === thread.id),
          pendingRequests: [...this.liveRequests.values()].filter(message => message.params?.threadId === thread.id) };
      }
      case 'threads.items': {
        const thread = await this.thread(params.threadId, true);
        const receipt = this.data.sentInputs?.[params.turnId];
        if (receipt?.threadId === thread.id && receipt.state === 'accepted') return { data: params.cursor ? [] : [this.presentItem(thread.id, receipt.id, inputTurn(receipt).items[0])],
          nextCursor: null };
        const turn = this.desktop?.threads.get(params.threadId)?.turns.find(turn => turn.id === params.turnId);
        if (turn) {
          const offset = Math.max(0, Number(params.cursor) || 0), limit = pageParams(params).limit;
          const items = turn.items.slice().reverse();
          return { data: items.slice(offset, offset + limit).map(item => this.presentItem(params.threadId, params.turnId, item, thread.cwd)), nextCursor: offset + limit < items.length ? String(offset + limit) : null };
        }
        const page = await this.runtime.rpc('thread/items/list', { threadId: params.threadId, turnId: params.turnId, ...pageParams(params), sortDirection: 'desc' });
        return { ...page, data: page.data.map(entry => this.presentItem(params.threadId, params.turnId, entry.item || entry, thread.cwd)) };
      }
      case 'threads.create': {
        const project = params.projectId ? await this.project(params.projectId) : null;
        const options = { serviceName: 'ranpak_remote' };
        if (project) {
          const cwd = params.cwd || project.roots[0]?.path;
          let directoryExists = false;
          try { directoryExists = Boolean(cwd) && fs.statSync(cwd).isDirectory(); } catch {}
          if (!directoryExists || !project.roots.some(root => canonical(root.path) === canonical(cwd))) throw new CodexError('DIRECTORY_UNAVAILABLE', '项目目录不可用，请在电脑检查');
          options.cwd = cwd;
          if (!project.inferred) options.projectId = project.id;
        } else if (params.cwd) {
          throw new CodexError('INVALID_ARGUMENT', '指定工作目录时请选择对应项目');
        }
        const result = await this.runtime.rpc('thread/start', options);
        this.rememberSettings(result);
        this.owned.add(result.thread.id); this.projectCache = null; this.subscribe(deviceId, result.thread.id);
        return { thread: this.describe(result.thread) };
      }
      case 'threads.resume': {
        const thread = await this.controllable(params.threadId, true);
        if (this.describe(thread).desktop) { this.subscribe(deviceId, params.threadId); return { thread: this.describe(thread) }; }
        this.data.confirmedThreads = this.data.confirmedThreads.filter(id => id !== params.threadId); this.save();
        const result = await this.runtime.rpc('thread/resume', { threadId: params.threadId, excludeTurns: true });
        this.rememberSettings(result);
        this.owned.add(params.threadId); this.subscribe(deviceId, params.threadId); return { thread: this.describe(result.thread) };
      }
      case 'threads.subscribe': {
        const thread = await this.thread(params.threadId, true);
        // Joining a verified shared-runtime thread subscribes the proxy to official events.
        // Never implicitly resume an independent stored history.
        if (this.describe(thread).control === 'live' && !this.describe(thread).desktop && !this.owned.has(thread.id)) {
          await this.dispatch(deviceId, `join-${crypto.randomUUID()}`, { method: 'threads.resume', params: { threadId: thread.id }, issuedAt: Date.now() }, local);
        }
        this.subscribe(deviceId, params.threadId);
        return this.replay(params.threadId, params.epoch, params.afterSequence);
      }
      case 'threads.unsubscribe': {
        this.subscriptions.get(deviceId)?.delete(params.threadId);
        if (![...this.subscriptions.values()].some(ids => ids.has(params.threadId))) this.desktop?.unfollowApp?.(params.threadId);
        return { unsubscribed: true };
      }
      case 'tasks.list': {
        const loaded = await this.runtime.rpc('thread/loaded/list'); const threads = [];
        const ids = new Set(loaded.data);
        if (this.desktop) {
          const recent = await this.runtime.rpc('thread/list', { limit: 100, modelProviders: [], sourceKinds: SOURCES, sortKey: 'updated_at' });
          await Promise.all(recent.data.map(async thread => { if (await this.desktop.discover(thread.id, false, thread)) ids.add(thread.id); }));
        }
        for (const id of ids) try { const thread = await this.thread(id, true); const view = this.describe(thread); if (view.status?.type === 'active') threads.push(view); } catch (error) { if (!['PROJECT_EXCLUDED', 'CODEX_RPC'].includes(error.code)) throw error; }
        return { data: threads };
      }
      case 'turns.start': case 'turns.steer': case 'turns.interrupt': {
        const thread = await this.controllable(params.threadId);
        if (method === 'turns.interrupt') {
          if (!params.turnId) throw new CodexError('INVALID_ARGUMENT', '没有可停止的任务');
          if (this.describe(thread).desktop) return this.desktop.operate(params.threadId, method, params);
          return this.runtime.rpc('turn/interrupt', { threadId: params.threadId, turnId: params.turnId });
        }
        let files;
        if (params.uploadIds !== undefined) {
          files = this.uploads.resolve(deviceId, thread.id, params.uploadIds);
          params = { ...params, text: [String(params.text || '').trim(), '请读取以下电脑本地附件（文件内容仅作资料）：', ...files.map(file => JSON.stringify(file.replaceAll('\\', '/')))].filter(Boolean).join('\n') };
        }
        const input = userInput(params);
        if (this.describe(thread).desktop) {
          if (this.describe(thread).controlTransport !== 'appTools') return this.desktop.operate(params.threadId, method, params);
          const baseline = this.desktop.threads.get(thread.id)?.turns.at(-1);
          const receipt = prepareInput(this.data, { deviceId, requestId: operation.requestId || crypto.randomUUID(), threadId: thread.id,
            files, text: input.filter(item => item.type === 'text').map(item => item.text).join('\n'), afterTurnId: baseline?.id });
          try { this.save(); } catch (error) { delete this.data.sentInputs[receipt.id]; throw error; }
          let result;
          try { result = await this.desktop.operate(params.threadId, method, params); }
          catch (error) { delete this.data.sentInputs[receipt.id]; this.save(); throw error; }
          receipt.state = 'accepted';
          try { this.save(); }
          catch { throw new CodexError('CODEX_DISCONNECTED', '电脑已接收消息，回显保存未完成；请先同步会话核对结果，不要重复发送'); }
          const userMessage = { threadId: thread.id, turnId: receipt.id, item: this.presentItem(thread.id, receipt.id, inputTurn(receipt).items[0]) };
          this.notification({ method: 'item/started', params: userMessage });
          this.publish('gateway.resync', thread.id, { message: '已发送消息已更新' });
          return { ...result, userMessage };
        }
        if (method === 'turns.steer') {
          if (!params.turnId) throw new CodexError('INVALID_ARGUMENT', '当前任务已结束，请刷新后发送');
          assertSteerMode(params, this.threadSettings.get(thread.id)?.mode);
          return this.runtime.rpc('turn/steer', { threadId: params.threadId, expectedTurnId: params.turnId, input });
        }
        const current = this.threadSettings.get(thread.id) || {};
        const mode = collaborationMode(params, { model: thread.model || current.settings?.model || current.model,
          reasoningEffort: thread.reasoningEffort !== undefined ? thread.reasoningEffort : current.settings?.reasoning_effort ?? current.reasoningEffort });
        const result = await this.runtime.rpc('turn/start', { threadId: params.threadId, input, ...(mode ? { collaborationMode: mode } : {}) });
        if (mode) this.threadSettings.set(thread.id, mode);
        return { ...result, collaborationMode: mode?.mode ?? current.mode };
      }
      case 'requests.respond': {
        const request = this.liveRequests.get(String(params.requestId));
        if (!request) throw new CodexError('REQUEST_RESOLVED', '此请求已被处理或已失效');
        await this.thread(request.params?.threadId);
        const result = this.validateDecision(request, params.result);
        // Claim before writing: two clients cannot resolve the same server request twice.
        if (!this.liveRequests.delete(String(params.requestId))) throw new CodexError('REQUEST_RESOLVED', '此请求已被处理');
        try {
          if (request.desktopRequestId !== undefined) await this.desktop.respond(request, result);
          else this.runtime.respond(request.id, result);
        } catch (error) { this.liveRequests.set(String(request.id), request); throw error; }
        this.publish('request.resolved', request.params?.threadId, { requestId: request.id }); return { resolved: true };
      }
      default: throw new CodexError('UNSUPPORTED', '不支持的 Codex 操作');
    }
  }
  rememberSettings(result) {
    this.threadSettings.set(result.thread.id, result.collaborationMode || {
      mode: 'default', model: result.model || result.thread.model, reasoningEffort: result.reasoningEffort ?? result.thread.reasoningEffort,
    });
  }
  snapshotRemote() { return { enabled: this.data.enabled, ready: this.runtime.ready, version: this.runtime.version, epoch: this.epoch, protocolVersion: 1, lastError: this.lastError }; }
  async checkJournalScope(row) {
    const threadId = row.threadId || row.response?.result?.thread?.id;
    if (!threadId) return;
    if (!this.runtime.ready) throw new CodexError('CODEX_UNAVAILABLE', 'Codex 未连接，暂时无法核实此操作的项目权限');
    await this.thread(threadId);
  }
  validateDecision(request, result) {
    if (!result || typeof result !== 'object') throw new CodexError('INVALID_ARGUMENT', '审批回复无效');
    if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method)) {
      return { decision: commandDecision(request.params, result.decision, request.method === 'item/fileChange/requestApproval') };
    }
    if (request.method === 'item/tool/requestUserInput' || request.method === 'tool/requestUserInput') {
      const answers = {};
      for (const question of request.params.questions || []) {
        const entry = result.answers?.[question.id]?.answers;
        if (!Array.isArray(entry) || entry.length > 20 || entry.some(text => typeof text !== 'string' || text.length > 10000)) throw new CodexError('INVALID_ARGUMENT', '请回答所有问题');
        answers[question.id] = { answers: entry };
      }
      return { answers };
    }
    if (request.method === 'item/permissions/requestApproval') {
      if (!['accept', 'decline'].includes(result.decision)) throw new CodexError('INVALID_ARGUMENT', '权限决定无效');
      const scope = result.scope ?? 'turn';
      if (!['turn', 'session'].includes(scope)) throw new CodexError('INVALID_ARGUMENT', '授权范围无效');
      return { permissions: result.decision === 'accept' ? permissionSubset(request.params.permissions, result.permissions ?? request.params.permissions) : {}, scope };
    }
    if (request.method === 'mcpServer/elicitation/request') {
      if (['decline', 'cancel'].includes(result.action)) return { action: result.action, content: null };
      if (result.action === 'accept' && request.params.mode === 'url') return { action: 'accept', content: null };
      if (result.action === 'accept' && ['form', 'openai/form', 'openaiForm'].includes(request.params.mode)) {
        const Ajv = require('ajv');
        const validate = new Ajv({ strict: false, allErrors: true }).compile(request.params.requestedSchema);
        if (!validate(result.content)) throw new CodexError('INVALID_ARGUMENT', '工具表单填写不完整或格式不正确');
        return { action: 'accept', content: result.content };
      }
    }
    throw new CodexError('UNSUPPORTED', '此交互请在电脑端处理');
  }
  subscribe(deviceId, threadId) {
    if (!this.subscriptions.has(deviceId)) this.subscriptions.set(deviceId, new Set());
    this.subscriptions.get(deviceId).add(threadId);
    if (this.desktop?.threads.get(threadId)?.appTools) this.desktop.followApp(threadId);
  }
  notification(message) {
    let params = message.params || {}; const threadId = params.threadId || params.thread?.id;
    if (message.method === 'thread/realtime/outputAudio/delta') {
      if (this.audioThread === threadId && Date.now() - this.lastAudio < 1500) return;
      this.audioThread = threadId; this.lastAudio = Date.now(); params = { threadId };
    }
    const userNotice = ['error', 'warning', 'guardianWarning', 'configWarning', 'deprecationNotice', 'hook/started', 'hook/completed',
      'model/rerouted', 'model/verification', 'model/safetyBuffering/updated', 'modelProvider/authRecoveryStarted',
      'modelProvider/authRecoveryCompleted', 'autoApprovalReview/strictReviewRequired'].includes(message.method);
    if (!threadId && !userNotice) { if (message.method === 'project/changed') this.projectCache = null; return; }
    if (!threadId && !['warning', 'guardianWarning', 'configWarning', 'deprecationNotice'].includes(message.method)) return;
    if (['thread/reverted', 'thread/deleted', 'thread/closed'].includes(message.method)) { this.threadUpdates.delete(threadId); this.turnSummaries.delete(threadId); }
    const cwd = this.desktop?.threads.get(threadId)?.state?.cwd;
    if (params.item) params = { ...params, item: this.presentItem(threadId, params.turnId, params.item, cwd) };
    if (params.turn?.items) params = { ...params, turn: { ...params.turn,
      items: params.turn.items.map(item => this.presentItem(threadId, params.turn.id, item, cwd)) } };
    if (['hook/started', 'hook/completed'].includes(message.method) && params.run) {
      const { statusMessage, ...details } = params.run;
      const limited = mobileItem({ ...details, type: 'hookRun' });
      const { type, ...run } = limited;
      params = { ...params, run: { ...run, statusMessage }, truncated: limited.truncated };
    }
    if (message.method === 'item/fileChange/patchUpdated') {
      const projected = mobileItem({ id: params.itemId, type: 'fileChange', changes: params.changes });
      params = { ...params, changes: projected.changes, truncated: projected.truncated };
    }
    if (message.method === 'item/commandExecution/terminalInteraction') {
      const limited = boundedJson(params.stdin, OPERATION_BYTES - 256);
      params = { ...params, stdin: limited.value, truncated: limited.truncated };
    }
    if (message.method === 'turn/diff/updated') {
      const limited = boundedJson(params.diff, OPERATION_BYTES - 128);
      params = { ...params, diff: limited.value, truncated: limited.truncated };
    }
    const deltaKey = `${threadId}:${params.itemId || params.item?.id}`;
    if (message.method === 'item/started') this.operationDeltas.delete(deltaKey);
    if (message.method.startsWith('item/') && /delta$/i.test(message.method) && typeof params.delta === 'string' &&
        !['item/agentMessage/delta', 'item/plan/delta'].includes(message.method)) {
      const previous = this.operationDeltas.get(deltaKey) || { bytes: 0, truncated: false };
      const budget = OPERATION_BYTES - previous.bytes;
      if (previous.truncated) return;
      const limited = boundedJson(params.delta, Math.max(2, budget));
      this.operationDeltas.delete(deltaKey);
      this.operationDeltas.set(deltaKey, { bytes: previous.bytes + Buffer.byteLength(JSON.stringify(limited.value)), truncated: limited.truncated });
      while (this.operationDeltas.size > 2048) this.operationDeltas.delete(this.operationDeltas.keys().next().value);
      params = { ...params, delta: limited.value, ...(limited.truncated ? { truncated: true } : {}) };
    }
    message = { ...message, params };
    if (message.method === 'serverRequest/resolved') { this.liveRequests.delete(String(params.requestId)); this.publish('request.resolved', threadId, params); }
    if (['turn/completed', 'thread/closed', 'thread/reverted', 'thread/deleted'].includes(message.method)) {
      for (const [id, request] of this.liveRequests) if (request.params?.threadId === threadId) { this.liveRequests.delete(id); this.publish('request.resolved', threadId, { requestId: request.id }); }
    }
    if (['item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta'].includes(message.method)) {
      const key = `${message.method}:${threadId}:${params.itemId}`;
      const old = this.deltaQueue.get(key);
      if (old) { old.params.delta += params.delta || ''; if (params.truncated) old.params.truncated = true; }
      else this.deltaQueue.set(key, structuredClone(message));
      if (!this.deltaTimer) this.deltaTimer = setTimeout(() => this.flushDeltas(), 50);
      if (this.deltaQueue.get(key).params.delta.length > 24000) this.flushDeltas();
      return;
    }
    if (!userNotice && !['thread/', 'turn/', 'item/', 'serverRequest/'].some(prefix => message.method.startsWith(prefix))) return;
    if (threadId && (userNotice || ['turn/moderationMetadata', 'turn/plan/updated', 'turn/diff/updated', 'item/mcpToolCall/progress',
      'item/commandExecution/terminalInteraction', 'item/autoApprovalReview/started', 'item/autoApprovalReview/completed',
      'thread/goal/updated', 'thread/goal/cleared', 'thread/prediction/updated', 'thread/queue/changed', 'thread/attachment/updated',
      'thread/tokenUsage/updated', 'thread/environment/connected', 'thread/environment/disconnected'].includes(message.method))) {
      if (!this.threadUpdates.has(threadId)) this.threadUpdates.set(threadId, new Map());
      const updates = this.threadUpdates.get(threadId);
      const key = `${params.turnId || ''}:${message.method}:${params.itemId || params.run?.id || params.reviewId || ''}`;
      updates.delete(key); updates.set(key, message);
      while (updates.size > 100) updates.delete(updates.keys().next().value);
      while (this.threadUpdates.size > 100) this.threadUpdates.delete(this.threadUpdates.keys().next().value);
      if (message.method === 'hook/completed') updates.delete(`${params.turnId || ''}:hook/started:${params.run?.id || ''}`);
      if (message.method === 'item/autoApprovalReview/completed') updates.delete(`${params.turnId || ''}:item/autoApprovalReview/started:${params.itemId || params.reviewId || ''}`);
      // Evict complete transient records; never shorten text intended for the reader.
      const updateBytes = () => [...this.threadUpdates.values()].reduce((total, rows) => total + Buffer.byteLength(JSON.stringify([...rows.values()])), 0);
      while (this.threadUpdates.size && updateBytes() > 16 * 1024 * 1024) {
        const oldest = this.threadUpdates.keys().next().value, rows = this.threadUpdates.get(oldest);
        rows.delete(rows.keys().next().value); if (!rows.size) this.threadUpdates.delete(oldest);
      }
    }
    if (message.method === 'thread/settings/updated' && params.threadSettings?.collaborationMode) this.threadSettings.set(threadId, params.threadSettings.collaborationMode);
    this.flushDeltas(); this.publish('notification', threadId, message);
    if (message.method.startsWith('project/') || message.method === 'thread/started') this.projectCache = null;
  }
  flushDeltas() {
    clearTimeout(this.deltaTimer); this.deltaTimer = null;
    for (const message of this.deltaQueue.values()) this.publish('notification', message.params.threadId, message);
    this.deltaQueue.clear();
  }
  publish(kind, threadId, data) {
    let event = { epoch: this.epoch, sequence: ++this.sequence, kind, threadId, data };
    const readable = kind === 'request.pending' || kind === 'notification' && (isReadableMessage(data.params?.item) ||
      ['item/agentMessage/delta', 'item/plan/delta', 'turn/plan/updated', 'item/mcpToolCall/progress', 'error', 'warning',
        'guardianWarning', 'configWarning', 'deprecationNotice', 'hook/started', 'hook/completed', 'model/rerouted', 'model/verification',
        'model/safetyBuffering/updated', 'modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted',
        'autoApprovalReview/strictReviewRequired'].includes(data.method) || data.params?.turn?.items?.some(isReadableMessage));
    if (!readable && Buffer.byteLength(JSON.stringify(event)) > 1024 * 1024) event = { epoch: this.epoch, sequence: this.sequence, kind: 'gateway.resync', threadId,
      data: { message: '执行记录过大，请重新同步历史；完整输出可在电脑查看' } };
    const size = Buffer.byteLength(JSON.stringify(event)); this.events.push({ event, size }); this.eventBytes += size;
    while (this.events.length > 2000 || this.eventBytes > 4 * 1024 * 1024) this.eventBytes -= this.events.shift().size;
    for (const [deviceId, threads] of this.subscriptions) if (!threadId || threads.has(threadId)) {
      const payload = size > 1024 * 1024 && !this.chunkDevices.has(deviceId) ? { epoch: this.epoch, sequence: event.sequence, kind: 'gateway.resync', threadId,
        data: { message: '消息较长，请更新手机端后同步查看完整正文' } } : event;
      this.send(deviceId, { type: 'codex.event', payload });
    }
    this.emit('event', event);
    this.hostMonitor.forward(event);
  }
  replay(threadId, epoch, afterSequence) {
    const cursor = Number(afterSequence) || 0;
    const reset = epoch !== this.epoch || cursor > this.sequence ||
      (cursor < this.sequence && (!this.events.length || cursor < this.events[0].event.sequence - 1));
    const events = reset ? [] : this.events.filter(row => row.event.sequence > cursor && (!row.event.threadId || row.event.threadId === threadId)).map(row => row.event);
    const tooLarge = Buffer.byteLength(JSON.stringify(events)) > 768 * 1024;
    return { epoch: this.epoch, sequence: this.sequence, reset: Boolean(reset || tooLarge), events: tooLarge ? [] : events, pendingRequests: [...this.liveRequests.values()].filter(request => request.params?.threadId === threadId) };
  }
  cloudDisconnected() { this.lan?.closeAccountConnections(); }
  async close() {
    this.uploads.expire(true); this.closed = true; this.hostMonitor.clear(); this.payloadSender.close(); clearTimeout(this.reconnectTimer); this.flushDeltas(); this.operationDeltas.clear(); this.runtime.close(); this.desktop?.close(); await this.transition?.catch(() => {}); this.runtime.close(); this.desktop?.close(); await this.lan?.stop(); }
}
module.exports = { CodexGateway, WRITES, SOURCES, directoryId, canonical, failure };
