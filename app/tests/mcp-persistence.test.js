const assert = require('node:assert/strict');
const net = require('node:net');
const { DnsMcpManager } = require('../services/dns-mcp');
const { CodexSshBridgeManager } = require('../services/codex-ssh-bridge');
const { expiry } = require('../services/mcp-persistence');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

function memoryStore() {
    const values = new Map();
    return { values, put: (type, id, value) => values.set(id, structuredClone(value)), remove: (type, id) => values.delete(id), list: () => [...values.values()].map(value => ({ value: structuredClone(value) })) };
}
const dns = { getDnsAccounts: () => [{ name: 'first', type: 'ali' }], providerByName: () => ({ listDomains: async () => [{ domain: 'test.example', domainId: 'zone-1' }] }) };
async function http(info, tool, args = {}, status = 200) {
    const response = await fetch(info.url.replace('/mcp', `/tools/${tool}`), { method: 'POST', headers: { Connection: 'close', Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    assert.equal(response.status, status); return response.json();
}
const parse = result => JSON.parse(result.content[0].text);

(async () => {
    assert.equal(expiry(null, 12), null);
    assert.throws(() => expiry(Date.now() - 10, 12));
    assert.throws(() => expiry(Infinity, 12));
    const dnsStore = memoryStore();
    let manager = new DnsMcpManager({ dns, store: dnsStore });
    let original;
    try {
        original = await manager.create({ scope: 'domain', account: 'first', domain: 'test.example', expiresAt: null });
        assert.equal(original.expiresAt, null);
        await manager.dispose();
        assert.equal(dnsStore.values.size, 1);
        manager = new DnsMcpManager({ dns, store: dnsStore });
        await manager.restore();
        const restored = manager.info(original.id);
        assert.equal(restored.url, original.url);
        assert.equal(restored.token, original.token);
        assert.equal(parse(await http(original, 'dns_scope')).domain.domain, 'test.example');
        const farFuture = Date.now() + 90 * 24 * 3600000;
        manager.setExpiry(original.id, farFuture);
        assert.equal(manager.info(original.id).expiresAt, farFuture);
        manager.setExpiry(original.id, null);
        // Keep the exact endpoint on conflict; report error instead of changing port.
        await manager.dispose();
        const port = new URL(original.url).port;
        const blocker = net.createServer();
        await new Promise(resolve => blocker.listen(Number(port), '127.0.0.1', resolve));
        try {
            manager = new DnsMcpManager({ dns, store: dnsStore });
            await manager.restore();
            assert.equal(manager.list()[0].status, 'error');
            assert(!JSON.stringify(manager.list()).includes(original.token));
            manager.setExpiry(original.id, null);
            assert.equal(manager.list()[0].status, 'error');
        } finally { await new Promise(resolve => blocker.close(resolve)); }
        await manager.restore();
        assert.equal(manager.info(original.id).url, original.url);
        await manager.revoke(original.id);
        await manager.dispose();
        assert.equal(dnsStore.values.size, 0);
        manager = new DnsMcpManager({ dns, store: dnsStore });
        await manager.restore(); assert.equal(manager.list().length, 0);
        const expired = { id: 'expired', kind: 'dns', scope: 'all', accounts: [{ name: 'first', type: 'ali' }], expiresAt: Date.now() - 1 };
        dnsStore.put('mcp_service', 'dns:expired', expired);
        await manager.restore(); assert.equal(dnsStore.values.size, 0);
        const short = await manager.create({ scope: 'all', expiresAt: Date.now() + 150 });
        await new Promise(resolve => setTimeout(resolve, 220));
        assert.equal(manager.bridges.has(short.id), false);
        assert.equal(dnsStore.values.size, 0);
    } finally { await manager.dispose(); }

    const store = memoryStore();
    const profiles = [{ id: 'one', folderId: 'folder', name: 'one' }, { id: 'two', folderId: 'child', name: 'two' }, { id: 'other', folderId: 'outside', name: 'other' }];
    const runtime = {
        listFolders: () => [{ id: 'folder', name: 'Folder' }, { id: 'child', parentId: 'folder', name: 'Child' }],
        listProfiles: () => profiles.map(p => ({ ...p })),
        getStoredProfile: id => { const p = profiles.find(p => p.id === id); if (!p) throw Error('missing'); return p; },
        publicProfile: p => ({ ...p }),
        getSession: () => { throw Error('disconnected'); },
        readRemoteFile: async ({ profileId }) => { await new Promise(resolve => setTimeout(resolve, profileId === 'one' ? 20 : 1)); return { profileId }; },
    };
    let ssh = new CodexSshBridgeManager({ store, getRuntime: () => runtime });
    try {
        const folder = await ssh.create('', { shared: true, folderId: 'folder', expiresAt: null });
        assert.equal(parse(await http(folder, 'ssh_list_connections')).length, 2);
        const client = new Client({ name: 'folder-mcp-test', version: '1' });
        try {
            await client.connect(new StreamableHTTPClientTransport(new URL(folder.url), { requestInit: { headers: { Authorization: `Bearer ${folder.token}` } } }));
            const tools = await client.listTools();
            assert(tools.tools.find(t => t.name === 'ssh_get_connection').inputSchema.required.includes('profileId'));
            const result = await client.callTool({ name: 'ssh_get_connection', arguments: { profileId: 'one' } });
            assert.equal(parse(result).id, 'one');
        } finally { await client.close(); }
        assert.equal((await http(folder, 'ssh_get_connection', { profileId: 'other' })).isError, true);
        assert((await http(folder, 'ssh_get_connection', {}, 400)).error);
        const values = await Promise.all(['one', 'two'].map(profileId => http(folder, 'ssh_read_file', { profileId, path: '/tmp/test' })));
        assert.deepEqual(values.map(value => parse(value).profileId), ['one', 'two']);
        profiles[1].folderId = 'outside';
        assert.equal((await http(folder, 'ssh_get_connection', { profileId: 'two' })).isError, true);
        profiles.push({ id: 'new', folderId: 'child', name: 'new' });
        assert.equal(parse(await http(folder, 'ssh_list_connections')).length, 2);
        await ssh.dispose();
        assert.equal(store.values.size, 1);
        ssh = new CodexSshBridgeManager({ store, getRuntime: () => runtime });
        await ssh.restore();
        assert.equal(ssh.info(folder.id).url, folder.url);
        assert.equal(ssh.info(folder.id).token, folder.token);
        assert.equal(parse(await http(folder, 'ssh_list_connections')).length, 2);
        assert(!JSON.stringify(ssh.list()).includes(folder.token));
        const single = await ssh.create('one', { shared: true, expiresAt: Date.now() + 10000 });
        ssh.setExpiry(single.id, null);
        await ssh.dispose();
        ssh = new CodexSshBridgeManager({ store, getRuntime: () => runtime });
        await ssh.restore();
        assert.equal(ssh.info(single.id).expiresAt, null);
        assert.equal(parse(await http(single, 'ssh_connection_status')).connected, false);
        await ssh.revoke(folder.id); await ssh.revoke(single.id);
        assert.equal(store.values.size, 0);
    } finally { await ssh.dispose(); }
    console.log('MCP persistence and folder authorization tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
