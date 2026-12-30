// Browser plugin not available. Use Playwright with a real service and simulated SSH.
// Start Vite separately: npm run dev -- --host 127.0.0.1
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
const { fixture } = require('../../app/tests/server-groups.test');
const { registerServerGroupIpc } = require('../../app/services/server-group-ipc');
const { createBatchPluginManager } = require('../../app/services/server-group-plugins');

(async () => {
    const f = fixture(2, { scenario: (id, body) => body.includes('RANPAK_OS=') ? { delay: 50, stdout: 'RANPAK_OS=Linux\nRANPAK_ARCH=x86_64\nRANPAK_LIBC=glibc\nRANPAK_SYSTEMD=yes\n' } : { delay: 500, code: id === 'p2' ? 2 : 0, stderr: id === 'p2' ? 'simulated failure' : '' } });
    f.service.deleteGroup(f.group.id);
    for (const profile of f.profiles.values()) f.store.put('ssh_profile', profile.id, profile);
    f.store.transaction = fn => fn();
    let batchSequence = 0;
    let browser, page, module;
    const handlers = new Map(), errors = [];
    const pluginRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-batch-plugin-ui-'));
    const screenshotDir = process.env.RANPAK_QA_DIR || path.join(os.tmpdir(), 'ranpak-server-groups-qa');
    const cachedPackages = [];
    const localPackage = { id: 'qa-package', version: '1.0.3', name: '3proxy-1.0.3.x86_64.elf', size: 1024, kind: 'binary', format: 'elf', sha256: 'a'.repeat(64), arch: 'x86_64', libc: 'glibc' };
    fs.mkdirSync(screenshotDir, { recursive: true });
    try {
        module = registerServerGroupIpc({
            store: f.store, createRuntime: f.options.createRuntime,
            getSshRuntime: () => ({ normalizeProfile(input) {
                const profile = { ...structuredClone(input), id: `batch-${++batchSequence}` };
                f.profiles.set(profile.id, profile);
                return profile;
            } }),
            packageManager: {
                catalog: new Map([['official-test', { ...localPackage, id: 'official-test' }]]),
                versions: () => [{ tag: '1.0.3', name: '1.0.3' }],
                versionAssets: tag => { assert.equal(tag, '1.0.3'); return [{ ...localPackage, id: 'official-test', releaseTag: tag }]; },
                list: () => cachedPackages, refresh: async () => [{ ...localPackage, id: 'official-test' }],
                download: async id => { assert.equal(id, 'official-test'); if (!cachedPackages.length) cachedPackages.push(localPackage); return localPackage; },
                get: id => { assert.equal(id, localPackage.id); return localPackage; },
                upload: async () => { throw new Error('browser test must never upload before confirmation'); },
            },
            pluginManager: createBatchPluginManager({ runtimeDir: pluginRuntime, bundledDir: path.resolve(__dirname, '../../batch-plugins') }),
            ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
            BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => !page || page.isClosed(), webContents: { send: (_name, payload) => page?.evaluate(p => window.__groupListeners?.forEach(fn => fn(p)), payload).catch(() => {}) } }] },
            localCodex: { async startSession({ bridge }) {
                module.service.submit({ groupId: module.service.groups()[0].id, name: 'Codex 检查后生成的升级任务', body: 'echo reviewed-upgrade' }, { allowed: ['p1', 'p2'], bridgeId: bridge.id });
                return { started: true, pid: 1 };
            } },
        });
        browser = await chromium.launch({ headless: true, channel: 'msedge' });
        page = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
        page.on('pageerror', error => errors.push(error.message));
        page.on('requestfailed', request => console.error('Browser request failed:', request.url(), request.failure()?.errorText));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        await page.route('http://127.0.0.1:5174/api/**', route => route.fulfill({ json: { code: 200, data: route.request().url().endsWith('/auth/token') ? 'qa-token' : {} } }));
        await page.exposeFunction('__groupRpc', async (method, payload) => handlers.get(`server-groups:${method}`)({}, payload));
        await page.exposeFunction('__sshRpc', async (method, payload) => {
            if (method === 'listProfiles') return { ok: true, data: [...f.profiles.values()].map(({ secrets, ...profile }) => profile) };
            if (method === 'listPrivateKeys') return { ok: true, data: [] };
            if (method === 'saveProfile') { const profile = { ...payload, id: 'p3' }; f.profiles.set(profile.id, profile); f.store.put('ssh_profile', profile.id, profile); return { ok: true, data: profile }; }
            return { ok: false, error: 'Unsupported test operation' };
        });
        await page.addInitScript(() => {
            window.__groupListeners = [];
            window.electronAPI = {
                apiBaseUrl: 'http://127.0.0.1:5174/api',
                serverGroups: Object.fromEntries(['listGroups', 'saveGroup', 'deleteGroup', 'profiles', 'listScripts', 'saveScript', 'deleteScript', 'inspect', 'submitTask', 'editTask', 'confirmTask', 'rejectTask', 'listTasks', 'getTask', 'taskLogs', 'cancelTask', 'listBridges', 'closeBridge', 'startCodex'].map(method => [method, payload => window.__groupRpc(method, structuredClone(payload))])),
                ssh: Object.fromEntries(['listProfiles', 'listPrivateKeys', 'saveProfile'].map(method => [method, payload => window.__sshRpc(method, structuredClone(payload))])),
            };
            for (const method of ['listPlugins', 'loadPlugin', 'listBundledPlugins', 'setPluginEnabled', 'installPluginFile', 'installPluginUrl', 'uninstallPlugin', 'pluginInspect', 'pluginSubmitTask', 'pluginSubmitScript', 'getPluginSettings', 'savePluginSettings', 'listPluginPackages', 'listPluginVersions', 'refreshPluginPackages', 'downloadPluginPackage', 'downloadMatchedPluginPackages', 'importPluginPackage', 'retryTask']) window.electronAPI.serverGroups[method] = payload => window.__groupRpc(method, structuredClone(payload));
            window.electronAPI.serverGroups.batchAddServers = payload => window.__groupRpc('batchAddServers', structuredClone(payload));
            window.electronAPI.serverGroups.onChanged = fn => { window.__groupListeners.push(fn); return () => { window.__groupListeners = window.__groupListeners.filter(item => item !== fn); }; };
        });
        await page.goto(process.env.RANPAK_QA_URL || 'http://127.0.0.1:5174/server-groups');
        await page.getByRole('heading', { name: '服务器批量管理', exact: true }).waitFor();
        const field = (root, label) => root.locator('.el-form-item').filter({ has: page.locator('.el-form-item__label', { hasText: new RegExp(`^${label}$`) }) }).locator('input, textarea').first();
        const dialog = title => page.getByRole('dialog', { name: title, exact: true });
        await page.getByRole('button', { name: '创建服务器组', exact: true }).click();
        await field(dialog('新增服务器组'), '组名称').fill('生产服务器');
        await field(dialog('新增服务器组'), '备注').fill('浏览器验证用模拟服务器');
        await dialog('新增服务器组').getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('heading', { name: '生产服务器', exact: true }).waitFor();
        await page.getByRole('button', { name: '添加服务器', exact: true }).click();
        await dialog('添加服务器').locator('.el-select').click();
        await page.getByRole('option', { name: /Server 1/ }).click();
        await page.getByRole('option', { name: /Server 2/ }).click();
        await page.keyboard.press('Escape');
        await dialog('添加服务器').getByRole('button', { name: '加入当前组' }).click();
        await page.getByRole('cell', { name: 'Server 1', exact: true }).waitFor();
        await page.getByRole('button', { name: '批量检查', exact: true }).click();
        await dialog('服务器检查结果').getByText('output:p1').waitFor();
        await dialog('服务器检查结果').locator('.el-dialog__headerbtn').click();

        await page.getByRole('tab', { name: '脚本库' }).click();
        await page.getByRole('button', { name: '新增脚本', exact: true }).click();
        await field(dialog('新增脚本'), '名称').fill('检查版本');
        await field(dialog('新增脚本'), '脚本正文').fill('uname -a');
        await dialog('新增脚本').getByRole('button', { name: '保存脚本' }).click();
        await page.getByRole('cell', { name: '检查版本', exact: true }).waitFor();
        await page.getByRole('button', { name: '执行', exact: true }).click();
        await dialog('创建批量脚本任务').getByRole('button', { name: '创建并预览任务' }).click();
        await page.getByRole('dialog', { name: '任务详情' }).getByText('确认执行 2 台').waitFor();
        assert.equal(f.stats.calls.length, 2, 'only inspection may have executed before confirmation');
        const drawer = page.getByRole('dialog', { name: '任务详情' });
        await drawer.getByRole('textbox', { name: 'Server 1 脚本正文' }).fill('uname -a\necho reviewed');
        assert(await drawer.getByRole('button', { name: '确认执行 2 台' }).isDisabled());
        await drawer.getByRole('button', { name: '保存修改并刷新预览' }).click();
        await drawer.getByRole('button', { name: '刷新目标与预览' }).waitFor();
        await page.screenshot({ path: path.join(screenshotDir, 'review-desktop.png'), fullPage: true });
        await drawer.getByRole('button', { name: '确认执行 2 台' }).click();
        await drawer.getByText('失败', { exact: true }).first().waitFor();
        await drawer.locator('.el-table__body tr').filter({ hasText: 'Server 1' }).getByRole('button', { name: '查看' }).click();
        await drawer.locator('.log-output').filter({ hasText: 'output:p1' }).waitFor();
        await page.screenshot({ path: path.join(screenshotDir, 'task-logs-desktop.png'), fullPage: true });
        await drawer.locator('.el-table__body tr').filter({ hasText: 'Server 2' }).locator('.el-checkbox').click();
        await drawer.getByRole('button', { name: '为选中目标创建新任务' }).click();
        await drawer.getByRole('button', { name: '确认执行 1 台' }).waitFor();
        assert.equal(f.stats.calls.length, 4, 'retry also requires confirmation');
        await drawer.getByRole('button', { name: '拒绝', exact: true }).click();
        await drawer.getByText('已拒绝', { exact: true }).waitFor();
        await drawer.getByRole('button', { name: '关闭', exact: true }).click();

        await page.getByRole('tab', { name: '服务器', exact: true }).click();
        await page.getByRole('button', { name: '使用 Codex' }).click();
        await field(dialog('使用 Codex 管理当前组'), '第一个要求').fill('检查组内服务器并提交升级脚本');
        await dialog('使用 Codex 管理当前组').getByRole('button', { name: '授权并打开 Codex' }).click();
        await page.getByRole('cell', { name: 'Codex 检查后生成的升级任务', exact: true }).waitFor();
        assert.equal(f.stats.calls.length, 4);
        const codexRow = page.locator('.group-content .el-table__body tr').filter({ hasText: 'Codex 检查后生成的升级任务' });
        await codexRow.getByRole('button', { name: '预览与确认' }).click();
        await drawer.getByRole('button', { name: '确认执行 2 台' }).waitFor();
        await drawer.getByRole('button', { name: '拒绝', exact: true }).click();
        await drawer.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '服务器', exact: true }).click();
        await page.getByRole('button', { name: '关闭授权', exact: true }).click();

        await page.getByRole('button', { name: '添加服务器', exact: true }).click();
        await dialog('添加服务器').getByRole('tab', { name: '新建 SSH 连接' }).click();
        await field(dialog('添加服务器'), '连接名称').fill('新建节点');
        await field(dialog('添加服务器'), 'Host').fill('10.0.0.3');
        await dialog('添加服务器').getByRole('button', { name: '添加跳板机' }).click();
        await dialog('添加服务器').getByText('跳板机 1 · 待配置').click();
        await dialog('添加服务器').getByRole('button', { name: '移除跳板机' }).click();
        await dialog('添加服务器').getByRole('button', { name: '保存连接并加入组' }).click();
        await page.getByRole('cell', { name: '新建节点', exact: true }).waitFor();
        await dialog('添加服务器').waitFor({ state: 'hidden' });
        assert.equal(module.service.groups()[0].profileIds.length, 3);

        // Validate the compact layout inside the existing application shell.
        await page.setViewportSize({ width: 1100, height: 850 });
        await page.locator('.el-message').last().waitFor({ state: 'hidden' });
        await page.screenshot({ path: path.join(screenshotDir, 'servers-compact.png'), fullPage: true });
        const overflow = await page.locator('.server-groups').evaluate(el => el.scrollWidth > el.clientWidth + 2);
        assert.equal(overflow, false, 'module should not overflow its container');
        assert.equal(await page.getByRole('button', { name: '执行命令', exact: true }).isEnabled(), true);
        await page.setViewportSize({ width: 1560, height: 1000 });
        await page.getByRole('tab', { name: '批量插件', exact: true }).click();
        await page.getByRole('heading', { name: '3proxy 管理工具' }).waitFor();
        await page.getByRole('tab', { name: '状态与服务', exact: true }).click();
        await page.getByRole('button', { name: '检查 3proxy 状态', exact: true }).click();
        await page.locator('.proxy-output').filter({ hasText: 'output:p1' }).waitFor();
        assert.equal(f.stats.calls.length, 7, 'read-only 3proxy status should inspect exactly the selected group');
        await page.getByRole('tab', { name: '代理配置', exact: true }).click();
        await field(page.locator('.proxy-batch'), 'HTTP 端口').fill('3130');
        await field(page.locator('.proxy-batch'), '允许访问的客户端 IP / CIDR（每行一个）').fill('10.0.0.0/8');
        await page.locator('.proxy-batch .el-form-item').filter({ has: page.locator('.el-form-item__label', { hasText: /^SOCKS5$/ }) }).locator('.el-switch').click();
        await page.locator('.proxy-batch .el-form-item').filter({ has: page.locator('.el-form-item__label', { hasText: /^密码认证$/ }) }).locator('.el-switch').click();
        await page.getByRole('textbox', { name: '认证用户名 1', exact: true }).fill('proxy-user');
        await page.getByLabel('认证密码 1', { exact: true }).fill('proxy-secret');
        await page.getByRole('button', { name: '保存配置草稿', exact: true }).click();
        await page.getByText('已加密保存当前组的 3proxy 配置草稿', { exact: true }).waitFor();
        await page.getByRole('button', { name: '预览配置下发任务', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(screenshotDir, 'proxy-configuration-desktop.png'), fullPage: true });
        await page.getByRole('button', { name: '预览配置下发任务', exact: true }).click();
        await drawer.getByRole('button', { name: '确认执行 3 台' }).waitFor();
        assert.equal(f.stats.calls.length, 7, '3proxy configuration must wait for application confirmation');
        const proxyTask = module.service.tasks().find(t => t.pluginId === '3proxy-manager');
        assert.equal(proxyTask.source, 'plugin');
        assert(module.service.task(proxyTask.id).targets[0].body.includes('proxy -p3130 -i0.0.0.0'));
        assert(module.service.task(proxyTask.id).targets[0].body.includes('socks -p1080'));
        await drawer.getByRole('button', { name: '拒绝', exact: true }).click();
        await drawer.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '批量插件', exact: true }).click();
        await page.getByRole('button', { name: '管理批量插件', exact: true }).click();
        const pluginDialog = dialog('管理批量插件');
        await pluginDialog.locator('.el-switch').click();
        await page.getByText('暂无启用的批量管理插件', { exact: true }).waitFor();
        await pluginDialog.locator('.el-switch').click();
        await pluginDialog.locator('.el-dialog__headerbtn').click();
        await pluginDialog.waitFor({ state: 'hidden' });
        await page.getByText('已载入本组草稿', { exact: false }).waitFor();
        await page.getByRole('tab', { name: '代理配置', exact: true }).click();
        assert.equal(await field(page.locator('.proxy-batch'), 'HTTP 端口').inputValue(), '3130');
        await page.setViewportSize({ width: 1100, height: 850 });
        await page.locator('.el-message').last().waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '预览配置下发任务', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(screenshotDir, 'proxy-configuration-compact.png'), fullPage: true });
        assert.equal(await page.locator('.server-groups').evaluate(el => el.scrollWidth > el.clientWidth + 2), false);
        await page.setViewportSize({ width: 1560, height: 1000 });
        await page.getByRole('tab', { name: '应用包与部署', exact: true }).click();
        await page.getByLabel('3proxy 安装版本', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: '下载到本地', exact: true }).count(), 0);
        await page.getByRole('button', { name: '创建安装任务', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(screenshotDir, '3proxy-packages.png'), fullPage: true });
        await page.getByRole('button', { name: '创建安装任务', exact: true }).click();
        await drawer.getByRole('button', { name: '确认执行 3 台' }).waitFor();
        await drawer.getByText(/3proxy 版本：1.0.3/).waitFor();
        const deploymentTask = module.service.tasks().find(t => t.pluginAction === 'deploy');
        assert.equal(module.service.task(deploymentTask.id).deployment.versionTag, '1.0.3');
        assert.equal(f.stats.calls.length, 7, 'system inspection and package preparation must wait for confirmation');
        assert.equal(cachedPackages.length, 0, 'creating an install task must not download a package');
        await page.screenshot({ path: path.join(screenshotDir, '3proxy-deployment-review.png'), fullPage: true });
        await drawer.getByRole('button', { name: '拒绝', exact: true }).click();
        await drawer.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('tab', { name: '服务器', exact: true }).click();
        await page.getByRole('button', { name: '添加服务器', exact: true }).click();
        const batchDialog = dialog('添加服务器');
        await batchDialog.getByRole('tab', { name: '批量新建连接', exact: true }).click();
        await batchDialog.getByRole('textbox', { name: '服务器地址列表', exact: true }).fill('192.0.2.50\ninvalid..host');
        await field(batchDialog, '密码').fill('batch-ui-secret');
        await batchDialog.getByRole('button', { name: '批量保存并加入组', exact: true }).click();
        await batchDialog.getByText(/服务器地址格式无效/).waitFor();
        assert.equal(f.profiles.size, 3, 'invalid IP must not partially create profiles');
        await batchDialog.getByRole('textbox', { name: '服务器地址列表', exact: true }).fill('192.0.2.50\nServer_A_00002.Hostidc.NET,server_a_00002.hostidc.net.\n2001:db8::50');
        await field(batchDialog, '名称前缀（可选）').fill('批量节点');
        await field(batchDialog, '端口').fill('22022');
        await field(batchDialog, '用户名').fill('ops');
        await batchDialog.getByText(/服务器地址格式无效/).waitFor({ state: 'hidden' });
        await batchDialog.getByRole('button', { name: '批量保存并加入组', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(screenshotDir, 'batch-add-servers.png'), fullPage: true });
        await batchDialog.getByRole('button', { name: '批量保存并加入组', exact: true }).click();
        await batchDialog.waitFor({ state: 'hidden' });
        await page.getByRole('cell', { name: '批量节点 - 192.0.2.50', exact: true }).waitFor();
        assert.equal(module.service.groups()[0].profileIds.length, 6);
        const batchProfiles = [...f.profiles.values()].filter(p => p.id.startsWith('batch-'));
        assert.equal(batchProfiles.length, 3);
        assert(batchProfiles.some(p => p.host === 'server_a_00002.hostidc.net'), 'mixed domain input must normalize and deduplicate');
        assert(batchProfiles.every(p => p.username === 'ops' && p.port === 22022 && p.password === 'batch-ui-secret'));
        assert.equal(f.stats.calls.length, 7, 'batch creation must not initiate SSH operations');
        assert.equal(new URL(page.url()).pathname, '/server-groups');
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ result: 'server groups browser flow passed', title: await page.title(), errors, screenshots: screenshotDir, checks: ['create group', 'add SSH profiles', 'inspect', 'script library', 'edit and confirm', 'logs', 'retry requires confirmation', 'reject', 'Codex submission', 'revoke MCP', 'compact layout', 'official package list and download', 'platform inspection', 'package deployment requires confirmation', 'package hash preview', '3proxy status inspection', '3proxy authentication configuration', 'plugin tasks require confirmation', 'plugin enable/disable', 'encrypted draft restore', 'batch add shared authentication', 'invalid IP atomic validation', 'batch IP deduplication', 'batch creation without SSH execution'] }, null, 2));
    } finally { await module?.dispose(); await f.service.dispose(); await browser?.close(); fs.rmSync(pluginRuntime, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
