const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parse, inventory, digest, patternRegex } = require('../services/server-group-plugins/nginx-config');
const { RemoteReader } = require('../services/server-group-plugins/nginx-remote');
const { createDiagnostics, safeText } = require('../services/server-group-plugins/nginx-diagnostics');
const { serviceFlags, words } = require('../services/server-group-plugins/nginx-detect');
const { NginxCache, TYPES, address, keyOf } = require('../services/server-group-plugins/nginx-cache');
const nginx = require('../services/server-group-plugins/nginx');
const { BatchPluginService, createBatchPluginManager } = require('../services/server-group-plugins');
const { fixture, complete } = require('./server-groups.test');
const testShell = () => [process.env.RANPAK_TEST_SH, '/bin/sh', 'D:/Git/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/usr/bin/sh.exe')].find(file => file && fs.existsSync(file));

function readerFixture() {
    const files = new Map([
        ['/etc/nginx/nginx.conf', 'events {}\nhttp { include mime.types; include conf.d/*.conf; include sites-enabled/*; server { listen 81; server_name main.test; } } stream { server { listen 9000; proxy_pass stream_backend; } }'],
        ['/etc/nginx/mime.types', 'types { text/html html; }'],
        ['/etc/nginx/conf.d/a.conf', '# server { server_name fake.test; }\nserver { listen 80; server_name a.test alias.test; include "../ignored"; }'],
        ['/etc/nginx/sites-available/b', 'server { listen 443 ssl; server_name b.test; } server { listen 80; server_name b.test; }'],
        ['/etc/nginx/sites-available/off.conf', 'server { listen 8080; server_name off.test; location / { proxy_pass http://body-only-search.test; } }'],
        ['/etc/nginx/snippets/headers.conf', 'server_name "quoted#name.test";'],
    ]);
    files.set('/etc/nginx/conf.d/a.conf', files.get('/etc/nginx/conf.d/a.conf').replace('../ignored', 'snippets/headers.conf'));
    const links = new Map([['/etc/nginx/sites-enabled/b', '/etc/nginx/sites-available/b']]);
    const reader = {
        fail: false, installed: true,
        async detect() { if (reader.fail) throw new Error('permission denied'); return { installed: reader.installed, configPath: '/etc/nginx/nginx.conf', binaryPath: '/usr/sbin/nginx', prefix: '/etc/nginx', serviceName: 'nginx', version: 'nginx/1.30.0', state: 'active' }; },
        async read(name) { if (reader.fail) throw new Error('permission denied'); const real = links.get(name) || name; if (!files.has(real)) throw new Error('missing ' + real); const content = files.get(real); return { path: real, content, size: Buffer.byteLength(content), sha256: digest(content) }; },
        async list(dir, optional) {
            const entries = [...files.keys(), ...links.keys()].filter(name => path.posix.dirname(name) === dir).map(name => ({ name: path.posix.basename(name), type: links.has(name) ? 'link' : 'file' }));
            if (!entries.length && !optional) throw new Error('missing directory ' + dir); return entries;
        },
    };
    return { reader, files, links };
}

async function parserTests() {
    const f = readerFixture();
    const result = await inventory(f.reader, await f.reader.detect());
    assert.equal(result.sites.length, 4);
    assert.equal(result.sites.filter(site => site.loaded).length, 3);
    const a = result.sites.find(site => site.filename === 'a.conf');
    assert.deepEqual(a.domains, ['a.test', 'alias.test', 'quoted#name.test']);
    assert(!JSON.stringify(result.sites).includes('fake.test'));
    const b = result.sites.find(site => site.filename === 'b'); assert.equal(b.loaded, true); assert.equal(b.listens.length, 2);
    assert.equal(result.files.filter(file => file.path.endsWith('/b')).length, 1);
    f.files.set('/etc/nginx/sites-available/off.conf.ranpak-backup-123', 'server { server_name backup.test; }');
    assert.equal((await inventory(f.reader, await f.reader.detect())).sites.length, 4, 'tool backups must not become sites');
    assert(!result.sites.some(site => site.listens.includes('9000')));
    assert.equal(parse('map $a $b { default "text; { # }"; }')[0].children[0].args[0], 'text; { # }');
    assert.equal(parse('server { root /srv/${host}; }')[0].children[0].args[0], '/srv/${host}');
    assert.throws(() => parse('server { server_name x;'), /右括号/);
    for (const [pattern, name, expected] of [['a[0-9].conf', 'a1.conf', true], ['[!a]*', 'bee', true], ['[!a]*', 'apple', false], ['*.conf', 'a.conf', true]]) assert.equal(patternRegex(pattern).test(name), expected);
    f.files.set('/etc/nginx/snippets/headers.conf', 'include nginx.conf;');
    await assert.rejects(inventory(f.reader, await f.reader.detect()), /循环/);
    f.files.set('/etc/nginx/snippets/headers.conf', 'server_name a.test;');
    f.files.set('/etc/nginx/sites-available/bad.conf', 'server { server_name broken;');
    const invalid = await inventory(f.reader, await f.reader.detect());
    assert.equal(invalid.sites.find(site => site.filename === 'bad.conf').loaded, null);
    assert(invalid.warnings.length);
    f.files.delete('/etc/nginx/sites-available/bad.conf');
    // The aggregate exceeds runInspection's 1 MiB; the inventory is not stdout.
    for (let i = 0; i < 110; i++) f.files.set(`/etc/nginx/conf.d/large-${i}.conf`, 'server { server_name large-' + i + '.test; }\n#' + 'x'.repeat(12000));
    const large = await inventory(f.reader, await f.reader.detect());
    assert.equal(large.sites.length, 114); assert(large.files.reduce((sum, file) => sum + file.size, 0) > 1024 * 1024);
}

async function cacheTests() {
    const f = fixture(6), r = readerFixture();
    let active = 0, maximum = 0, enabled = true;
    const original = f.service.createRuntime;
    f.service.createRuntime = () => { const runtime = original(); runtime.connect = async () => { active++; maximum = Math.max(active, maximum); await new Promise(resolve => setTimeout(resolve, 5)); }; runtime.disconnect = async () => { active--; }; return runtime; };
    const cache = new NginxCache({ service: f.service, store: f.store, guard: () => { if (!enabled) throw new Error('disabled'); }, readerFactory: () => r.reader });
    try {
        assert.equal(cache.get({ groupId: f.group.id }).servers[0].count, null);
        const rows = await cache.collect({ groupId: f.group.id, action: 'sync' });
        assert(rows.every(row => row.status === 'succeeded')); assert.equal(maximum, 5);
        let data = cache.get({ groupId: f.group.id, query: { keyword: 'ALIAS.TEST' } });
        assert.equal(data.total, 6); assert.equal(data.sites[0].filename, 'a.conf');
        assert.equal(cache.get({ groupId: f.group.id, query: { keyword: 'off.conf' } }).total, 6);
        assert.equal(cache.get({ groupId: f.group.id, query: { keyword: 'body-only-search' } }).total, 0);
        assert.equal(cache.get({ groupId: f.group.id, query: { keyword: '/etc/nginx' } }).total, 0);
        const site = data.sites[0], file = cache.file({ groupId: f.group.id, fileId: site.fileId });
        assert(file.content.includes('alias.test'));
        assert.equal(f.stats.calls.length, 0, 'cache reads must never execute SSH commands');
        r.reader.fail = true;
        await cache.collect({ groupId: f.group.id, profileIds: ['p1'], action: 'sync' });
        data = cache.get({ groupId: f.group.id }); assert.equal(data.servers.find(row => row.profileId === 'p1').count, 4); assert.equal(data.servers.find(row => row.profileId === 'p1').result, 'failed');
        r.reader.fail = false;
        r.files.set('/etc/nginx/sites-available/broken.conf', 'server {');
        await cache.collect({ groupId: f.group.id, profileIds: ['p1'], action: 'sync' });
        const broken = cache.get({ groupId: f.group.id }).servers.find(row => row.profileId === 'p1');
        assert.equal(broken.count, 4); assert.equal(broken.result, 'failed'); assert.equal(broken.anomalyCount, 1);
        r.files.delete('/etc/nginx/sites-available/broken.conf');
        r.files.set('/etc/nginx/sites-available/new.conf', 'server { server_name new.test; }');
        await cache.collect({ groupId: f.group.id, profileIds: ['p1'], action: 'status' });
        assert.equal(cache.get({ groupId: f.group.id }).servers.find(row => row.profileId === 'p1').count, 4, 'status does not replace inventory');
        await cache.collect({ groupId: f.group.id, profileIds: ['p1'], action: 'sync' });
        await assert.rejects(async () => cache.file({ groupId: f.group.id, fileId: site.fileId }), /不存在|已更新/);
        assert.equal(cache.get({ groupId: f.group.id }).servers[0].count, 5);
        const restarted = new NginxCache({ service: f.service, store: f.store, guard: () => {} });
        assert.equal(restarted.get({ groupId: f.group.id }).servers[0].count, 5);
        f.profiles.get('p1').host = 'changed.test';
        const stale = cache.get({ groupId: f.group.id, query: { profileId: 'p1' } }); assert.equal(stale.servers[0].stale, true); assert(cache.file({ groupId: f.group.id, fileId: stale.sites[0].fileId }).stale);
        const other = f.service.saveGroup({ name: 'other', profileIds: ['p1'] });
        assert.throws(() => cache.file({ groupId: other.id, fileId: stale.sites[0].fileId }), /不存在/);
        r.reader.installed = false; await cache.collect({ groupId: f.group.id, profileIds: ['p1'], action: 'sync' });
        assert.equal(cache.get({ groupId: f.group.id }).servers.find(row => row.profileId === 'p1').count, 0);
        f.service.saveGroup({ ...f.group, profileIds: ['p1', 'p2'] });
        assert.throws(() => cache.file({ groupId: f.group.id, fileId: data.sites?.[2]?.fileId || site.fileId }), /不存在|目标/);
        enabled = false; assert.throws(() => cache.get({ groupId: f.group.id }), /disabled/); enabled = true;
        cache.clear({ groupId: f.group.id, profileIds: ['p1'] }); assert.equal(cache.get({ groupId: f.group.id }).servers.find(row => row.profileId === 'p1').count, null);
    } finally { await f.service.dispose(); }
}

async function remoteChunkTests() {
    const content = Buffer.from('server { server_name chunk.test; }\n#' + '中'.repeat(410000));
    const reader = new RemoteReader({}, 'p1', new AbortController().signal);
    let chunks = 0;
    reader.command = async command => {
        if (command.includes('stat -Lc')) return Buffer.from('/etc/nginx/large.conf\n' + content.length + '\n' + digest(content) + '  /etc/nginx/large.conf\n');
        const skip = Number(command.match(/skip=(\d+)/)[1]); chunks++;
        return content.subarray(skip * 262144, (skip + 1) * 262144);
    };
    const file = await reader.read('/etc/nginx/large.conf'); assert.equal(file.content, content.toString('utf8')); assert(chunks > 4);
    const good = reader.command;
    reader.command = async command => { const value = await good(command); return command.includes('dd ') ? Buffer.from('changed') : value; };
    await assert.rejects(reader.read('/etc/nginx/large.conf'), /发生变化/);
}

async function diagnosticsTests() {
    const { diagnostics, log } = createDiagnostics('sync');
    for (let i = 0; i < 205; i++) log('info', '步骤 ' + i);
    assert.equal(diagnostics.entries.length, 200); assert.equal(diagnostics.omitted, 5);
    assert(!safeText('https://user:p%40ss@host.test/path token=private').includes('p%40ss'));
    assert(!safeText('https://user:pass@host.test/path token=private').includes('private'));

    let remoteError = '';
    const f = fixture(1, { scenario: (_id, body) => body.includes('version_output=')
        ? { stdout: 'installed\0/usr/sbin/nginx\0nginx version: nginx/1.30.0\nconfigure arguments: --prefix=/etc/nginx --conf-path=/etc/nginx/nginx.conf\0ActiveState=active\n' }
        : { code: 1, stdout: 'THIS-MUST-NOT-BE-LOGGED', stderr: remoteError } });
    const cache = new NginxCache({ service: f.service, store: f.store, guard: () => {} });
    const query = { groupId: f.group.id, query: { profileId: 'p1', includeDiagnostics: true } };
    try {
        const r = readerFixture(); cache.readerFactory = () => r.reader;
        await cache.collect({ groupId: f.group.id, action: 'sync' });
        const before = cache.get(query).servers[0];
        cache.readerFactory = (...args) => new RemoteReader(...args);
        const result = await cache.collect({ groupId: f.group.id, action: 'sync' });
        assert.equal(result[0].status, 'failed');
        const failed = cache.get(query).servers[0];
        assert.equal(failed.count, before.count); assert.equal(failed.cachedAt, before.cachedAt);
        assert.match(failed.error, /读取配置元数据.*nginx.conf.*退出码 1/);
        assert(failed.diagnostics.finishedAt);
        assert(failed.diagnostics.entries.some(entry => entry.path === '/etc/nginx/nginx.conf' && entry.exitCode === 1));
        assert(!JSON.stringify(failed.diagnostics).includes('THIS-MUST-NOT-BE-LOGGED'));
        const summary = cache.get({ groupId: f.group.id }).servers[0];
        assert.equal(summary.hasDiagnostics, true); assert.equal(summary.diagnostics, undefined);
        assert.equal(summary.detected.diagnostics, undefined, 'do not leak diagnostic payloads into summary');
        const calls = f.stats.calls.length;
        const restart = new NginxCache({ service: f.service, store: f.store, guard: () => {} });
        assert.deepEqual(restart.get(query).servers[0].diagnostics, failed.diagnostics);
        assert.equal(f.stats.calls.length, calls, 'viewing persisted diagnostics is offline');
        const probe = f.stats.bodies[0], sh = testShell();
        assert(sh);
        const denied = spawnSync(sh, ['-s'], { input: "id() { printf '1000\\n'; }\nsudo() { printf '%s\\n' 'sudo: a password is required' >&2; return 1; }\n" + probe, encoding: 'utf8', timeout: 5000 });
        assert.equal(denied.status, 1); assert.match(denied.stderr, /root 或免密 sudo/); assert(!denied.stdout.includes('missing'));
        const badVersion = spawnSync(sh, ['-s'], { input: "id() { printf '0\\n'; }\n" + probe.replace("binary=''", "binary='/bin/sh'").replace('as_root "$binary" -V 2>&1', "(printf 'nginx: libssl missing\\n' >&2; exit 7)"), encoding: 'utf8', timeout: 5000 });
        assert.equal(badVersion.status, 1); assert.match(badVersion.stderr, /libssl missing/);
        remoteError = 'sudo: denied https://user:my-secret@proxy.test/file token=private-token';
        await cache.collect({ groupId: f.group.id, action: 'sync' });
        const detailed = cache.get(query).servers[0];
        assert(detailed.diagnostics.entries.some(entry => entry.stderr?.includes('sudo: denied')));
        assert(!JSON.stringify(detailed).includes('my-secret')); assert(!JSON.stringify(detailed).includes('private-token'));
        const other = f.service.saveGroup({ name: 'other', profileIds: ['p1'] });
        assert.equal(cache.get({ groupId: other.id, query: query.query }).servers[0].diagnostics, null);
        r.reader.detect = async () => { throw 'string-only failure'; };
        cache.readerFactory = () => r.reader;
        await cache.collect({ groupId: f.group.id, action: 'status' });
        assert.match(cache.get(query).servers[0].error, /string-only failure/);
        r.reader.detect = async () => { throw undefined; };
        await cache.collect({ groupId: f.group.id, action: 'status' });
        assert.match(cache.get(query).servers[0].error, /未知错误/);
        const original = f.service.createRuntime;
        f.service.createRuntime = () => ({ ...original(), connect: async () => { throw new Error('authentication failed'); } });
        await cache.collect({ groupId: f.group.id, action: 'sync' });
        assert.match(cache.get(query).servers[0].error, /SSH 连接失败：authentication failed/);
        f.service.createRuntime = () => ({ ...original(), connect: async () => { throw new Error('All configured authentication methods failed'); } });
        await cache.collect({ groupId: f.group.id, action: 'sync' });
        assert.match(cache.get(query).servers[0].error, /服务器拒绝当前 SSH 凭据.*私钥/);
    } finally { await f.service.dispose(); }
}

async function detectionTests() {
    // This is the unit layout from the 32 affected hosts. The variable is a
    // systemd service environment value, not a literal remote file name.
    const exec = '{ path=/usr/sbin/nginx ; argv[]=/usr/sbin/nginx -c ${CONFFILE} $cmdopts ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }';
    assert.deepEqual(serviceFlags(exec, 'CONFFILE=/etc/nginx/nginx.conf').c, { value: '/etc/nginx/nginx.conf' });
    assert.deepEqual(serviceFlags(exec, 'CONFFILE=/etc/nginx/custom.conf "cmdopts=-p /srv/nginx"'), { c: { value: '/etc/nginx/custom.conf' }, p: { value: '/srv/nginx' } });
    assert.equal(serviceFlags(exec, '').c.value, undefined);
    assert.match(serviceFlags(exec, '').c.error, /无法解析/);
    assert.deepEqual(serviceFlags('/usr/sbin/nginx -c"/etc/nginx/a b.conf" -p/srv/nginx', ''), { c: { value: '/etc/nginx/a b.conf' }, p: { value: '/srv/nginx' } });
    assert.equal(serviceFlags('/usr/sbin/nginx -g "-c /do-not-use.conf"', '').c, undefined);
    assert.deepEqual(words('CONFFILE=/etc/nginx/a\\x20b.conf "cmdopts=-p /srv/nginx"'), ['CONFFILE=/etc/nginx/a b.conf', 'cmdopts=-p /srv/nginx']);
    assert.deepEqual(words('"CONFFILE=/etc/nginx/a \\"quoted\\".conf"'), ['CONFFILE=/etc/nginx/a "quoted".conf']);
    assert.throws(() => words('"unclosed'), /引号/);
    const reader = new RemoteReader({}, 'p1', new AbortController().signal);
    let properties = 'ExecStart=' + exec + '\nEnvironment=CONFFILE=/etc/nginx/custom.conf\nActiveState=active\n';
    reader.command = async body => {
        assert(body.includes('-p Environment'), 'request service environment with the startup arguments');
        return Buffer.from('installed\0/usr/sbin/nginx\0nginx version: nginx/1.31.9\nconfigure arguments: --prefix=/etc/nginx --conf-path=/etc/nginx/default.conf\0' + properties);
    };
    assert.equal((await reader.detect()).configPath, '/etc/nginx/custom.conf');
    properties = 'ExecStart=' + exec + '\nEnvironment="CONFFILE=/etc/nginx/a b.conf"\n';
    assert.equal((await reader.detect()).configPath, '/etc/nginx/a b.conf');
    properties = 'ExecStart=' + exec + '\n';
    await assert.rejects(reader.detect(), /主配置路径/);
    assert.equal((await reader.detect({ configPath: '/manual/nginx.conf' })).configPath, '/manual/nginx.conf');
    properties = '';
    assert.equal((await reader.detect()).configPath, '/etc/nginx/default.conf');
    properties = 'ExecStart=/usr/sbin/nginx -p /srv/nginx -c conf/custom.conf\n';
    assert.equal((await reader.detect()).configPath, '/srv/nginx/conf/custom.conf');

    // Exercise the real reader and cache with the same systemd variable, rather
    // than only testing a replacement string in isolation.
    const content = 'events {} http { server { listen 80; server_name resolved.test; } }';
    const f = fixture(1, { scenario: (_id, body) => {
        if (body.includes('version_output=')) return { stdout: 'installed\0/usr/sbin/nginx\0nginx version: nginx/1.31.9\nconfigure arguments: --prefix=/etc/nginx --conf-path=/etc/nginx/nginx.conf\0ExecStart=' + exec + '\nEnvironment=CONFFILE=/etc/nginx/nginx.conf\nActiveState=active\n' };
        if (body.includes('stat -Lc')) return { stdout: '/etc/nginx/nginx.conf\n' + Buffer.byteLength(content) + '\n' + digest(content) + '  /etc/nginx/nginx.conf\n' };
        if (body.includes('dd ')) return { stdout: content };
        return { stdout: '' };
    } });
    try {
        const cache = new NginxCache({ service: f.service, store: f.store, guard: () => {} });
        const result = await cache.collect({ groupId: f.group.id, action: 'sync' });
        assert.equal(result[0].status, 'succeeded');
        const cached = cache.get({ groupId: f.group.id, query: { keyword: 'resolved.test' } });
        assert.equal(cached.servers[0].count, 1); assert.equal(cached.total, 1);
        assert(f.stats.bodies.some(body => body.includes("file='/etc/nginx/nginx.conf'")));
        assert(!f.stats.bodies.some(body => body.includes("file='/etc/nginx/${CONFFILE}'")));
    } finally { await f.service.dispose(); }
}

async function scaleTests() {
    const f = fixture(100), cache = new NginxCache({ service: f.service, store: f.store, guard: () => {} });
    try {
        for (const profile of f.profiles.values()) {
            const files = Array.from({ length: 100 }, (_, i) => { const content = `server { server_name site-${i}.example.test; }`; return { path: `/etc/nginx/conf.d/site-${i}.conf`, content, size: content.length, sha256: digest(content) }; });
            cache.commit(f.group.id, profile.id, address(profile), { installed: true, files, sites: files.map((file, i) => ({ path: file.path, filename: `site-${i}.conf`, domains: [`site-${i}.example.test`], listens: ['80'], loaded: true, error: '' })) });
        }
        const result = cache.get({ groupId: f.group.id, query: { keyword: 'site-99', page: 2, pageSize: 30 } });
        assert.equal(result.servers.length, 100); assert.equal(result.total, 100); assert.equal(result.sites.length, 30);
        assert(result.servers.every(server => server.count === 100)); assert.equal(f.stats.calls.length, 0);
    } finally { await f.service.dispose(); }
}

async function pluginTests() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-nginx-plugin-')), f = fixture(2), r = readerFixture();
    const manager = createBatchPluginManager({ runtimeDir: root, bundledDir: path.resolve(__dirname, '../../batch-plugins') });
    const plugins = new BatchPluginService({ service: f.service, store: f.store, manager });
    try {
        const installed = path.join(root, 'server-group-plugins/nginx-manager');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(path.join(installed, 'manifest.json'), JSON.stringify({ id: 'nginx-manager', name: '旧版', version: '1.0.0', scope: 'server-group', entry: 'component.js' }));
        fs.writeFileSync(path.join(installed, 'component.js'), 'old plugin');
        assert(plugins.list().some(plugin => plugin.id === 'nginx-manager' && plugin.scope === 'server-group'));
        assert(fs.readFileSync(path.join(installed, 'component.js'), 'utf8').includes('采集日志'), 'existing installations receive the diagnostics UI');
        plugins.nginxCache.readerFactory = () => r.reader;
        await plugins.inspect({ pluginId: 'nginx-manager', groupId: f.group.id, action: 'sync' });
        const scope = { pluginId: 'nginx-manager', groupId: f.group.id }, cache = plugins.getCache({ ...scope, query: { keyword: 'alias.test' } });
        const target = cache.sites.find(site => site.profileId === 'p1');
        const task = plugins.submit({ ...scope, profileIds: ['p1'], action: 'configure', config: { fileId: target.fileId, content: 'server { server_name edited.test; }' } });
        assert.equal(task.status, 'pending'); assert.equal(f.stats.calls.length, 0); assert.equal(task.targets.length, 1);
        assert(task.targets[0].body.includes('expected='));
        assert.throws(() => plugins.submit({ ...scope, profileIds: ['p2'], action: 'configure', config: { fileId: target.fileId, content: 'x' } }), /不属于/);
        const disabled = plugins.getCache({ ...scope, query: { keyword: 'off.conf' } }).sites[0];
        assert.throws(() => plugins.submit({ ...scope, profileIds: [disabled.profileId], action: 'configure', config: { fileId: disabled.fileId, content: 'x' } }), /仅可编辑/);
        f.service.confirm({ id: task.id, version: 1 }); assert.equal((await complete(f.service, task.id)).status, 'succeeded');
        const install = plugins.submit({ ...scope, action: 'install', config: { proxyUrl: 'http://user:secret@proxy.test:3128', profiles: { p2: { proxyUrl: '' } } } });
        assert(install.targets[0].body.includes('proxy.test')); assert(!install.targets[1].body.includes('proxy.test'));
        assert.throws(() => plugins.getCache({ ...scope, pluginId: '3proxy-manager' }), /不支持/);
    } finally { await f.service.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
}

function shellTests() {
    const sh = testShell();
    assert(sh, 'A POSIX shell is required for Nginx script verification');
    for (const action of Object.keys(nginx.ACTIONS)) {
        const body = nginx.buildTask(action, action === 'configure' ? { file: { path: '/etc/nginx/a.conf', sha256: 'a'.repeat(64), loaded: true }, content: 'server {}' } : {}).body;
        const result = spawnSync(sh, ['-n'], { input: body, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr);
    }
    const root = '/tmp/ranpak-nginx-fixture-' + require('crypto').randomUUID();
    const original = 'server { server_name original.test; }\n', updated = 'server { server_name updated.test; }\n';
    const config = nginx.configuration({ binaryPath: root + '/bin/nginx', configPath: root + '/nginx.conf', file: { path: root + '/site.conf', sha256: digest(original), loaded: true }, content: updated });
    const script = `set -eu
root=${JSON.stringify(root)}
mkdir -p "$root/bin"
trap 'rm -rf -- "$root"' EXIT
printf '#!/bin/sh\\nexit 0\\n' > "$root/bin/nginx"
printf '#!/bin/sh\\nprintf "reload\\\\n" >> "${root}/reloaded"\\nexit 0\\n' > "$root/bin/systemctl"
printf '#!/bin/sh\\nprintf "0\\\\n"\\n' > "$root/bin/id"
chmod +x "$root/bin/"*
export PATH="$root/bin:$PATH"
printf '%s' '${original.trim()}' > "$root/wrong"
printf '%s\\n' '${original.trim()}' > "$root/site.conf"
${process.platform === 'win32' ? ':' : 'ln -s "$root/site.conf" "$root/link.conf"'}
cat > "$root/task.sh" <<'TASK'
${config}
TASK
sh "$root/task.sh"
grep updated.test "$root/site.conf"
${process.platform === 'win32' ? ':' : 'test -L "$root/link.conf"'}
test -f "$root/reloaded"
if sh "$root/task.sh"; then exit 90; fi
printf '%s\\n' '${original.trim()}' > "$root/site.conf"
rm "$root/reloaded"
printf '#!/bin/sh\\nexit 9\\n' > "$root/bin/nginx"
if sh "$root/task.sh"; then exit 91; fi
grep original.test "$root/site.conf"
test ! -f "$root/reloaded"
printf '#!/bin/sh\\nexit 0\\n' > "$root/bin/nginx"
printf '#!/bin/sh\\nexit 8\\n' > "$root/bin/systemctl"
if sh "$root/task.sh"; then exit 92; fi
grep updated.test "$root/site.conf"
`;
    const result = spawnSync(sh, ['-s'], { input: script, encoding: 'utf8', timeout: 30000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.throws(() => nginx.installation({ proxyUrl: 'socks5://proxy:1080' }), /代理/);
    assert.throws(() => nginx.buildTask('start', { serviceName: 'nginx;reboot' }), /服务名/);
    assert.throws(() => nginx.buildTask('restart', { configPath: '/etc/../passwd' }), /绝对路径/);
    for (const channel of ['stable', 'mainline']) {
        const body = nginx.installation({ channel, proxyUrl: 'http://user:p%40ss@proxy:3128' });
        assert(body.includes(nginx.SIGNING_FINGERPRINT)); assert(body.includes('--force-confold')); assert(body.includes('Acquire::https::Proxy')); assert(!body.includes('set -x')); assert(!body.includes('apt-get upgrade'));
    }
    require('./nginx-install.fixture')(sh);
}

(async () => {
    await parserTests(); await cacheTests(); await remoteChunkTests(); await diagnosticsTests(); await detectionTests(); await scaleTests(); await pluginTests(); shellTests();
    for (const file of ['manifest.json', 'component.js', 'style.css']) assert.equal(fs.readFileSync(path.resolve(__dirname, '../../batch-plugins/nginx-manager', file), 'utf8'), fs.readFileSync(path.resolve(__dirname, '../bundled-batch-plugins/nginx-manager', file), 'utf8'));
    console.log('Nginx inventory, offline cache, chunking, plugin tasks and Shell configuration tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
