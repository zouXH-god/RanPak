const assert = require('assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ServerGroupMcpManager } = require('../services/server-group-mcp');
const { fixture, complete } = require('./server-groups.test');
const parse = r => JSON.parse(r.content[0].text);
async function connect(bridge) {
    const client = new Client({ name: 'group-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), { requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } } }));
    return client;
}
(async () => {
    const f = fixture(3), manager = new ServerGroupMcpManager({ service: f.service });
    const clients = [];
    try {
        const bridge = await manager.create(f.group.id), client = await connect(bridge); clients.push(client);
        const unauthorized = await fetch(bridge.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.equal(unauthorized.status, 401);
        assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['server_group_info', 'server_group_inspect', 'server_group_submit_task', 'server_group_task_logs', 'server_group_task_status']);
        const info = parse(await client.callTool({ name: 'server_group_info', arguments: {} }));
        assert.equal(info.servers.length, 3); assert(!JSON.stringify(info).includes('never-return'));
        const inspect = await client.callTool({ name: 'server_group_inspect', arguments: { packages: ['nginx'] } }); assert(!inspect.isError); assert.equal(f.stats.calls.length, 3);
        assert((await client.callTool({ name: 'server_group_inspect', arguments: { packages: ['nginx; reboot'] } })).isError);
        const submitted = parse(await client.callTool({ name: 'server_group_submit_task', arguments: { name: 'Upgrade', body: 'echo upgrade', profileIds: ['p1'], overrides: { p1: 'echo custom' } } }));
        assert.equal(submitted.status, 'pending'); assert.equal(f.stats.calls.length, 3);
        assert.equal(parse(await client.callTool({ name: 'server_group_task_status', arguments: { taskId: submitted.taskId } })).status, 'pending');
        f.service.confirm({ id: submitted.taskId, version: submitted.version }); await complete(f.service, submitted.taskId);
        assert.equal(parse(await client.callTool({ name: 'server_group_task_status', arguments: { taskId: submitted.taskId } })).status, 'succeeded');
        assert.equal(parse(await client.callTool({ name: 'server_group_task_logs', arguments: { taskId: submitted.taskId, profileId: 'p1', limit: 4 } })).text, 'outp');
        const otherBridge = await manager.create(f.group.id), other = await connect(otherBridge); clients.push(other);
        assert((await other.callTool({ name: 'server_group_task_status', arguments: { taskId: submitted.taskId } })).isError, 'cross-session task reads forbidden');
        const anotherGroup = f.service.saveGroup({ name: 'Other', profileIds: ['p1'] });
        const otherTask = f.service.submit({ groupId: anotherGroup.id, body: 'true' });
        assert((await client.callTool({ name: 'server_group_task_status', arguments: { taskId: otherTask.id } })).isError);
        f.profiles.set('p4', { id: 'p4', name: 'new', host: 'host', username: 'root' });
        f.service.saveGroup({ ...f.group, profileIds: ['p1', 'p2', 'p3', 'p4'] });
        assert((await client.callTool({ name: 'server_group_submit_task', arguments: { name: 'Forbidden', body: 'true', profileIds: ['p4'] } })).isError);
        f.service.saveGroup({ ...f.group, profileIds: ['p2', 'p3'] });
        assert((await client.callTool({ name: 'server_group_inspect', arguments: { profileIds: ['p1'] } })).isError);
        assert((await client.callTool({ name: 'server_group_task_logs', arguments: { taskId: submitted.taskId, profileId: 'p1' } })).isError);
        f.service.saveGroup({ ...f.group, profileIds: ['p1', 'p2', 'p3'] });
        assert((await client.callTool({ name: 'server_group_inspect', arguments: { profileIds: ['p1'] } })).isError, 're-adding must not silently reauthorize');
        await client.close(); await manager.revoke(bridge.id);
        assert.equal(await fetch(bridge.url).catch(() => null), null);
        const expiring = await manager.create(f.group.id), expiringClient = await connect(expiring); clients.push(expiringClient);
        manager.bridges.get(expiring.id).expiresAt = Date.now() - 1;
        await assert.rejects(() => expiringClient.callTool({ name: 'server_group_info', arguments: {} }));
        const pending = f.service.submit({ groupId: f.group.id, body: 'true' });
        f.service.confirm({ id: pending.id, version: 1 });
        await manager.revoke(otherBridge.id); assert.equal((await complete(f.service, pending.id)).status, 'succeeded');
        // Revocation must also stop targets queued by a previously accepted inspection.
        const queued = fixture(7, { scenario: () => ({ delay: 100 }) });
        const queuedManager = new ServerGroupMcpManager({ service: queued.service });
        let queuedClient;
        try {
            const queuedBridge = await queuedManager.create(queued.group.id);
            queuedClient = await connect(queuedBridge);
            const abort = new AbortController();
            const inspection = queuedClient.callTool({ name: 'server_group_inspect', arguments: {} }, undefined, { signal: abort.signal }).catch(() => null);
            for (let i = 0; i < 100 && queued.stats.calls.length < 5; i++) await new Promise(resolve => setTimeout(resolve, 5));
            assert.equal(queued.stats.calls.length, 5);
            await queuedManager.revoke(queuedBridge.id); abort.abort(); await inspection;
            await new Promise(resolve => setTimeout(resolve, 150));
            assert.equal(queued.stats.calls.length, 5, 'revoked bridge must not dispatch queued inspections');
        } finally { await queuedClient?.close(); await queuedManager.dispose(); await queued.service.dispose(); }
        console.log('server group MCP tests passed');
    } finally { await Promise.allSettled(clients.map(c => c.close())); await manager.dispose(); await f.service.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
