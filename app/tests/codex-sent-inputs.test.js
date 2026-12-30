const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodexGateway } = require('../services/codex-remote/gateway');
const { prepareInput, inputTurn, associateInputs, overlayInputs } = require('../services/codex-remote/sent-inputs');
const { historyPage, historyPaging } = require('../services/codex-remote/history');

function fixture(data = { enabled: true }) {
  let stored = structuredClone(data); let calls = 0;
  const storage = { read: () => structuredClone(stored), write: value => { stored = structuredClone(value); } };
  const runtime = new EventEmitter(); runtime.ready = true; runtime.close = () => {}; runtime.methods = new Set();
  runtime.rpc = async method => method === 'thread/read' ? { thread: { id: 't', originator: 'Codex Desktop', status: { type: 'notLoaded' } } }
    : method === 'thread/turns/list' ? { data: [{ id: 'base', status: 'completed', items: [] }], nextCursor: null } : { data: [] };
  const desktop = new EventEmitter(); desktop.threads = new Map([['t', { state: {}, turns: [{ id: 'base', status: 'completed', items: [] }] }]]);
  desktop.discover = async () => desktop.threads.get('t'); desktop.view = thread => ({ ...thread, control: 'live', connected: true, desktop: true, controlTransport: 'appTools' });
  desktop.history = () => ({ data: desktop.threads.get('t').turns, nextCursor: null, incomplete: true });
  desktop.operate = async () => { calls++; if (desktop.failure) throw desktop.failure; return { accepted: true }; }; desktop.close = () => {};
  const gateway = new CodexGateway({ runtime, desktop, storage, sendRelay: () => true });
  return { gateway, desktop, storage, saved: () => structuredClone(stored), calls: () => calls };
}
const request = text => ({ method: 'turns.start', params: { threadId: 't', text }, issuedAt: Date.now() });
const receipts = response => response.history.data.filter(turn => turn.ranpakSentInput);

test('accepted input survives missing native userMessage, retries, polls and a gateway restart', async () => {
  const f = fixture(); const operation = request('phone input');
  try {
    const ack = await f.gateway.dispatch('phone', 'one', operation, true);
    assert.equal(ack.userMessage.item.type, 'userMessage'); assert.equal(ack.userMessage.item.content[0].text, 'phone input');
    assert.deepEqual(await f.gateway.dispatch('phone', 'one', operation, true), ack); assert.equal(f.calls(), 1);
    for (let i = 0; i < 3; i++) {
      const read = await f.gateway.perform('phone', 'threads.read', { threadId: 't', historyFormat: 2 }, true);
      assert.equal(receipts(read).length, 1); assert.equal(receipts(read)[0].items[0].id, ack.userMessage.item.id);
    }
    const cold = fixture(f.saved());
    try {
      const reopened = await cold.gateway.perform('phone', 'threads.read', { threadId: 't', historyFormat: 2 }, true);
      assert.equal(receipts(reopened).length, 1); assert.equal(receipts(reopened)[0].items[0].content[0].text, 'phone input');
      const target = await cold.gateway.perform('phone', 'threads.turn', { threadId: 't', turnId: ack.userMessage.turnId }, true);
      assert.equal(target.history.data[0].items[0].id, ack.userMessage.item.id);
      await cold.gateway.dispatch('phone', 'two', request('phone input'), true);
      const twice = await cold.gateway.perform('phone', 'threads.read', { threadId: 't' }, true);
      assert.equal(receipts(twice).length, 2); assert.notEqual(receipts(twice)[0].id, receipts(twice)[1].id);
    } finally { await cold.gateway.close(); }
  } finally { await f.gateway.close(); }
});
test('rejected and uncertain writes never become confirmed bubbles and uncertain requests never replay', async () => {
  for (const code of ['CODEX_RPC', 'CODEX_TIMEOUT']) {
    const f = fixture(); f.desktop.failure = Object.assign(new Error('failed'), { code }); const op = request('not confirmed');
    try {
      await assert.rejects(f.gateway.dispatch('phone', 'one', op, true), { code });
      const read = await f.gateway.perform('phone', 'threads.read', { threadId: 't' }, true);
      assert.equal(receipts(read).length, 0); assert.equal(Object.keys(f.saved().sentInputs).length, 0);
      await assert.rejects(f.gateway.dispatch('phone', 'one', op, true)); assert.equal(f.calls(), 1);
    } finally { await f.gateway.close(); }
  }
});
test('failure to persist the pending input prevents the remote send', async () => {
  const f = fixture(); f.storage.write = () => { throw Error('disk unavailable'); };
  try { await assert.rejects(f.gateway.perform('phone', 'turns.start', { threadId: 't', text: 'hello' }, true)); assert.equal(f.calls(), 0); }
  finally { await f.gateway.close(); }
});
test('queued receipts stay ordered around their baseline and their eventual model turn, including limit-one pages', () => {
  const data = {}; const one = prepareInput(data, { deviceId: 'p', requestId: '1', threadId: 't', text: 'one', afterTurnId: 'old' }); one.state = 'accepted';
  const two = prepareInput(data, { deviceId: 'p', requestId: '2', threadId: 't', text: 'two', afterTurnId: 'old' }); two.state = 'accepted'; two.submittedAt = one.submittedAt + 1;
  const base = { id: 'old', items: [], startedAt: one.submittedAt / 1000 - 60 };
  assert.deepEqual(overlayInputs(data, 't', { data: [base], nextCursor: null }).data.map(turn => turn.id), [two.id, one.id, 'old']);
  const next = { id: 'new', items: [], startedAt: one.submittedAt / 1000 + 2 };
  assert.equal(associateInputs(data, 't', [next]), true);
  const history = overlayInputs(data, 't', { data: [next], nextCursor: 'older-native' });
  assert.deepEqual(history.data.map(turn => turn.id), ['new', two.id, one.id]);
  assert.equal(associateInputs(data, 't', [{ ...next, id: 'later' }]), false);
  assert.equal(overlayInputs(data, 'other-thread', history).data.filter(turn => turn.ranpakSentInput).length, 2); // pre-existing rows are not removed
  assert.equal(overlayInputs(data, 'other-thread', { data: [next], nextCursor: null }).data.length, 1);
});
test('first-message and synthetic-turn pagination use stable IDs without clipping user text', () => {
  const data = {}; const row = prepareInput(data, { deviceId: 'p', requestId: '1', threadId: 'empty', text: '汉字'.repeat(10000) }); row.state = 'accepted';
  const history = overlayInputs(data, 'empty', { data: [], nextCursor: null }); assert.equal(history.data.length, 1);
  const page = historyPage('empty', history, historyPaging('empty', { historyFormat: 2, limit: 1 }), (_, item) => item);
  assert.equal(page.data[0].items[0].content[0].text, row.text); assert.equal(page.nextCursor, null);
  assert.equal(inputTurn(row).id, inputTurn(JSON.parse(JSON.stringify(row))).id);
});

test('paired uploads preserve bytes, local paths, previews and scoped receipts', async t => {
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ranpak-'));
  const f = fixture(); f.gateway.uploads.root = root;
  t.after(async () => { await f.gateway.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(220000)]);
  const upload = params => f.gateway.dispatch('phone', crypto.randomUUID(), { method: 'files.upload', params: { threadId: 't', ...params } }, true);
  f.gateway.runtime.ready = false;
  const first = await upload({ data: bytes.subarray(0, 180000).toString('base64'), name: '../原图.png', total: bytes.length, offset: 0 });
  f.gateway.runtime.ready = true;
  const { uploadId } = first;
  const op = { method: 'turns.start', params: { threadId: 't', uploadIds: [uploadId] }, issuedAt: Date.now() };
  await assert.rejects(f.gateway.dispatch('phone', 'early', op, true), { code: 'INVALID_ARGUMENT' });
  const done = await upload({ uploadId, offset: first.offset, data: bytes.subarray(first.offset).toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  assert.ok(done.complete);
  await assert.rejects(f.gateway.dispatch('other', 'cross', op, true), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => f.gateway.uploads.resolve('phone', 'wrong', [uploadId]));
  await assert.rejects(upload({ offset: 0, total: 0, name: 'bad', data: '', sha256: 'bad' }));
  const doc = await upload({ offset: 0, name: 'sample.txt', total: 3, data: 'YWJj', sha256: crypto.createHash('sha256').update('abc').digest('hex') });
  op.params.uploadIds.push(doc.uploadId);
  let prompt;
  f.desktop.operate = async (_, method, params) => { prompt = params.text; assert.ok(!params.images); return { accepted: true }; };
  const { userMessage } = await f.gateway.dispatch('phone', 'success', op, true);
  const [file, text] = f.gateway.uploads.resolve('phone', 't', op.params.uploadIds);
  assert.equal(path.dirname(path.dirname(file)), root);
  assert.deepEqual(fs.readFileSync(file), bytes); assert.equal(fs.readFileSync(text, 'utf8'), 'abc');
  assert.ok(prompt.includes(file.replaceAll('\\', '/')) && prompt.includes('sample.txt'));
  assert.equal(userMessage.item.images.length, 1);
  f.gateway.imageReferences.clear();
  const preview = await f.gateway.perform('phone', 'images.read', { threadId: 't', itemId: userMessage.item.id, imageIndex: 0 }, true);
  assert.equal(preview.total, bytes.length);
});
test('file identifiers use full content index, partial live items keep questions and private blocks stay hidden', async t => {
  const f = fixture(); t.after(() => f.gateway.close());
  const image = f.gateway.presentItem('t','base',{ id: 'i', type:'userMessage', content:[{type:'text',text:'hello'}, {type:'input_image',file_id:'ref'}] });
  assert.equal(image.images.length, 1);
  const rpc = f.gateway.runtime.rpc;
  f.gateway.runtime.rpc = async (method, params) => {
    if (method === 'thread/images/read') {
      assert.deepEqual(params, {threadId:'t',turnId:'base',itemId:'i',index:1});
      return {result:'iVBORw0KGgo='};
    }
    if (method === 'thread/turns/list') return { data:[{id:'base',items:[{id:'q',type:'agentMessage',questions:[{title:'题目',options:['选项']}]}]}]};
    return rpc(method, params);
  };
  const preview = await f.gateway.perform('phone','images.read',{threadId:'t',itemId:'i',imageIndex:0},true);
  assert.equal(preview.mimeType,'image/png');
  f.desktop.threads.get('t').appTools = true;
  f.desktop.threads.get('t').turns[0].items = [{id:'q',type:'agentMessage',text:'live'}];
  const read = await f.gateway.perform('phone','threads.read',{threadId:'t'},true);
  assert.equal(read.history.data[0].items[0].questions[0].options[0], '选项');
  const safe = f.gateway.presentItem('t','base',{id:'o',type:'functionCallOutput',output:[{type:'encrypted_content',data:'private'},{type:'input_audio',data:'private'}]});
  assert.ok(!JSON.stringify(safe).includes('private'));
});
