const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodexAppTools } = require('../services/codex-remote/app-tools');
const { CodexDesktop } = require('../services/codex-remote/desktop');
const { CodexGateway } = require('../services/codex-remote/gateway');

function frame(message) { const b = Buffer.from(JSON.stringify(message)), h = Buffer.alloc(4); h.writeUInt32LE(b.length); return Buffer.concat([h, b]); }
function transport(handler) {
  const socket = new EventEmitter(); socket.destroyed = false; socket.writableLength = 0;
  socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  socket.write = bytes => handler(JSON.parse(bytes.subarray(4)), socket);
  const client = new CodexAppTools({ endpoint: 'test-pipe', connect: () => { queueMicrotask(() => socket.emit('connect')); return socket; }, timeout: 100 });
  return { socket, client };
}
test('app-tools transport decodes split/coalesced frames and preserves request routing', async () => {
  const requests = [];
  const { client } = transport((message, socket) => {
    requests.push(message);
    if (requests.length === 2) {
      const bytes = Buffer.concat(requests.map(r => frame({ id: r.id, result: r.params })));
      socket.emit('data', bytes.subarray(0, 3)); socket.emit('data', bytes.subarray(3));
    }
  });
  try { assert.deepEqual(await Promise.all([client.request('tools/list', { n: 1 }), client.request('tools/list', { n: 2 })]), [{ n: 1 }, { n: 2 }]); }
  finally { client.close(); }
});
test('app-tools rejects ambiguous desktop instances and invalid frames', async () => {
  const ambiguous = new CodexAppTools({ endpoints: () => ['a', 'b'], connect: () => assert.fail('must not connect') });
  await assert.rejects(ambiguous.open(), { code: 'DESKTOP_NO_OWNER' });
  const { client } = transport((_, socket) => { const h = Buffer.alloc(4); h.writeUInt32LE(9 * 1024 * 1024); socket.emit('data', h); });
  await assert.rejects(client.request('tools/list'), { code: 'DESKTOP_STATE_INVALID' }); client.close();
});
test('a timed-out write is not replayed or cancelled as though it were a task interrupt', async () => {
  let writes = 0; const { client } = transport(() => { writes++; });
  await assert.rejects(client.call('send_message_to_thread', { threadId: 't', prompt: 'hello' }, 't'), { code: 'CODEX_TIMEOUT' });
  assert.equal(writes, 1); client.close();
});
test('closing during pipe connection cannot resurrect a disabled gateway', async () => {
  const socket = new EventEmitter(); socket.destroy = () => { socket.destroyed = true; };
  const client = new CodexAppTools({ endpoint: 'pipe', connect: () => socket });
  const opening = client.open(); client.close(); socket.emit('connect');
  await assert.rejects(opening, { code: 'CODEX_DISCONNECTED' }); assert.equal(socket.destroyed, true); assert.equal(client.socket, null);
});
test('read-thread identity and host are checked before granting control', async () => {
  const { client } = transport((message, socket) => socket.emit('data', frame({ id: message.id, result: { success: true, contentItems: [{ type: 'inputText',
    text: JSON.stringify({ schemaVersion: 1, thread: { id: 'other', kind: 'codex', hostId: 'local' }, turns: [] }) }] } })));
  await assert.rejects(client.read('t', true), { code: 'DESKTOP_STATE_INVALID' }); client.close();
});

class FakeApp extends EventEmitter {
  constructor() { super(); this.calls = []; this.status = 'completed'; }
  async read(id, follow) { return { schemaVersion: 1, thread: { id, title: 'Desktop', cwd: process.cwd(), status: { type: this.status === 'inProgress' ? 'active' : 'idle' } },
    turns: follow ? [{ id: 'turn', status: this.status, ...(this.partial ? { nextItemCursor: 'older-items' } : {}), items: [{ id: 'answer', type: 'agentMessage', text: 'live answer' }] }] : [] }; }
  async call(...args) { this.calls.push(args); return { accepted: true }; }
  close() { this.emit('disconnected'); }
}
test('new desktop threads route writes to the original app and keep unsupported controls explicit', async () => {
  const app = new FakeApp(), desktop = new CodexDesktop({ endpoint: 'legacy', appTools: app });
  desktop.open = async () => { throw Object.assign(new Error('missing pipe'), { code: 'ENOENT' }); };
  const runtime = new EventEmitter(); runtime.ready = true; runtime.methods = new Set(); runtime.close = () => {};
  let savedTurns = [{ id: 'older', status: 'completed', items: [] }];
  const calls = []; runtime.rpc = async (method) => { calls.push(method); if (method === 'thread/read') return { thread: { id: 't', originator: 'Codex Desktop', threadSource: 'user', canAcceptDirectInput: null, status: { type: 'notLoaded' } } };
    if (method === 'thread/turns/list') return { data: savedTurns, nextCursor: null };
    throw Error('Unexpected daemon write'); };
  const gateway = new CodexGateway({ runtime, desktop, storage: { read: () => ({ enabled: true }), write: () => {} }, sendRelay: () => true });
  try {
    const view = gateway.describe(await gateway.thread('t', true));
    assert.equal(view.control, 'live'); assert.equal(view.connected, true); assert.equal(view.supportedControls.interrupt, false);
    const result = await gateway.perform('phone', 'turns.start', { threadId: 't', text: 'hello', planMode: false }, true);
    assert.equal(result.accepted, true); assert.equal(app.calls[0][0], 'send_message_to_thread'); assert.equal(app.calls[0][1].prompt, 'hello');
    for (const [method, extra] of [['turns.interrupt', { turnId: 'turn' }], ['turns.start', { planMode: true }], ['turns.start', { images: ['data:image/png;base64,aGVsbG8='] }]])
      await assert.rejects(gateway.perform('phone', method, { threadId: 't', text: 'hello', ...extra }, true));
    assert.equal(app.calls.length, 1); assert.ok(calls.every(method => method === 'thread/read'));
    const read = await gateway.perform('phone', 'threads.read', { threadId: 't', limit: 2 }, true);
    assert.deepEqual(read.history.data.map(turn => turn.id), [result.userMessage.turnId, 'turn', 'older']);
    assert.equal(read.history.data[0].items[0].content[0].text, 'hello');
    app.partial = true; desktop.threads.get('t').checkedAt = 0;
    savedTurns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'first', type: 'userMessage', content: [] }, { id: 'answer', type: 'agentMessage', text: 'saved partial answer' }] }];
    const merged = await gateway.perform('phone', 'threads.read', { threadId: 't', limit: 1 }, true);
    assert.deepEqual(merged.history.data.find(turn => turn.id === 'turn').items.map(item => item.id), ['first', 'answer']);
    assert.equal(merged.history.data.find(turn => turn.id === 'turn').items[1].text, 'live answer');
    const child = desktop.view({ id: 't', originator: 'Codex Desktop', threadSource: 'subAgent' }); assert.equal(child.control, 'readOnly');
    assert.equal(desktop.view({ id: 't', originator: 'codex-tui' }), null);
    assert.equal(desktop.view({ id: 't', originator: 'Codex Desktop', canAcceptDirectInput: true }), null);
    gateway.subscribe('phone', 't'); assert.equal(desktop.appPolls.has('t'), true);
    await gateway.perform('phone', 'threads.unsubscribe', { threadId: 't' }, true); assert.equal(desktop.appPolls.has('t'), false);
  } finally { await gateway.close(); }
});
