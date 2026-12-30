const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const archiver = require('archiver');
const { fixture, complete } = require('./server-groups.test');
const { BatchPluginService, createBatchPluginManager } = require('../services/server-group-plugins');
const { createPluginManager } = require('../services/ssh/plugin-manager');
const proxy = require('../services/server-group-plugins/proxy');
async function zip(files) {
    const archive = archiver('zip'), parts = [];
    const done = new Promise((resolve, reject) => { archive.on('data', b => parts.push(b)); archive.on('end', () => resolve(Buffer.concat(parts))); archive.on('error', reject); });
    for (const [name, content] of Object.entries(files)) archive.append(content, { name });
    await archive.finalize(); return done;
}
function shellTests(sh) {
    for (const body of [...Object.keys(proxy.ACTIONS).map(action => proxy.buildTask(action, { rawConfig: 'auth iponly\ndeny *\n' }).body), ...proxy.INSPECTIONS.map(action => proxy.inspection(action))]) {
        const parsed = spawnSync(sh, ['-n'], { input: body, encoding: 'utf8' }); assert.equal(parsed.status, 0, parsed.stderr);
    }
    const root = `/tmp/ranpak-proxy-fixture-${crypto.randomUUID()}`;
    const configPath = root + '/3proxy.cfg';
    const anonymous = proxy.buildTask('configure', { configPath, port: 3130, reloadAfterApply: false }).body;
    const authenticated = proxy.buildTask('configure', { configPath, authEnabled: true, users: [{ username: 'user', password: 'secret"$() value' }], reloadAfterApply: false }).body;
    const script = `set -eu
root=${proxy.quote(root)}
case "$root" in /tmp/ranpak-proxy-fixture-*) ;; *) exit 90;; esac
mkdir -p "$root/bin"
trap 'rm -rf -- "$root"' EXIT
printf '#!/bin/sh\\nprintf "0\\\\n"\\n' > "$root/bin/id"
printf '#!/bin/sh\\nexit 0\\n' > "$root/bin/chown"
chmod +x "$root/bin/id" "$root/bin/chown"
PATH="$root/bin:$PATH"; export PATH
printf 'original config\\n' > "$root/3proxy.cfg"
cat > "$root/task.sh" <<'ANON'
${anonymous}
ANON
sh "$root/task.sh"
grep -q 'proxy -p3130' "$root/3proxy.cfg"
grep -q 'original config' "$root"/3proxy.cfg.ranpak-backup-*
cat > "$root/task.sh" <<'AUTH'
${authenticated}
AUTH
sh "$root/task.sh"
grep -q 'auth strong' "$root/3proxy.cfg"
grep -Fq 'users "user:CL:secret""$() value"' "$root/3proxy.cfg"
${process.platform === 'win32' ? 'true' : '[ "$(stat -c \'%a\' "$root/3proxy.cfg")" = 600 ]'}
printf 'proxy fixture passed\\n'
`;
    const result = spawnSync(sh, ['-s'], { input: script, encoding: 'utf8', timeout: 20000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
}
(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-batch-plugins-'));
    const f = fixture(3), source = path.resolve(__dirname, '../../batch-plugins');
    const manager = createBatchPluginManager({ runtimeDir: root, bundledDir: source });
    const plugins = new BatchPluginService({ service: f.service, store: f.store, manager });
    try {
        assert.equal(plugins.list()[0].id, '3proxy-manager'); assert.equal(plugins.list()[0].scope, 'server-group');
        const ssh = createPluginManager({ runtimeDir: root }); assert.notEqual(ssh.getPluginsDir(), manager.getPluginsDir());
        assert(ssh.listBundledPlugins().some(p => p.id === 'nginx-manager')); assert.equal(ssh.listPlugins().length, 0);
        assert.throws(() => manager.loadPluginCode('../escape'), /ID/);
        assert(manager.loadPluginCode('3proxy-manager').code.includes('ProxyBatchManager'));
        const scope = { pluginId: '3proxy-manager', groupId: f.group.id, profileIds: ['p1'] };
        assert.equal((await plugins.inspect({ ...scope, action: 'status' })).length, 1);
        assert.throws(() => plugins.inspect({ ...scope, action: 'exec' }), /只读检查/);
        assert.throws(() => plugins.inspect({ ...scope, pluginId: 'squid-manager', action: 'status' }), /禁用/);
        const task = plugins.submit({ ...scope, action: 'configure', config: { port: 3130 } });
        assert.equal(task.status, 'pending'); assert.equal(f.stats.calls.length, 1);
        const edited = f.service.edit({ id: task.id, version: 1 }); assert.equal(edited.pluginName, '3proxy 管理');
        f.service.confirm({ id: task.id, version: 2 }); assert.equal((await complete(f.service, task.id)).status, 'succeeded');
        plugins.saveSettings({ ...scope, config: { password: 'draft-secret' } }); assert.equal(plugins.getSettings(scope).password, 'draft-secret');
        const other = f.service.saveGroup({ name: 'other', profileIds: ['p1'] }); assert.deepEqual(plugins.getSettings({ ...scope, groupId: other.id }), {});
        manager.setPluginEnabled('3proxy-manager', false); assert.throws(() => plugins.submit({ ...scope, action: 'start' }), /禁用/); manager.setPluginEnabled('3proxy-manager', true);
        const custom = { id: 'custom-batch', name: 'Custom', version: '1.0.0', scope: 'server-group', entry: 'component.js' };
        await manager.installFromZip(await zip({ 'manifest.json': JSON.stringify(custom), 'component.js': 'ctx.exports = { template: "<div>Custom</div>" };' }));
        assert.equal(plugins.submitScript({ ...scope, pluginId: custom.id, body: 'echo custom' }).source, 'plugin');
        assert.throws(() => plugins.inspect({ ...scope, pluginId: custom.id, action: 'status' }), /适配器/);
        await assert.rejects(async () => manager.installFromZip(await zip({ 'manifest.json': JSON.stringify({ ...custom, scope: 'ssh' }) })), /scope/);
        await assert.rejects(async () => manager.installFromZip(await zip({ 'manifest.json': JSON.stringify({ ...custom, entry: '../outside.js' }) })), /路径/);
        manager.uninstallPlugin(custom.id);
        for (const options of [{ port: 0 }, { socksEnabled: true, socksPort: 3128 }, { listen: '0.0.0.0; reboot' }, { allowedClients: '1.2.3.4\nauth none' }, { allowedClients: ['1.2.3.4/99'] }, { configPath: '/etc/../passwd' }, { serviceName: '3proxy;reboot' }, { authEnabled: true, users: [] }, { authEnabled: true, users: [{ username: 'a:b', password: 'secret' }] }]) assert.throws(() => proxy.buildTask('configure', options));
        assert.throws(() => proxy.inspection('logs', { lines: '1; reboot' })); assert.throws(() => proxy.buildTask('install'), /应用包/);
        const cfg = proxy.config({ authEnabled: true, allowedClients: '10.0.0.0/8', socksEnabled: true, users: [{ username: 'user', password: 'secret' }] });
        assert(cfg.text.includes('auth strong')); assert(cfg.text.includes('allow user 10.0.0.0/8')); assert(cfg.text.includes('socks -p1080'));
        for (const file of ['component.js', 'style.css', 'manifest.json']) assert.equal(fs.readFileSync(path.join(source, '3proxy-manager', file), 'utf8'), fs.readFileSync(path.resolve(__dirname, '../bundled-batch-plugins/3proxy-manager', file), 'utf8'));
        const sh = [process.env.RANPAK_TEST_SH, '/bin/sh', 'D:/Git/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/usr/bin/sh.exe')].find(p => p && fs.existsSync(p));
        if (sh) shellTests(sh);
        console.log('3proxy plugin lifecycle, configuration, credentials and Shell deployment tests passed');
    } finally { await f.service.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
