const assert = require('assert');
const { EventEmitter } = require('events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { CodexSshBridgeManager } = require('../services/codex-ssh-bridge');

function mockRuntime() {
    let connected = true;
    const files = new Map([['/tmp/test.txt', 'hello']]);
    const runtime = {
        getSession(profileId) {
            if (!connected || profileId !== 'profile-1') throw new Error('SSH 未连接');
            return {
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

        runtime.disconnect();
        const disconnected = await client.callTool({ name: 'ssh_connection_status', arguments: {} });
        assert.equal(disconnected.isError, true);
        await client.close();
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
