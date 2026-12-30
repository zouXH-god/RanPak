const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpExpressApp } = require('./mcp-http');
const { z } = require('zod');
const { isExpired, expiry, armExpiry } = require('./mcp-persistence');

const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
class ServerGroupMcpManager {
    constructor({ service, ttlMs = 12 * 60 * 60 * 1000 }) {
        this.service = service;
        this.ttlMs = ttlMs;
        this.bridges = new Map();
        this.onChange = ({ groupId }) => {
            for (const bridge of this.bridges.values()) {
                if (bridge.groupId !== groupId) continue;
                try {
                    const members = service.group(groupId).profileIds;
                    // Mutate in place so an in-flight inspection queue sees revocation too.
                    bridge.allowed.splice(0, bridge.allowed.length, ...bridge.allowed.filter(id => members.includes(id)));
                }
                catch { this.revoke(bridge.id).catch(() => {}); }
            }
        };
        service.on('changed', this.onChange);
    }
    list(groupId) {
        return [...this.bridges.values()].filter(b => (!groupId || b.groupId === groupId) && !isExpired(b.expiresAt)).map(b => ({ id: b.id, groupId: b.groupId, profileIds: b.allowed, expiresAt: b.expiresAt }));
    }
    async create(groupId, options = {}) {
        const selected = this.service.select(groupId);
        const allowed = options.profileIds ? selected.filter(id => options.profileIds.includes(id)) : selected;
        const id = options.id || crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
        if (this.bridges.has(id)) throw new Error('组授权已存在');
        const bridge = { id, token, groupId, allowed, expiresAt: expiry(options.expiresAt, this.ttlMs) };
        const makeServer = () => {
            const mcp = new McpServer({ name: 'ran-pak-server-group', version: '1.0.0' });
            const guard = fn => async (args = {}) => {
                try {
                    if (!this.bridges.has(id) || isExpired(bridge.expiresAt)) throw new Error('组授权已失效');
                    this.service.group(groupId);
                    return result(await fn(args));
                } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
            };
            const ownedTask = taskId => {
                const task = this.service.task(taskId);
                if (task.bridgeId !== id || task.groupId !== groupId) throw new Error('不能访问其他会话的任务');
                return task;
            };
            mcp.registerTool('server_group_info', { description: '查看当前已授权服务器组，不包含密码或私钥。', annotations: { readOnlyHint: true } }, guard(() => {
                const group = this.service.group(groupId);
                return { id: groupId, name: group.name, remark: group.remark, servers: this.service.profiles(groupId, bridge.allowed).map(p => ({ ...p, ...this.service.profileStatus(p.id) })) };
            }));
            mcp.registerTool('server_group_inspect', {
                description: '固定只读检查：发行版、架构、当前用户、磁盘、包管理器、指定软件已安装版本。不能传入 Shell 命令。',
                annotations: { readOnlyHint: true },
                inputSchema: { profileIds: z.array(z.string()).min(1).optional(), packages: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9+_.:-]{0,127}$/)).max(50).optional() },
            }, guard(args => this.service.inspect({ ...args, groupId }, bridge.allowed)));
            mcp.registerTool('server_group_submit_task', {
                description: '提交命令或脚本草案，返回待确认任务 ID。不会执行；必须由用户在 RanPak 应用预览确认。支持每台服务器覆盖正文。',
                inputSchema: {
                    name: z.string().min(1).max(200), profileIds: z.array(z.string()).min(1).optional(),
                    body: z.string().max(1024 * 1024).optional(), overrides: z.record(z.string(), z.string().min(1).max(1024 * 1024)).optional(),
                    shell: z.enum(['sh', 'bash']).optional(), concurrency: z.number().int().min(1).max(20).optional(),
                    timeoutSeconds: z.number().int().min(1).max(7200).optional(), stopOnFailure: z.boolean().optional(),
                },
            }, guard(args => {
                const task = this.service.submit({ ...args, groupId }, { allowed: bridge.allowed, bridgeId: id });
                return { taskId: task.id, version: task.version, status: task.status, message: '请用户在应用任务记录中预览并确认。确认后查询执行结果。' };
            }));
            mcp.registerTool('server_group_task_status', {
                description: '查询本次会话提交的任务状态和逐机结果。', annotations: { readOnlyHint: true },
                inputSchema: { taskId: z.string().min(1) },
            }, guard(({ taskId }) => {
                const task = ownedTask(taskId);
                return { id: task.id, name: task.name, status: task.status, version: task.version, runs: task.runs.filter(run => bridge.allowed.includes(run.profileId)).map(({ stdout, stderr, ...run }) => run) };
            }));
            mcp.registerTool('server_group_task_logs', {
                description: '分页读取本次会话任务的逐机 stdout 或 stderr，offset 为字符偏移。', annotations: { readOnlyHint: true },
                inputSchema: { taskId: z.string(), profileId: z.string(), stream: z.enum(['stdout', 'stderr']).optional(), offset: z.number().int().min(0).max(2 * 1024 * 1024).optional(), limit: z.number().int().min(1).max(65536).optional() },
            }, guard(args => {
                const task = ownedTask(args.taskId);
                if (!task.targets.some(t => t.id === args.profileId) || !bridge.allowed.includes(args.profileId)) throw new Error('服务器不在当前授权范围内');
                return this.service.logs(args);
            }));
            return mcp;
        };
        const mcp = makeServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
        await mcp.connect(transport);
        const app = createMcpExpressApp({ host: '127.0.0.1' });
        const authorize = (req, res, next) => {
            const supplied = Buffer.from(String(req.headers.authorization || ''));
            const expected = Buffer.from(`Bearer ${token}`);
            if (!this.bridges.has(id) || isExpired(bridge.expiresAt) || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return res.status(401).json({ error: 'Unauthorized' });
            next();
        };
        app.all('/mcp', authorize, async (req, res) => {
            const requestServer = makeServer();
            const requestTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            res.on('close', () => requestServer.close().catch(() => {}));
            try { await requestServer.connect(requestTransport); await requestTransport.handleRequest(req, res, req.body); }
            catch { if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' }); }
        });
        app.delete('/revoke', authorize, (_req, res) => { res.status(204).end(); setImmediate(() => this.revoke(id).catch(() => {})); });
        try {
            const httpServer = await new Promise((resolve, reject) => {
                const server = app.listen(0, '127.0.0.1', () => resolve(server));
                server.once('error', reject);
            });
            Object.assign(bridge, { mcp, transport, httpServer, url: `http://127.0.0.1:${httpServer.address().port}/mcp`, revokeUrl: `http://127.0.0.1:${httpServer.address().port}/revoke` });
            this.bridges.set(id, bridge);
            armExpiry(bridge, () => this.revoke(id));
            return { id, token, url: bridge.url, revokeUrl: bridge.revokeUrl, expiresAt: bridge.expiresAt };
        } catch (error) { await Promise.allSettled([mcp.close(), transport.close()]); throw error; }
    }
    async revoke(id) {
        const bridge = this.bridges.get(id);
        if (!bridge) return false;
        this.bridges.delete(id); clearTimeout(bridge.timer); bridge.allowed.length = 0;
        await Promise.allSettled([bridge.mcp.close(), bridge.transport.close(), new Promise(resolve => { bridge.httpServer.close(resolve); bridge.httpServer.closeAllConnections?.(); })]);
        return true;
    }
    async dispose() { this.service.off('changed', this.onChange); await Promise.allSettled([...this.bridges.keys()].map(id => this.revoke(id))); }
}
module.exports = { ServerGroupMcpManager };
