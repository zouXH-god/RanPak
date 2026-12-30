const assert = require('assert');
const { EventEmitter } = require('events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { CodexSshBridgeManager } = require('../services/codex-ssh-bridge');

function mockRuntime() {
    let connected = true;
    const files = new Map([['/tmp/test.txt', 'hello']]);
    let session;
    let profile = { id: 'profile-1', host: 'localhost', port: 22, username: 'test', name: 'test', remark: 'keep' };
    const calls = [];
    const runtime = {
        calls,
        getStoredProfile(id) { if (id !== profile?.id) throw new Error('配置不存在'); return profile; },
        publicProfile(value) { const { password, ...result } = value; return result; },
        async saveProfile(value) { profile = value; return this.publicProfile(profile); },
        async connect(id) { this.getStoredProfile(id); connected = true; session = null; this.getSession(id); },
        removeProfile() { profile = null; },

        getSession(profileId) {
            if (!connected || profileId !== 'profile-1') throw new Error('SSH 未连接');
            return session ||= {
                client: {
                    exec(command, callback) {
                        const stream = new EventEmitter();
                        stream.stderr = new EventEmitter();
                        stream.close = () => stream.emit('close', null, 'SIGTERM');
                        callback(null, stream);
                        if (command === 'hang') return;
                        process.nextTick(() => {
                            if (command === 'fail') stream.stderr.emit('data', Buffer.from('failed'));
                            else stream.emit('data', Buffer.from(command === 'large' ? 'x'.repeat(1024 * 1024 + 50) : `ran:${command}`));
                            stream.emit('close', command === 'fail' ? 7 : 0);
                        });
                    },
                },
            };
        },
        async readRemoteFile({ remotePath }) {
            if (!files.has(remotePath)) throw new Error('文件不存在');
            return { remotePath, content: files.get(remotePath), size: files.get(remotePath).length };
        },
        async writeRemoteFile({ remotePath, content }) {
            files.set(remotePath, content);
            return { remotePath, size: Buffer.byteLength(content) };
        },
        async listDir({ remotePath }) {
            return { remotePath, items: [{ name: 'test.txt', isFile: true, isDirectory: false }] };
        },
        disconnect() { connected = false; },
    };
    for (const method of ['mkdir', 'rename', 'deletePath', 'upload', 'download', 'downloadDir']) {
        runtime[method] = async payload => { runtime.getSession(payload.profileId); calls.push({ method, ...payload }); return payload; };
    }
    return runtime;
}

function parseTool(result) {
    return JSON.parse(result.content[0].text);
}

(async () => {
    const runtime = mockRuntime();
    const manager = new CodexSshBridgeManager({ getRuntime: () => runtime, ttlMs: 60000, sweepIntervalMs: 60000 });
    const bridge = await manager.create('profile-1');
    try {
        const unauthorized = await fetch(bridge.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(unauthorized.status, 401);

        const client = new Client({ name: 'bridge-test', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
            requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
            fetch: async (url, init) => {
                const response = await fetch(url, init);
                if (!response.ok) console.error('MCP HTTP failure', response.status, await response.clone().text());
                return response;
            },
        });
        await client.connect(transport);
        const tools = await client.listTools();
        assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
            'ssh_connection_status', 'ssh_exec', 'ssh_list_directory', 'ssh_read_file', 'ssh_write_file',
        ]);

        const exec = parseTool(await client.callTool({ name: 'ssh_exec', arguments: { command: 'uname' } }));
        assert.equal(exec.code, 0);
        assert.equal(exec.stdout, 'ran:uname');
        const failed = parseTool(await client.callTool({ name: 'ssh_exec', arguments: { command: 'fail' } }));
        assert.equal(failed.code, 7);
        assert.equal(failed.stderr, 'failed');
        const large = parseTool(await client.callTool({ name: 'ssh_exec', arguments: { command: 'large' } }));
        assert.equal(large.stdoutTruncated, true);
        const timedOut = await client.callTool({ name: 'ssh_exec', arguments: { command: 'hang', timeoutSeconds: 1 } });
        assert.equal(timedOut.isError, true);
        assert.match(timedOut.content[0].text, /超时/);

        await client.callTool({ name: 'ssh_write_file', arguments: { path: '/tmp/new.txt', content: 'new content' } });
        assert.equal(parseTool(await client.callTool({ name: 'ssh_read_file', arguments: { path: '/tmp/new.txt' } })).content, 'new content');
        assert.equal(parseTool(await client.callTool({ name: 'ssh_list_directory', arguments: { path: '/tmp' } })).items[0].name, 'test.txt');

        const shared = await manager.create('profile-1', { shared: true });
        const sharedClients = [];
        try {
            for (let i = 0; i < 2; i++) {
                const other = new Client({ name: `shared-${i}`, version: '1.0.0' });
                await other.connect(new StreamableHTTPClientTransport(new URL(shared.url), {
                    requestInit: { headers: { Authorization: `Bearer ${shared.token}` } },
                }));
                sharedClients.push(other);
            }
            const results = await Promise.all(sharedClients.map(other => other.callTool({ name: 'ssh_exec', arguments: { command: 'shared' } })));
            results.forEach(result => assert.equal(parseTool(result).stdout, 'ran:shared'));
            const toolUrl = shared.url.replace('/mcp', '/tools/ssh_exec');
            const headers = { Authorization: `Bearer ${shared.token}`, 'Content-Type': 'application/json' };
            assert.equal((await fetch(toolUrl, { method: 'POST', body: '{}' })).status, 401);
            const response = await fetch(toolUrl, { method: 'POST', headers, body: JSON.stringify({ command: 'http' }) });
            assert.equal(response.status, 200);
            assert.equal(parseTool(await response.json()).stdout, 'ran:http');
            assert.equal((await fetch(toolUrl, { method: 'POST', headers, body: '{}' })).status, 400);
            const other = sharedClients[0];
            const call = async (name, args = {}) => other.callTool({ name, arguments: args });
            const toolNames = (await other.listTools()).tools.map(t => t.name);
            for (const name of ['ssh_get_connection', 'ssh_update_connection', 'ssh_connect', 'ssh_disconnect', 'ssh_sftp_mkdir', 'ssh_sftp_rename', 'ssh_sftp_delete', 'ssh_sftp_upload', 'ssh_sftp_download', 'ssh_sftp_download_directory']) assert(toolNames.includes(name));
            const updated = parseTool(await call('ssh_update_connection', { host: 'new-host', password: 'secret' }));
            assert.equal(updated.host, 'new-host');
            assert.equal(updated.remark, 'keep');
            assert.equal(updated.id, 'profile-1');
            assert.equal(updated.password, undefined);
            assert.equal(parseTool(await call('ssh_disconnect')).connected, false);
            await manager.revokeDisconnected();
            assert(manager.bridges.has(shared.id));
            assert.equal(parseTool(await call('ssh_connection_status')).connected, false);
            assert.equal((await call('ssh_exec', { command: 'offline' })).isError, true);
            assert.equal(parseTool(await call('ssh_connect')).connected, true);
            assert.equal(parseTool(await call('ssh_exec', { command: 'reconnected' })).stdout, 'ran:reconnected');
            for (const [name, args, method] of [
                ['ssh_sftp_mkdir', { remotePath: '/tmp/new' }, 'mkdir'],
                ['ssh_sftp_rename', { from: '/tmp/a', to: '/tmp/b' }, 'rename'],
                ['ssh_sftp_delete', { remotePath: '/tmp/b', recursive: true }, 'deletePath'],
                ['ssh_sftp_upload', { localPath: 'C:/test.bin', remotePath: '/tmp/test.bin' }, 'upload'],
                ['ssh_sftp_download', { remotePath: '/tmp/test.bin', localDir: 'C:/downloads', localName: 'test.bin' }, 'download'],
                ['ssh_sftp_download_directory', { remotePath: '/tmp/folder', localDir: 'C:/downloads' }, 'downloadDir'],
            ]) {
                const result = parseTool(await call(name, { ...args, profileId: 'other-profile' }));
                assert.equal(result.profileId, 'profile-1');
                assert.deepEqual(runtime.calls.at(-1), { method, ...args, profileId: 'profile-1' });
            }
            assert.equal(parseTool(await call('ssh_get_connection')).host, 'new-host');
            assert.equal((await fetch(shared.url.replace('/mcp', '/tools/ssh_update_connection'), { method: 'POST', headers, body: '{"port":0}' })).status, 400);
            manager.bridges.get(shared.id).expiresAt = Date.now() - 1;
            assert.equal((await fetch(toolUrl, { method: 'POST', headers, body: '{}' })).status, 401);
        } finally {
            await Promise.all(sharedClients.map(other => other.close()));
            await manager.revoke(shared.id);
        }

        await client.close();
        const legacy = await manager.create('profile-1');
        const legacyClient = new Client({ name: 'legacy', version: '1.0.0' });
        await legacyClient.connect(new StreamableHTTPClientTransport(new URL(legacy.url), { requestInit: { headers: { Authorization: `Bearer ${legacy.token}` } } }));
        runtime.disconnect();
        const disconnected = await legacyClient.callTool({ name: 'ssh_connection_status', arguments: {} });
        assert.equal(disconnected.isError, true);
        await legacyClient.close();
        const persistent = await manager.create('profile-1', { shared: true });
        runtime.removeProfile();
        await manager.revokeDisconnected();
        assert.equal(manager.bridges.has(persistent.id), false);
    } finally {
        await manager.dispose();
    }
    const revoked = await fetch(bridge.url).catch(() => null);
    assert.equal(revoked, null);
    console.log('codex ssh bridge tests passed');
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
