const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { CodexRuntime } = require('./runtime');
const { CodexDesktop } = require('./desktop');
const { PrivateStorage } = require('./storage');
const { CodexGateway, failure } = require('./gateway');
const { CodexLan } = require('./lan');
const { desktopDiagnostics } = require('./desktop-diagnostics');

function registerCodexRemote({ ipcMain, BrowserWindow, safeStorage, root, controlAgent, store }) {
  const runtime = new CodexRuntime({ cacheDir: path.join(root, 'codex-remote-schema') });
  let storage = new PrivateStorage(root, safeStorage), storageError;
  try { storage.read(); } catch (error) {
    storageError = `Codex 安全存储读取失败：${error.message}。请保留原凭证文件并检查系统账号。`;
    storage = { read: () => ({}), write: () => { throw new Error(storageError); } };
  }
  const desktop = new CodexDesktop();
  desktop.on('diagnostic', desktopDiagnostics(root));
  const gateway = new CodexGateway({ runtime, desktop, storage, deviceId: store.getMeta('device_id'), deviceName: os.hostname(),
    sendRelay: message => controlAgent.send(message), isCloudConnected: () => controlAgent.connected });
  if (storageError) gateway.lastError = storageError;
  const lan = new CodexLan(gateway); gateway.lan = lan;
  const notify = () => BrowserWindow.getAllWindows().forEach(window => { if (!window.isDestroyed()) window.webContents.send('codex-remote:state', gateway.snapshot()); });
  gateway.on('state', notify);
  controlAgent.codexCapabilities = () => gateway.capabilities();
  const receive = message => gateway.receive(message.sourceDeviceId, message).catch(error => { gateway.lastError = error.message; });
  controlAgent.on('codexMessage', receive);
  controlAgent.on('codexPeerOffline', deviceId => lan.closeAccountDevice(deviceId));
  controlAgent.on('status', ({ connected }) => { if (!connected) gateway.cloudDisconnected(); });
  async function result(operation) { try { return { ok: true, data: await operation() }; } catch (error) { return { ok: false, error: failure(error) }; } }
  ipcMain.handle('codex-remote:state', () => result(() => gateway.snapshot()));
  ipcMain.handle('codex-remote:enable', (_event, enabled) => result(async () => { const state = await gateway.setEnabled(enabled); await controlAgent.refreshCodexCapabilities?.(); return state; }));
  ipcMain.handle('codex-remote:configure', (_event, options) => result(() => gateway.configure(options)));
  ipcMain.handle('codex-remote:pair', () => result(() => lan.createPairing()));
  ipcMain.handle('codex-remote:revoke', (_event, deviceId) => result(() => gateway.revokePair(deviceId)));
  ipcMain.handle('codex-remote:confirm-thread', (_event, threadId) => result(() => gateway.confirmThread(threadId)));
  ipcMain.handle('codex-remote:request', (_event, method, params) => result(() => gateway.dispatch('local-pc', crypto.randomUUID(), { method, params, issuedAt: Date.now() }, true)));
  if (gateway.data.enabled) gateway.setEnabled(true).catch(error => { gateway.lastError = error.message; gateway.emitState(); });
  return gateway;
}
module.exports = { registerCodexRemote };
