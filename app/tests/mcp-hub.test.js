const assert = require('node:assert/strict');
const { McpHub } = require('../services/mcp-hub');
const { DnsMcpManager } = require('../services/dns-mcp');
const { CodexSshBridgeManager } = require('../services/codex-ssh-bridge');
const { WorkflowEditMcpManager } = require('../services/ai-workflow/edit-mcp');
const { ServerGroupMcpManager } = require('../services/server-group-mcp');
const { fixture } = require('./server-groups.test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
class Store {
    constructor() { this.data = new Map(); }
    get(type, id) { return structuredClone(this.data.get(`${type}:${id}`)); }
    put(type, id, value) { this.data.set(`${type}:${id}`, structuredClone(value)); }
    remove(type, id) { this.data.delete(`${type}:${id}`); }
    list(type) { return [...this.data].filter(([key]) => key.startsWith(`${type}:`)).map(([, value]) => ({ value: structuredClone(value) })); }
}
const parse = result => JSON.parse(result.content[0].text);
async function get(url) { return fetch(url, { headers: { Connection: 'close' } }); }
async function manifest(info) { const response = await get(info.infoUrl); assert.equal(response.status, 200); return response.json(); }
async function call(doc, name, args = {}) {
    const response = await fetch(doc.http.endpoint.replace('{name}', name), { method: 'POST', headers: { ...doc.http.headers, Connection: 'close' }, body: JSON.stringify(args) });
    return { status: response.status, data: await response.json() };
}
(async () => {
    const store = new Store();
    const dnsOptions = { store, dns: { getDnsAccounts: () => [{ name: 'test', type: 'ali' }], providerByName: () => ({ listDomains: async () => [{ domain: 'test.example', domainId: 'zone1' }] }) } };
    const runtime = {
        getStoredProfile(id) { if (id !== 'one') throw Error('missing profile'); return { id, name: 'One' }; },
        publicProfile: p => p,
        getSession() { throw Error('disconnected'); },
    };
    const f = fixture(2);
    let dns, ssh, workflow, groups, hub;
    const initialize = () => {
        dns = new DnsMcpManager(dnsOptions); ssh = new CodexSshBridgeManager({ store, getRuntime: () => runtime }); workflow = new WorkflowEditMcpManager();
        groups = new ServerGroupMcpManager({ service: f.service });
        const workflowCreate = args => workflow.create(args.workflow);
        hub = new McpHub({ store, adapters: {
            dns: { create: (args, expiresAt) => dns.create({ ...args, expiresAt }), info: id => dns.info(id), revoke: id => dns.revoke(id), list: () => dns.list(), args: b => ({ scope: b.scope, account: b.accounts[0].name }), setExpiry: (id, value) => dns.setExpiry(id, value) },
            ssh: { create: (args, expiresAt) => ssh.create(args.profileId, { shared: true, expiresAt }), info: id => ssh.info(id), revoke: id => ssh.revoke(id), list: () => ssh.list(), args: b => ({ profileId: b.profileId }), setExpiry: (id, value) => ssh.setExpiry(id, value) },
            workflow: { create: workflowCreate, recreate: workflowCreate, info: id => { const b = workflow.get(id); return { id, token: b.token, url: `http://127.0.0.1:${b.server.address().port}/mcp` }; }, revoke: id => workflow.close(id), scope: () => ({ workflowId: 'wf', name: 'Workflow' }) },
            group: {
                subscribe: callback => { f.service.on('changed', callback); return () => f.service.off('changed', callback); },
                create: (args, expiresAt) => groups.create(args.groupId, { expiresAt }),
                recreate: (args, expiresAt) => groups.create(args.groupId, { expiresAt, profileIds: args.profileIds, id: args.bridgeId }),
                info: id => { const b = groups.bridges.get(id); if (!b) throw Error('missing group bridge'); return b; },
                revoke: id => groups.revoke(id),
                snapshot: (args, b) => ({ groupId: args.groupId, bridgeId: b.id, profileIds: [...groups.bridges.get(b.id).allowed] }),
                scope: (id, args) => ({ groupId: args.groupId, profileIds: [...groups.bridges.get(id).allowed] }),
            },
        } });
    };
    const shutdown = async () => { await hub.dispose(); await dns.dispose(); await ssh.dispose(); await groups.dispose(); workflow.closeAll(); };
    initialize();
    const clients = [];
    try {
        const created = await hub.create({ name: 'Combined', sources: [{ kind: 'dns', args: { scope: 'account', account: 'test' } }, { kind: 'ssh', args: { profileId: 'one' } }, { kind: 'group', args: { groupId: f.group.id } }], expiresAt: null });
        assert.deepEqual(Object.keys(created).sort(), ['id', 'infoUrl']);
        let doc = await manifest(created);
        assert(doc.tools.some(t => t.name === 'dns1__dns_list_domains'));
        assert(doc.tools.some(t => t.name === 'ssh2__ssh_get_connection'));
        assert(doc.tools.every(t => t.inputSchema && t.example && !t.source));
        assert.equal(parse((await call(doc, 'dns1__dns_list_domains')).data)[0].domain, 'test.example');
        assert.equal(parse((await call(doc, 'ssh2__ssh_get_connection')).data).id, 'one');
        const submitted = parse((await call(doc, 'group3__server_group_submit_task', { name: 'Review first', body: 'echo reviewed\n#' + 'x'.repeat(200000) })).data);
        assert.equal(submitted.status, 'pending'); assert.equal(f.stats.calls.length, 0);
        assert.equal((await call(doc, 'dns_delete_record')).status, 400);
        const noKey = created.infoUrl.replace(/key=.*/, 'key=bad');
        assert.equal((await get(noKey)).status, 401);
        assert.equal((await get(created.infoUrl.split('?')[0])).status, 401);
        assert.equal((await get(doc.mcp.url)).status, 401);
        assert.equal((await get(created.infoUrl)).headers.get('cache-control'), 'no-store');
        assert(!JSON.stringify(hub.list()).includes(new URL(created.infoUrl).searchParams.get('key')));
        for (let i = 0; i < 2; i++) {
            const client = new Client({ name: `external-${i}`, version: '1' });
            await client.connect(new StreamableHTTPClientTransport(new URL(doc.mcp.url), { requestInit: { headers: doc.mcp.headers } }));
            clients.push(client);
        }
        const responses = await Promise.all(clients.map(c => c.callTool({ name: 'ssh2__ssh_get_connection', arguments: {} })));
        responses.forEach(response => assert.equal(parse(response).id, 'one'));
        await Promise.all(clients.splice(0).map(c => c.close()));
        const before = hub.channels.size, backends = dns.bridges.size;
        await assert.rejects(hub.create({ sources: [{ kind: 'dns', args: { scope: 'account', account: 'test' } }, { kind: 'unknown' }] }));
        assert.equal(hub.channels.size, before); assert.equal(dns.bridges.size, backends);
        const workflowSnapshot = { schemaVersion: 1, id: 'wf', name: 'Workflow', nodes: [], edges: [] };
        const temporary = await hub.create({ temporary: true, sources: [{ kind: 'workflow', args: { workflow: workflowSnapshot } }] });
        assert.equal(store.get('mcp_service', `hub:${temporary.id}`), undefined);
        const editing = await hub.create({ sources: [{ kind: 'workflow', args: { workflow: workflowSnapshot } }], expiresAt: null });
        const editDoc = await manifest(editing);
        assert(editDoc.tools.some(t => t.name === 'canvas_state'));
        assert.equal(parse((await call(editDoc, 'canvas_state')).data).id, 'wf');
        const oldBackend = hub.backendId(editing.id, 'workflow');
        f.service.saveGroup({ ...f.group, profileIds: ['p1'] });
        f.profiles.set('p3', { id: 'p3', name: 'new', host: 'host', username: 'root' });
        f.service.saveGroup({ ...f.group, profileIds: ['p1', 'p2', 'p3'] });
        await shutdown();
        initialize();
        await Promise.all([dns.restore(), ssh.restore()]); await hub.restore();
        assert.equal(hub.channels.has(temporary.id), false);
        assert.equal(hub.info(created.id).infoUrl, created.infoUrl);
        assert.equal(hub.info(editing.id).infoUrl, editing.infoUrl);
        assert.notEqual(hub.backendId(editing.id, 'workflow'), oldBackend);
        doc = await manifest(created);
        assert.equal(parse((await call(doc, 'ssh2__ssh_get_connection')).data).id, 'one');
        assert.equal(parse((await call(doc, 'group3__server_group_info')).data).servers.length, 1);
        assert.equal(parse((await call(doc, 'group3__server_group_task_status', { taskId: submitted.taskId })).data).status, 'pending');
        assert.equal(parse((await call(await manifest(editing), 'canvas_state')).data).id, 'wf');
        const long = Date.now() + 90 * 24 * 3600000;
        await hub.setExpiry({ id: created.id, expiresAt: long });
        assert.equal((await manifest(created)).expiresAt, long);
        await hub.setExpiry({ id: created.id, expiresAt: null });
        assert.equal(hub.info(created.id).infoUrl, created.infoUrl);
        const restoredCount = hub.channels.size; await hub.restore(); assert.equal(hub.channels.size, restoredCount);
        // Revoking the backend independently must fail closed, never recreate its authority.
        await ssh.revoke(hub.backendId(created.id, 'ssh'));
        assert.equal((await get(created.infoUrl)).status, 503);
        await hub.revoke(created.id);
        assert.equal((await get(created.infoUrl)).status, 401);
        await hub.revoke(editing.id);
        const single = await hub.create({ sources: [{ kind: 'dns', args: { scope: 'account', account: 'test' } }], expiresAt: null });
        assert((await manifest(single)).tools.some(t => t.name === 'dns_list_domains'));
        // Import an existing standalone service without exposing its backend token.
        const legacy = await dns.create({ scope: 'account', account: 'test', expiresAt: null });
        await hub.restore();
        assert([...hub.channels.values()].some(c => c.sources.some(s => s.backendId === legacy.id)));
        const legacyChannel = [...hub.channels.values()].find(c => c.sources.some(s => s.backendId === legacy.id));
        assert(!JSON.stringify(await manifest(hub.info(legacyChannel.id))).includes(legacy.token));
        const short = await hub.create({ sources: [{ kind: 'dns', args: { scope: 'account', account: 'test' } }], expiresAt: Date.now() + 400 });
        await new Promise(resolve => setTimeout(resolve, 550));
        assert.equal((await get(short.infoUrl)).status, 401);
        await assert.rejects(hub.create({ sources: [], expiresAt: null }));
        for (const id of [...hub.channels.keys()]) await hub.revoke(id);
        assert.equal(store.list('mcp_service').filter(r => r.value.kind === 'hub').length, 0);
        console.log('MCP hub discovery, aggregation, authorization and restart tests passed');
    } finally { await Promise.allSettled(clients.map(c => c.close())); await shutdown(); await f.service.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
