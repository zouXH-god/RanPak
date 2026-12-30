const { app, BrowserWindow, ipcMain } = require('electron');
const { Duplex, PassThrough } = require('node:stream');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { utils } = require('ssh2');
const { registerServerTransferIpc } = require('../services/server-transfer-ipc');

(async () => {
    await app.whenReady();
    app.on('browser-window-created', (_event, created) => {
        created.webContents.setBackgroundThrottling(false);
        created.webContents.on('console-message', details => { if (details.level === 'error') console.error('[renderer]', details.message); });
        created.webContents.on('did-fail-load', (_event, code, description) => console.error('load failed', code, description));
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-transfer-ui-'));
    const artifacts = path.join(root, 'screenshots'); fs.mkdirSync(artifacts);
    const calls = [], hostKey = utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH();
    const profiles = [{ id: 'a', name: '生产服务器', host: '10.0.0.11', username: 'deploy', port: 22 },
        { id: 'b', name: '备份服务器', host: '10.0.0.12', username: 'backup', port: 2222 },
        { id: 'c', name: '测试服务器', host: '10.0.0.13', username: 'test', port: 22 }];
    const entries = [
        { name: '项目资源', isDirectory: true, size: 0, mtime: 1796000000 },
        { name: '应用配置.json', isDirectory: false, size: 2048, mtime: 1796001000 },
        { name: '数据库备份-2026-11-30.tar.gz', isDirectory: false, size: 5242880, mtime: 1796002000 },
    ];
    const runtime = {
        listProfiles: () => profiles, getStoredProfile: id => { const profile = profiles.find(p => p.id === id); if (!profile) throw new Error('配置不存在'); return profile; },
        connect: async () => {}, dispose: async () => {}, getSession: () => ({ hostKey }),
        listDir: async p => ({ remotePath: p.remotePath === '.' ? `/home/${p.profileId}` : p.remotePath, items: p.profileId === 'b' ? [] : entries }),
        getSftp: async () => ({ stat: (_path, cb) => cb(null, { isDirectory: () => true }) }),
        openExecStream: async (id, command) => {
            calls.push({ id, command });
            const stream = new Duplex({ read() {}, write(_data, _enc, cb) { cb(); }, final(cb) { cb(); process.nextTick(() => stream.emit('close', 0)); } });
            stream.stderr = new PassThrough(); stream.close = () => stream.emit('close', 1);
            if (command.startsWith('LC_ALL=C')) setTimeout(() => { stream.emit('data', Buffer.from(' 2,048 100% 2.00kB/s 0:00:00\r')); stream.emit('close', 0); }, 250);
            return stream;
        },
    };
    let vite, registration, window, failed = false;
    ipcMain.handle('storage:migrate-legacy-local-storage', () => ({ ok: true }));
    ipcMain.handle('storage:list', () => []);
    try {
        const { createServer } = await import(pathToFileURL(path.resolve(__dirname, '../../web/node_modules/vite/dist/node/index.js')).href);
        const html = `<!doctype html><html><meta charset="UTF-8"><div id="app"></div><script type="module">
import { createApp } from 'vue';
import ElementPlus from 'element-plus';
import '/node_modules/element-plus/dist/index.css';
import '/src/index.css'; import '/src/element-theme.css';
import Component from '/src/pages/ServerTransferWindow.vue';
createApp(Component).use(ElementPlus).mount('#app');
</script></html>`;
        vite = await createServer({ configFile: path.resolve(__dirname, '../../web/vite.config.js'), root: path.resolve(__dirname, '../../web'), server: { host: '127.0.0.1', port: 0 },
            plugins: [{ name: 'server-transfer-test-page', configureServer(server) {
                server.middlewares.use('/__transfer_test', async (_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(await server.transformIndexHtml('/__transfer_test', html)); });
            } }] });
        await vite.listen();
        const address = `http://127.0.0.1:${vite.httpServer.address().port}/__transfer_test`;
        function OffscreenWindow(options) {
            const created = new BrowserWindow({ ...options, webPreferences: { ...options.webPreferences, offscreen: true, backgroundThrottling: false } });
            created.show = () => {};
            return created;
        }
        let runtimeDirectoryReady = false;
        registration = registerServerTransferIpc({ ipcMain, BrowserWindow: OffscreenWindow, createRuntime: () => runtime,
            getJournalPath: () => { assert(runtimeDirectoryReady, 'journal path must be resolved after app runtime initialization'); return path.join(root, 'cleanup.json'); },
            preloadPath: path.resolve(__dirname, '../preload.js'), buildRendererUrl: () => address });
        // Invoke the same public open handler through a separate real renderer.
        const opener = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, '../preload.js'), contextIsolation: true } });
        await opener.loadURL('about:blank');
        const unauthorized = await opener.webContents.executeJavaScript('window.electronAPI.ssh.serverTransfer.state()');
        assert.equal(unauthorized.ok, false);
        runtimeDirectoryReady = true;
        const opened = await opener.webContents.executeJavaScript('window.electronAPI.ssh.openServerTransfer({profileId:"a"})');
        assert.equal(opened.ok, true, opened.error);
        window = BrowserWindow.fromId(opened.data.windowId); window.hide();
        opener.destroy();
        const evaluate = code => Promise.race([
            window.webContents.executeJavaScript(code),
            new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Renderer did not respond: ${code}`)), 5000); timer.unref(); }),
        ]);
        const until = async code => {
            for (let i = 0; i < 160; i++) { if (await evaluate(code)) return; await new Promise(resolve => setTimeout(resolve, 100)); }
            throw new Error(`UI condition failed: ${code}`);
        };
        const choose = async (index, name) => {
            await evaluate(`document.querySelectorAll('.el-select__wrapper')[${index}].click()`);
            const options = `document.getElementById(document.querySelectorAll('.el-select')[${index}].querySelector('[role="combobox"]').getAttribute('aria-controls'))`;
            await until(`${options}?.querySelectorAll('.el-select-dropdown__item').length > 0`);
            await evaluate(`[...${options}.querySelectorAll('.el-select-dropdown__item')].find(element => element.textContent.includes(${JSON.stringify(name)})).click()`);
            await new Promise(resolve => setTimeout(resolve, 250));
        };
        await until(`document.querySelectorAll('.file-pane')[0]?.textContent.includes('应用配置.json')`);
        assert.equal(calls.length, 0, 'opening and browsing must not inject credentials');
        await new Promise(resolve => setTimeout(resolve, 150));
        fs.writeFileSync(path.join(artifacts, 'initial.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        await choose(1, '备份服务器');
        await until(`document.querySelectorAll('.file-pane')[1]?.textContent.includes('/home/b') || document.querySelectorAll('.pathbar input')[1]?.value === '/home/b'`);
        await evaluate(`[...document.querySelectorAll('.file-pane')[0].querySelectorAll('.el-table__body tr')].find(row => row.textContent.includes('应用配置.json')).querySelector('.el-checkbox').click()`);
        await until(`!document.querySelectorAll('.pane-header .el-button')[0].disabled`);
        await evaluate(`document.querySelectorAll('.pane-header .el-button')[0].click()`);
        await until(`document.querySelector('.task-stage.done')`);
        const state = await evaluate('window.electronAPI.ssh.serverTransfer.state()');
        assert.equal(state.data.tasks[0].source.id, 'a'); assert.equal(state.data.tasks[0].target.id, 'b');
        assert.deepEqual(state.data.tasks[0].paths, ['/home/a/应用配置.json']);
        assert.equal(state.data.tasks[0].destination, '/home/b');
        assert(!JSON.stringify(state).includes('PRIVATE KEY'));
        assert(calls.some(call => call.id === 'a' && call.command.startsWith('LC_ALL=C')));
        await choose(0, '测试服务器');
        await choose(1, '生产服务器');
        await until(`document.querySelectorAll('.pathbar input')[0]?.value === '/home/c' && document.querySelectorAll('.pathbar input')[1]?.value === '/home/a'`);
        await evaluate(`document.querySelectorAll('.file-pane')[1].querySelector('.el-table__body .el-checkbox').click()`);
        await until(`!document.querySelectorAll('.pane-header .el-button')[1].disabled`);
        // Both ends contain this directory, so the overwrite confirmation must appear.
        await evaluate(`document.querySelectorAll('.pane-header .el-button')[1].click()`);
        await until(`document.querySelector('.el-message-box')?.textContent.includes('确认覆盖')`);
        await evaluate(`document.querySelector('.el-message-box__btns .el-button--primary').click()`);
        await until(`document.querySelectorAll('.task-stage.done').length === 2`);
        const reversed = await evaluate('window.electronAPI.ssh.serverTransfer.state()');
        assert.equal(reversed.data.tasks[0].source.id, 'a'); assert.equal(reversed.data.tasks[0].target.id, 'c');
        await new Promise(resolve => setTimeout(resolve, 150));
        fs.writeFileSync(path.join(artifacts, 'desktop.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        window.setSize(900, 580); await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
        fs.writeFileSync(path.join(artifacts, 'compact.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        await registration.dispose();
        console.log(`Real Electron UI/IPC checks passed: owner isolation, delayed injection, server switching, both transfer directions, overwrite confirmation. Screenshots: ${artifacts}`);
    } catch (error) {
        failed = true; console.error(error);
        if (window && !window.isDestroyed()) console.error((await window.webContents.executeJavaScript('document.body.innerText')).slice(0, 3000));
    } finally {
        window?.destroy(); await registration?.dispose(); await vite?.close(); app.exit(failed ? 1 : 0);
    }
})().catch(error => { console.error(error); app.exit(1); });
