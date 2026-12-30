const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const localStore = require('../services/local-store');
const { encodedPowerShellArgs, getMediaState, executePowerCommand } = require('../services/remote-control/windows-control');
const controlAgent = require('../services/remote-control/control-agent');
const { isPrivateIPv4 } = controlAgent;
const { createBinaryFileFrame, parseBinaryFileFrame, binaryTransferProfile } = controlAgent;
const WebSocket = require('ws');

const source = fs.readFileSync(path.join(__dirname, '..', 'services', 'remote-control', 'scripts', 'media-state.ps1'), 'utf8');
const args = encodedPowerShellArgs(source);
assert.strictEqual(args.includes('-File'), false, '媒体脚本不能通过 asar 内的 -File 路径执行');
const encodedIndex = args.indexOf('-EncodedCommand');
assert(encodedIndex >= 0);
assert.strictEqual(Buffer.from(args[encodedIndex + 1], 'base64').toString('utf16le'), source);
assert.strictEqual(isPrivateIPv4('192.168.1.20'), true);
assert.strictEqual(isPrivateIPv4('10.0.0.2'), true);
assert.strictEqual(isPrivateIPv4('172.31.2.8'), true);
assert.strictEqual(isPrivateIPv4('100.64.1.2'), true);
assert.strictEqual(isPrivateIPv4('8.8.8.8'), false);
assert.strictEqual(isPrivateIPv4('172.32.0.1'), false);
const framed = createBinaryFileFrame('11111111-2222-4333-8444-555555555555', 7, Buffer.from('binary'));
assert.deepStrictEqual(parseBinaryFileFrame(framed), {
  id: '11111111-2222-4333-8444-555555555555', sequence: 7, payload: Buffer.from('binary'),
});
assert(binaryTransferProfile(60 * 1024 * 1024).windowSize > binaryTransferProfile(3 * 1024 * 1024).windowSize);

(async () => {
  let powerInvocation;
  const powerResult = await executePowerCommand('/s', async (...invocation) => { powerInvocation = invocation; });
  assert.deepStrictEqual(powerInvocation, ['shutdown.exe', ['/s', '/f', '/t', '0'], { windowsHide: true }]);
  assert.deepStrictEqual(powerResult, { accepted: true, forced: true });
  await assert.rejects(
    executePowerCommand('/r', async () => { const error = new Error('����'); error.code = 1271; throw error; }),
    /Windows 重启命令执行失败（错误代码 1271）/,
  );

  await controlAgent.ensureDirectServer();
  const sourceDeviceId = 'test-controller';
  const sessionId = 'test-session';
  const token = 't'.repeat(43);
  controlAgent.inboundAuthorizations.set(sourceDeviceId, { sessionId, token, expiresAt: Date.now() + 5000 });
  const direct = new WebSocket(`ws://127.0.0.1:${controlAgent.directPort}`);
  const authenticated = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('direct authentication timeout')), 3000);
    direct.on('open', () => direct.send(JSON.stringify({ type: 'direct.auth', sourceDeviceId, sessionId, token })));
    direct.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(raw));
      if (message.type === 'direct.authResult') { clearTimeout(timer); resolve(message.accepted); }
    });
    direct.on('error', reject);
  });
  assert.strictEqual(authenticated, true);
  assert.strictEqual(controlAgent.inboundDirectSockets.get(sourceDeviceId) != null, true);
  const stateResult = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('direct command timeout')), 12000);
    direct.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(raw));
      if (message.type === 'command.result' && message.id === 'direct-state-test') {
        clearTimeout(timer); resolve(message);
      }
    });
  });
  direct.send(JSON.stringify({
    version: 1, id: 'direct-state-test', type: 'command.request',
    payload: { command: 'state.get', args: {} },
  }));
  const directResult = await stateResult;
  assert.strictEqual(directResult.payload.ok, true);
  assert.strictEqual(typeof directResult.payload.result.state.media.available, 'boolean');
  assert.strictEqual(typeof directResult.payload.result.state.system.locked, 'boolean');
  assert.strictEqual(typeof directResult.payload.result.state.system.muted, 'boolean');
  assert(
    directResult.payload.result.state.system.volumePercent === null
      || typeof directResult.payload.result.state.system.volumePercent === 'number',
  );
  const waitForDirectMessage = (predicate, timeoutMs = 3000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { direct.off('message', listener); reject(new Error('direct file message timeout')); }, timeoutMs);
    const listener = (raw, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(raw));
      if (!predicate(message)) return;
      clearTimeout(timer); direct.off('message', listener); resolve(message);
    };
    direct.on('message', listener);
  });
  const transferId = 'direct-file-test';
  const appsResult = waitForDirectMessage((message) => message.id === 'direct-apps-test');
  direct.send(JSON.stringify({ version: 1, id: 'direct-apps-test', type: 'command.request', payload: { command: 'apps.list', args: { offset: 0 } } }));
  const appsMessage = await appsResult;
  assert.strictEqual(appsMessage.payload.ok, true);
  assert(Array.isArray(appsMessage.payload.result.apps));
  assert.strictEqual(appsMessage.payload.result.offset, 0);
  const missingApp = waitForDirectMessage((message) => message.id === 'direct-app-missing');
  direct.send(JSON.stringify({ version: 1, id: 'direct-app-missing', type: 'command.request', payload: { command: 'apps.launch', args: { id: 'C:\\arbitrary.exe' } } }));
  const missingAppMessage = await missingApp;
  assert.strictEqual(missingAppMessage.payload.ok, false);
  assert.match(missingAppMessage.payload.error, /快捷应用不存在/);
  const accepted = waitForDirectMessage((message) => message.type === 'file.accept' && message.id === transferId);
  direct.send(JSON.stringify({ version: 1, id: transferId, type: 'file.offer', payload: { name: '../unsafe.txt', size: 5 } }));
  await accepted;
  const acknowledged = waitForDirectMessage((message) => message.type === 'file.ack' && message.id === transferId);
  direct.send(JSON.stringify({ version: 1, id: transferId, type: 'file.chunk', payload: { data: Buffer.from('hello').toString('base64') } }));
  const ack = await acknowledged;
  assert.strictEqual(ack.payload.transferred, 5);
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('direct file completion timeout')), 3000);
    const listener = (snapshot) => {
      const transfer = snapshot.fileTransfers?.find((item) => item.id === transferId);
      if (transfer?.status !== 'completed') return;
      clearTimeout(timer); controlAgent.off('state', listener); resolve(transfer);
    };
    controlAgent.on('state', listener);
  });
  direct.send(JSON.stringify({ version: 1, id: transferId, type: 'file.complete', payload: {} }));
  const received = await completed;
  assert.strictEqual(received.name, 'unsafe.txt');
  const receivedFile = controlAgent.getReceivedFile(transferId);
  assert.strictEqual(fs.readFileSync(receivedFile.filePath, 'utf8'), 'hello');
  fs.unlinkSync(receivedFile.filePath);
  const binaryTransferId = crypto.randomUUID();
  const firstBinaryChunk = Buffer.alloc(512 * 1024, 0x61);
  const secondBinaryChunk = Buffer.alloc(256 * 1024, 0x62);
  const binaryAccepted = waitForDirectMessage((message) => message.type === 'file.accept' && message.id === binaryTransferId);
  direct.send(JSON.stringify({
    version: 1, id: binaryTransferId, type: 'file.offer',
    payload: { name: 'binary.dat', size: firstBinaryChunk.length + secondBinaryChunk.length, protocols: ['binary-v2', 'json-v1'] },
  }));
  assert.strictEqual((await binaryAccepted).payload.protocol, 'binary-v2');
  const binaryAcknowledged = waitForDirectMessage((message) => message.type === 'file.ack'
    && message.id === binaryTransferId && message.payload.sequence === 1);
  direct.send(createBinaryFileFrame(binaryTransferId, 0, firstBinaryChunk));
  direct.send(createBinaryFileFrame(binaryTransferId, 1, secondBinaryChunk));
  const binaryAck = await binaryAcknowledged;
  assert.strictEqual(binaryAck.payload.transferred, firstBinaryChunk.length + secondBinaryChunk.length);
  const binaryCompleted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('binary file completion timeout')), 3000);
    const listener = (snapshot) => {
      const transfer = snapshot.fileTransfers?.find((item) => item.id === binaryTransferId);
      if (transfer?.status !== 'completed') return;
      clearTimeout(timer); controlAgent.off('state', listener); resolve(transfer);
    };
    controlAgent.on('state', listener);
  });
  direct.send(JSON.stringify({ version: 1, id: binaryTransferId, type: 'file.complete', payload: { protocol: 'binary-v2' } }));
  await binaryCompleted;
  const binaryFile = controlAgent.getReceivedFile(binaryTransferId);
  const binaryContent = fs.readFileSync(binaryFile.filePath);
  assert.strictEqual(binaryContent.length, firstBinaryChunk.length + secondBinaryChunk.length);
  assert.strictEqual(binaryContent[0], 0x61);
  assert.strictEqual(binaryContent[firstBinaryChunk.length], 0x62);
  fs.unlinkSync(binaryFile.filePath);
  const outboundPath = path.join(os.tmpdir(), `ranpak-binary-send-${crypto.randomUUID()}.dat`);
  const outboundContent = crypto.randomBytes(3 * 1024 * 1024);
  fs.writeFileSync(outboundPath, outboundContent);
  controlAgent.outgoingSessions.set(sourceDeviceId, { sessionId, directToken: token, status: 'connected', route: 'direct' });
  const outboundOfferPromise = waitForDirectMessage((message) => message.type === 'file.offer');
  await controlAgent.sendFile(sourceDeviceId, outboundPath);
  const outboundOffer = await outboundOfferPromise;
  assert(outboundOffer.payload.protocols.includes('binary-v2'));
  const outboundChunks = [];
  let outboundTransferred = 0;
  const outboundCompleted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('binary outbound transfer timeout')), 10000);
    const listener = (raw, isBinary) => {
      if (isBinary) {
        const frame = parseBinaryFileFrame(raw);
        if (!frame || frame.id !== outboundOffer.id) return;
        outboundChunks.push(frame.payload); outboundTransferred += frame.payload.length;
        direct.send(JSON.stringify({
          version: 1, id: frame.id, type: 'file.ack',
          payload: { protocol: 'binary-v2', sequence: frame.sequence, transferred: outboundTransferred },
        }));
        return;
      }
      const message = JSON.parse(String(raw));
      if (message.type !== 'file.complete' || message.id !== outboundOffer.id) return;
      clearTimeout(timer); direct.off('message', listener); resolve();
    };
    direct.on('message', listener);
  });
  direct.send(JSON.stringify({ version: 1, id: outboundOffer.id, type: 'file.accept', payload: { protocol: 'binary-v2' } }));
  await outboundCompleted;
  assert.deepStrictEqual(Buffer.concat(outboundChunks), outboundContent);
  const outboundTransfer = controlAgent.fileTransfers.get(outboundOffer.id);
  assert.strictEqual(outboundTransfer.status, 'completed');
  assert(outboundTransfer.speedBytesPerSecond > 0);
  assert(outboundTransfer.windowSize >= 2 * 1024 * 1024);
  fs.unlinkSync(outboundPath);
  controlAgent.outgoingSessions.delete(sourceDeviceId);
  const rejectedId = 'direct-file-rejected';
  controlAgent.fileTransfers.set(rejectedId, { id: rejectedId, deviceId: sourceDeviceId, direction: 'send', name: 'no.txt', size: 1, transferred: 0, status: 'waiting', route: 'direct' });
  const rejected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('direct file rejection timeout')), 3000);
    const listener = (snapshot) => {
      const transfer = snapshot.fileTransfers?.find((item) => item.id === rejectedId);
      if (transfer?.status !== 'failed') return;
      clearTimeout(timer); controlAgent.off('state', listener); resolve(transfer);
    };
    controlAgent.on('state', listener);
  });
  direct.send(JSON.stringify({ version: 1, id: rejectedId, type: 'file.cancel', payload: { error: '接收端已拒绝文件' } }));
  assert.strictEqual((await rejected).error, '接收端已拒绝文件');
  direct.close();
  await new Promise((resolve) => controlAgent.directServer.close(resolve));
  controlAgent.directServer = null;
  controlAgent.directPort = 0;

  const historyKey = 'control_file_transfer_history';
  const previousHistory = localStore.getMeta(historyKey);
  const receivedHistoryPath = path.join(os.tmpdir(), `ranpak-history-received-${crypto.randomUUID()}.txt`);
  const sentHistoryPath = path.join(os.tmpdir(), `ranpak-history-sent-${crypto.randomUUID()}.txt`);
  fs.writeFileSync(receivedHistoryPath, 'received');
  fs.writeFileSync(sentHistoryPath, 'sent');
  try {
    localStore.setMeta(historyKey, JSON.stringify([
      { id: 'received-history', direction: 'receive', name: 'received.txt', path: receivedHistoryPath },
      { id: 'sent-history', direction: 'send', name: 'sent.txt', path: sentHistoryPath },
    ]));
    await controlAgent.deleteTransferHistory('received-history');
    assert.strictEqual(fs.existsSync(receivedHistoryPath), false, '删除接收记录时应删除接收文件');
    await controlAgent.deleteTransferHistory('sent-history');
    assert.strictEqual(fs.existsSync(sentHistoryPath), true, '删除发送记录时不应删除原文件');
    assert.deepStrictEqual(controlAgent.transferHistory(), []);
  } finally {
    if (fs.existsSync(receivedHistoryPath)) fs.unlinkSync(receivedHistoryPath);
    if (fs.existsSync(sentHistoryPath)) fs.unlinkSync(sentHistoryPath);
    localStore.setMeta(historyKey, previousHistory || '[]');
  }

  const state = await getMediaState();
  assert.strictEqual(typeof state.available, 'boolean');
  assert(!String(state.error || '').includes('app.asar'), '媒体采集不应向 PowerShell 传递 asar 文件路径');
  console.log('remote control tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
