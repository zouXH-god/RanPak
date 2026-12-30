// Run with Electron (without ELECTRON_RUN_AS_NODE): exercises the actual preload
// and contextBridge, which browser RPC mocks do not reproduce on their own.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { app, BrowserWindow, ipcMain } = require('electron');
const { fixture } = require('./server-groups.test');
const { registerServerGroupIpc } = require('../services/server-group-ipc');
const { createBatchPluginManager } = require('../services/server-group-plugins');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-renderer-ipc-test-'));
app.setPath('userData', root);
app.disableHardwareAcceleration();
const f = fixture(1);
for (const profile of f.profiles.values()) f.store.put('ssh_profile', profile.id, profile);
f.store.transaction = fn => fn();
let batchSequence = 0;
let window, services, server;
const html = `<!doctype html><html><body><script type="module">
import { reactive, ref } from '/vue.js';
import { toIpcPayload } from '/ipcPayload.js';
window.runIpcRegression = async () => {
  const api = window.electronAPI.serverGroups;
  const groupForm = ref({ name: 'Electron 分组测试', remark: '', profileIds: [] });
  let unsafeError = '';
  try { await api.saveGroup(groupForm.value); } catch (error) { unsafeError = error.message; }
  const group = await api.saveGroup(toIpcPayload(groupForm.value));
  if (!group.ok) throw new Error(group.error);
  const edited = await api.saveGroup(toIpcPayload(reactive({ ...group.data, name: '已编辑', profileIds: ['p1'] })));
  if (!edited.ok) throw new Error(edited.error);
  const script = await api.saveScript(toIpcPayload(ref({ name: 'test script', body: 'echo hello', shell: 'sh' }).value));
  if (!script.ok) throw new Error(script.error);
  const task = await api.submitTask(toIpcPayload(reactive({ groupId: group.data.id, profileIds: ['p1'], body: 'echo test' })));
  if (!task.ok) throw new Error(task.error);
  const settings = await api.savePluginSettings(toIpcPayload({ groupId: group.data.id, pluginId: '3proxy-manager', config: reactive({ users: [{ username: 'user', password: 'test-secret' }] }) }));
  if (!settings.ok) throw new Error(settings.error);
  const connection = await window.electronAPI.ssh.saveProfile(toIpcPayload(reactive({ name: 'connection', jumpHosts: [{ host: 'jump.invalid' }] })));
  const key = await window.electronAPI.ssh.savePrivateKey(toIpcPayload(ref({ name: 'key', content: 'fixture' }).value));
  const batch = await api.batchAddServers(toIpcPayload(reactive({ groupId: group.data.id, hosts: '192.0.2.60 192.0.2.61', shared: { port: 22, username: 'ops', password: 'batch-secret', jumpHosts: [{ host: 'jump.invalid', username: 'jump-user', password: 'hop-secret' }] } })));
  if (!batch.ok) throw new Error(batch.error);
  return { unsafeError, group: edited.data, taskStatus: task.data.status, connection, key, batch: batch.data };
};
</script></body></html>`;
(async () => {
    try {
        await app.whenReady();
        services = registerServerGroupIpc({ ipcMain, BrowserWindow, store: f.store, createRuntime: f.options.createRuntime, getSshRuntime: () => ({ normalizeProfile: input => ({ ...input, id: `batch-${++batchSequence}` }) }), localCodex: {}, pluginManager: createBatchPluginManager({ runtimeDir: root, bundledDir: path.resolve(__dirname, '../../batch-plugins') }) });
        ipcMain.handle('ssh:save-profile', (_event, payload) => ({ ok: true, data: payload }));
        ipcMain.handle('ssh:save-private-key', (_event, payload) => ({ ok: true, data: payload }));
        const assets = { '/vue.js': path.resolve(__dirname, '../../web/node_modules/vue/dist/vue.esm-browser.js'), '/ipcPayload.js': path.resolve(__dirname, '../../web/src/utils/ipcPayload.js') };
        server = http.createServer((request, response) => {
            response.setHeader('Content-Type', assets[request.url] ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
            response.end(assets[request.url] ? fs.readFileSync(assets[request.url]) : html);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        window = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, '../preload.js'), contextIsolation: true, nodeIntegration: false } });
        await window.loadURL(`http://127.0.0.1:${server.address().port}/`);
        const result = await window.webContents.executeJavaScript('window.runIpcRegression()');
        assert.match(result.unsafeError, /clone/i, 'reproduce the unconverted Vue Proxy failure through real Electron');
        assert.equal(result.group.name, '已编辑'); assert.deepEqual(result.group.profileIds, ['p1']);
        assert.equal(result.taskStatus, 'pending'); assert.equal(f.stats.calls.length, 0);
        assert.equal(result.connection.data.jumpHosts[0].host, 'jump.invalid'); assert.equal(result.key.data.name, 'key');
        assert.equal(result.batch.createdCount, 2);
        assert.equal(services.service.group(result.group.id).profileIds.length, 3);
        assert(!JSON.stringify(result.batch).includes('secret'), 'batch response must omit credentials');
        console.log('Real Electron contextBridge regression passed: reproduced clone error, then saved reactive forms successfully');
    } finally {
        window?.destroy(); await services?.dispose(); await f.service.dispose();
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        app.quit();
    }
})().catch(error => { console.error(error); app.exit(1); });
app.once('will-quit', () => {
    // Electron may briefly retain Chromium cache files; cleanup is best effort.
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});
