// Start Vite before running: npm run dev -- --host 127.0.0.1
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));

(async () => {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/__ssh_jump_test', route => route.fulfill({ contentType: 'text/html', body: `
      <div id="app"></div><script type="module">
      import { createApp } from '/node_modules/.vite/deps/vue.js';
      import ElementPlus from '/node_modules/.vite/deps/element-plus.js';
      import '/node_modules/element-plus/dist/index.css';
      import '/src/index.css';
      import '/src/element-theme.css';
      import SshTool from '/src/pages/SshTool.vue';
      createApp(SshTool).use(ElementPlus).mount('#app');
      </script>` }));
    await page.addInitScript(() => {
      const profiles = [
        { id: 'target', name: '目标服务器', host: '192.0.2.20', port: 22, username: 'root', jumpHosts: [] },
        { id: 'bastion', name: '生产跳板机', host: '192.0.2.10', port: 2222, username: 'ops', jumpHosts: [] },
      ];
      window.__savedProfiles = [];
      window.electronAPI = { ssh: {
        listSessions: async () => ({ ok: true, data: { profiles, folders: [], tunnels: [] } }),
        listPrivateKeys: async () => ({ ok: true, data: [] }),
        listPresetCommands: async () => ({ ok: true, data: [] }),
        saveProfile: async payload => {
          window.__savedProfiles.push(structuredClone(payload));
          const profile = { ...payload, jumpHosts: payload.jumpHosts.map(h => h.sourceMode === 'existing'
            ? { id: 'hop-reference', sourceProfileId: h.sourceProfileId, host: '192.0.2.10', port: 2222, username: 'ops' } : { ...h, sourceProfileId: '', id: 'hop-manual' }) };
          profiles[0] = profile;
          return { ok: true, data: profile };
        },
      } };
    });
    await page.goto('http://127.0.0.1:5174/__ssh_jump_test');
    await page.locator('.session-add').click();
    const dialog = page.getByRole('dialog', { name: 'SSH 配置管理' });
    await dialog.getByText('目标服务器', { exact: true }).click();
    await dialog.getByRole('button', { name: '添加', exact: true }).click();
    const hop = dialog.locator('.jump-host-item');
    await hop.getByText('选择已有服务器', { exact: true }).click();
    await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
    assert.equal(await page.evaluate(() => window.__savedProfiles.length), 0);
    await hop.locator('.el-select').click();
    await page.getByRole('option', { name: /生产跳板机/ }).waitFor();
    assert.equal(await page.getByRole('option', { name: /目标服务器/ }).count(), 0);
    await hop.locator('.el-select input').fill('192.0.2.10');
    await page.getByRole('option', { name: /生产跳板机/ }).click();
    await hop.screenshot({ path: path.join(os.tmpdir(), 'ranpak-ssh-jump-existing.png') });
    await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
    await page.waitForFunction(() => window.__savedProfiles.length === 1);
    assert.equal(await page.evaluate(() => window.__savedProfiles[0].jumpHosts[0].sourceProfileId), 'bastion');
    await hop.getByText('直接关联该服务器', { exact: false }).waitFor();
    assert.equal(await hop.getByPlaceholder('跳板机地址').count(), 0);
    await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
    await page.waitForFunction(() => window.__savedProfiles.length === 2);
    assert.equal(await page.evaluate(() => window.__savedProfiles[1].jumpHosts[0].sourceProfileId), 'bastion');
    await hop.getByText('新增连接信息', { exact: true }).click();
    await hop.getByPlaceholder('跳板机地址').waitFor();
    assert.equal(await hop.getByPlaceholder('跳板机地址').inputValue(), '192.0.2.10');
    await hop.getByPlaceholder('跳板机地址').fill('192.0.2.30');
    await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
    await page.waitForFunction(() => window.__savedProfiles.length === 3);
    assert.equal(await page.evaluate(() => window.__savedProfiles[2].jumpHosts[0].host), '192.0.2.30');
    await hop.screenshot({ path: path.join(os.tmpdir(), 'ranpak-ssh-jump-manual.png') });
    assert.deepEqual(errors, []);
    console.log('SSH jump host UI tests passed: mode switching, search, self exclusion, validation, save and edit');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
