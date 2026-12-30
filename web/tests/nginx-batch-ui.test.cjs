// Browser plugin not available; use bundled Playwright with real IPC handlers,
// an in-memory store and simulated readers. No external SSH or package installs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
const { fixture } = require('../../app/tests/server-groups.test');
const { registerServerGroupIpc } = require('../../app/services/server-group-ipc');
const { createBatchPluginManager } = require('../../app/services/server-group-plugins');
const { address, TYPES, keyOf } = require('../../app/services/server-group-plugins/nginx-cache');
const { digest } = require('../../app/services/server-group-plugins/nginx-config');

(async () => {
    const f = fixture(4), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-nginx-ui-'));
    const qaDir = process.env.RANPAK_QA_DIR || path.join(os.tmpdir(), 'ranpak-nginx-qa'); fs.mkdirSync(qaDir, { recursive: true });
    for (const profile of f.profiles.values()) f.store.put('ssh_profile', profile.id, profile);
    f.store.transaction = fn => fn();
    const handlers = new Map(), errors = []; let page, browser, module;
    try {
        module = registerServerGroupIpc({ store: f.store, createRuntime: f.options.createRuntime, localCodex: {},
            ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
            BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => !page || page.isClosed(), webContents: { send: (_name, payload) => page?.evaluate(value => window.__groupListeners?.forEach(fn => fn(value)), payload).catch(() => {}) } }] },
            pluginManager: createBatchPluginManager({ runtimeDir: temp, bundledDir: path.resolve(__dirname, '../../batch-plugins') }),
            packageManager: { list: () => [], versions: () => [], refresh: async () => [] },
        });
        module.plugins.initialize();
        const snapshot = count => {
            const files = [], sites = [];
            for (let i = 0; i < count; i++) {
                const name = i === 0 ? 'primary.conf' : `site-${i}.conf`, filename = '/etc/nginx/conf.d/' + name;
                const domain = i === 1 ? 'very-long-domain-name-for-responsive-layout.example.test' : `domain-${i}.test`;
                const content = `server { listen 80; server_name ${domain}; location / { proxy_pass http://only-in-body.test; } }\n`;
                files.push({ path: filename, content, sha256: digest(content), size: Buffer.byteLength(content), aliases: [filename] });
                sites.push({ path: filename, filename: name, domains: [domain], listens: ['80'], loaded: i !== count - 1, error: '' });
            }
            return { installed: true, version: 'nginx/1.30.0', state: 'active', serviceName: 'nginx', prefix: '/etc/nginx', binaryPath: '/usr/sbin/nginx', configPath: '/etc/nginx/nginx.conf', files, sites, warnings: [] };
        };
        module.plugins.nginxCache.commit(f.group.id, 'p1', address(f.profiles.get('p1')), snapshot(3));
        module.plugins.nginxCache.commit(f.group.id, 'p2', address(f.profiles.get('p2')), snapshot(1));
        module.plugins.nginxCache.commit(f.group.id, 'p3', address(f.profiles.get('p3')), snapshot(0));
        f.store.put(TYPES.status, keyOf(f.group.id, 'p4'), { result: 'failed', error: '', lastAttemptAt: new Date().toISOString() });
        let remoteReads = 0;
        module.plugins.nginxCache.readerFactory = (_runtime, profileId) => ({
            async detect() { remoteReads++; if (profileId === 'p2') throw new Error('模拟 SSH 权限不足'); if (profileId === 'p4') throw undefined; return { ...snapshot(0), files: undefined, sites: undefined }; },
            async list() { return []; },
            async read(filename) { const content = 'events {} http { server { listen 80; server_name refreshed.test; } }'; return { path: filename, content, sha256: digest(content), size: Buffer.byteLength(content) }; },
        });
        browser = await chromium.launch({ headless: true, channel: 'msedge' });
        page = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        await page.route('http://127.0.0.1:5174/api/**', route => route.fulfill({ json: { code: 200, data: route.request().url().endsWith('/auth/token') ? 'qa-token' : {} } }));
        await page.exposeFunction('__groupRpc', (method, payload) => {
            const handler = handlers.get(`server-groups:${method}`); if (!handler) throw new Error('Missing handler: ' + method); return handler({}, payload);
        });
        await page.addInitScript(() => {
            window.__groupListeners = [];
            const methods = ['listGroups', 'saveGroup', 'deleteGroup', 'profiles', 'listScripts', 'listTasks', 'listBridges', 'listPlugins', 'loadPlugin', 'listBundledPlugins', 'getPluginSettings', 'savePluginSettings', 'getPluginCache', 'getPluginCachedFile', 'clearPluginCache', 'pluginInspect', 'pluginSubmitTask', 'getTask', 'taskLogs', 'rejectTask', 'setPluginEnabled', 'listPluginVersions', 'refreshPluginPackages'];
            window.electronAPI = { apiBaseUrl: 'http://127.0.0.1:5174/api', serverGroups: Object.fromEntries(methods.map(method => [method, payload => window.__groupRpc(method, structuredClone(payload))])) };
            window.electronAPI.serverGroups.onChanged = callback => { window.__groupListeners.push(callback); return () => { window.__groupListeners = window.__groupListeners.filter(fn => fn !== callback); }; };
        });
        await page.goto(process.env.RANPAK_QA_URL || 'http://127.0.0.1:5174/server-groups');
        await page.getByRole('heading', { name: 'Production', exact: true }).waitFor();
        await page.getByRole('tab', { name: '批量插件', exact: true }).click();
        await page.locator('.plugin-select .el-select__wrapper').click();
        await page.getByRole('option', { name: 'Nginx 批量管理', exact: true }).click();
        const plugin = page.locator('.nginx-batch'); await plugin.getByRole('heading', { name: 'Nginx 批量管理', exact: true }).waitFor();
        await plugin.locator('.el-table__body-wrapper').first().getByText('Server 1', { exact: true }).waitFor();
        assert.equal(remoteReads, 0); assert.equal(f.stats.calls.length, 0, 'mounting must stay offline');
        assert.deepEqual(await plugin.locator('.el-table__body-wrapper').first().locator('strong').allTextContents(), ['Server 1', 'Server 2', 'Server 3', 'Server 4']);
        const legacyRow = plugin.locator('.el-table__body-wrapper').first().locator('tr').filter({ has: page.locator('strong', { hasText: 'Server 4' }) });
        await legacyRow.getByRole('button', { name: '采集日志', exact: true }).click();
        const logDrawer = page.getByRole('dialog', { name: '采集日志', exact: true });
        const logBody = logDrawer.getByRole('textbox', { name: '采集日志正文' });
        assert((await logBody.inputValue()).includes('没有详细采集日志'));
        assert.equal(remoteReads, 0);
        await logDrawer.getByRole('button', { name: '关闭', exact: true }).click();
        await page.screenshot({ path: path.join(qaDir, 'nginx-servers-desktop.png'), fullPage: true });
        await plugin.locator('.nginx-search .el-select__wrapper').click();
        await page.getByRole('option', { name: '站点数量：从少到多', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.nginx-batch .el-table__body-wrapper strong')?.textContent === 'Server 3');
        assert.deepEqual(await plugin.locator('.el-table__body-wrapper').first().locator('strong').allTextContents(), ['Server 3', 'Server 2', 'Server 1', 'Server 4']);
        await plugin.locator('.nginx-search .el-select__wrapper').click();
        await page.getByRole('option', { name: '站点数量：从多到少', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.nginx-batch .el-table__body-wrapper strong')?.textContent === 'Server 1');
        await plugin.locator('.el-table__expand-icon').first().click();
        await plugin.getByText('very-long-domain-name-for-responsive-layout.example.test', { exact: true }).waitFor();
        await plugin.getByRole('textbox', { name: '本地站点搜索' }).fill('DOMAIN-0.TEST');
        await plugin.getByText('找到 2 个站点文件，仅匹配域名与文件名。', { exact: true }).waitFor();
        await plugin.getByRole('button', { name: '查看', exact: true }).first().click();
        const detail = page.getByRole('dialog', { name: '缓存站点配置', exact: true });
        await detail.getByRole('textbox', { name: '站点配置正文' }).waitFor();
        assert((await detail.getByRole('textbox', { name: '站点配置正文' }).inputValue()).includes('only-in-body.test'));
        assert.equal(f.stats.calls.length, 0); assert.equal(remoteReads, 0);
        await detail.getByRole('button', { name: '编辑此站点', exact: true }).click();
        await detail.getByRole('textbox', { name: '站点配置正文' }).fill('server { listen 80; server_name edited.test; }');
        await detail.getByRole('button', { name: '创建配置下发任务', exact: true }).click();
        const task = page.getByRole('dialog', { name: '任务详情', exact: true });
        await task.getByRole('button', { name: '确认执行 1 台', exact: true }).waitFor();
        assert.equal(f.stats.calls.length, 0); assert.equal(module.service.task(module.service.tasks(f.group.id)[0].id).targets.length, 1);
        await page.screenshot({ path: path.join(qaDir, 'nginx-config-review.png'), fullPage: true });
        await task.getByRole('button', { name: '拒绝', exact: true }).click(); await task.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '批量插件', exact: true }).click();
        await plugin.getByRole('textbox', { name: '本地站点搜索' }).fill('only-in-body');
        await plugin.getByText('找到 0 个站点文件，仅匹配域名与文件名。', { exact: true }).waitFor();
        await plugin.getByRole('textbox', { name: '本地站点搜索' }).fill('');
        await plugin.getByRole('tab', { name: '安装与服务', exact: true }).click();
        await plugin.getByRole('button', { name: '创建安装 / 升级任务', exact: true }).click();
        await task.getByRole('button', { name: '确认执行 4 台', exact: true }).waitFor(); assert.equal(f.stats.calls.length, 0);
        await task.getByRole('button', { name: '拒绝', exact: true }).click(); await task.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '批量插件', exact: true }).click();
        await plugin.getByRole('tab', { name: '服务器与站点', exact: true }).click();
        await plugin.getByRole('button', { name: '刷新站点缓存', exact: true }).click();
        await plugin.getByText('2 台检查失败。已有完整缓存会保留；请点击对应服务器的“采集日志”查看原因。', { exact: true }).waitFor();
        assert.equal(remoteReads, 4);
        const p2 = module.plugins.getCache({ pluginId: 'nginx-manager', groupId: f.group.id }).servers.find(row => row.profileId === 'p2'); assert.equal(p2.count, 1); assert.equal(p2.result, 'failed');
        const failedRow = plugin.locator('.el-table__body-wrapper').first().locator('tr').filter({ has: page.locator('strong', { hasText: 'Server 2' }) });
        await failedRow.getByText('Nginx 探测失败：模拟 SSH 权限不足', { exact: true }).waitFor();
        await page.screenshot({ path: path.join(qaDir, 'nginx-partial-failure.png'), fullPage: true });
        const readCount = remoteReads, sshCalls = f.stats.calls.length;
        await failedRow.getByRole('button', { name: '采集日志', exact: true }).click();
        await logBody.waitFor();
        await page.waitForFunction(() => document.querySelector('textarea[aria-label="采集日志正文"]')?.value.includes('SSH 连接成功'));
        const logText = await logBody.inputValue();
        assert(logText.includes('Nginx 探测失败：模拟 SSH 权限不足')); assert(logText.includes('[error]'));
        assert.equal(remoteReads, readCount); assert.equal(f.stats.calls.length, sshCalls);
        await logDrawer.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))); });
        await page.screenshot({ path: path.join(qaDir, 'nginx-collection-log.png'), fullPage: true });
        await page.setViewportSize({ width: 720, height: 1000 });
        await page.waitForFunction(() => {
            const drawer = document.querySelector('textarea[aria-label="采集日志正文"]')?.closest('[role="dialog"]');
            const bounds = drawer?.getBoundingClientRect();
            return bounds && bounds.left >= 0 && bounds.right <= innerWidth && bounds.width <= innerWidth;
        });
        await page.screenshot({ path: path.join(qaDir, 'nginx-collection-log-narrow.png'), fullPage: true });
        await logDrawer.getByRole('button', { name: '关闭', exact: true }).click();
        await plugin.getByRole('tab', { name: '逐机设置', exact: true }).click();
        await page.screenshot({ path: path.join(qaDir, 'nginx-settings-narrow.png'), fullPage: true });
        await plugin.getByRole('tab', { name: '服务器与站点', exact: true }).click();
        await plugin.locator('.nginx-search').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(qaDir, 'nginx-servers-narrow.png'), fullPage: true });
        assert(!await page.locator('vite-error-overlay').count()); assert.equal(errors.length, 0, errors.join('\n'));
        console.log('Nginx UI passed: offline mount/search/details, sorting, single-target edit, install review, partial refresh, desktop/narrow; screenshots: ' + qaDir);
    } catch (error) {
        if (page) { console.error('UI diagnostics:', errors, (await page.locator('body').innerText()).slice(0, 5000)); await page.screenshot({ path: path.join(qaDir, 'nginx-failure.png'), fullPage: true }); }
        throw error;
    } finally { await browser?.close(); await module?.dispose(); await f.service.dispose(); fs.rmSync(temp, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
