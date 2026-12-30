const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { CodexGateway, directoryId } = require('../services/codex-remote/gateway');
const { CodexLan } = require('../services/codex-remote/lan');
const { PrivateStorage } = require('../services/codex-remote/storage');
const { CodexRuntime } = require('../services/codex-remote/runtime');
const { CodexDesktop, applyPatches } = require('../services/codex-remote/desktop');
const { desktopDiagnostics } = require('../services/codex-remote/desktop-diagnostics');

class MemoryStorage {
  constructor(data = {}) { this.data = structuredClone(data); }
  read() { return structuredClone(this.data); }
  write(data) { this.data = structuredClone(data); }
}
class FakeRuntime extends EventEmitter {
  constructor() {
    super(); this.ready = true; this.version = 'codex-cli 0.166.0'; this.calls = []; this.answers = [];
    this.methods = new Set(['project/list']);
    this.thread = { id: 'thread-1', model: 'session-model', reasoningEffort: 'high', cwd: process.cwd(), projectId: 'project-1', status: { type: 'idle' }, canAcceptDirectInput: true };
  }
  async rpc(method, params) {
    this.calls.push({ method, params });
    if (this.interceptor) { const result = await this.interceptor(method, params); if (result !== undefined) return result; }
    if (method === 'project/list') return { data: [{ id: 'project-1', name: 'Project', roots: [{ path: process.cwd() }] }], nextCursor: null };
    if (method === 'thread/list') return { data: [structuredClone(this.thread)], nextCursor: null };
    if (method === 'thread/read' || method === 'thread/resume' || method === 'thread/start') return { thread: structuredClone(this.thread) };
    if (method === 'thread/loaded/list') return { data: [this.thread.id] };
    if (method === 'thread/turns/list') return { data: [], nextCursor: null };
    return { turn: { id: 'turn-1', status: 'inProgress' } };
  }
  respond(id, result) { this.answers.push({ id, result }); }
  async start() { this.ready = true; }
  close() { this.ready = false; }
}
function fixture(data = {}, options = {}) {
  const runtime = new FakeRuntime(); const storage = new MemoryStorage({ enabled: true, ...data }); const sent = [];
  const gateway = new CodexGateway({ runtime, storage, sendRelay: message => { sent.push(message); return true; }, isCloudConnected: () => true, deviceId: 'pc', deviceName: 'Test PC', ...options });
  return { runtime, storage, gateway, sent };
}
const write = (method, params = {}) => ({ method, params, issuedAt: Date.now() });

test('fast reads return saved history before desktop discovery finishes and coalesce background discovery', async () => {
  const desktop = new CodexDesktop();
  let release; const blocked = new Promise(resolve => { release = resolve; });
  let discoveries = 0;
  desktop.discover = async () => { discoveries++; await blocked; desktop.threads.set('thread-1', { state: {}, turns: [] }); };
  const { gateway, runtime, sent } = fixture({}, { desktop });
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'saved', items: [{ id: 'answer', type: 'agentMessage', text: 'saved answer' }] }], nextCursor: null } : undefined;
  try {
    gateway.subscribe('phone', 'thread-1');
    const results = await Promise.all(['threads.read', 'threads.outline', 'threads.metadata'].map((method, index) =>
      gateway.dispatch('phone', `fast-${index}`, { method, params: { threadId: 'thread-1', limit: 1, historyFormat: 2, fastRead: true } })));
    assert.equal(discoveries, 1); assert.equal(results[0].history.data[0].items[0].text, 'saved answer');
    assert.equal(results[0].thread.control, 'readOnly'); assert.equal(results[0].thread.connected, false);
    assert.equal(runtime.calls.some(call => ['project/list', 'thread/list', 'thread/resume'].includes(call.method)), false);
    release(); await Promise.all(gateway.desktopReads.values());
    assert.equal(sent.filter(message => message.payload?.kind === 'gateway.resync').length, 1);
  } finally { release(); await gateway.close(); }
});

test('thread lists do not wait for owner discovery or scan all projects when none are excluded', async () => {
  const desktop = new CodexDesktop();
  desktop.discover = async () => { throw Error('List must not wait for desktop owners'); };
  const { gateway, runtime } = fixture({}, { desktop });
  try {
    const list = await gateway.dispatch('phone', 'fast-list', { method: 'threads.list', params: { limit: 1 } });
    assert.equal(list.data[0].id, 'thread-1');
    assert.deepEqual(runtime.calls.map(call => call.method), ['thread/list']);
    gateway.data.excludedProjects = ['project-1'];
    assert.deepEqual((await gateway.dispatch('phone', 'excluded-fast-list', { method: 'threads.list' })).data, []);
    await assert.rejects(gateway.dispatch('phone', 'excluded-fast-read', { method: 'threads.read', params: { threadId: 'thread-1', fastRead: true } }), { code: 'PROJECT_EXCLUDED' });
  } finally { await gateway.close(); }
});

test('fast reads of daemon conversations clear the pending desktop state without repeated refreshes', async () => {
  const desktop = new CodexDesktop(); let discoveries = 0;
  desktop.discover = async () => { discoveries++; return null; };
  const { gateway } = fixture({}, { desktop });
  try {
    const params = { threadId: 'thread-1', fastRead: true };
    await gateway.dispatch('phone', 'daemon-first', { method: 'threads.read', params });
    await Promise.all(gateway.desktopReads.values());
    const next = await gateway.dispatch('phone', 'daemon-second', { method: 'threads.read', params });
    assert.equal(next.thread.desktopSyncWarning, undefined); assert.equal(discoveries, 1);
    gateway.owned.add('thread-1');
    const owned = await gateway.dispatch('phone', 'daemon-owned', { method: 'threads.read', params });
    assert.equal(owned.thread.connected, true); assert.equal(owned.thread.control, 'live');
  } finally { await gateway.close(); }
});

test('read-only requests report unavailable transient threads without implicit recreation or hiding write errors', async () => {
  const { gateway, runtime } = fixture();
  runtime.interceptor = async method => { if (method === 'thread/read') throw Object.assign(new Error('thread not loaded: thread-1'), { code: 'CODEX_RPC' }); };
  try {
    for (const method of ['threads.read', 'threads.metadata', 'threads.outline', 'threads.subscribe']) {
      await assert.rejects(gateway.dispatch('phone', method.replace('.', '-'), { method, params: { threadId: 'thread-1' } }), { code: 'THREAD_UNAVAILABLE' });
    }
    await assert.rejects(gateway.thread('thread-1'), { code: 'CODEX_RPC' });
    assert.equal(runtime.calls.some(call => ['thread/start', 'thread/resume', 'turn/start'].includes(call.method)), false);
  } finally { await gateway.close(); }
});

test('unmaterialized threads have empty history and outline until their first turn, without hiding other failures', async () => {
  const { gateway, runtime } = fixture();
  let error = Object.assign(new Error('thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message'), { code: 'CODEX_RPC' });
  runtime.interceptor = async method => { if (method === 'thread/turns/list' && error) throw error; };
  const read = () => gateway.dispatch('phone', 'empty-read', { method: 'threads.read', params: { threadId: 'thread-1', limit: 1, historyFormat: 2 } });
  const outline = () => gateway.dispatch('phone', 'empty-outline', { method: 'threads.outline', params: { threadId: 'thread-1' } });
  try {
    assert.deepEqual((await read()).history, { data: [], nextCursor: null });
    assert.deepEqual(await outline(), { data: [], nextCursor: null });
    const snapshot = await gateway.dispatch('phone', 'empty-host', { method: 'hosts.subscribe' });
    assert.equal(snapshot.threads[0].turnId, '');
    assert.equal(runtime.calls.some(call => ['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(call.method)), false);
    for (const failure of [
      { code: 'CODEX_RPC', message: 'database unavailable' },
      { code: 'CODEX_TIMEOUT', message: error.message },
      { code: 'CODEX_RPC', message: error.message.replace('thread-1', 'another-thread') },
    ]) {
      error = Object.assign(new Error(failure.message), { code: failure.code });
      await assert.rejects(read(), failure); await assert.rejects(outline(), failure);
    }
    error = Object.assign(new Error('thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message'), { code: 'CODEX_RPC' });
    await assert.rejects(gateway.turnPage('thread-1', { cursor: 'old-page' }), { code: 'CODEX_RPC' });
    error = null;
    runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'first', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'first answer' }] }], nextCursor: null } : undefined;
    assert.equal((await read()).history.data[0].items[0].text, 'first answer');
    assert.equal((await outline()).data[0].id, 'first');
  } finally { await gateway.close(); }
});

test('unmaterialized daemon history preserves live desktop turns and pagination', async () => {
  const desktop = new CodexDesktop();
  const turns = [1, 2].map(id => ({ id: `live-${id}`, status: 'inProgress', items: [{ id: `answer-${id}`, type: 'agentMessage', text: `answer ${id}` }] }));
  desktop.threads.set('thread-1', { state: { turnsPagination: { olderCursor: 'not-persisted' } }, turns });
  desktop.discover = async () => null;
  desktop.view = () => ({ connected: true, control: 'live' });
  const { gateway, runtime } = fixture({}, { desktop });
  runtime.interceptor = async method => { if (method === 'thread/turns/list') throw Object.assign(new Error('thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message'), { code: 'CODEX_RPC' }); };
  try {
    const params = { threadId: 'thread-1', limit: 1, historyFormat: 2 };
    const first = await gateway.dispatch('phone', 'live-empty-read', { method: 'threads.read', params });
    assert.equal(first.history.data[0].id, 'live-2'); assert.ok(first.history.nextCursor);
    const older = await gateway.dispatch('phone', 'live-empty-older', { method: 'threads.read', params: { ...params, cursor: first.history.nextCursor } });
    assert.equal(older.history.data[0].id, 'live-1'); assert.equal(older.history.nextCursor, null);
    const outline = await gateway.dispatch('phone', 'live-empty-outline', { method: 'threads.outline', params });
    assert.equal(outline.data[0].id, 'live-2'); assert.ok(outline.nextCursor);
    const previous = await gateway.dispatch('phone', 'live-empty-outline-older', { method: 'threads.outline', params: { ...params, cursor: outline.nextCursor } });
    assert.equal(previous.data[0].id, 'live-1'); assert.equal(previous.nextCursor, null);
  } finally { await gateway.close(); }
});

test('host subscriptions expose bounded summaries and confirmations without message bodies or task operations', async () => {
  const { gateway, runtime, sent } = fixture();
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'recent', status: 'inProgress', items: [{ text: 'PRIVATE_BODY' }] }] } : undefined;
  gateway.liveRequests.set('q1', { id: 'q1', method: 'item/tool/requestUserInput', params: { threadId: 'thread-1', questions: [{ text: 'PRIVATE_QUESTION' }] } });
  const snapshot = await gateway.dispatch('phone', 'host-sub', { method: 'hosts.subscribe' });
  assert.equal(snapshot.monitorVersion, 1); assert.equal(snapshot.threads[0].turnStatus, 'inProgress');
  assert.equal(snapshot.requests[0].id, 'q1'); assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_'));
  runtime.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'old-history', status: 'completed' } } });
  assert.equal(sent.filter(message => message.payload.kind === 'host.activity' && message.payload.data.type === 'completed').length, 0);
  runtime.emit('serverRequest', { id: 'q2', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: 'PRIVATE_COMMAND' } });
  runtime.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'recent', status: 'completed' } } });
  const activities = sent.filter(message => message.payload.kind === 'host.activity');
  assert.deepEqual(activities.map(message => message.payload.data.type).filter(type => type !== 'resolved'), ['confirmation', 'completed']);
  assert.ok(!JSON.stringify(activities).includes('PRIVATE_'));
  assert.equal(runtime.calls.some(call => ['thread/resume', 'turn/start', 'turn/interrupt'].includes(call.method)), false);
  await gateway.dispatch('phone', 'host-unsub', { method: 'hosts.unsubscribe' });
  assert.equal(gateway.hostMonitor.watchers.size, 0); await gateway.close();
});
test('host observers respect excluded projects, blocked peers, lease expiry and cancellation during refresh', async () => {
  const { gateway, runtime, sent } = fixture({ excludedProjects: ['project-1'] });
  const snapshot = await gateway.dispatch('phone', 'host-excluded', { method: 'hosts.subscribe' });
  assert.deepEqual(snapshot.threads, []);
  runtime.emit('serverRequest', { id: 'secret', method: 'item/tool/requestUserInput', params: { threadId: 'thread-1' } });
  assert.equal(sent.length, 0);
  await gateway.configure({ excludedProjects: [] });
  await gateway.dispatch('phone', 'host-allowed', { method: 'hosts.subscribe' });
  const delivered = sent.filter(message => message.payload.kind === 'host.activity').length;
  gateway.hostMonitor.watchers.get('phone').expires = 0;
  runtime.emit('serverRequest', { id: 'expired', method: 'item/tool/requestUserInput', params: { threadId: 'thread-1' } });
  assert.equal(sent.filter(message => message.payload.kind === 'host.activity').length, delivered);
  await gateway.configure({ blockedDevices: ['phone'] });
  await assert.rejects(gateway.dispatch('phone', 'host-blocked', { method: 'hosts.subscribe' }), { code: 'FORBIDDEN' });
  await gateway.close();
});
function desktopProbe(timeout = 100) {
  const desktop = new CodexDesktop({ timeout }), sent = [], diagnostics = [];
  desktop.open = async () => { desktop.clientId = 'probe'; };
  desktop.request = async () => ({ handledByClientId: 'owner' });
  desktop.write = message => sent.push(message);
  desktop.on('diagnostic', row => diagnostics.push(row));
  const deliver = (change, version = 13, overrides = {}) => desktop.onMessage({ type: 'broadcast',
    method: 'thread-stream-state-changed', version, sourceClientId: 'owner', targetClientIds: ['probe'],
    params: { hostId: 'local', conversationId: 'thread-1', change }, ...overrides });
  const state = () => ({ title: 'Title', cwd: process.cwd(), requests: [], extension: { future: true },
    turnHistory: { kind: 'canonical', history: { isComplete: true, entitiesByKey: {
      recent: { turnId: 'turn-1', status: 'inProgress', turnStartedAtMs: 1, items: [
        { type: 'agentMessage', id: 'answer', text: 'Complete progress', phase: 'commentary' },
        { type: 'futureTool', id: 'future', futureData: { preserved: true } },
      ] },
    } } } });
  return { desktop, sent, diagnostics, deliver, state };
}

test('host desktop following never announces historical completions and follows active tasks without an open phone chat', async () => {
  const { desktop, deliver, state } = desktopProbe(); const { gateway, runtime, sent } = fixture({}, { desktop });
  await gateway.dispatch('phone', 'host-desktop', { method: 'hosts.subscribe' });
  await new Promise(resolve => setImmediate(resolve));
  const initial = state();
  initial.turnHistory.history.entitiesByKey.old = { turnId: 'old', status: 'completed', turnStartedAtMs: 0, items: [] };
  deliver({ type: 'snapshot', revision: 1, conversationState: initial });
  assert.equal(gateway.subscriptions.size, 0);
  assert.equal(sent.filter(message => message.payload.kind === 'host.activity' && message.payload.data.type === 'completed').length, 0);
  const finished = state(); finished.turnHistory.history.entitiesByKey.recent.status = 'completed';
  finished.turnHistory.history.entitiesByKey.next = { turnId: 'turn-2', status: 'inProgress', turnStartedAtMs: 2, items: [] };
  deliver({ type: 'snapshot', revision: 2, conversationState: finished });
  const completions = sent.filter(message => message.payload.kind === 'host.activity' && message.payload.data.type === 'completed');
  assert.equal(completions.length, 1); assert.equal(completions[0].payload.threadId, 'thread-1');
  assert.equal(completions[0].payload.data.turnId, 'turn-1');
  assert.equal(gateway.hostMonitor.running.get('thread-1'), 'turn-2');
  assert.equal(runtime.calls.some(call => call.method === 'thread/resume'), false);
  await gateway.close();
});

test('compatible desktop versions retain unknown fields and process canonical snapshots plus consecutive patches', async () => {
  for (const version of [11, 13, 99]) {
    const { desktop, deliver, diagnostics, state } = desktopProbe();
    try {
      await desktop.discover('thread-1');
      deliver({ type: 'snapshot', revision: 1, conversationState: state() }, version);
      const row = await desktop.discover('thread-1', true);
      assert.equal(desktop.view({ id: 'thread-1' }).connected, true);
      assert.equal(row.turns[0].items[1].futureData.preserved, true);
      const prefix = ['turnHistory', 'history', 'entitiesByKey', 'recent', 'items'];
      deliver({ type: 'patches', baseRevision: 1, revision: 2, extension: 'ignored', patches: [
        { op: 'replace', path: [...prefix, 0, 'text'], value: 'Updated progress' },
        { op: 'add', path: [...prefix, 2], value: { type: 'agentMessage', id: 'final', text: 'Final response' } },
        { op: 'add', path: ['newUnknownField'], value: { retained: true } },
      ] }, version);
      deliver({ type: 'patches', baseRevision: 2, revision: 3, patches: [
        { op: 'remove', path: [...prefix, 1] },
        { op: 'replace', path: ['turnHistory', 'history', 'entitiesByKey', 'recent', 'status'], value: 'completed' },
      ] }, version);
      assert.equal(row.revision, 3);
      assert.deepEqual(row.turns[0].items.map(item => item.text), ['Updated progress', 'Final response']);
      assert.equal(row.turns[0].status, 'completed'); assert.equal(row.state.newUnknownField.retained, true);
      assert.equal(diagnostics.length, 0);
    } finally { desktop.close(); }
  }
});

test('unusable desktop shapes are marked without dropping the session and recover on a valid snapshot', async () => {
  const { desktop, deliver, diagnostics, sent, state } = desktopProbe();
  await desktop.discover('thread-1');
  const waiting = desktop.discover('thread-1', true);
  await Promise.resolve(); await Promise.resolve();
  const invalid = { type: 'snapshot', revision: 1, conversationState: { turns: { secret: 'PRIVATE_BODY_SENTINEL' } } };
  deliver(invalid, 17);
  await waiting;
  for (let count = 0; count < 3; count++) {
    deliver(invalid, 17);
    assert.equal((await desktop.discover('thread-1', true)).structureError.code, 'DESKTOP_STATE_INVALID');
  }
  assert.equal(desktop.view({ id: 'thread-1', canAcceptDirectInput: true }).desktopSyncError.code, 'DESKTOP_STATE_INVALID');
  assert.equal(desktop.view({ id: 'thread-1', canAcceptDirectInput: true }).control, 'live');
  assert.equal(desktop.view({ id: 'thread-1', canAcceptDirectInput: true }).connected, true);
  assert.equal(diagnostics.length, 1); assert.equal(diagnostics[0].version, 17);
  assert.equal(diagnostics[0].location, 'state.turns');
  assert.ok(!JSON.stringify(diagnostics).includes('PRIVATE_BODY_SENTINEL'));
  assert.equal(sent.filter(message => message.type === 'broadcast').length, 1);
  assert.equal(desktop.listenerCount('snapshot'), 0); assert.equal(desktop.listenerCount('snapshotError'), 0);
  deliver({ type: 'snapshot', revision: 2, conversationState: state() }, 18);
  assert.equal((await desktop.discover('thread-1', true)).structureError, null);
  assert.equal(desktop.view({ id: 'thread-1' }).control, 'live');
  desktop.close();
});

test('invalid desktop patch batches do not commit partial edits or leak patch contents and paths', async () => {
  const { desktop, deliver, diagnostics, state } = desktopProbe();
  await desktop.discover('thread-1'); const initial = state();
  deliver({ type: 'snapshot', revision: 1, conversationState: initial });
  deliver({ type: 'patches', baseRevision: 1, revision: 2, patches: [
    { op: 'replace', path: ['title'], value: 'Must not commit' },
    { op: 'replace', path: ['PRIVATE_PATH_SENTINEL', 'body'], value: 'PRIVATE_BODY_SENTINEL' },
  ] });
  const row = desktop.threads.get('thread-1');
  assert.equal(initial.title, 'Title'); assert.equal(row.state.title, 'Title'); assert.equal(row.revision, 1);
  assert.equal(row.turns[0].items[0].text, 'Complete progress');
  assert.equal(row.structureError.code, 'DESKTOP_STATE_INVALID');
  assert.ok(!JSON.stringify(diagnostics).includes('PRIVATE_'));
  for (const patch of [
    { op: 'add', path: ['__proto__', 'polluted'], value: true }, { op: 'add', path: ['items', -1], value: true },
    { op: 'remove', path: ['items', 'length'] }, { op: 'futureOperation', path: [], value: {} },
  ]) assert.throws(() => applyPatches({ items: [] }, [patch]), { code: 'DESKTOP_STATE_INVALID' });
  assert.equal({}.polluted, undefined); desktop.close();
});

test('desktop version tolerance preserves source, target and host checks and compatible status requests', async () => {
  const { desktop, deliver, diagnostics, state, sent } = desktopProbe();
  await desktop.discover('thread-1');
  for (const overrides of [
    { sourceClientId: 'stranger' }, { targetClientIds: ['other'] },
    { params: { conversationId: 'thread-1', hostId: 'other', change: { type: 'snapshot', revision: 1, conversationState: state() } } },
  ]) deliver({ type: 'snapshot', revision: 1, conversationState: state() }, 99, overrides);
  assert.equal(desktop.threads.get('thread-1').state, null); assert.equal(diagnostics.length, 0);
  desktop.threads.get('thread-1').following = true;
  desktop.onMessage({ type: 'broadcast', method: 'thread-stream-following-status-requested', version: 99,
    sourceClientId: 'owner', params: { conversationId: 'thread-1', hostId: 'local' } });
  assert.equal(sent.at(-1).params.following, true); desktop.close();
});

test('desktop revision gaps request one fresh snapshot and retain the last usable state on timeout', async () => {
  const { desktop, deliver, diagnostics, state, sent } = desktopProbe(20);
  await desktop.discover('thread-1'); deliver({ type: 'snapshot', revision: 1, conversationState: state() });
  const gap = { type: 'patches', baseRevision: 3, revision: 4, patches: [] };
  deliver(gap); deliver(gap);
  const row = desktop.threads.get('thread-1');
  assert.equal(sent.length, 2); assert.equal(row.state.title, 'Title');
  assert.equal(desktop.view({ id: 'thread-1' }).control, 'live');
  await assert.rejects(desktop.discover('thread-1', true), { code: 'CODEX_TIMEOUT' });
  assert.equal(diagnostics.length, 0); assert.equal(sent.length, 3); assert.equal(row.resnapshotting, false);
  assert.equal(row.state.title, 'Title'); assert.equal(desktop.view({ id: 'thread-1' }).control, 'live');
  deliver({ type: 'snapshot', revision: 5, conversationState: state() }, 55);
  assert.equal((await desktop.discover('thread-1', true)).revision, 5);
  deliver({ type: 'snapshot', revision: 1, conversationState: { turns: [] } });
  assert.equal(row.revision, 5); desktop.close();
});

test('desktop structure errors retain saved history and keep inputs and approvals available', async () => {
  const { desktop, deliver } = desktopProbe(); const { gateway, runtime } = fixture({}, { desktop });
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'saved', status: 'completed',
    items: [{ type: 'agentMessage', id: 'answer', text: 'Saved final answer' }] }] } : undefined;
  await desktop.discover('thread-1');
  deliver({ type: 'snapshot', revision: 1, conversationState: { turns: [], requests: 'PRIVATE_BODY_SENTINEL' } });
  const read = await gateway.dispatch('phone', 'shape-read', { method: 'threads.read', params: { threadId: 'thread-1', limit: 1, historyFormat: 2 } });
  assert.equal(read.history.data[0].items[0].text, 'Saved final answer');
  assert.equal(read.thread.desktopSyncError.code, 'DESKTOP_STATE_INVALID'); assert.match(read.thread.desktopSyncWarning, /结构异常/);
  assert.equal(read.thread.control, 'live'); assert.equal(read.thread.connected, true);
  const start = await gateway.dispatch('phone', 'shape-start', write('turns.start', { threadId: 'thread-1', text: 'Continue session' }));
  assert.ok(start); await gateway.dispatch('phone', 'shape-resume', write('threads.resume', { threadId: 'thread-1' }));
  await desktop.respond({ method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1' } }, { decision: 'accept' });
  assert.equal(runtime.calls.some(call => ['thread/resume', 'turn/start'].includes(call.method)), false); await gateway.close();
});

test('desktop validation marks unusable history, request and item containers while accepting additional fields', async () => {
  const { desktop, deliver, diagnostics } = desktopProbe(); await desktop.discover('thread-1');
  for (const state of [null, { turns: [null] }, { turns: [{ id: 't', items: {} }] },
    { turns: [{ id: 't', items: [null] }] }, { turns: [{ id: 't', items: [{ id: 'i' }] }] },
    { turnHistory: { kind: 'new-container' } }, { turnHistory: { kind: 'canonical', history: {} } },
    { title: { secret: 'PRIVATE_SENTINEL' } }, { requests: [null] }]) {
    deliver({ type: 'snapshot', revision: 1, conversationState: state });
    assert.equal(desktop.threads.get('thread-1').structureError.code, 'DESKTOP_STATE_INVALID');
  }
  deliver({ type: 'snapshot', revision: 2, conversationState: { turns: [], future: { arbitrary: true } } }, 500);
  assert.equal(desktop.threads.get('thread-1').state.future.arbitrary, true);
  assert.ok(!JSON.stringify(diagnostics).includes('PRIVATE_SENTINEL')); desktop.close();
});

test('desktop diagnostics persist bounded metadata and rotate without recording frames or patch values', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-desktop-log-'));
  try {
    const log = desktopDiagnostics(directory), filename = path.join(directory, 'logs', 'codex-desktop-state.jsonl');
    log({ code: 'DESKTOP_STATE_INVALID', version: 13, location: 'state.turns', actualType: 'object',
      conversationState: 'PRIVATE_BODY_SENTINEL', patches: 'PRIVATE_BODY_SENTINEL', error: 'PRIVATE_BODY_SENTINEL' });
    assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).version, 13);
    assert.ok(!fs.readFileSync(filename, 'utf8').includes('PRIVATE_BODY_SENTINEL'));
    fs.writeFileSync(filename, 'x'.repeat(1024 * 1024)); log({ code: 'DESKTOP_STATE_INVALID', version: 99 });
    assert.equal(fs.statSync(`${filename}.previous`).size, 1024 * 1024);
    assert.equal(JSON.parse(fs.readFileSync(filename, 'utf8')).version, 99);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
const { userInput, imageSources, stripImageBytes, imageChunk } = require('../services/codex-remote/media');
const { listDirectory, metadata: fileMetadata, readChunk: fileChunk } = require('../services/codex-remote/files');
const { boundedJson, ITEM_BYTES, mobileItem, OPERATION_BYTES } = require('../services/codex-remote/history');
const { payloadFrames, PayloadSender } = require('../services/codex-remote/transport');
function joinedPayload(messages) {
  if (!messages[0].payload.chunked) return messages[0].payload;
  assert.equal(messages.length, messages[0].payload.count);
  return JSON.parse(messages.sort((a, b) => a.payload.index - b.payload.index).map(row => row.payload.text).join(''));
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`;

test('image input supports image-only and mixed messages, rejecting invalid or oversized attachments', () => {
  assert.deepEqual(userInput({ images: [PNG_URL] }), [{ type: 'image', url: PNG_URL, detail: 'auto' }]);
  assert.deepEqual(userInput({ text: ' describe ', images: [PNG_URL] })[0], { type: 'text', text: 'describe', text_elements: [] });
  for (const params of [{}, { images: Array(5).fill(PNG_URL) }, { images: ['file:///private.png'] },
    { images: ['data:image/png;base64,YmFk'] }, { text: 'x'.repeat(128 * 1024 + 1) },
    { images: [`data:image/png;base64,${Buffer.concat([PNG, Buffer.alloc(512 * 1024)]).toString('base64')}`] }]) {
    assert.throws(() => userInput(params), { code: 'INVALID_ARGUMENT' });
  }
});

test('start and steer forward image inputs and preserve desktop-compatible text fields', async () => {
  const { gateway, runtime } = fixture(); gateway.owned.add('thread-1');
  for (const method of ['turns.start', 'turns.steer']) {
    await gateway.dispatch('phone', method.replace('.', '-'), write(method, { threadId: 'thread-1', turnId: 'turn-1', text: 'look', images: [PNG_URL] }));
    const call = runtime.calls.findLast(row => row.method === (method === 'turns.start' ? 'turn/start' : 'turn/steer'));
    assert.deepEqual(call.params.input, userInput({ text: 'look', images: [PNG_URL] }));
  }
});

test('plan mode selects native collaboration settings without rewriting text, images or model', async () => {
  const { gateway, runtime } = fixture(); gateway.owned.add('thread-1');
  await gateway.dispatch('phone', 'turns-start', write('turns.start', { threadId: 'thread-1', text: '整理下载目录', images: [PNG_URL], planMode: true }));
  const call = runtime.calls.findLast(row => row.method === 'turn/start');
  assert.deepEqual(call.params.input, userInput({ text: '整理下载目录', images: [PNG_URL] }));
  assert.deepEqual(call.params.collaborationMode, { mode: 'plan', settings: { model: 'session-model', reasoning_effort: 'high', developer_instructions: null } });
  assert.equal(gateway.describe(runtime.thread).collaborationMode, 'plan');
  await gateway.dispatch('phone', 'turns-start-plain', write('turns.start', { threadId: 'thread-1', text: '普通请求', planMode: false }));
  assert.equal(runtime.calls.findLast(row => row.method === 'turn/start').params.input[0].text, '普通请求');
  assert.equal(runtime.calls.findLast(row => row.method === 'turn/start').params.collaborationMode.mode, 'default');
  runtime.thread.reasoningEffort = null;
  await gateway.dispatch('phone', 'turns-start-reset-effort', write('turns.start', { threadId: 'thread-1', text: '再制定计划', planMode: true }));
  assert.equal(runtime.calls.findLast(row => row.method === 'turn/start').params.collaborationMode.settings.reasoning_effort, null);
  await gateway.dispatch('phone', 'turns-start-inherit', write('turns.start', { threadId: 'thread-1', images: [PNG_URL] }));
  assert.equal(runtime.calls.findLast(row => row.method === 'turn/start').params.collaborationMode, undefined);
  assert.deepEqual(userInput({ planMode: true, images: [PNG_URL] }), [{ type: 'image', url: PNG_URL, detail: 'auto' }]);
  assert.throws(() => userInput({ planMode: true }), { code: 'INVALID_ARGUMENT' });
  await gateway.close();
});

test('steering preserves the active native mode and refuses unsupported mode changes before submission', async () => {
  const { gateway, runtime } = fixture(); gateway.owned.add('thread-1');
  await gateway.dispatch('phone', 'plan', write('turns.start', { threadId: 'thread-1', text: '制定计划', planMode: true }));
  await gateway.dispatch('phone', 'same-mode', write('turns.steer', { threadId: 'thread-1', turnId: 'turn-1', text: '补充信息', planMode: true }));
  const steer = runtime.calls.findLast(row => row.method === 'turn/steer');
  assert.equal(steer.params.input[0].text, '补充信息');
  assert.equal(steer.params.collaborationMode, undefined);
  const count = runtime.calls.filter(row => row.method === 'turn/steer').length;
  await assert.rejects(gateway.dispatch('phone', 'different-mode', write('turns.steer', { threadId: 'thread-1', turnId: 'turn-1', text: '执行', planMode: false })), { code: 'MODE_CHANGE_REQUIRES_NEW_TURN' });
  assert.equal(runtime.calls.filter(row => row.method === 'turn/steer').length, count);
  await gateway.close();
});

test('native mode uses resumed settings when thread metadata has no model and never invents a model', async () => {
  const { gateway, runtime } = fixture();
  delete runtime.thread.model; delete runtime.thread.reasoningEffort;
  runtime.interceptor = async method => method === 'thread/resume' ? { thread: runtime.thread, model: 'resumed-model', reasoningEffort: 'medium', collaborationMode: { mode: 'default', settings: { model: 'resumed-model', reasoning_effort: 'medium' } } } : undefined;
  await gateway.dispatch('phone', 'resume', write('threads.resume', { threadId: 'thread-1' }));
  await gateway.dispatch('phone', 'start', write('turns.start', { threadId: 'thread-1', text: 'plan', planMode: true }));
  assert.deepEqual(runtime.calls.findLast(row => row.method === 'turn/start').params.collaborationMode.settings, { model: 'resumed-model', reasoning_effort: 'medium', developer_instructions: null });
  gateway.threadSettings.clear();
  await assert.rejects(gateway.dispatch('phone', 'missing-model', write('turns.start', { threadId: 'thread-1', text: 'plan', planMode: true })), { code: 'MODE_UNAVAILABLE' });
  await assert.rejects(gateway.dispatch('phone', 'invalid-mode', write('turns.start', { threadId: 'thread-1', text: 'plan', planMode: 'true' })), { code: 'INVALID_ARGUMENT' });
  await gateway.close();
});

test('image metadata covers viewed, generated, MCP, function output and markdown images without carrying bytes', () => {
  const rows = [
    { type: 'imageView', path: '/tmp/preview.png' },
    { type: 'imageGeneration', result: PNG.toString('base64') },
    { type: 'mcpToolCall', result: { content: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] } },
    { type: 'functionCallOutput', output: [{ type: 'input_image', image_url: PNG_URL }] },
    { type: 'agentMessage', text: `Result ![preview](${PNG_URL})` },
  ];
  for (const row of rows) {
    assert.equal(imageSources(row).length, 1);
    assert.equal(JSON.stringify(stripImageBytes(row)).includes(PNG.toString('base64')), false);
  }
});

test('thread image reads reconstruct chunks and recheck project access, rejecting unreferenced paths', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-image-'));
  const filename = path.join(directory, 'output.png');
  const bytes = Buffer.concat([PNG, Buffer.alloc(240 * 1024, 12)]);
  fs.writeFileSync(filename, bytes);
  const { gateway, runtime } = fixture(); runtime.thread.cwd = directory;
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'turn-1', items: [{ id: 'image-1', type: 'imageView', path: 'output.png' }] }], nextCursor: null } : undefined;
  try {
    const snapshot = await gateway.dispatch('phone', 'history', { method: 'threads.read', params: { threadId: 'thread-1' } });
    assert.deepEqual(snapshot.history.data[0].items[0].images, [{ index: 0, label: 'output.png' }]);
    const params = { threadId: 'thread-1', turnId: 'turn-1', itemId: 'image-1', imageIndex: 0 };
    const read = extra => gateway.dispatch('phone', 'image', { method: 'images.read', params: { ...params, ...extra } });
    const first = await read({ offset: 0 }); const second = await read({ offset: first.nextOffset });
    assert.equal(second.nextOffset, null);
    assert.deepEqual(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(second.data, 'base64')]), bytes);
    await assert.rejects(read({ itemId: 'unknown', turnId: '', path: filename }), { code: 'IMAGE_UNAVAILABLE' });
    gateway.data.excludedProjects = ['project-1'];
    await assert.rejects(read({}), { code: 'PROJECT_EXCLUDED' });
    gateway.data.excludedProjects = []; fs.unlinkSync(filename);
    await assert.rejects(read({}), { code: 'IMAGE_UNAVAILABLE' });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('thread files browse and read arbitrary paths with stable chunk versions and session authorization', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-files-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-files-external-'));
  fs.mkdirSync(path.join(directory, 'artwork'));
  const bytes = Buffer.alloc(250 * 1024 + 17, 23);
  fs.writeFileSync(path.join(directory, 'artwork', 'notes.md'), bytes);
  fs.writeFileSync(path.join(directory, 'bundle.zip'), Buffer.from('PK\x03\x04'));
  const externalFile = path.join(outside, '外部结果.md');
  fs.writeFileSync(externalFile, 'external result');
  const { gateway, runtime } = fixture(); runtime.thread.cwd = directory;
  try {
    const list = extra => gateway.dispatch('phone', 'files-list', { method: 'files.list', params: { threadId: 'thread-1', ...extra } });
    const root = await list({});
    assert.equal(root.folder.type, 'directory');
    assert.equal(root.folder.path, fs.realpathSync.native(directory).split(path.sep).join('/'));
    assert.deepEqual(root.data.map(row => [row.name, row.type]), [['artwork', 'directory'], ['bundle.zip', 'file']]);
    const folder = await list({ path: 'artwork' });
    const info = folder.data[0];
    assert.equal(info.mimeType, 'text/markdown');
    const read = extra => gateway.dispatch('phone', 'files-read', { method: 'files.read', params: { threadId: 'thread-1', path: info.path, ...extra } });
    const first = await read({ offset: 0, version: info.version });
    const second = await read({ offset: first.nextOffset, version: info.version });
    assert.equal(second.nextOffset, null);
    assert.deepEqual(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(second.data, 'base64')]), bytes);
    const external = await list({ path: outside });
    assert.equal(external.data[0].name, '外部结果.md');
    const outsideInfo = external.data[0];
    const externalRead = await read({ path: outsideInfo.path, offset: 0, version: outsideInfo.version });
    assert.equal(Buffer.from(externalRead.data, 'base64').toString(), 'external result');
    assert.equal(fileMetadata(directory, path.relative(directory, externalFile)).path, outsideInfo.path);
    assert.equal(fileMetadata(directory, require('node:url').pathToFileURL(externalFile).href).path, outsideInfo.path);
    assert.equal(fileMetadata(path.join(directory, 'deleted-cwd'), externalFile).path, outsideInfo.path);
    assert.equal(fileMetadata(directory, __filename).name, path.basename(__filename));
    assert.equal(fileMetadata(directory, path.parse(outside).root).parentPath, null);
    if (process.platform === 'win32') assert.equal(fileMetadata(directory, '/' + externalFile.replaceAll('\\', '/')).path, outsideInfo.path);
    fs.symlinkSync(outside, path.join(directory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await list({ path: 'linked' })).data[0].path, outsideInfo.path);
    await assert.rejects(fileChunk(directory, info.path, 0, 'stale-version'), { code: 'FILE_CHANGED' });
    gateway.data.excludedProjects = ['project-1'];
    await assert.rejects(list({}), { code: 'PROJECT_EXCLUDED' });
    await assert.rejects(list({ path: outside }), { code: 'PROJECT_EXCLUDED' });
  } finally { await gateway.close(); fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('inline output reads and image offsets are bounded', async () => {
  const result = await imageChunk(PNG_URL, 0);
  assert.deepEqual(Buffer.from(result.data, 'base64'), PNG);
  assert.equal(result.mimeType, 'image/png');
  for (const offset of [-1, .5, 20 * 1024 * 1024 + 1]) await assert.rejects(imageChunk(PNG_URL, offset), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(imageChunk('data:image/png;base64,YmFk', 0), { code: 'IMAGE_UNAVAILABLE' });
});

test('untrusted operation names, disabled and blocked devices are rejected', async () => {
  const { gateway } = fixture({ blockedDevices: ['blocked'] });
  await assert.rejects(gateway.dispatch('blocked', 'r', { method: 'status.get' }), { code: 'FORBIDDEN' });
  await assert.rejects(gateway.dispatch('phone', 'r', { method: 'command/exec' }), { code: 'UNSUPPORTED' });
  gateway.data.enabled = false;
  await assert.rejects(gateway.dispatch('phone', 'r', { method: 'status.get' }), { code: 'DISABLED' });
});
test('project discovery includes all providers and retains official projects and loose cwd roots', async () => {
  const { runtime, gateway } = fixture();
  runtime.interceptor = async method => method === 'thread/list' ? { data: [{ id: 'other', cwd: path.join(process.cwd(), 'other'), projectId: null }], nextCursor: null } : undefined;
  const projects = await gateway.projects();
  assert.equal(projects[0].id, 'project-1'); assert.equal(projects[1].id, directoryId(path.join(process.cwd(), 'other')));
  assert.deepEqual(runtime.calls.find(call => call.method === 'thread/list').params.modelProviders, []);
});
function threadListingFixture(rows, options = {}) {
  const state = fixture(options);
  const roots = [{ path: process.cwd() }, { path: path.join(process.cwd(), 'second-root') }];
  state.gateway.projectCache = { expires: Date.now() + 60000, projects: [
    { id: 'project-1', roots }, { id: 'project-2', roots: [{ path: path.join(process.cwd(), 'other-root') }] },
  ] };
  state.runtime.interceptor = async (method, params) => {
    if (method !== 'thread/list') return;
    let filtered = rows.filter(row => Boolean(row.archived) === params.archived);
    if (Object.hasOwn(params, 'projectId')) filtered = filtered.filter(row => row.projectId === params.projectId);
    if (params.cwd) filtered = filtered.filter(row => params.cwd.includes(row.cwd));
    const offset = params.cursor ? Number(params.cursor.slice('offset-'.length)) : 0;
    return { data: filtered.slice(offset, offset + params.limit), nextCursor: offset + params.limit < filtered.length ? `offset-${offset + params.limit}` : null };
  };
  return { ...state, roots };
}

test('project thread listing includes unassigned history across roots while preserving explicit ownership and server order', async () => {
  const cwd = process.cwd();
  const { gateway, runtime } = threadListingFixture([
    { id: 'legacy-main', projectId: null, cwd },
    { id: 'other-project', projectId: 'project-2', cwd },
    { id: 'explicit', projectId: 'project-1', cwd: path.join(cwd, 'worktree') },
    { id: 'legacy-second', cwd: path.join(cwd, 'second-root', '.') },
    { id: 'unrelated', projectId: null, cwd: path.join(cwd, 'elsewhere') },
  ]);
  const result = await gateway.dispatch('phone', 'list', { method: 'threads.list', params: { projectId: 'project-1' } });
  assert.deepEqual(result.data.map(row => row.id), ['legacy-main', 'explicit', 'legacy-second']);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(runtime.calls[0].params.modelProviders, []);
  assert.equal(runtime.calls[0].params.sortKey, 'updated_at');
});

test('project pagination fills sparse pages without dropping or repeating matching history', async () => {
  const cwd = process.cwd();
  const { gateway } = threadListingFixture([
    { id: 'outside-1', cwd: path.join(cwd, 'elsewhere') },
    { id: 'first', cwd },
    { id: 'outside-2', projectId: 'project-2', cwd },
    { id: 'second', cwd: path.join(cwd, 'second-root') },
    { id: 'third', projectId: 'project-1', cwd },
  ]);
  const first = await gateway.dispatch('phone', 'first-page', { method: 'threads.list', params: { projectId: 'project-1', limit: 2 } });
  assert.deepEqual(first.data.map(row => row.id), ['first', 'second']);
  assert.equal(typeof first.nextCursor, 'string');
  const second = await gateway.dispatch('phone', 'second-page', { method: 'threads.list', params: { projectId: 'project-1', limit: 2, cursor: first.nextCursor } });
  assert.deepEqual(second.data.map(row => row.id), ['third']);
  assert.equal(second.nextCursor, null);
});

test('sparse project history crosses upstream pages and partial cursors stay scoped to the project and archive', async () => {
  const cwd = process.cwd();
  const rows = Array.from({ length: 203 }, (_, index) => ({ id: `thread-${index}`, cwd: path.join(cwd, 'elsewhere') }));
  for (const index of [1, 101, 202]) rows[index].cwd = cwd;
  const { gateway, runtime } = threadListingFixture(rows);
  const first = await gateway.dispatch('phone', 'first', { method: 'threads.list', params: { projectId: 'project-1', limit: 2 } });
  assert.deepEqual(first.data.map(row => row.id), ['thread-1', 'thread-101']);
  assert.equal(runtime.calls.length, 2);
  const second = await gateway.dispatch('phone', 'second', { method: 'threads.list', params: { projectId: 'project-1', limit: 2, cursor: first.nextCursor } });
  assert.deepEqual(second.data.map(row => row.id), ['thread-202']);
  assert.equal(second.nextCursor, null);
  for (const params of [{ projectId: 'project-2' }, { projectId: 'project-1', archived: true }]) {
    await assert.rejects(gateway.dispatch('phone', 'wrong-scope', { method: 'threads.list', params: { ...params, cursor: first.nextCursor } }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(gateway.dispatch('phone', 'bad-cursor', { method: 'threads.list', params: { projectId: 'project-1', cursor: 'threads-v1:invalid' } }), { code: 'INVALID_ARGUMENT' });
});

test('legacy history respects archive selection and excluded project roots', async () => {
  const cwd = process.cwd();
  const { gateway } = threadListingFixture([
    { id: 'active', cwd }, { id: 'archived', cwd, archived: true },
    { id: 'blocked-owner', cwd, projectId: 'project-2' },
    { id: 'blocked-root', projectId: null, cwd: path.join(cwd, 'other-root') },
  ], { excludedProjects: ['project-2'] });
  const active = await gateway.dispatch('phone', 'active', { method: 'threads.list', params: { projectId: 'project-1' } });
  assert.deepEqual(active.data.map(row => row.id), ['active']);
  const archived = await gateway.dispatch('phone', 'archived', { method: 'threads.list', params: { projectId: 'project-1', archived: true } });
  assert.deepEqual(archived.data.map(row => row.id), ['archived']);
  const all = await gateway.dispatch('phone', 'all', { method: 'threads.list' });
  assert.deepEqual(all.data.map(row => row.id), ['active']);
});

test('global search scans older pages across projects, preserves paging and excludes blocked history', async () => {
  const rows = Array.from({ length: 203 }, (_, index) => ({ id: `thread-${index}`, name: 'unrelated', projectId: 'project-1' }));
  rows[1] = { id: 'first', name: 'Needle title', projectId: 'project-1' };
  rows[101] = { id: 'second', preview: 'a NEEDLE summary', projectId: 'project-2' };
  rows[102] = { id: 'blocked', name: 'needle', projectId: 'blocked-project' };
  rows[202] = { id: 'third', name: 'needle', projectId: null };
  const { gateway } = threadListingFixture(rows, { excludedProjects: ['blocked-project'] });
  const first = await gateway.dispatch('phone', 'search-first', { method: 'threads.list', params: { query: ' needle ', limit: 2 } });
  assert.deepEqual(first.data.map(row => row.id), ['first', 'second']);
  const second = await gateway.dispatch('phone', 'search-next', { method: 'threads.list', params: { query: 'needle', limit: 2, cursor: first.nextCursor } });
  assert.deepEqual(second.data.map(row => row.id), ['third']);
  assert.equal(second.nextCursor, null);
  await assert.rejects(gateway.dispatch('phone', 'search-scope', { method: 'threads.list', params: { query: 'different', cursor: first.nextCursor } }), { code: 'INVALID_ARGUMENT' });
});

test('projectless creation delegates defaults without requiring projects or allowing an arbitrary directory', async () => {
  const { runtime, gateway } = fixture();
  runtime.interceptor = async method => {
    if (method === 'project/list') throw new Error('project discovery must not be required');
    if (method === 'thread/start') return { thread: { id: 'projectless', cwd: os.homedir(), status: { type: 'idle' }, canAcceptDirectInput: true } };
  };
  const result = await gateway.dispatch('phone', 'create-loose', write('threads.create'));
  assert.equal(result.thread.id, 'projectless');
  assert.equal(result.thread.connected, true);
  assert.deepEqual(runtime.calls, [{ method: 'thread/start', params: { serviceName: 'ranpak_remote' } }]);
  await assert.rejects(gateway.dispatch('phone', 'create-cwd', write('threads.create', { cwd: process.cwd() })), { code: 'INVALID_ARGUMENT' });
});

test('excluded project cannot be read, resumed, listed or receive further subscribed events', async () => {
  const { gateway, sent } = fixture();
  gateway.subscribe('phone', 'thread-1');
  await gateway.configure({ excludedProjects: ['project-1'] });
  await assert.rejects(gateway.dispatch('phone', 'read', { method: 'threads.read', params: { threadId: 'thread-1' } }), { code: 'PROJECT_EXCLUDED' });
  const list = await gateway.dispatch('phone', 'list', { method: 'threads.list' }); assert.equal(list.data.length, 0);
  const count = sent.length; gateway.publish('notification', 'thread-1', { private: true }); assert.equal(sent.length, count);
});
test('independent sessions require PC confirmation; subagents with no direct input stay read only', async () => {
  const { runtime, gateway } = fixture(); runtime.thread.status.type = 'notLoaded'; runtime.thread.canAcceptDirectInput = null;
  await assert.rejects(gateway.dispatch('phone', 'r1', write('threads.resume', { threadId: 'thread-1' })), { code: 'NOT_CONTROLLABLE' });
  gateway.confirmThread('thread-1'); await gateway.dispatch('phone', 'r2', write('threads.resume', { threadId: 'thread-1' }));
  assert.equal(runtime.calls.filter(call => call.method === 'thread/resume').length, 1);
  assert.equal(gateway.data.confirmedThreads.includes('thread-1'), false);
  runtime.thread.status.type = 'active'; runtime.thread.canAcceptDirectInput = false;
  await assert.rejects(gateway.dispatch('phone', 'r3', write('turns.start', { threadId: 'thread-1', text: 'do work' })), { code: 'NOT_CONTROLLABLE' });
});

test('subscriptions join only verified shared threads; unknown direct-input capability remains read only', async () => {
  const { runtime, gateway } = fixture();
  await gateway.dispatch('phone', 'shared', { method: 'threads.subscribe', params: { threadId: 'thread-1' } });
  assert.equal(runtime.calls.filter(call => call.method === 'thread/resume').length, 1);
  assert.equal(gateway.owned.has('thread-1'), true);
  gateway.owned.clear(); runtime.thread.status.type = 'notLoaded';
  await gateway.dispatch('phone', 'stored', { method: 'threads.subscribe', params: { threadId: 'thread-1' } });
  runtime.thread.status.type = 'active'; delete runtime.thread.canAcceptDirectInput;
  await gateway.dispatch('phone', 'unknown', { method: 'threads.subscribe', params: { threadId: 'thread-1' } });
  assert.equal(runtime.calls.filter(call => call.method === 'thread/resume').length, 1);
  assert.equal(gateway.describe(runtime.thread).control, 'readOnly');
});

test('desktop-owned sessions expose live history and forward writes and approvals to the original owner', async () => {
  const desktop = new CodexDesktop(); const calls = [];
  const state = { id: 'thread-1', cwd: process.cwd(), title: 'Desktop thread', threadSource: 'user',
    threadRuntimeStatus: { type: 'active' }, latestCollaborationMode: { mode: 'default', settings: { model: 'existing-model' } },
    turnHistory: { kind: 'canonical', history: { isComplete: true, entitiesByKey: { recent: { turnId: 'live-turn', status: 'inProgress', turnStartedAtMs: 1,
      items: [{ id: 'answer', type: 'agentMessage', text: 'streaming' }] } } } }, requests: [] };
  const snapshot = () => desktop.onMessage({ type: 'broadcast', method: 'thread-stream-state-changed', version: 11,
    sourceClientId: 'desktop-owner', params: { conversationId: 'thread-1', hostId: 'local', change: { type: 'snapshot', revision: 1, conversationState: structuredClone(state) } } });
  desktop.open = async () => { desktop.clientId = 'gateway-client'; };
  desktop.request = async (method, params, target) => {
    calls.push({ method, params, target });
    return { handledByClientId: 'desktop-owner', result: method === 'thread-owner-discovery' ? {} : { result: { turn: { id: 'live-turn' } } } };
  };
  desktop.write = message => { if (message.type === 'broadcast' && message.params.following) queueMicrotask(snapshot); };
  const { gateway, runtime, sent } = fixture({}, { desktop });
  runtime.thread.status.type = 'notLoaded'; runtime.thread.canAcceptDirectInput = null;
  try {
    await gateway.dispatch('phone', 'subscribe', { method: 'threads.subscribe', params: { threadId: 'thread-1' } });
    const read = await gateway.dispatch('phone', 'read', { method: 'threads.read', params: { threadId: 'thread-1' } });
    assert.equal(read.thread.control, 'live'); assert.equal(read.thread.connected, true); assert.equal(read.thread.status.type, 'active');
    assert.equal(read.history.data[0].id, 'live-turn'); assert.equal(read.history.data[0].items[0].text, 'streaming');
    for (const method of ['turns.start', 'turns.steer', 'turns.interrupt']) {
      await gateway.dispatch('phone', method.replace('.', '-'), write(method, { threadId: 'thread-1', turnId: 'live-turn', text: 'hello', images: [PNG_URL] }));
    }
    const start = calls.find(call => call.method === 'thread-follower-start-turn');
    assert.equal(start.target, 'desktop-owner'); assert.equal(start.params.turnStart.request.threadId, 'thread-1');
    // The desktop continuation detector reads text_elements before the server normalizes input.
    const hasContinuation = input => input.some(item => item.type === 'text' && item.text_elements.some(element => element.placeholder === 'aeon-continuation'));
    assert.equal(hasContinuation(start.params.turnStart.request.input), false);
    assert.equal(start.params.turnStart.request.input[0].text, 'hello');
    assert.equal(start.params.turnStart.request.input[1].url, PNG_URL);
    assert.deepEqual(start.params.turnStart.context, { inheritThreadSettings: true });
    for (const enabled of [true, false]) {
      const result = await gateway.dispatch('phone', `native-plan-${enabled}`, write('turns.start', { threadId: 'thread-1', text: '古诗阅读计划', planMode: enabled }));
      const request = calls.findLast(call => call.method === 'thread-follower-start-turn').params.turnStart;
      assert.equal(request.request.input[0].text, '古诗阅读计划');
      assert.deepEqual(request.request.collaborationMode, { mode: enabled ? 'plan' : 'default', settings: { model: 'existing-model', reasoning_effort: null, developer_instructions: null } });
      assert.deepEqual(request.context, { inheritThreadSettings: true });
      assert.equal(result.collaborationMode, enabled ? 'plan' : 'default');
    }
    const steer = calls.find(call => call.method === 'thread-follower-steer-turn');
    assert.equal(steer.target, 'desktop-owner'); assert.ok(steer.params.restoreMessage.context);
    assert.equal(hasContinuation(steer.params.input), false);
    assert.equal(hasContinuation(steer.params.restoreMessage.input), false);
    assert.equal(steer.params.input[1].url, PNG_URL);
    assert.equal(steer.params.restoreMessage.input[1].url, PNG_URL);
    await assert.rejects(gateway.dispatch('phone', 'switch-active-mode', write('turns.steer', { threadId: 'thread-1', turnId: 'live-turn', text: '切换计划模式', planMode: true })), { code: 'MODE_CHANGE_REQUIRES_NEW_TURN' });
    assert.equal(calls.find(call => call.method === 'thread-follower-interrupt-turn').params.expectedTurnId, 'live-turn');
    const before = calls.length;
    await assert.rejects(gateway.dispatch('phone', 'stale-steer', write('turns.steer', { threadId: 'thread-1', turnId: 'old-turn', text: 'hello' })), { code: 'INVALID_ARGUMENT' });
    assert.equal(calls.length, before);
    desktop.emit('requests', 'thread-1', [{ id: 42, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'live-turn' } }]);
    const request = [...gateway.liveRequests.values()][0];
    await gateway.dispatch('phone', 'approve', write('requests.respond', { requestId: request.id, result: { decision: 'decline' } }));
    const approval = calls.find(call => call.method === 'thread-follower-command-approval-decision');
    assert.deepEqual(approval.params, { conversationId: 'thread-1', requestId: 42, decision: 'decline' });
    assert.equal(approval.target, 'desktop-owner');
    assert.equal(runtime.calls.some(call => ['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(call.method)), false);
    desktop.onMessage({ type: 'broadcast', method: 'thread-stream-state-changed', version: 11, sourceClientId: 'desktop-owner',
      params: { conversationId: 'thread-1', hostId: 'local', change: { type: 'patches', baseRevision: 1, revision: 2,
        patches: [{ op: 'replace', path: ['turnHistory', 'history', 'entitiesByKey', 'recent', 'items', 0, 'text'], value: 'updated stream' }] } } });
    assert.equal(desktop.history('thread-1', {}).data[0].items[0].text, 'updated stream');
    assert.ok(sent.some(message => message.payload?.data?.params?.item?.text === 'updated stream'));
    desktop.threads.clear();
    await gateway.dispatch('phone', 'resume-desktop', write('threads.resume', { threadId: 'thread-1' }));
    assert.equal(runtime.calls.some(call => call.method === 'thread/resume'), false);
  } finally { await gateway.close(); }
});

test('desktop disconnects preserve uncertain write results and patches reject prototype paths', async () => {
  const desktop = new CodexDesktop(); const { gateway, runtime } = fixture({}, { desktop });
  runtime.thread.status.type = 'notLoaded'; runtime.thread.canAcceptDirectInput = null;
  desktop.discover = async () => ({ owner: 'original' });
  desktop.view = thread => ({ ...thread, control: 'live', connected: true, desktop: true });
  desktop.operate = async () => { throw Object.assign(new Error('owner disconnected after submission'), { code: 'CODEX_DISCONNECTED' }); };
  const request = write('turns.start', { threadId: 'thread-1', text: 'once only' });
  try {
    await assert.rejects(gateway.dispatch('phone', 'once', request), { code: 'CODEX_DISCONNECTED' });
    assert.equal(gateway.data.journal['phone:once'].state, 'uncertain');
    await assert.rejects(gateway.dispatch('phone', 'once', request), { code: 'RESULT_UNCERTAIN' });
    assert.equal(runtime.calls.some(call => call.method === 'turn/start'), false);
    assert.throws(() => applyPatches({}, [{ op: 'add', path: ['__proto__', 'polluted'], value: true }]));
    assert.equal({}.polluted, undefined);
  } finally { await gateway.close(); }
});

test('history snapshots flush earlier deltas and mark changes during their RPC', async () => {
  const { runtime, gateway, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  runtime.interceptor = async method => {
    if (method === 'thread/turns/list') {
      runtime.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'answer', delta: 'hello' } });
      return { data: [], nextCursor: null };
    }
  };
  const snapshot = await gateway.dispatch('phone', 'snapshot', { method: 'threads.read', params: { threadId: 'thread-1' } });
  assert.equal(snapshot.changedDuringRead, true);
  assert.equal(snapshot.epoch, gateway.epoch);
  assert.equal(snapshot.sequence, sent.at(-1).payload.sequence);
  assert.equal(gateway.deltaQueue.size, 0);
});

test('large history splits inside one turn by encoded bytes, keeping final output and every item across pages', async () => {
  const { runtime, gateway, sent } = fixture();
  const items = [{ id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'work' }] },
    ...Array.from({ length: 24 }, (_, index) => ({ id: `operation-${index}`, type: 'commandExecution', command: 'build', aggregatedOutput: '\0中文'.repeat(40000), status: 'completed' })),
    { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'x'.repeat(5 * 1024 * 1024) + 'final result' }];
  const turn = { id: 'large-turn', status: 'completed', items };
  runtime.interceptor = async (method, params) => method === 'thread/turns/list' ? { data: [turn], nextCursor: null }
    : method === 'thread/read' ? { thread: { ...runtime.thread, id: params.threadId } } : undefined;
  const seen = []; let cursor, pages = 0;
  try {
    do {
      const start = sent.length;
      await gateway.receive('phone', { type: 'codex.request', id: `large-${pages}`, payload: { payloadChunks: 1, method: 'threads.read', params: { threadId: 'thread-1', historyFormat: 2, limit: 10, cursor } } });
      await gateway.payloadSender.drain('phone');
      const frames = sent.slice(start);
      const response = joinedPayload(frames);
      assert.equal(response.ok, true);
      assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) < 1024 * 1024));
      const page = response.result.history;
      for (const item of page.data.flatMap(row => row.items).filter(item => item.type === 'commandExecution')) {
        assert.equal(item.truncated, true); assert.ok(Buffer.byteLength(JSON.stringify(item)) <= OPERATION_BYTES);
      }
      if (!pages) {
        const final = page.data[0].items.at(-1);
        assert.equal(final.id, 'final'); assert.equal(final.phase, 'final_answer'); assert.notEqual(final.truncated, true);
        assert.equal(final.text, items.at(-1).text);
        await assert.rejects(gateway.dispatch('phone', 'wrong-thread', { method: 'threads.read', params: { threadId: 'different', cursor: page.nextCursor, historyFormat: 2 } }), { code: 'INVALID_ARGUMENT' });
      }
      seen.push(...page.data.flatMap(row => row.items.slice().reverse().map(item => item.id)));
      cursor = page.nextCursor; pages++;
      assert.ok(pages < 30);
    } while (cursor);
    assert.ok(pages > 1);
    assert.deepEqual(seen, items.slice().reverse().map(item => item.id));
    assert.equal(items.at(-1).text.length, 5 * 1024 * 1024 + 'final result'.length);
  } finally { await gateway.close(); }
});

test('only operation details are bounded; progress, answers, plans and user messages stay intact', () => {
  const text = '\0💎中文'.repeat(100000);
  for (const type of ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'reasoning']) {
    const item = { id: 'operation', type, text, aggregatedOutput: text };
    const projected = mobileItem(item);
    assert.equal(projected.truncated, true); assert.equal(projected.id, item.id);
    assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= OPERATION_BYTES);
    assert.equal(item.text, text);
  }
  for (const type of ['agentMessage', 'plan', 'userMessage']) {
    for (const phase of ['commentary', 'final_answer', undefined]) {
      const item = { id: 'readable', type, phase, text };
      assert.deepEqual(mobileItem(item), item);
    }
  }
});

test('operation deltas have a cumulative budget and completed snapshots retain the latest output', async () => {
  const { runtime, gateway, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  try {
    for (let index = 0; index < 100; index++) runtime.emit('notification', {
      method: 'item/commandExecution/outputDelta', params: { threadId: 'thread-1', itemId: 'command', delta: '\0💎中文'.repeat(1000) },
    });
    gateway.flushDeltas();
    const deltas = sent.map(row => row.payload.data.params);
    assert.ok(deltas.some(params => params.truncated));
    assert.ok(deltas.reduce((size, params) => size + Buffer.byteLength(JSON.stringify(params.delta)), 0) <= OPERATION_BYTES);
    const output = 'x'.repeat(200000) + 'last output';
    runtime.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn', items: [
      { id: 'command', type: 'commandExecution', aggregatedOutput: output },
      { id: 'progress', type: 'agentMessage', phase: 'commentary', text: output },
    ] } } });
    const items = sent.at(-1).payload.data.params.turn.items;
    assert.equal(items[0].truncated, true); assert.ok(items[0].aggregatedOutput.endsWith('last output'));
    assert.equal(items[1].text, output); assert.notEqual(items[1].truncated, true);
  } finally { await gateway.close(); }
});

test('long readable live events are chunked in order before subsequent events and replay detects eviction', async () => {
  const { runtime, gateway, sent } = fixture(); gateway.subscribe('phone', 'thread-1'); gateway.chunkDevices.add('phone');
  try {
    const text = '💎中文\0'.repeat(350000);
    runtime.emit('notification', { method: 'item/completed', params: { threadId: 'thread-1', item: { id: 'answer', type: 'agentMessage', text } } });
    runtime.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn', status: 'completed' } } });
    await gateway.payloadSender.drain('phone');
    const parts = sent.filter(row => row.payload.chunked);
    assert.equal(joinedPayload(parts).data.params.item.text, text);
    assert.equal(sent.at(-1).payload.data.method, 'turn/completed');
    assert.ok(sent.every(row => Buffer.byteLength(JSON.stringify(row)) < 1024 * 1024));
    assert.equal(gateway.replay('thread-1', gateway.epoch, 0).reset, true);
  } finally { await gateway.close(); }
});

test('chunk sender retries backpressure, serializes later messages and cancels revoked transfers', async () => {
  const sent = []; let attempts = 0, permitted = true;
  const sender = new PayloadSender((_device, message) => { if (++attempts === 1) return false; sent.push(message); return true; },
    () => { assert.ok(permitted); });
  const message = { type: 'codex.response', id: 'request', payload: { text: '💎\0'.repeat(300000) } };
  sender.enqueue('phone', message); sender.enqueue('phone', { type: 'codex.event', payload: { done: true } });
  await sender.drain('phone');
  assert.deepEqual(joinedPayload(sent.slice(0, -1)), message.payload);
  assert.equal(sent.at(-1).payload.done, true);
  assert.ok(attempts > sent.length);
  const canceled = [];
  const revocable = new PayloadSender((_device, frame) => { canceled.push(frame); revocable.cancel(); return true; }, () => {});
  revocable.enqueue('phone', message); await revocable.drain('phone');
  assert.equal(canceled.length, 1); assert.ok(payloadFrames(message).length > 1);
  permitted = false;
  sender.enqueue('phone', message); await assert.rejects(sender.drain('phone'));
  sender.close(); revocable.close();
});

test('partial turn cursor anchors survive new appended items and compact bounds count escaped unicode bytes', async () => {
  const { runtime, gateway } = fixture();
  const items = Array.from({ length: 140 }, (_, index) => ({ id: `item-${index}`, type: 'agentMessage', text: `step ${index}` }));
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'turn', items }], nextCursor: 'older-runtime-page' } : undefined;
  try {
    const read = cursor => gateway.dispatch('phone', 'page', { method: 'threads.read', params: { threadId: 'thread-1', historyFormat: 2, cursor } });
    const first = (await read()).history;
    assert.equal(first.data[0].items.length, 100); assert.equal(first.data[0].itemsPartial, true);
    items.push({ id: 'new-item', type: 'agentMessage', text: 'new live message' });
    const second = (await read(first.nextCursor)).history;
    assert.deepEqual(second.data[0].items.map(item => item.id), Array.from({ length: 40 }, (_, index) => `item-${index}`));
    assert.ok(second.nextCursor.startsWith('history-v2:'));
    const bounded = boundedJson({ id: 'identity', type: 'plan', text: '\0💎汉字'.repeat(100000) }, ITEM_BYTES);
    assert.equal(bounded.truncated, true); assert.equal(bounded.value.id, 'identity');
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.value)) <= ITEM_BYTES);
  } finally { await gateway.close(); }
});

test('large replay asks for a canonical snapshot instead of overflowing the response envelope', async () => {
  const { gateway } = fixture();
  try {
    for (let index = 0; index < 7; index++) gateway.publish('notification', 'thread-1', { text: 'x'.repeat(150000) });
    const replay = gateway.replay('thread-1', gateway.epoch, 0);
    assert.equal(replay.reset, true); assert.deepEqual(replay.events, []);
  } finally { await gateway.close(); }
});

test('failed persistence cannot enable management and missing directories fail structurally', async () => {
  const { gateway, storage, runtime } = fixture({ enabled: false });
  storage.write = () => { throw new Error('secure storage unavailable'); };
  await assert.rejects(gateway.setEnabled(true), /storage unavailable/);
  assert.equal(gateway.data.enabled, false);
  const ready = fixture();
  ready.runtime.interceptor = async method => method === 'project/list' ? { data: [{ id: 'gone', roots: [{ path: path.join(os.tmpdir(), 'ranpak-missing-directory-0000') }] }] } : undefined;
  await assert.rejects(ready.gateway.dispatch('phone', 'missing', write('threads.create', { projectId: 'gone' })), { code: 'DIRECTORY_UNAVAILABLE' });
});

test('closing during executable discovery prevents proxy creation', async () => {
  let resolveExecutable; let spawned = false;
  const runtime = new CodexRuntime({ findExecutable: () => new Promise(resolve => { resolveExecutable = resolve; }), spawnProcess: () => { spawned = true; } });
  const starting = runtime.start(); runtime.close(); resolveExecutable('codex.exe');
  await assert.rejects(starting, { code: 'CODEX_DISCONNECTED' });
  assert.equal(spawned, false);
});
test('duplicate concurrent writes execute once, mismatched request IDs fail, and devices cannot query each other', async () => {
  const { runtime, gateway } = fixture(); gateway.owned.add('thread-1');
  let starts = 0;
  runtime.interceptor = async method => { if (method === 'turn/start') { starts++; await new Promise(resolve => setTimeout(resolve, 25)); return { turn: { id: 'one' } }; } };
  const payload = write('turns.start', { threadId: 'thread-1', text: 'hello' });
  const results = await Promise.all([gateway.dispatch('phone', 'same-id', payload), gateway.dispatch('phone', 'same-id', payload)]);
  assert.equal(starts, 1); assert.deepEqual(results[0], results[1]);
  await assert.rejects(gateway.dispatch('phone', 'same-id', { ...payload, params: { ...payload.params, text: 'changed' } }), { code: 'REQUEST_CONFLICT' });
  const result = await gateway.dispatch('other-phone', 'query', { method: 'requests.result', params: { requestId: 'same-id' } }); assert.equal(result.state, 'notFound');
});
test('durable journal survives restart without repeating completed or uncertain writes', async () => {
  const { runtime, gateway, storage } = fixture(); gateway.owned.add('thread-1');
  const payload = write('turns.start', { threadId: 'thread-1', text: 'hello' }); await gateway.dispatch('phone', 'write-id', payload);
  const restarted = new CodexGateway({ runtime, storage, sendRelay: () => true, deviceId: 'pc' });
  const starts = () => runtime.calls.filter(call => call.method === 'turn/start').length;
  const before = starts(); await restarted.dispatch('phone', 'write-id', payload); assert.equal(starts(), before);
  storage.data.journal['phone:write-id'].state = 'pending'; delete storage.data.journal['phone:write-id'].response;
  const uncertain = new CodexGateway({ runtime, storage, sendRelay: () => true, deviceId: 'pc' });
  await assert.rejects(uncertain.dispatch('phone', 'write-id', payload), { code: 'RESULT_UNCERTAIN' });
});

test('deduplicated write results recheck exclusions and require a live permission check', async () => {
  const { gateway, runtime } = fixture(); gateway.owned.add('thread-1');
  const payload = write('turns.start', { threadId: 'thread-1', text: 'hello' });
  await gateway.dispatch('phone', 'saved-result', payload);
  await gateway.configure({ excludedProjects: ['project-1'] });
  await assert.rejects(gateway.dispatch('phone', 'saved-result', payload), { code: 'PROJECT_EXCLUDED' });
  await assert.rejects(gateway.dispatch('phone', 'result', { method: 'requests.result', params: { requestId: 'saved-result' } }), { code: 'PROJECT_EXCLUDED' });
  runtime.ready = false;
  await assert.rejects(gateway.dispatch('phone', 'offline', { method: 'requests.result', params: { requestId: 'saved-result' } }), { code: 'CODEX_UNAVAILABLE' });
});
test('writes to the same thread are serialized across devices', async () => {
  const { runtime, gateway } = fixture(); gateway.owned.add('thread-1'); const order = [];
  runtime.interceptor = async (method, params) => { if (method === 'turn/start') { order.push(`start:${params.input[0].text}`); await new Promise(resolve => setTimeout(resolve, 15)); order.push('end'); return {}; } };
  await Promise.all([gateway.dispatch('phone-1', 'a', write('turns.start', { threadId: 'thread-1', text: 'a' })), gateway.dispatch('phone-2', 'b', write('turns.start', { threadId: 'thread-1', text: 'b' }))]);
  assert.deepEqual(order, ['start:a', 'end', 'start:b', 'end']);
});
test('approval races resolve once and stale or invalid decisions never execute', async () => {
  const { gateway, runtime } = fixture();
  runtime.emit('serverRequest', { id: 42, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'turn-1' } });
  const payload = write('requests.respond', { requestId: 42, result: { decision: 'accept' } });
  const results = await Promise.allSettled([gateway.dispatch('phone-a', 'a', payload), gateway.dispatch('phone-b', 'b', payload)]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1); assert.equal(runtime.answers.length, 1);
  assert.equal(results.find(row => row.status === 'rejected').reason.code, 'REQUEST_RESOLVED');
  runtime.emit('serverRequest', { id: 43, method: 'item/permissions/requestApproval', params: { threadId: 'thread-1', permissions: { network: { enabled: true } } } });
  await assert.rejects(gateway.dispatch('phone', 'permission-invalid', write('requests.respond', { requestId: 43, result: { decision: 'accept', permissions: { fileSystem: { write: ['/'] } } } })), { code: 'INVALID_ARGUMENT' });
  await gateway.dispatch('phone', 'permission', write('requests.respond', { requestId: 43, result: { decision: 'accept', permissions: { network: { enabled: true } } } }));
  assert.deepEqual(runtime.answers[1].result, { permissions: { network: { enabled: true } }, scope: 'turn' });
});
test('native plan deltas flush before authoritative completed plan and question replies preserve structured answers', async () => {
  const { gateway, runtime, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  for (const delta of ['# 阅读计划\n', '每天一首']) runtime.emit('notification', { method: 'item/plan/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'plan', delta } });
  runtime.emit('notification', { method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'plan', type: 'plan', text: '# 最终计划\n每周复习' } } });
  assert.equal(sent[0].payload.data.params.delta, '# 阅读计划\n每天一首');
  assert.equal(sent[1].payload.data.params.item.text, '# 最终计划\n每周复习');
  runtime.emit('serverRequest', { id: 81, method: 'item/tool/requestUserInput', params: { threadId: 'thread-1', turnId: 'turn-1', questions: [{ id: 'duration', question: '计划持续多久？', options: [{ label: '四周', description: '每天一首' }] }] } });
  const answers = { answers: { duration: { answers: ['四周'] } } };
  await gateway.dispatch('phone', 'answer-plan', write('requests.respond', { requestId: 81, result: answers }));
  assert.deepEqual(runtime.answers[0], { id: 81, result: answers });
  await gateway.close();
});

test('events batch deltas, retain terminal order, replay and force reset on epoch or buffer gaps', () => {
  const { gateway, runtime, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  runtime.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'item-1', delta: 'hel' } });
  runtime.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', itemId: 'item-1', delta: 'lo' } });
  runtime.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  assert.equal(sent.length, 2); assert.equal(sent[0].payload.data.params.delta, 'hello'); assert.equal(sent[1].payload.data.method, 'turn/completed');
  assert.equal(gateway.replay('thread-1', gateway.epoch, 0).events.length, 2);
  assert.equal(gateway.replay('thread-1', 'old-epoch', 0).reset, true);
  for (let i = 0; i < 2005; i++) gateway.publish('notification', 'thread-1', {});
  assert.equal(gateway.replay('thread-1', gateway.epoch, 0).reset, true);
});

test('oversized execution events explicitly request a new snapshot instead of silently disappearing', () => {
  const { gateway, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  gateway.publish('notification', 'thread-1', { method: 'item/completed', params: { output: 'x'.repeat(5 * 1024 * 1024) } });
  assert.equal(sent[0].payload.kind, 'gateway.resync');
  assert.equal(gateway.replay('thread-1', gateway.epoch, 0).events.length, 1);
});
test('non-thread account and auth messages are not forwarded to phones', () => {
  const { gateway, runtime, sent } = fixture(); gateway.subscribe('phone', 'thread-1');
  runtime.emit('notification', { method: 'account/updated', params: { private: true } });
  runtime.emit('serverRequest', { id: 'auth', method: 'account/chatgptAuthTokens/refresh', params: { private: true } });
  assert.equal(sent.length, 0); assert.equal(gateway.liveRequests.size, 0);
});
test('runtime correlates out-of-order JSON RPC responses and server requests', async () => {
  const runtime = new CodexRuntime(); const written = []; runtime.methods = new Set(['thread/read']);
  runtime.child = { stdin: { writable: true, write: raw => written.push(JSON.parse(raw)) } };
  const first = runtime.rpc('thread/read', { threadId: 'one' }); const second = runtime.rpc('thread/read', { threadId: 'two' });
  runtime.onMessage({ id: written[1].id, result: { name: 'two' } }); runtime.onMessage({ id: written[0].id, result: { name: 'one' } });
  assert.equal((await first).name, 'one'); assert.equal((await second).name, 'two');
});

test('runtime performs WebSocket handshake over raw proxy stdio and starts only a stopped daemon', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-codex-proxy-test-'));
  const server = new WebSocket.WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening'); const commands = [];
  server.on('connection', socket => socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.id !== undefined) socket.send(JSON.stringify({ id: message.id, result: message.method === 'initialize' ? { userAgent: 'fixture' } : { data: [] } }));
  }));
  const runtime = new CodexRuntime({ cacheDir: root, findExecutable: async () => process.execPath,
    executeCommand: async (_file, args) => {
      commands.push(args.join(' '));
      if (args[0] === '--version') return 'codex-cli 0.166.0';
      if (args[1] === 'generate-json-schema') {
        const dir = args.at(-1); fs.mkdirSync(dir, { recursive: true });
        const methods = ['initialize','project/list','thread/list','thread/read','thread/loaded/list','thread/turns/list','thread/items/list','thread/resume','thread/start','turn/start','turn/steer','turn/interrupt'];
        fs.writeFileSync(path.join(dir, 'ClientRequest.json'), JSON.stringify({ oneOf: methods.map(method => ({ properties: { method: { enum: [method] } } })) }));
        return '';
      }
      return JSON.stringify({ status: args[2] === 'version' ? 'stopped' : 'running', appServerVersion: '0.166.0' });
    },
    spawnProcess: () => require('child_process').spawn(process.execPath, ['-e', `const net=require('net');const socket=net.connect(${server.address().port},'127.0.0.1');process.stdin.pipe(socket);socket.pipe(process.stdout);`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  try {
    await runtime.start(); assert.equal(runtime.ready, true);
    assert.deepEqual(await runtime.rpc('project/list'), { data: [] });
    assert.equal(commands.includes('app-server daemon start'), true);
    runtime.close(); assert.notEqual(server.address(), null);
  } finally { runtime.close(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); }
});
test('runtime selects a verified daemon binary without restarting a running daemon', async t => {
  for (const scenario of [
    { name: 'newer managed daemon', daemon: '0.168.0', managed: '0.168.0' },
    { name: 'older managed daemon', cli: '0.170.0', daemon: '0.168.0', managed: '0.168.0' },
    { name: 'matching PATH CLI', cli: '0.168.0', daemon: '0.168.0' },
    { name: 'matching prerelease', daemon: '0.168.0-alpha.1', managed: '0.168.0-alpha.1' },
    { name: 'missing managed path', daemon: '0.168.0', rejected: true },
    { name: 'missing managed file', daemon: '0.168.0', missing: true, rejected: true },
    { name: 'managed version still differs', daemon: '0.168.0', managed: '0.169.0', rejected: true },
    { name: 'prerelease is not the release', daemon: '0.168.0-alpha.1', managed: '0.168.0', rejected: true },
    { name: 'managed version command fails', daemon: '0.168.0', managed: '0.168.0', broken: true, rejected: true },
    { name: 'managed schema lacks required methods', daemon: '0.168.0', managed: '0.168.0', unsupported: true, rejected: true },
  ]) await t.test(scenario.name, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-codex-version-test-'));
    const local = path.join(root, 'path-cli'); const commands = []; const spawned = [];
    const server = new WebSocket.WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    server.on('connection', socket => socket.on('message', raw => {
      const message = JSON.parse(String(raw));
      if (message.id !== undefined) socket.send(JSON.stringify({ id: message.id, result: { data: [] } }));
    }));
    const runtime = new CodexRuntime({ cacheDir: root, findExecutable: async () => local,
      executeCommand: async (file, args) => {
        commands.push({ file, args });
        if (args[0] === '--version') {
          if (file !== local && scenario.broken) throw new Error('binary unavailable');
          return `codex-cli ${file === local ? scenario.cli || '0.166.0' : scenario.managed}`;
        }
        if (args[1] === 'daemon') return JSON.stringify({ status: 'running', appServerVersion: scenario.daemon,
          managedCodexPath: scenario.missing ? path.join(root, 'missing.exe') : scenario.managed ? process.execPath : undefined });
        if (args[1] === 'generate-json-schema') {
          const methods = scenario.unsupported ? ['initialize'] : ['initialize','project/list','thread/list','thread/read','thread/loaded/list','thread/turns/list','thread/items/list','thread/resume','thread/start','turn/start','turn/steer','turn/interrupt'];
          fs.writeFileSync(path.join(args.at(-1), 'ClientRequest.json'), JSON.stringify({ oneOf: methods.map(method => ({ properties: { method: { enum: [method] } } })) }));
          return '';
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
      },
      spawnProcess: (file, args) => {
        spawned.push({ file, args });
        return require('child_process').spawn(process.execPath, ['-e', `const net=require('net');const socket=net.connect(${server.address().port},'127.0.0.1');process.stdin.pipe(socket);socket.pipe(process.stdout);`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      },
    });
    try {
      if (scenario.rejected) {
        await assert.rejects(runtime.start(), error => error.code === 'CODEX_VERSION' && (scenario.unsupported || (error.message.includes(scenario.daemon) && error.message.includes(scenario.cli || '0.166.0'))));
        assert.equal(runtime.ready, false); assert.equal(spawned.length, 0);
      } else {
        await runtime.start(); assert.equal(runtime.ready, true);
        const expectedFile = scenario.managed ? process.execPath : local;
        assert.equal(runtime.version, `codex-cli ${scenario.daemon}`);
        assert.deepEqual(spawned, [{ file: expectedFile, args: ['app-server', 'proxy'] }]);
        const schema = commands.find(call => call.args[1] === 'generate-json-schema');
        assert.equal(schema.file, expectedFile);
        assert.equal(path.basename(schema.args.at(-1)), runtime.version.replace(/[^\w.-]/g, '_'));
        assert.deepEqual(await runtime.rpc('project/list'), { data: [] });
      }
      assert.deepEqual(commands.filter(call => call.args[1] === 'daemon').map(call => call.args), [['app-server', 'daemon', 'version']]);
    } finally {
      runtime.close(); for (const socket of server.clients) socket.terminate();
      await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test('private credentials are encrypted outside syncable storage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-codex-test-'));
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text).map(byte => byte ^ 0x5a), decryptString: bytes => Buffer.from(bytes.map(byte => byte ^ 0x5a)).toString() };
  try {
    const store = new PrivateStorage(root, safeStorage); store.write({ token: 'secret-token' }); assert.deepEqual(store.read(), { token: 'secret-token' });
    assert.equal(fs.readFileSync(store.file, 'utf8').includes('secret-token'), false);
    assert.throws(() => new PrivateStorage(root, { isEncryptionAvailable: () => false }).write({}), /安全存储/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('WSS pairing is one-time, identity is bound to the socket, revoke closes it; cloud loss keeps offline pairs', async () => {
  const { gateway, storage } = fixture(); const lan = new CodexLan(gateway); gateway.lan = lan;
  try {
    lan.discoveryError = 'previous discovery failure';
    await lan.start();
    assert.equal(lan.snapshot().discoveryError, '');
    assert.equal(lan.service.type, '_ranpak-codex._tcp');
    assert.equal(lan.service.port, lan.port);
    assert.deepEqual(lan.service.txt, { deviceId: 'pc', name: 'Test PC', version: '1', path: '/codex' });
    // Loopback transport for the test; product pairing advertises private LAN addresses only.
    const secret = 's'.repeat(43); lan.pairing = { hash: require('../services/codex-remote/lan').digest(secret), expiresAt: Date.now() + 5000 };
    async function connect(auth) {
      const socket = new WebSocket(`wss://127.0.0.1:${lan.port}/codex`, { rejectUnauthorized: false });
      await once(socket, 'open'); const outcome = Promise.race([once(socket, 'message').then(([raw]) => ({ socket, result: JSON.parse(raw) })), once(socket, 'close').then(([code]) => ({ socket, code }))]);
      socket.send(JSON.stringify(auth)); return outcome;
    }
    const paired = await connect({ type: 'codex.pair', deviceId: 'phone', secret, name: 'Phone' });
    assert.equal(paired.result.payload.accepted, true); assert(storage.data.pairedDevices.phone.tokenHash);
    const fingerprint = paired.socket._socket.getPeerCertificate().fingerprint256.replace(/:/g, '').toLowerCase(); assert.equal(fingerprint, lan.fingerprint);
    const replay = await connect({ type: 'codex.pair', deviceId: 'attacker', secret }); assert.equal(replay.code, 4003);
    gateway.cloudDisconnected(); assert.equal(paired.socket.readyState, 1);
    const accountInfo = lan.issueAccountConnection('account-phone');
    const account = await connect({ type: 'codex.account', deviceId: 'account-phone', token: accountInfo.token });
    assert.equal(account.result.payload.accepted, true);
    const accountClosed = once(account.socket, 'close'); lan.closeAccountDevice('account-phone');
    assert.equal((await accountClosed)[0], 4003); assert.equal(paired.socket.readyState, 1);
    const reusedAccountToken = await connect({ type: 'codex.account', deviceId: 'account-phone', token: accountInfo.token });
    assert.equal(reusedAccountToken.code, 4003);
    const response = once(paired.socket, 'message'); paired.socket.send(JSON.stringify({ type: 'codex.request', id: 'status', sourceDeviceId: 'forged', payload: { method: 'status.get' } }));
    assert.equal(JSON.parse((await response)[0]).targetDeviceId, 'phone');
    const closed = once(paired.socket, 'close'); gateway.revokePair('phone'); assert.equal((await closed)[0], 4003);
    const revoked = await connect({ type: 'codex.auth', deviceId: 'phone', token: paired.result.payload.token }); assert.equal(revoked.code, 4003);
  } finally { await lan.stop(); }
});
const { commandDecision, permissionSubset } = require('../services/codex-remote/interactions');
test('structured approvals are restricted to offered rules and selected permissions cannot expand access', () => {
  const rule = ['node', '--version'];
  const choice = { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } };
  assert.deepEqual(commandDecision({ proposedExecpolicyAmendment: rule }, choice), choice);
  assert.throws(() => commandDecision({}, { acceptWithExecpolicyAmendment: {} }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => commandDecision({ availableDecisions: ['decline'] }, 'accept'), { code: 'INVALID_ARGUMENT' });
  const requested = { network: { enabled: true }, fileSystem: { read: ['/one', '/two'], write: ['/out'] } };
  assert.deepEqual(permissionSubset(requested, { network: { enabled: false }, fileSystem: { read: ['/two'] } }),
    { network: { enabled: false }, fileSystem: { read: ['/two'] } });
  assert.throws(() => permissionSubset(requested, { fileSystem: { write: ['/elsewhere'] } }), { code: 'INVALID_ARGUMENT' });
});
test('MCP projection retains identity and result beside oversized arguments', () => {
  const item = mobileItem({ id: 'tool', type: 'mcpToolCall', status: 'completed', server: 'docs', tool: 'read', namespace: 'ns',
    arguments: { source: 'x'.repeat(90000) }, result: { content: [{ type: 'text', text: 'useful result' }] } });
  assert.equal(item.server, 'docs'); assert.equal(item.tool, 'read'); assert.equal(item.namespace, 'ns');
  assert.match(JSON.stringify(item.result), /useful result/); assert.ok(Buffer.byteLength(JSON.stringify(item)) <= OPERATION_BYTES);
});
test('readable notices and step progress survive transport and snapshots, while revert clears transient state', async () => {
  const { gateway, runtime, sent } = fixture(); gateway.chunkDevices.add('phone'); gateway.subscribe('phone', 'thread-1');
  const message = '给用户阅读的进度说明'.repeat(100000);
  runtime.emit('notification', { method: 'item/mcpToolCall/progress', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'tool', message } });
  await gateway.payloadSender.drain('phone');
  assert.equal(joinedPayload(sent).data.params.message, message);
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'turn-1', status: 'inProgress', items: [] }] } : undefined;
  const read = await gateway.dispatch('phone', 'snapshot-progress', { method: 'threads.read', params: { threadId: 'thread-1', historyFormat: 2 } });
  assert.equal(read.updates[0].params.message, message);
  runtime.emit('notification', { method: 'error', params: { threadId: 'thread-1', turnId: 'turn-1', error: { message: 'retry' }, willRetry: true } });
  assert.equal(gateway.threadUpdates.get('thread-1').size, 2);
  runtime.emit('notification', { method: 'thread/reverted', params: { threadId: 'thread-1' } });
  assert.equal(gateway.threadUpdates.has('thread-1'), false);
  await gateway.close();
});
test('host requests answer time and explicitly fail unregistered dynamic tools; MCP aliases validate typed content', () => {
  const { gateway, runtime } = fixture();
  runtime.emit('serverRequest', { id: 'time', method: 'currentTime/read' });
  assert.ok(Math.abs(runtime.answers[0].result.currentTimeAt - Date.now() / 1000) < 2);
  runtime.emit('serverRequest', { id: 'tool', method: 'item/tool/call', params: { threadId: 'thread-1' } });
  assert.equal(runtime.answers[1].result.success, false); assert.equal(runtime.answers[1].result.contentItems[0].type, 'inputText');
  for (const mode of ['form', 'openai/form', 'openaiForm']) {
    const request = { method: 'mcpServer/elicitation/request', params: { mode, requestedSchema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } };
    assert.deepEqual(gateway.validateDecision(request, { action: 'accept', content: { enabled: false } }).content, { enabled: false });
    assert.throws(() => gateway.validateDecision(request, { action: 'accept', content: {} }), { code: 'INVALID_ARGUMENT' });
  }
  assert.deepEqual(gateway.validateDecision({ method: 'mcpServer/elicitation/request', params: { mode: 'url' } }, { action: 'accept' }), { action: 'accept', content: null });
});
test('turn directory requests summaries only, trims previews and keeps cursors scoped', async () => {
  const { gateway, runtime } = fixture();
  const make = id => ({ id, status: 'completed', items: [
    { id: `u-${id}`, type: 'userMessage', content: [{ type: 'text', text: '# Files mentioned by the user:\n## My request:\n目录请求' }] },
    { id: `c-${id}`, type: 'commandExecution', aggregatedOutput: 'large code'.repeat(100000) },
    { id: `a-${id}`, type: 'agentMessage', text: 'answer'.repeat(10000) }] });
  runtime.interceptor = async (method, params) => {
    if (method === 'thread/turns/list') { assert.equal(params.itemsView, 'summary'); return { data: [make(params.cursor ? 'old' : 'new')], nextCursor: params.cursor ? null : 'next' }; }
  };
  const page = await gateway.dispatch('phone', 'outline', { method: 'threads.outline', params: { threadId: 'thread-1', limit: 1 } });
  assert.equal(page.data[0].title, '目录请求'); assert.equal(page.data[0].preview.length, 240);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 2048); assert.ok(!JSON.stringify(page).includes('large code'));
  const older = await gateway.dispatch('phone', 'outline-next', { method: 'threads.outline', params: { threadId: 'thread-1', limit: 1, cursor: page.nextCursor } });
  assert.equal(older.data[0].id, 'old'); assert.equal(older.nextCursor, null);
  runtime.thread.id = 'different';
  await assert.rejects(gateway.dispatch('phone', 'outline-wrong', { method: 'threads.outline', params: { threadId: 'different', cursor: page.nextCursor } }), { code: 'INVALID_ARGUMENT' });
});
test('targeted turn history unwraps native entries and pages without loading neighbouring bodies', async () => {
  const { gateway, runtime } = fixture();
  const items = Array.from({ length: 135 }, (_, index) => ({ id: `item-${index}`, type: 'commandExecution', command: 'echo done', aggregatedOutput: 'out'.repeat(8000) }));
  items[0] = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'request' }] };
  items[134] = { id: 'final', type: 'agentMessage', text: 'final result', phase: 'final_answer' };
  runtime.interceptor = async (method, params) => {
    if (method === 'thread/turns/list') throw Error('Unrelated turn bodies must not be loaded');
    if (method === 'thread/items/list') {
      assert.equal(params.turnId, 'target');
      const offset = Number(params.cursor || 0), reversed = items.slice().reverse();
      return { data: reversed.slice(offset, offset + 100).map(item => ({ turnId: 'target', item })), nextCursor: offset + 100 < items.length ? String(offset + 100) : null };
    }
  };
  const seen = []; let cursor, pages = 0;
  do {
    const result = await gateway.dispatch('phone', `target-${pages}`, { method: 'threads.turn', params: { threadId: 'thread-1', turnId: 'target', cursor } });
    if (!pages) {
      assert.equal(result.history.data[0].items.at(-1).id, 'final');
      await assert.rejects(gateway.dispatch('phone', 'target-wrong', { method: 'threads.turn', params: { threadId: 'thread-1', turnId: 'different', cursor: result.history.nextCursor } }), { code: 'INVALID_ARGUMENT' });
    }
    seen.push(...result.history.data[0].items.slice().reverse().map(item => item.id));
    cursor = result.history.nextCursor; assert.ok(++pages < 20);
  } while (cursor);
  assert.deepEqual(seen, items.slice().reverse().map(item => item.id));
});
test('desktop directory anchors survive new turns and incomplete snapshots honour the requested latest count', async () => {
  const desktop = new EventEmitter();
  const turns = Array.from({ length: 4 }, (_, i) => ({ id: `t${i}`, status: 'completed', items: [{ id: `u${i}`, type: 'userMessage', content: [{ type: 'text', text: `question ${i}` }] }] }));
  desktop.threads = new Map([['thread-1', { turns }]]);
  desktop.view = () => ({ connected: true });
  desktop.discover = async () => null;
  desktop.history = (_, params) => ({ data: turns.slice().reverse().slice(0, params.limit), incomplete: false });
  const { gateway, runtime } = fixture({}, { desktop });
  const page = await gateway.dispatch('phone', 'desktop-outline', { method: 'threads.outline', params: { threadId: 'thread-1', limit: 2 } });
  turns.push({ id: 't4', status: 'inProgress', items: [] });
  const next = await gateway.dispatch('phone', 'desktop-next', { method: 'threads.outline', params: { threadId: 'thread-1', limit: 2, cursor: page.nextCursor } });
  assert.deepEqual(next.data.map(row => row.id), ['t1', 't0']);
  desktop.history = () => ({ incomplete: true, data: turns });
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [turns.at(-1)], nextCursor: 'older' } : undefined;
  const latest = await gateway.dispatch('phone', 'one-latest', { method: 'threads.read', params: { threadId: 'thread-1', limit: 1, historyFormat: 2 } });
  assert.equal(latest.history.data.length, 1); assert.equal(latest.history.data[0].id, 't4');
});
test('directory, target turn and metadata enforce the same project access as conversation history', async () => {
  const { gateway } = fixture({ excludedProjects: ['project-1'] });
  for (const method of ['threads.outline', 'threads.turn', 'threads.metadata']) {
    await assert.rejects(gateway.dispatch('phone', method.replace('.', '-'), { method, params: { threadId: 'thread-1', turnId: 'target' } }), { code: 'PROJECT_EXCLUDED' });
  }
});

test('desktop snapshot timeout releases following state and concurrent retries share a fresh subscription', async () => {
  const desktop = new CodexDesktop({ timeout: 15 });
  desktop.open = async () => { desktop.clientId = 'gateway'; };
  desktop.request = async () => ({ handledByClientId: 'owner' });
  const following = [];
  let deliver = false;
  desktop.write = message => {
    following.push(message.params.following);
    if (deliver && message.params.following) desktop.onMessage({ type: 'broadcast', method: 'thread-stream-state-changed', version: 11,
      sourceClientId: 'owner', params: { conversationId: 'thread', hostId: 'local', change: { type: 'snapshot', revision: 1,
        conversationState: { turns: [], requests: [] } } } });
  };
  const failures = await Promise.allSettled([desktop.discover('thread', true), desktop.discover('thread', true)]);
  assert.ok(failures.every(result => result.status === 'rejected' && result.reason.code === 'CODEX_TIMEOUT'));
  const row = desktop.threads.get('thread');
  assert.equal(row.following, false); assert.equal(row.snapshotPromise, null);
  assert.deepEqual(following, [true, false]);
  await assert.rejects(desktop.discover('thread', true), { code: 'CODEX_TIMEOUT' });
  row.retryAfter = 0; deliver = true;
  await desktop.discover('thread', true);
  assert.ok(row.state); assert.equal(row.following, true); assert.deepEqual(following, [true, false, true]);
  desktop.close();
});

test('desktop owner snapshot failure preserves read-only history without allowing writes or implicit resume', async () => {
  const desktop = new CodexDesktop();
  desktop.threads.set('thread-1', { owner: 'owner', state: null, turns: [] });
  desktop.discover = async () => { throw Object.assign(new Error('owner snapshot unavailable'), { code: 'CODEX_TIMEOUT' }); };
  const { gateway, runtime } = fixture({}, { desktop });
  runtime.interceptor = async method => method === 'thread/turns/list' ? { data: [{ id: 'saved-turn', status: 'completed', items: [{ type: 'agentMessage', id: 'answer', text: 'saved answer' }] }] } : undefined;
  const read = await gateway.dispatch('phone', 'read-fallback', { method: 'threads.read', params: { threadId: 'thread-1', limit: 1, historyFormat: 2 } });
  assert.equal(read.history.data[0].items[0].text, 'saved answer'); assert.equal(read.thread.connected, false);
  assert.ok(read.thread.desktopSyncWarning);
  for (const method of ['threads.metadata', 'threads.outline', 'threads.subscribe']) {
    await gateway.dispatch('phone', method.replace('.', '-'), { method, params: { threadId: 'thread-1' } });
  }
  desktop.threads.clear();
  await gateway.dispatch('phone', 'subscribe-without-owner-row', { method: 'threads.subscribe', params: { threadId: 'thread-1' } });
  await assert.rejects(gateway.dispatch('phone', 'write-while-disconnected', write('turns.start', { threadId: 'thread-1', text: 'do not send' })), { code: 'CODEX_TIMEOUT' });
  assert.equal(runtime.calls.some(call => ['thread/resume', 'turn/start', 'turn/steer'].includes(call.method)), false);
  desktop.discover = async () => { throw Object.assign(new Error('unexpected fault'), { code: 'INTERNAL' }); };
  await assert.rejects(gateway.dispatch('phone', 'read-real-fault', { method: 'threads.read', params: { threadId: 'thread-1' } }), { code: 'INTERNAL' });
  await gateway.close();
});
