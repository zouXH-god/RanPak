const crypto = require('crypto');
const { PersistentMcpServices, isExpired, expiry, armExpiry } = require('./mcp-persistence');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpExpressApp } = require('./mcp-http');
const { z } = require('zod');

const requestSchema = z.object({ scope: z.enum(['domain', 'account', 'all']), account: z.string().optional(), domain: z.string().optional(), domainId: z.string().optional(), expiresAt: z.number().int().nullable().optional() }).strict();
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

class DnsMcpManager extends PersistentMcpServices {
    constructor(options = {}) {
        super('dns', options);
        this.dns = options.dns || require('./dns');
        this.ttlMs = options.ttlMs || 12 * 60 * 60 * 1000;
        this.bridges = new Map();
    }
    list() {
        return [...[...this.bridges.values()].filter(b => !isExpired(b.expiresAt)).map(b => ({ id: b.id, scope: b.scope, accounts: b.accounts, domain: b.domain, expiresAt: b.expiresAt, status: 'running' })), ...this.failedEntries()];
    }
    info(id) {
        const b = this.bridges.get(id);
        if (!b || isExpired(b.expiresAt)) throw new Error('MCP 授权已失效');
        return { ...this.list().find(item => item.id === id), url: b.url, token: b.token,
            config: { mcpServers: { [`ran-pak-dns-${b.id.slice(0, 8)}`]: { url: b.url, headers: { Authorization: `Bearer ${b.token}` } } } } };
    }
    async restoreRecord(record) { return this.create({ scope: record.scope }, record); }
    async create(input, restored) {
        const args = requestSchema.parse(input);
        const current = this.dns.getDnsAccounts().map(a => ({ name: a.name, type: a.type }));
        const accounts = restored?.accounts || (args.scope === 'all' ? current : current.filter(a => a.name === args.account));
        if (!accounts.length) throw new Error('请选择有效的 DNS 账号');
        const b = { id: restored?.id || crypto.randomUUID(), token: restored?.token || crypto.randomBytes(32).toString('hex'), scope: args.scope, accounts, expiresAt: expiry(restored ? restored.expiresAt : args.expiresAt, this.ttlMs) };
        if (restored?.domain) b.domain = restored.domain;
        if (args.scope === 'domain' && !restored) {
            const domains = await this.dns.providerByName(accounts[0].name).listDomains();
            b.domain = domains.find(d => d.domain === args.domain && (!args.domainId || String(d.domainId) === args.domainId));
            if (!b.domain) throw new Error('域名不属于选定账号');
        }
        const valid = () => { if (!this.bridges.has(b.id) || isExpired(b.expiresAt)) throw new Error('MCP 授权已失效'); };
        const allowed = () => this.dns.getDnsAccounts().filter(a => b.accounts.some(saved => saved.name === a.name && saved.type === a.type)).map(a => ({ name: a.name, type: a.type }));
        const provider = name => {
            valid();
            const account = name || (b.accounts.length === 1 ? b.accounts[0].name : '');
            if (!allowed().some(a => a.name === account)) throw new Error('账号不在授权范围内或已被删除');
            return this.dns.providerByName(account);
        };
        const target = async args => {
            const p = provider(args.account);
            const domains = await p.listDomains();
            const d = domains.find(d => d.domain === (args.domain || b.domain?.domain) && (!args.domainId || String(d.domainId) === args.domainId));
            if (!d || (b.domain && (d.domain !== b.domain.domain || String(d.domainId) !== String(b.domain.domainId)))) throw new Error('域名不在授权范围内');
            valid();
            return { p, d };
        };
        // Some providers mutate by globally scoped record ID. Check ownership first.
        const ownedRecord = async (p, d, id) => {
            for (let page = 1; page <= 10000; page++) {
                const result = await p.listRecords(d, { page, limit: 100 });
                valid();
                const records = result.domain_records || [];
                const record = records.find(r => String(r.record_id) === id);
                if (record) return record;
                if (!records.length || page * (result.page_size || 100) >= result.total_count) break;
            }
            throw new Error('记录不属于授权域名或已被删除');
        };
        const tools = new Map();
        const makeServer = () => {
            const mcp = new McpServer({ name: 'ran-pak-dns', version: '1.0.0' });
            const register = (name, description, schema, handler, readOnly = false) => {
                const run = async args => { try { valid(); return text(await handler(args)); } catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; } };
                tools.set(name, { schema: z.object(schema).strict(), run });
                mcp.registerTool(name, { description, inputSchema: schema, annotations: { readOnlyHint: readOnly } }, run);
            };
            const domain = { account: z.string().optional(), domain: z.string().optional(), domainId: z.string().optional() };
            const record = { ...domain, rr: z.string().min(1), record_type: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV']), value: z.string().min(1), line: z.string().optional() };
            register('dns_scope', '查看本服务授权范围与当前可用账号，不包含账号密钥。', {}, async () => ({ scope: b.scope, accounts: allowed(), domain: b.domain, expiresAt: b.expiresAt }), true);
            register('dns_list_domains', '列出授权账号中的域名；单域名服务只返回被授权域名。多账号时必须传 account。', { account: z.string().optional() }, async args => {
                const domains = await provider(args.account).listDomains();
                return b.domain ? domains.filter(d => d.domain === b.domain.domain && String(d.domainId) === String(b.domain.domainId)) : domains;
            }, true);
            register('dns_list_records', '分页查询授权域名的解析记录。', { ...domain, page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional(), key: z.string().optional(), record_type: z.string().optional() }, async args => {
                const { p, d } = await target(args); return p.listRecords(d, { ...args, page: args.page || 1, limit: args.limit || 20 });
            }, true);
            register('dns_add_record', '新增 DNS 解析记录；服务商支持情况与应用一致。', record, async args => {
                const { p, d } = await target(args); return p.addRecord({ ...args, domain: d });
            });
            for (const [name, method, schema] of [
                ['dns_update_record', 'updateRecord', { ...record, record_id: z.string().min(1) }],
                ['dns_delete_record', 'deleteRecord', { ...domain, record_id: z.string().min(1) }],
                ['dns_set_record_status', 'setRecordStatus', { ...domain, record_id: z.string().min(1), status: z.enum(['ENABLE', 'DISABLE']) }],
            ]) register(name, '修改、删除或启停指定解析记录，先检查记录属于授权域名。', schema, async args => {
                const { p, d } = await target(args);
                const existing = await ownedRecord(p, d, args.record_id);
                return p[method]({ ...existing, ...args, domain: d }, args.status);
            });
            return mcp;
        };
        const app = createMcpExpressApp({ host: '127.0.0.1' });
        const auth = (req, res, next) => {
            const actual = Buffer.from(String(req.headers.authorization || '')), expected = Buffer.from(`Bearer ${b.token}`);
            if (!this.bridges.has(b.id) || isExpired(b.expiresAt) || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return res.status(401).json({ error: 'Unauthorized' });
            next();
        };
        makeServer(); // Populate HTTP tool registry before the first MCP request.
        app.all('/mcp', auth, async (req, res) => {
            const server = makeServer();
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            res.on('close', () => server.close().catch(() => {}));
            try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
            catch { if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' }); }
        });
        app.post('/tools/:name', auth, async (req, res) => {
            const tool = tools.get(req.params.name);
            if (!tool) return res.status(404).json({ error: 'Unknown tool' });
            try { res.json(await tool.run(await tool.schema.parseAsync(req.body || {}))); }
            catch (e) { res.status(400).json({ error: e.message }); }
        });
        b.server = await new Promise((resolve, reject) => { const server = app.listen(restored?.port || 0, '127.0.0.1', () => resolve(server)); server.once('error', reject); });
        b.url = `http://127.0.0.1:${b.server.address().port}/mcp`;
        this.bridges.set(b.id, b);
        try { this.save({ id: b.id, token: b.token, port: b.server.address().port, scope: b.scope, accounts: b.accounts, domain: b.domain, expiresAt: b.expiresAt }); }
        catch (e) { this.bridges.delete(b.id); await new Promise(resolve => b.server.close(resolve)); throw e; }
        armExpiry(b, () => this.revoke(b.id));
        return this.info(b.id);
    }
    async revoke(id, options = {}) {
        if (!options.keepSaved) this.forget(id);
        const b = this.bridges.get(id); if (!b) return true;
        this.bridges.delete(id); clearTimeout(b.timer);
        await new Promise(resolve => b.server.close(resolve)); return true;
    }
    async dispose() { await Promise.all([...this.bridges.keys()].map(id => this.revoke(id, { keepSaved: true }))); }
}
module.exports = { DnsMcpManager };
