const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server, utils: sshUtils } = require('ssh2');
const store = require('../services/local-store');
const { SshRuntime } = require('../services/ssh');
const { registerServerGroupIpc } = require('../services/server-group-ipc');
const { batchAddServers } = require('../services/server-group-batch-add');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-server-groups-test-'));
    const key = crypto.randomBytes(32), nonce = crypto.randomBytes(12);
    const safeStorage = {
        isEncryptionAvailable: () => true,
        encryptString(value) { const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce); const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return Buffer.concat([cipher.getAuthTag(), encrypted]); },
        decryptString(value) { const cipher = crypto.createDecipheriv('aes-256-gcm', key, nonce); cipher.setAuthTag(value.subarray(0, 16)); return Buffer.concat([cipher.update(value.subarray(16)), cipher.final()]).toString('utf8'); },
    };
    process.env.RAN_PAK_RUNTIME_DIR = root;
    const handlers = new Map(), connections = new Set(), inputs = [], events = [];
    const uploadedFiles = new Map(), uploadDirectories = new Set();
    let module, interactive;
    const ssh = new Server({ hostKeys: [crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey] }, client => {
        connections.add(client); client.on('error', () => {}); client.on('close', () => connections.delete(client));
        client.on('authentication', context => context.username === 'tester' && context.password === 'test-password' ? context.accept() : context.reject());
        client.on('ready', () => client.on('session', accept => {
            const session = accept();
            session.on('sftp', acceptSftp => {
                const sftp = acceptSftp(), codes = sshUtils.sftp.STATUS_CODE;
                sftp.on('MKDIR', (id, directory, attrs) => { assert.equal(attrs.mode & 0o777, 0o700); uploadDirectories.add(directory); sftp.status(id, codes.OK); });
                sftp.on('OPEN', (id, filename, flags, attrs) => { assert(uploadDirectories.has(path.posix.dirname(filename))); assert(flags & sshUtils.sftp.OPEN_MODE.EXCL); assert.equal(attrs.mode & 0o777, 0o600); uploadedFiles.set(filename, Buffer.alloc(0)); sftp.handle(id, Buffer.from(filename)); });
                sftp.on('WRITE', (id, handle, offset, data) => { const name = handle.toString(); assert.equal(offset, uploadedFiles.get(name).length); uploadedFiles.set(name, Buffer.concat([uploadedFiles.get(name), data])); sftp.status(id, codes.OK); });
                sftp.on('CLOSE', id => sftp.status(id, codes.OK));
            });
            session.on('exec', (acceptExec, _reject, info) => {
                assert.equal(info.command, 'sh -s');
                const channel = acceptExec(); let body = '';
                channel.on('data', chunk => { body += chunk.toString('utf8'); });
                channel.on('end', () => { inputs.push(body); channel.write('中文 output\n'); channel.stderr.write('stderr\n'); channel.exit(0); channel.end(); });
            });
        }));
    });
    try {
        await new Promise(resolve => ssh.listen(0, '127.0.0.1', resolve));
        store.configure({ safeStorage }); store.init(); store.setMeta('active_sync_space', 'test-space');
        interactive = new SshRuntime({ safeStorage });
        const profile = await interactive.saveProfile({ name: 'Loopback SSH fixture', host: '127.0.0.1', port: ssh.address().port, username: 'tester', password: 'test-password' });
        module = registerServerGroupIpc({
            ipcMain: { handle(name, fn) { handlers.set(name, fn); } },
            BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (name, payload) => events.push({ name, payload }) } }] },
            store, createRuntime: () => new SshRuntime({ safeStorage }), getSshRuntime: () => interactive, localCodex: {},
        });
        const call = async (method, payload) => { const response = await handlers.get(`server-groups:${method}`)({}, payload); assert(response.ok, response.error); return response.data; };
        const group = await call('saveGroup', { name: 'Test', profileIds: [profile.id] });
        const script = await call('saveScript', { name: 'secret script', body: 'echo script-secret' });
        await interactive.connect(profile.id);
        const originalClient = interactive.getSession(profile.id).client;
        const task = await call('submitTask', { groupId: group.id, body: script.body });
        assert.equal(inputs.length, 0);
        await call('confirmTask', { id: task.id, version: 1 });
        await module.service.running.get(task.id)?.promise;
        const done = await call('getTask', task.id);
        assert.equal(done.status, 'succeeded'); assert.equal(done.runs[0].stdout, undefined, 'IPC summary should not send all logs');
        assert.equal((await call('taskLogs', { taskId: task.id, profileId: profile.id })).text, '中文 output\n');
        store.put('server_group_plugin_config', 'test-draft', { password: 'squid-draft-secret' });
        const encryptedDraft = store.init().prepare("SELECT content FROM entities WHERE entity_type='server_group_plugin_config'").get().content;
        assert(JSON.parse(encryptedDraft)._localEncrypted); assert(!encryptedDraft.includes('squid-draft-secret')); assert(!store.isSyncable('server_group_plugin_config'));
        for (const type of ['server_group_nginx_index', 'server_group_nginx_file', 'server_group_nginx_status']) {
            store.put(type, 'nginx-cache-test', { content: 'nginx-config-sensitive-test' });
            const raw = store.init().prepare('SELECT content FROM entities WHERE entity_type=? AND entity_id=?').get(type, 'nginx-cache-test').content;
            assert(JSON.parse(raw)._localEncrypted); assert(!raw.includes('nginx-config-sensitive-test')); assert(!store.isSyncable(type));
        }
        assert.deepEqual(inputs, ['echo script-secret\n']);
        assert.equal(interactive.getSession(profile.id).client, originalClient, 'batch disconnect must not affect interactive runtime');
        const batch = await call('batchAddServers', { groupId: group.id, hosts: '192.0.2.10\n192.0.2.11,192.0.2.10，2001:db8::10', namePrefix: '批量节点', shared: { username: 'ops', port: 22022, password: 'batch-password' } });
        assert.equal(batch.createdCount, 3); assert.equal(batch.duplicateCount, 1);
        assert(!JSON.stringify(batch).includes('batch-password'));
        assert.equal(module.service.group(group.id).profileIds.length, 4);
        const batchProfiles = batch.profileIds.map(id => store.get('ssh_profile', id));
        for (const p of batchProfiles) { assert.equal(p.username, 'ops'); assert.equal(p.port, 22022); assert.equal(interactive.decrypt(p.secrets.password), 'batch-password'); assert(p.name.startsWith('批量节点 - ')); }
        const repeat = await call('batchAddServers', { groupId: group.id, hosts: '192.0.2.10 192.0.2.11 2001:0db8::10', shared: { username: 'ops', port: 22022, password: 'do-not-overwrite' } });
        assert.equal(repeat.createdCount, 0); assert.equal(repeat.skippedCount, 3);
        assert.equal(interactive.decrypt(store.get('ssh_profile', batch.profileIds[0]).secrets.password), 'batch-password');
        const domains = await call('batchAddServers', { groupId: group.id, hosts: 'Server_A_00002.Hostidc.NET server_a_00002.hostidc.net. 服务器.example', shared: { username: 'ops', password: 'domain-password' } });
        assert.equal(domains.createdCount, 2); assert.equal(domains.duplicateCount, 1);
        assert.deepEqual(domains.profileIds.map(id => store.get('ssh_profile', id).host), ['server_a_00002.hostidc.net', 'xn--zfru1ggxt.example']);
        // Existing profiles may have been entered using uppercase or a trailing dot.
        const domainProfile = store.get('ssh_profile', domains.profileIds[0]);
        store.put('ssh_profile', domainProfile.id, { ...domainProfile, host: 'SERVER_A_00002.HOSTIDC.NET.' });
        const domainRepeat = await call('batchAddServers', { groupId: group.id, hosts: 'server_a_00002.hostidc.net xn--zfru1ggxt.example', shared: { username: 'ops', password: 'do-not-overwrite' } });
        assert.equal(domainRepeat.createdCount, 0); assert.equal(domainRepeat.skippedCount, 2);
        assert.equal(interactive.decrypt(store.get('ssh_profile', domainProfile.id).secrets.password), 'domain-password');
        interactive.savePrivateKey({ name: 'batch-key', content: 'fixture-private-key', password: 'fixture-key-password' });
        const keyed = await call('batchAddServers', { groupId: group.id, hosts: '192.0.2.12 192.0.2.13', shared: { username: 'key-user', privateKeyName: 'batch-key', passphrase: 'shared-passphrase', jumpHosts: [{ host: 'jump.example.test', port: 2222, username: 'jump-user', password: 'jump-secret' }] } });
        for (const id of keyed.profileIds) {
            const p = store.get('ssh_profile', id);
            assert.equal(p.privateKeyName, 'batch-key'); assert.equal(interactive.decrypt(p.secrets.passphrase), 'shared-passphrase');
            assert.equal(p.jumpHosts[0].host, 'jump.example.test'); assert.equal(interactive.decrypt(p.jumpHosts[0].secrets.password), 'jump-secret');
            const raw = store.init().prepare("SELECT content FROM entities WHERE entity_type='ssh_profile' AND entity_id=?").get(id).content;
            assert(JSON.parse(raw)._localEncrypted); assert(!raw.includes('jump-secret'));
        }
        const otherGroup = module.service.saveGroup({ name: '其他组' });
        const separate = await call('batchAddServers', { groupId: otherGroup.id, hosts: '192.0.2.10', shared: { username: 'ops', port: 22022, password: 'other-group-password' } });
        assert.equal(separate.createdCount, 1); assert(!batch.profileIds.includes(separate.profileIds[0]));
        const countBeforeInvalid = store.list('ssh_profile').length;
        const failed = await handlers.get('server-groups:batchAddServers')({}, { groupId: group.id, hosts: '192.0.2.20 invalid..host', shared: { username: 'ops', password: 'password' } });
        assert.equal(failed.ok, false); assert.equal(store.list('ssh_profile').length, countBeforeInvalid);
        const beforeRollback = module.service.group(group.id).profileIds;
        let writes = 0;
        const failingStore = { ...store, put(type, id, value) { if (type === 'ssh_profile' && ++writes === 2) throw new Error('simulated disk failure'); return store.put(type, id, value); } };
        assert.throws(() => batchAddServers({ service: module.service, store: failingStore, runtime: interactive }, { groupId: group.id, hosts: '192.0.2.30 192.0.2.31', shared: { username: 'ops', password: 'password' } }), /simulated disk failure/);
        assert.equal(store.list('ssh_profile').length, countBeforeInvalid); assert.deepEqual(module.service.group(group.id).profileIds, beforeRollback);
        const invalidKey = await handlers.get('server-groups:batchAddServers')({}, { groupId: group.id, hosts: '192.0.2.40', shared: { username: 'root', privateKeyName: 'missing-key' } });
        assert.equal(invalidKey.ok, false); assert.match(invalidKey.error, /私钥/);
        assert.equal(inputs.length, 1, 'adding profiles must not connect or execute on the new hosts');
        // Exercise the actual ssh2 SFTP protocol before shell dispatch on a private session.
        const executable = Buffer.alloc(20); Buffer.from([127, 69, 76, 70]).copy(executable); executable[5] = 1; executable.writeUInt16LE(62, 18);
        const localExecutable = path.join(root, '3proxy-fixture'); fs.writeFileSync(localExecutable, executable);
        const packageItem = await module.plugins.packages.importFile(localExecutable, { arch: 'x86_64', libc: 'static' });
        const remotePath = `/tmp/ranpak-3proxy-${crypto.randomUUID()}/package`;
        const uploadTask = module.service.submit({ groupId: group.id, profileIds: [profile.id], body: 'echo upload-completed' }, { pluginId: '3proxy-manager', files: { [profile.id]: [{ packageId: packageItem.id, sha256: packageItem.sha256, remotePath }] } });
        assert.equal(uploadedFiles.size, 0);
        await call('confirmTask', { id: uploadTask.id, version: 1 });
        await module.service.running.get(uploadTask.id)?.promise;
        assert.equal(module.service.task(uploadTask.id).status, 'succeeded');
        assert(uploadedFiles.get(remotePath).equals(executable));
        assert.equal(inputs.length, 2); assert.equal(inputs[1], 'echo upload-completed\n');
        assert.equal(interactive.getSession(profile.id).client, originalClient);
        for (const type of ['server_group_script', 'server_group_task', 'server_group_run']) {
            const raw = store.init().prepare('SELECT content FROM entities WHERE entity_type=?').get(type).content;
            assert(JSON.parse(raw)._localEncrypted); assert(!raw.includes('script-secret')); assert(!store.isSyncable(type));
        }
        assert(!store.isSyncable('server_group')); assert(!store.pending('test-space').some(row => row.entity_type.startsWith('server_group')));
        assert(!JSON.stringify(events).includes('test-password')); assert(!JSON.stringify(events).includes('script-secret'));
        assert(!handlers.has('server-groups:exec'));
        console.log('server group SQLite, IPC and real loopback SSH integration tests passed');
    } finally {
        await module?.dispose(); await interactive?.dispose(); connections.forEach(client => client.end());
        await new Promise(resolve => ssh.close(resolve)); store.close();
        // The directory is created with mkdtemp above and contains only this test's data.
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
