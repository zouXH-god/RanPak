const assert = require('node:assert/strict');
const { DnsMcpManager } = require('../services/dns-mcp');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

(async () => {
    let accounts = [{ name: 'one', type: 'ali', access_key_secret: 'SECRET' }, { name: 'two', type: 'cloudflare' }];
    const calls = [];
    const provider = {
        listDomains: async () => [{ domain: 'a.test', domainId: 'a' }, { domain: 'b.test', domainId: 'b' }],
        listRecords: async (d, args) => ({ total_count: 2, page_size: 1, domain_records: [{ record_id: args.page === 1 ? `${d.domainId}-first` : `${d.domainId}-last`, rr: '@', value: '1.2.3.4', type: 'A' }] }),
    };
    for (const method of ['addRecord', 'updateRecord', 'deleteRecord', 'setRecordStatus']) provider[method] = async (...args) => { calls.push({ method, args }); return { ok: true }; };
    const manager = new DnsMcpManager({ dns: { getDnsAccounts: () => accounts, providerByName: () => provider } });
    const clients = [];
    const connect = async b => {
        const client = new Client({ name: 'dns-test', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(b.url), { requestInit: { headers: { Authorization: `Bearer ${b.token}` } } }));
        clients.push(client); return client;
    };
    const call = (c, name, args = {}) => c.callTool({ name, arguments: args });
    const parse = r => JSON.parse(r.content[0].text);
    try {
        await assert.rejects(manager.create({ scope: 'account', account: 'missing' }));
        await assert.rejects(manager.create({ scope: 'domain', account: 'one', domain: 'evil.test' }));
        const b = await manager.create({ scope: 'domain', account: 'one', domain: 'a.test', domainId: 'a' });
        const c = await connect(b), c2 = await connect(b);
        assert.equal((await c.listTools()).tools.length, 7);
        assert.equal((await fetch(b.url)).status, 401);
        assert.equal(parse(await call(c, 'dns_list_domains')).length, 1);
        assert.equal((await call(c, 'dns_list_records', { domain: 'b.test' })).isError, true);
        assert.equal((await call(c, 'dns_list_records', { domain: 'a.test', domainId: 'b' })).isError, true);
        assert.equal((await call(c, 'dns_list_domains', { account: 'two' })).isError, true);
        assert.equal((await call(c, 'dns_delete_record', { record_id: 'b-last' })).isError, true);
        assert.equal(calls.length, 0);
        await call(c, 'dns_delete_record', { record_id: 'a-last' });
        assert.equal(calls.at(-1).args[0].domain.domainId, 'a');
        await call(c, 'dns_add_record', { rr: '@', record_type: 'A', value: '1.2.3.4' });
        await call(c, 'dns_update_record', { record_id: 'a-first', rr: 'www', record_type: 'A', value: '2.3.4.5' });
        await call(c, 'dns_set_record_status', { record_id: 'a-first', status: 'DISABLE' });
        assert.equal(calls.at(-1).args[1], 'DISABLE');
        assert.equal(parse(await call(c2, 'dns_list_records')).domain_records.length, 1);
        const a = await manager.create({ scope: 'account', account: 'one' });
        const ac = await connect(a);
        assert.equal(parse(await call(ac, 'dns_list_domains')).length, 2);
        const all = await manager.create({ scope: 'all' });
        const allc = await connect(all);
        accounts.push({ name: 'new', type: 'ali' });
        assert.equal(parse(await call(allc, 'dns_scope')).accounts.length, 2);
        assert.equal((await call(allc, 'dns_list_domains', { account: 'new' })).isError, true);
        assert.equal(parse(await call(allc, 'dns_list_domains', { account: 'two' })).length, 2);
        assert(!JSON.stringify(manager.info(all.id)).includes('SECRET'));
        accounts = accounts.filter(a => a.name !== 'one');
        assert.equal((await call(c, 'dns_list_domains')).isError, true);
        const http = await fetch(all.url.replace('/mcp', '/tools/dns_scope'), { method: 'POST', headers: { Authorization: `Bearer ${all.token}`, 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(http.status, 200);
        assert.equal(parse(await http.json()).accounts.length, 1);
        manager.bridges.get(all.id).expiresAt = 0;
        assert.equal((await fetch(all.url, { headers: { Authorization: `Bearer ${all.token}` } })).status, 401);
        await Promise.all(clients.map(c => c.close()));
        await manager.revoke(b.id);
        assert(!manager.list().some(item => item.id === b.id));
        await assert.rejects(fetch(b.url));
        console.log('dns MCP tests passed');
    } finally { await Promise.allSettled(clients.map(c => c.close())); await manager.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
