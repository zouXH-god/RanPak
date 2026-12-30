const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const tar = require('tar');
const { Writable } = require('stream');
const { spawnSync } = require('child_process');
const archiver = require('archiver');
const zlib = require('zlib');
const { extractExecutable } = require('../services/server-group-plugins/proxy-binary');
const { ProxyPackages, targetInfo, WEBSITE } = require('../services/server-group-plugins/proxy-packages');
const { buildDeployment, compatible, PLATFORM_CHECK } = require('../services/server-group-plugins/proxy-deploy');
const { BatchPluginService, createBatchPluginManager } = require('../services/server-group-plugins');
const { fixture, complete } = require('./server-groups.test');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-proxy-packages-'));
    const f = fixture(2, { scenario: () => ({ stdout: 'RANPAK_OS=Linux\nRANPAK_ARCH=x86_64\nRANPAK_LIBC=glibc\nRANPAK_SYSTEMD=yes\n' }) });
    try {
        const bytes = Buffer.alloc(20); Buffer.from([127, 69, 76, 70]).copy(bytes); bytes[5] = 1; bytes.writeUInt16LE(62, 18);
        fs.mkdirSync(path.join(root, 'payload', 'usr', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(root, 'payload', 'usr', 'bin', '3proxy'), bytes);
        const payloadTar = path.join(root, 'payload.tar.gz');
        await tar.c({ gzip: true, file: payloadTar, cwd: path.join(root, 'payload') }, ['usr']);
        const arMember = (name, data) => Buffer.concat([Buffer.from(name.padEnd(16) + '0'.padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(data.length).padEnd(10) + '\x60\n'), data, data.length % 2 ? Buffer.from('\n') : Buffer.alloc(0)]);
        const releaseBytes = Buffer.concat([Buffer.from('!<arch>\n'), arMember('debian-binary', Buffer.from('2.0\n')), arMember('data.tar.gz', fs.readFileSync(payloadTar))]);
        const archive = path.join(root, '3proxy.x86_64.deb'); fs.writeFileSync(archive, releaseBytes);
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');
        const sourceHash = crypto.createHash('sha256').update(releaseBytes).digest('hex');
        const cpioMember = (name, content) => {
            const fields = [1, 0o100755, 0, 0, 1, 0, content.length, 0, 0, 0, 0, Buffer.byteLength(name) + 1, 0];
            const head = Buffer.from('070701' + fields.map(n => n.toString(16).padStart(8, '0')).join('') + name + '\0');
            return Buffer.concat([head, Buffer.alloc((4 - head.length % 4) % 4), content, Buffer.alloc((4 - content.length % 4) % 4)]);
        };
        const cpio = Buffer.concat([cpioMember('./usr/bin/3proxy', bytes), cpioMember('TRAILER!!!', Buffer.alloc(0))]);
        const rpmHeader = Buffer.from('8eade801000000000000000000000000', 'hex');
        const rpmLead = Buffer.alloc(96); Buffer.from('edabeedb', 'hex').copy(rpmLead);
        for (const compressed of [zlib.gzipSync(cpio), await require('lzma-native').compress(cpio)]) {
            const rpm = Buffer.concat([rpmLead, rpmHeader, rpmHeader, compressed]);
            assert((await extractExecutable(rpm, 'rpm')).equals(bytes));
        }
        await assert.rejects(() => extractExecutable(Buffer.from('bad deb'), 'deb'), /DEB/);
        await assert.rejects(() => extractExecutable(Buffer.from('bad rpm'), 'rpm'), /RPM/);
        const requests = [];
        const fetchImpl = async url => {
            requests.push(String(url));
            if (url.includes('/releases?')) return Response.json([{ name: 'v1.0.3', tag_name: '1.0.3', assets: [
                { id: 1, name: '3proxy-1.0.3.x86_64.deb', size: releaseBytes.length, browser_download_url: 'https://github.com/3proxy/3proxy/releases/download/1.0.3/3proxy-1.0.3.x86_64.deb', digest: `sha256:${sourceHash}` },
                { id: 2, name: '3proxy-1.0.3.x86_64.deb.asc', size: 100, browser_download_url: 'https://attacker.invalid/file' },
            ] }]);
            if (url.includes('/releases/download/')) return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/test/asset' } });
            if (url.includes('release-assets.githubusercontent.com')) return new Response(releaseBytes);
            throw new Error('unexpected URL');
        };
        const packages = new ProxyPackages({ store: f.store, root: path.join(root, 'cache'), fetchImpl });
        const list = await packages.refresh();
        assert(requests[0].startsWith('https://api.github.com/repos/3proxy/3proxy/releases?')); assert.equal(list.length, 1);
        const item = await packages.download(list[0].id);
        assert.equal(item.sha256, hash); assert.equal(item.kind, 'binary'); assert.equal(item.format, 'elf'); assert.equal(item.sourceSha256, sourceHash); assert(item.trustedDigest);
        assert.equal(fs.readFileSync(await packages.verify(item)).length, bytes.length);
        assert.equal((await packages.download(list[0].id)).id, item.id, 'repeat download reuses verified local package');
        const info = targetInfo('RANPAK_OS=Linux\nRANPAK_ARCH=amd64\nRANPAK_LIBC=glibc\nRANPAK_SYSTEMD=yes\n');
        assert.deepEqual(info, { os: 'Linux', arch: 'x86_64', libc: 'glibc', systemd: true });
        assert(compatible(item, info));
        assert(!compatible({ kind: 'binary', arch: 'aarch64', libc: 'glibc' }, info));
        assert(!compatible(item, { ...info, systemd: false }));
        assert(compatible(item, { ...info, distribution: 'ubuntu', versionId: '24.04' }));
        assert(!compatible(item, { ...info, distribution: 'rocky', versionId: '8.10' }));
        assert(compatible({ ...item, platform: 'el8' }, { ...info, distribution: 'rocky', versionId: '8.10' }));
        assert(!compatible({ ...item, platform: 'el8' }, { ...info, distribution: 'rocky', versionId: '9.4' }));
        assert(!compatible({ ...item, kind: 'source' }, info), 'source packages are never eligible');
        const deployment = buildDeployment(item, info);
        assert(deployment.body.includes('sha256sum -c -'));
        assert(!/make -f|configure --|apt-get|dnf install|yum install|apk add/.test(deployment.body));
        assert(deployment.body.includes('systemctl daemon-reload'));
        assert(deployment.body.includes('ExecStart=/opt/ranpak/3proxy/current/bin/3proxy'));
        assert(!/apt-get|dnf install|yum install|apk add/.test(deployment.body));
        const sh = [process.env.RANPAK_TEST_SH, '/bin/sh', 'D:/Git/bin/sh.exe', 'C:/Program Files/Git/bin/sh.exe', path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/git/usr/bin/sh.exe')].find(p => p && fs.existsSync(p));
        if (sh) for (const body of [PLATFORM_CHECK, deployment.body, buildDeployment({ ...item, kind: 'binary', format: 'elf', arch: 'x86_64', libc: 'static' }, info).body, buildDeployment({ ...item, kind: 'binary', format: 'tar.gz', entryPath: 'bin/3proxy', arch: 'x86_64', libc: 'glibc' }, info).body]) {
            const result = spawnSync(sh, ['-n'], { input: body, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr);
        }
        if (sh) {
            // Execute the entire deployment against an isolated filesystem. Service
            // commands, platform probes and ownership changes are local test doubles.
            const fixtureRoot = `/tmp/ranpak-3proxy-deploy-${crypto.randomUUID()}`;
            const payload = Buffer.from('#!/bin/sh\nexit 0\n');
            const metadata = { ...item, kind: 'binary', format: 'elf', arch: 'x86_64', libc: 'static', sha256: crypto.createHash('sha256').update(payload).digest('hex') };
            const planned = buildDeployment(metadata, info, { configPath: fixtureRoot + '/config/3proxy.cfg' });
            let script = planned.body.split('/opt/ranpak/3proxy').join(fixtureRoot + '/install').split('/etc/systemd/system').join(fixtureRoot + '/units').split('/run/systemd/system').join(fixtureRoot + '/systemd').split('/run/ranpak-3proxy').join(fixtureRoot + '/run').split('/var/log/ranpak-3proxy').join(fixtureRoot + '/logs').split(path.posix.dirname(planned.file.remotePath)).join(fixtureRoot + '/stage').replace('sleep 2', 'true');
            assert(!script.includes('/opt/ranpak/') && !script.includes('/etc/') && !script.includes('/var/log/'));
            script = `set -eu
root='${fixtureRoot}'
case "$root" in /tmp/ranpak-3proxy-deploy-*) ;; *) exit 90;; esac
mkdir -p "$root/tools" "$root/units" "$root/systemd" "$root/stage"
trap 'rm -rf -- "$root"' EXIT
printf '#!/bin/sh\\nexit 0\\n' > "$root/stage/package"
printf '#!/bin/sh\\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\\n' > "$root/tools/uname"
printf '#!/bin/sh\\nprintf "0\\\\n"\\n' > "$root/tools/id"
printf '#!/bin/sh\\nexit 0\\n' > "$root/tools/chown"
printf '#!/bin/sh\\necho static\\n' > "$root/tools/ldd"
cat > "$root/tools/systemctl" <<'SYSTEMCTL'
#!/bin/sh
printf '%s\\n' "$*" >> "$RANPAK_FIXTURE_COMMANDS"
SYSTEMCTL
${process.platform === 'win32' ? `cat > "$root/tools/ln" <<'LINK_FIXTURE'
#!/bin/sh
printf '%s\\n' "$3" > "$4"
LINK_FIXTURE` : ''}
chmod +x "$root/tools/"*
PATH="$root/tools:$PATH"; export PATH
RANPAK_FIXTURE_COMMANDS="$root/commands"; export RANPAK_FIXTURE_COMMANDS
cat > "$root/deploy.sh" <<'DEPLOY'
${script}
DEPLOY
sh "$root/deploy.sh"
${process.platform === 'win32' ? `grep -q 'releases/${metadata.sha256.slice(0, 20)}' "$root/install/current"
test -x "$root/install/releases/${metadata.sha256.slice(0, 20)}/bin/3proxy"` : 'test -L "$root/install/current"\ntest -x "$root/install/current/bin/3proxy"'}
grep -q 'proxy -p3128' "$root/config/3proxy.cfg"
grep -q 'Type=simple' "$root/units/ranpak-3proxy.service"
grep -q 'User=ranpak-3proxy' "$root/units/ranpak-3proxy.service"
grep -Fq 'ExecReload=/bin/kill -USR1 $MAINPID' "$root/units/ranpak-3proxy.service"
grep -q 'daemon-reload' "$root/commands"
grep -q 'restart -- ranpak-3proxy' "$root/commands"
test ! -d "$root/stage"
`;
            const executed = spawnSync(sh, ['-s'], { input: script, encoding: 'utf8', timeout: 20000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
            assert.equal(executed.status, 0, executed.stdout + executed.stderr);
        }
        // Use a real streaming upload API, with an in-memory SFTP destination.
        const remote = new Map(), directories = new Set();
        const baseRuntime = f.options.createRuntime;
        f.service.createRuntime = () => {
            const runtime = baseRuntime();
            runtime.getSftp = async () => ({
                mkdir(name, attrs, callback) { assert.equal(attrs.mode, 0o700); assert(!directories.has(name)); directories.add(name); callback(); },
                createWriteStream(name, attrs) { assert.equal(attrs.flags, 'wx'); assert.equal(attrs.mode, 0o600); const parts = []; return new Writable({ write(chunk, _encoding, done) { parts.push(chunk); done(); }, final(done) { remote.set(name, Buffer.concat(parts)); done(); } }); },
            });
            return runtime;
        };
        f.service.prepareFiles = (...args) => packages.upload(...args);
        const plugins = new BatchPluginService({ service: f.service, store: f.store, packages, manager: createBatchPluginManager({ runtimeDir: root, bundledDir: path.resolve(__dirname, '../../batch-plugins') }) });
        const scope = { pluginId: '3proxy-manager', groupId: f.group.id, profileIds: ['p1', 'p2'] };
        assert.throws(() => plugins.submit({ ...scope, action: 'deploy', config: { packageIds: [item.id] } }), /检查/);
        await plugins.inspect({ ...scope, action: 'platform' });
        assert.deepEqual((await plugins.downloadPackages(scope)).map(p => p.id), [item.id]);
        const task = plugins.submit({ ...scope, action: 'deploy', config: { packageIds: [item.id] } });
        assert.equal(task.status, 'pending'); assert.equal(remote.size, 0); assert.equal(f.stats.calls.length, 2);
        assert.equal(task.files.p1[0].sha256, hash); assert(!JSON.stringify(task).includes(root));
        const edited = f.service.edit({ id: task.id, version: 1, profileIds: ['p1'] });
        assert.deepEqual(Object.keys(edited.files), ['p1']);
        f.service.confirm({ id: task.id, version: 2 });
        const done = await complete(f.service, task.id);
        assert.equal(done.status, 'succeeded'); assert.equal(remote.size, 1);
        assert(remote.get(edited.files.p1[0].remotePath).equals(bytes));
        assert(done.runs[0].stdout.includes('SHA-256'));
        // Retry preserves package hashes and creates a new private upload destination.
        f.store.put('server_group_run', `${task.id}:p1`, { ...done.runs[0], status: 'failed' });
        const retry = f.service.retry({ id: task.id, profileIds: ['p1'] });
        assert.equal(retry.status, 'pending'); assert.equal(retry.files.p1[0].sha256, hash);
        assert.notEqual(retry.files.p1[0].remotePath, edited.files.p1[0].remotePath);
        assert(retry.targets[0].body.includes(retry.files.p1[0].remotePath));
        assert.equal(remote.size, 1);
        const callsBeforeCancel = f.stats.calls.length;
        f.service.prepareFiles = (_runtime, _id, _files, signal) => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        const cancellation = f.service.submit({ groupId: f.group.id, profileIds: ['p1'], body: 'echo should-not-run' }, { files: retry.files });
        f.service.confirm({ id: cancellation.id, version: 1 });
        await new Promise(setImmediate);
        f.service.cancel(cancellation.id);
        assert.equal((await complete(f.service, cancellation.id)).status, 'unknown');
        assert.equal(f.stats.calls.length, callsBeforeCancel, 'cancel during upload must prevent shell dispatch');
        // Credentials and arbitrary local paths cannot be submitted as file attachments.
        const untrusted = f.service.submit({ groupId: f.group.id, body: 'echo test', files: { p1: [{ localPath: '/etc/passwd' }] } });
        assert.equal(untrusted.files, undefined);
        fs.writeFileSync(packages.file(item), 'corrupted');
        await assert.rejects(() => packages.verify(item), /改变|损坏/);
        assert.equal((await packages.download(list[0].id)).id, item.id, 'redownload must repair corruption without changing the approved identity');
        assert(fs.readFileSync(await packages.verify(item)).equals(bytes));
        const badFetch = new ProxyPackages({ store: f.store, root, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }) });
        await assert.rejects(() => badFetch.request(WEBSITE), /官方来源/);
        const wrongHash = new ProxyPackages({ store: f.store, root });
        await assert.rejects(() => wrongHash.save(archive, { kind: 'binary', format: 'elf', arch: 'x86_64', sha256: '0'.repeat(64) }), /SHA-256/);
        const unsafe = path.join(root, 'unsafe.tar.gz');
        const pack = archiver('tar', { gzip: true });
        const finished = new Promise((resolve, reject) => { const out = fs.createWriteStream(unsafe); out.on('close', resolve); out.on('error', reject); pack.on('error', reject); pack.pipe(out); });
        pack.symlink('bin/3proxy', '/etc/passwd'); await pack.finalize(); await finished;
        await assert.rejects(() => packages.validateArchive(unsafe, 'binary', 'bin/3proxy'), /不安全/);
        const elf = Buffer.alloc(20); Buffer.from([127, 69, 76, 70]).copy(elf); elf[5] = 1; elf.writeUInt16LE(62, 18);
        const local = path.join(root, '3proxy-custom'); fs.writeFileSync(local, elf);
        await assert.rejects(() => packages.importFile(local, { arch: 'aarch64', libc: 'glibc' }), /架构/);
        const imported = await packages.importFile(local, { arch: 'x86_64', libc: 'static' });
        assert.equal(imported.kind, 'binary'); assert.equal(imported.format, 'elf');
        fs.mkdirSync(path.join(root, 'binary', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(root, 'binary', 'bin', '3proxy'), elf);
        const binaryArchive = path.join(root, 'custom.tar.gz');
        await tar.c({ gzip: true, file: binaryArchive, cwd: path.join(root, 'binary') }, ['bin']);
        const importedArchive = await packages.importFile(binaryArchive, { arch: 'x86_64', libc: 'static' });
        assert.equal(importedArchive.entryPath, 'bin/3proxy');
        await assert.rejects(() => packages.importFile(binaryArchive, { arch: 'aarch64', libc: 'glibc' }), /架构/);
        console.log('3proxy official downloads, checksums, platform matching, confirmed SFTP uploads and retry tests passed');
    } finally { await f.service.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
