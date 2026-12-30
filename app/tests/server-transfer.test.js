const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Duplex, PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { utils, Server } = require('ssh2');
const { ServerTransferService, quote, authorizationScript, revokeScript, sshWrapper, sourceDirectory, rsyncCommand, stopScript } = require('../services/server-transfer');

function fixture(options = {}) {
    const calls = [];
    const profiles = [{ id: 'a', name: '源', host: '10.0.0.1', port: 22, username: 'alice', password: 'secret-A' },
        { id: 'b', name: '目标', host: '10.0.0.2', port: 2222, username: 'bob', password: 'secret-B' },
        { id: 'c', name: '另一台', host: '10.0.0.3', port: 22, username: 'charlie' }];
    const key = utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH();
    let transfer;
    const runtime = {
        listProfiles: () => profiles,
        getStoredProfile: id => { const profile = profiles.find(p => p.id === id); if (!profile) throw new Error('配置不存在'); return profile; },
        connect: async id => { calls.push({ kind: 'connect', id }); },
        getSession: () => ({ hostKey: key }),
        getSftp: async () => ({ stat: (name, callback) => callback(null, { isDirectory: () => true }) }),
        listDir: async p => ({ remotePath: p.remotePath === '.' ? '/home/alice' : p.remotePath, items: [] }),
        dispose: async () => {},
        openExecStream: async (id, command) => {
            const call = { kind: 'exec', id, command, input: '' }; calls.push(call);
            const stream = new Duplex({ read() {}, write(data, _encoding, callback) { call.input += data; callback(); }, final(callback) { callback(); complete(); } });
            stream.stderr = new PassThrough();
            stream.close = () => { stream.emit('close', 1); };
            const finish = (code = 0, error = '') => { if (error) stream.stderr.emit('data', Buffer.from(error)); stream.emit('close', code); };
            function complete() {
                process.nextTick(() => {
                    if (command.includes("date -d '+24 hours'")) stream.emit('data', Buffer.from(options.expiryOutput ?? '20261219123456\n'));
                    if (options.failInject && command.includes('>> "$auth"')) return finish(1, 'authorization denied');
                    if (options.failCleanup && (command.includes('rm -rf') || command.includes('awk -v marker'))) return finish(1, 'offline during cleanup');
                    finish();
                });
            }
            if (command.startsWith('LC_ALL=C setsid')) {
                transfer = { finish, stream };
                process.nextTick(() => {
                    stream.emit('data', Buffer.from('RANPAK_TRANSFER_STARTED\n 1,024 50% 12.34kB/s 0:00:01\r'));
                    if (!options.holdTransfer) finish(options.transferError ? 23 : 0, options.transferError ? 'Permission denied' : '');
                });
            }
            if (command.includes('/bin/kill -TERM') && !command.includes('rm -rf') && transfer) process.nextTick(() => transfer.finish(143));
            return stream;
        },
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-transfer-test-'));
    const service = new ServerTransferService({ runtime, journalPath: path.join(root, 'cleanup.json') });
    const session = service.createSession('a');
    const input = { sourceProfileId: 'a', targetProfileId: 'b', paths: ['/data/文件.txt', '/data/folder'], destination: '/srv/target' };
    return { calls, service, session, input, runtime, options, root, finish: () => transfer?.finish(), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function waitUntil(predicate) {
    for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error('Timed out waiting for task state');
}

test('opening and browsing generate isolated keys without remote credential injection', async t => {
    const f = fixture(); t.after(f.cleanup);
    const second = f.service.createSession('b');
    assert(f.session.keyReady); assert.equal(f.calls.length, 0);
    assert.notEqual(f.service.sessions.get(f.session.id).keys.public, f.service.sessions.get(second.id).keys.public);
    assert(!JSON.stringify(f.session).includes('secret-'));
    assert(!JSON.stringify(f.session).includes('PRIVATE KEY'));
    await f.service.browse(f.session.id, { profileId: 'a' });
    assert.equal(f.calls.filter(call => call.kind === 'exec').length, 0);
});

test('injects only for a requested transfer, pins the host key and cleans both endpoints', async t => {
    const f = fixture(); t.after(f.cleanup);
    const updates = []; f.service.on('changed', (_id, state) => updates.push(state));
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    const [task] = f.service.snapshot(f.session.id).tasks;
    assert.equal(task.status, 'done'); assert.equal(task.percent, 100);
    assert.equal(task.transferred, 1024); assert.equal(task.speed, '12.34kB/s');
    const identity = f.calls.find(call => call.command?.includes('cat >') && call.command.includes('/identity'));
    assert.equal(identity.id, 'a'); assert.match(identity.input, /PRIVATE KEY/);
    assert(!identity.command.includes('PRIVATE KEY'));
    const knownHosts = f.calls.find(call => call.command?.includes('cat >') && call.command.includes('/known_hosts'));
    assert.match(knownHosts.input, /^ranpak-target ssh-ed25519 /);
    const wrapper = f.calls.find(call => call.command?.includes('cat >') && call.command.includes('/ssh'));
    assert.match(wrapper.input, /StrictHostKeyChecking=yes/); assert.match(wrapper.input, /'2222'/);
    assert.match(wrapper.input, /'bob'/); assert.match(wrapper.input, /'10.0.0.2'/);
    const authorization = f.calls.find(call => call.command?.includes('>> "$auth"'));
    assert.equal(authorization.id, 'b'); assert.match(authorization.command, /restrict,expiry-time="20261219123456"/);
    const expiryCall = f.calls.find(call => call.command?.includes("date -d '+24 hours'"));
    assert.equal(expiryCall.id, 'b');
    assert.match(expiryCall.command, /^unset TZ; LC_ALL=C/);
    assert(f.calls.some(call => call.id === 'b' && call.command?.includes('awk -v marker')));
    assert(f.calls.some(call => call.id === 'a' && call.command?.includes('rm -rf')));
    assert.deepEqual(JSON.parse(fs.readFileSync(f.service.journalPath)), []);
    assert(!JSON.stringify(updates).includes('PRIVATE KEY'));
    assert(!JSON.stringify(updates).includes('secret-'));
});

test('invalid target expiry prevents authorization and transfer and cleans credentials', async t => {
    const f = fixture({ expiryOutput: '20261219123456Z\n' }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    const [task] = f.service.snapshot(f.session.id).tasks;
    assert.equal(task.status, 'error');
    assert.match(task.error, /无法读取接收端临时授权过期时间/);
    assert(!f.calls.some(call => call.command?.includes('>> "$auth"')));
    assert(!f.calls.some(call => call.command?.startsWith('LC_ALL=C setsid')));
    assert.equal(f.service.pending.size, 0);
    assert(f.calls.some(call => call.id === 'a' && call.command?.includes('rm -rf')));
});

test('failed injection cleans the source key and the target authorization marker', async t => {
    const f = fixture({ failInject: true }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    const [task] = f.service.snapshot(f.session.id).tasks;
    assert.equal(task.status, 'error'); assert.match(task.error, /authorization denied/);
    assert(!f.calls.some(call => call.command?.startsWith('LC_ALL=C')));
    assert.equal(f.service.pending.size, 0);
    assert(f.calls.some(call => call.command?.includes('rm -rf')));
});

test('a non-directory journal parent fails before injection without leaving a spurious cleanup warning', async t => {
    const f = fixture(); t.after(f.cleanup);
    const blocked = path.join(f.root, 'not-a-directory');
    fs.writeFileSync(blocked, 'regular file');
    f.service.journalPath = path.join(blocked, 'cleanup.json');
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    const task = f.service.snapshot(f.session.id).tasks[0];
    assert.equal(task.status, 'error');
    assert.match(task.error, /无法保存本地临时凭据清理记录/);
    assert(task.error.includes(f.service.journalPath));
    assert.equal(task.cleanupWarning, ''); assert.equal(f.service.pending.size, 0);
    assert(!f.calls.some(call => call.command?.includes('cat >') || call.command?.includes('>> "$auth"') || call.command?.includes('rm -rf')));
});

test('failed transfers report the error and revoke credentials', async t => {
    const f = fixture({ transferError: true }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    assert.equal(f.service.snapshot(f.session.id).tasks[0].status, 'error');
    assert.match(f.service.snapshot(f.session.id).tasks[0].error, /Permission denied/);
    assert.equal(f.service.pending.size, 0);
});

test('cancellation stops the remote process before cleaning credentials', async t => {
    const f = fixture({ holdTransfer: true }); t.after(f.cleanup);
    const { id } = f.service.start(f.session.id, f.input);
    await waitUntil(() => f.service.sessions.get(f.session.id).tasks[0].stream);
    await f.service.cancel(f.session.id, id);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    assert.equal(f.service.snapshot(f.session.id).tasks[0].status, 'cancelled');
    assert.equal(f.service.pending.size, 0);
});

test('closing an active window cancels its task and discards its key', async t => {
    const f = fixture({ holdTransfer: true }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    await waitUntil(() => f.service.sessions.get(f.session.id).tasks[0].stream);
    await f.service.closeSession(f.session.id);
    assert(!f.service.sessions.has(f.session.id)); assert.equal(f.service.pending.size, 0);
});

test('cleanup failures remain journaled without private keys and can be recovered after restart', async t => {
    const f = fixture({ failCleanup: true }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    await f.service.sessions.get(f.session.id).tasks[0].promise;
    assert.equal(f.service.pending.size, 1);
    assert.throws(() => f.service.start(f.session.id, f.input), /先重试清理/);
    assert.match(f.service.snapshot(f.session.id).tasks[0].cleanupWarning, /offline/);
    const journal = fs.readFileSync(f.service.journalPath, 'utf8');
    assert(!journal.includes('PRIVATE KEY')); assert(!journal.includes('secret-'));
    f.options.failCleanup = false;
    const restarted = new ServerTransferService({ runtime: f.runtime, journalPath: f.service.journalPath });
    const result = await restarted.retryCleanup();
    assert.equal(result.pending, 0); assert.deepEqual(result.errors, []);
});

test('task endpoints are fixed while panes browse other servers; parallel requests in one window are refused', async t => {
    const f = fixture({ holdTransfer: true }); t.after(f.cleanup);
    f.service.start(f.session.id, f.input);
    assert.throws(() => f.service.start(f.session.id, f.input), /等待/);
    await f.service.browse(f.session.id, { profileId: 'c' });
    await waitUntil(() => f.service.sessions.get(f.session.id).tasks[0].stream);
    f.finish(); await f.service.sessions.get(f.session.id).tasks[0].promise;
    assert(f.calls.filter(call => call.command).every(call => call.id !== 'c'));
});

test('validates paths, endpoints and cleanup records before mutating remote state', t => {
    const f = fixture(); t.after(f.cleanup);
    for (const input of [{ ...f.input, paths: ['/'] }, { ...f.input, paths: ['/tmp/hi\nwhoami'] }, { ...f.input, destination: 'relative' }, { ...f.input, targetProfileId: 'a' }]) {
        assert.throws(() => f.service.start(f.session.id, input));
    }
    assert.equal(f.calls.length, 0);
    assert.throws(() => revokeScript('bad; rm -rf /'));
    assert.throws(() => sourceDirectory('../'));
    assert.throws(() => sshWrapper('/tmp/safe', { host: '-oProxyCommand=bad', username: 'a' }));
});

test('quotes filenames and preserves source metadata without target deletion', () => {
    assert.equal(quote("a'b"), `'a'"'"'b'`);
    const command = rsyncCommand('/tmp/known', ["/data/a'b $(touch bad).txt"], '/srv/空 格');
    assert.match(command, /--no-owner --no-group -s/);
    assert(!command.includes('--delete'));
    assert(!command.includes('StrictHostKeyChecking=no'));
});

const testShell = process.env.RANPAK_TEST_SHELL || (process.platform === 'win32' ? null : '/bin/sh');
const shellPath = value => process.platform === 'win32' ? value.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_all, drive) => `/${drive.toLowerCase()}`) : value;
function runShell(script, env) {
    const result = spawnSync(testShell, ['-c', script], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
}

test('POSIX scripts append and revoke only their own key while preserving existing authorization and permissions', { skip: !testShell }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-auth-shell-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.ssh'));
    const auth = path.join(root, '.ssh', 'authorized_keys');
    const original = 'ssh-ed25519 AAAAexisting first-user\n# Existing comment\nssh-rsa AAAAother second-user\n';
    fs.writeFileSync(auth, original);
    const marker = 'ranpak-transfer-01234567-0123-0123-0123-0123456789ab';
    const env = { HOME: shellPath(root) };
    const before = runShell('stat -c %a "$HOME/.ssh/authorized_keys"', env);
    runShell(authorizationScript(`restrict ssh-ed25519 AAAAnew ${marker}`), env);
    assert(fs.readFileSync(auth, 'utf8').startsWith(original));
    assert(fs.readFileSync(auth, 'utf8').includes(marker));
    runShell(revokeScript(marker), env);
    assert.equal(fs.readFileSync(auth, 'utf8'), original + '\n');
    assert.equal(runShell('stat -c %a "$HOME/.ssh/authorized_keys"', env), before);
    assert(!fs.existsSync(path.join(root, '.ssh', '.ranpak-transfer-lock')));
});

test('POSIX source cleanup still removes its directory after the transfer process has exited', { skip: !testShell }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-cleanup-shell-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = path.resolve(root, 'own-task');
    assert(!path.relative(root, directory).startsWith('..'));
    fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, 'pid'), '999999999');
    runShell(`${stopScript(shellPath(directory))}\nrm -rf -- ${quote(shellPath(directory))}`, {});
    assert(!fs.existsSync(directory));
});

test('POSIX rsync and SSH scripts pass special filenames and connection options as literal arguments', { skip: !testShell }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-argv-shell-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'setsid'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
    for (const tool of ['rsync', 'ssh']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nprintf "%s\\0" "$@" > "$RANPAK_ARG_LOG"\n', { mode: 0o755 });
    const log = path.join(root, 'argv');
    const prefix = `PATH=${quote(shellPath(bin))}:"$PATH"; export PATH; `;
    const env = { RANPAK_ARG_LOG: shellPath(log) };
    const source = "/data/空 格'$(touch SHOULD_NOT_EXIST).txt";
    runShell(prefix + rsyncCommand(shellPath(root), [source], "/srv/空 格'quote"), env);
    const argumentsList = fs.readFileSync(log, 'utf8').split('\0').filter(Boolean);
    assert(argumentsList.includes(source));
    assert(argumentsList.includes("ranpak-target:/srv/空 格'quote/"));
    const wrapper = path.join(root, 'ssh-wrapper');
    fs.writeFileSync(wrapper, sshWrapper(shellPath(root), { host: '2001:db8::1', port: 2222, username: 'deploy' }));
    runShell(prefix + `sh ${quote(shellPath(wrapper))} ranpak-target rsync --server`, env);
    const sshArgs = fs.readFileSync(log, 'utf8').split('\0').filter(Boolean);
    assert(sshArgs.includes('2001:db8::1')); assert(sshArgs.includes('2222')); assert(sshArgs.includes('StrictHostKeyChecking=yes'));
    assert.deepEqual(sshArgs.slice(-3), ['2001:db8::1', 'rsync', '--server']);
});

test('real OpenSSH uses the temporary key and pinned alias on a nondefault port, rejecting a changed host key', { skip: !testShell }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-openssh-test-'));
    const hostKeys = utils.generateKeyPairSync('ed25519'), identity = utils.generateKeyPairSync('ed25519');
    const publicIdentity = utils.parseKey(identity.public), clients = new Set();
    let executed = 0;
    const server = new Server({ hostKeys: [hostKeys.private] }, client => {
        clients.add(client); client.on('close', () => clients.delete(client)); client.on('error', () => {});
        client.on('authentication', ctx => {
            if (ctx.method === 'publickey' && ctx.key.data.equals(publicIdentity.getPublicSSH()) && (!ctx.signature || publicIdentity.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) ctx.accept();
            else ctx.reject();
        });
        client.on('ready', () => client.on('session', accept => {
            accept().on('exec', (acceptExec, _reject, info) => {
                assert.match(info.command, /^rsync --server/); executed++;
                const stream = acceptExec(); stream.exit(0); stream.end('authenticated');
            });
        }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { for (const client of clients) client.end(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(root, 'identity'), identity.private, { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'known_hosts'), `ranpak-target ${hostKeys.public}\n`);
    const wrapper = path.join(root, 'ssh');
    fs.writeFileSync(wrapper, sshWrapper(shellPath(root), { host: '127.0.0.1', port: server.address().port, username: 'test' }));
    const execute = () => new Promise((resolve, reject) => {
        const child = spawn(testShell, ['-c', `sh ${quote(shellPath(wrapper))} ranpak-target rsync --server`], { env: { ...process.env, HOME: shellPath(root) } });
        let output = '', error = '';
        const timer = setTimeout(() => { child.kill(); reject(new Error('OpenSSH test timed out')); }, 12000);
        child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { error += data; });
        child.on('error', reject); child.on('close', code => { clearTimeout(timer); resolve({ code, output, error }); });
    });
    const success = await execute();
    assert.equal(success.code, 0, success.error); assert.equal(success.output, 'authenticated'); assert.equal(executed, 1);
    fs.writeFileSync(path.join(root, 'known_hosts'), `ranpak-target ${utils.generateKeyPairSync('ed25519').public}\n`);
    const refused = await execute();
    assert.notEqual(refused.code, 0); assert.match(refused.error, /HOST IDENTIFICATION HAS CHANGED|Host key verification failed/);
    assert.equal(executed, 1, 'a changed host key must be rejected before executing any transfer command');
});
