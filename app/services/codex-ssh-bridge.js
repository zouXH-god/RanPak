const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { PersistentMcpServices, isExpired, expiry, armExpiry } = require('./mcp-persistence');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpExpressApp } = require('./mcp-http');
const { z } = require('zod');

const HOST = '127.0.0.1';
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const MAX_EXEC_TIMEOUT_MS = 5 * 60 * 1000;

function textResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function errorResult(error) {
    return {
        isError: true,
        content: [{ type: 'text', text: error?.message || String(error || 'SSH 操作失败') }],
    };
}

function appendLimited(state, chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''));
    const remaining = MAX_EXEC_OUTPUT_BYTES - state.bytes;
    if (remaining > 0) state.parts.push(buffer.subarray(0, remaining));
    state.bytes += buffer.length;
    if (state.bytes > MAX_EXEC_OUTPUT_BYTES) state.truncated = true;
}

function execWithLimits(runtime, profileId, command, timeoutMs) {
    const session = runtime.getSession(profileId);
    return new Promise((resolve, reject) => {
        session.client.exec(command, (error, stream) => {
            if (error) return reject(error);
            const stdout = { parts: [], bytes: 0, truncated: false };
            const stderr = { parts: [], bytes: 0, truncated: false };
            let settled = false;
            const finish = (callback) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                callback();
            };
            const timer = setTimeout(() => {
                finish(() => {
                    try { stream.close(); } catch {}
                    reject(new Error(`远程命令执行超时（${Math.round(timeoutMs / 1000)} 秒）`));
                });
            }, timeoutMs);
            stream.on('data', (data) => appendLimited(stdout, data));
            stream.stderr.on('data', (data) => appendLimited(stderr, data));
            stream.on('error', (streamError) => finish(() => reject(streamError)));
            stream.on('close', (code, signal) => finish(() => resolve({
                code: Number.isInteger(code) ? code : null,
                signal: signal || null,
                stdout: Buffer.concat(stdout.parts).toString('utf8'),
                stderr: Buffer.concat(stderr.parts).toString('utf8'),
                stdoutTruncated: stdout.truncated,
                stderrTruncated: stderr.truncated,
                outputLimitBytes: MAX_EXEC_OUTPUT_BYTES,
            })));
        });
    });
}

class CodexSshBridgeManager extends PersistentMcpServices {
    constructor(options = {}) {
        super('ssh', options);
        this.getRuntime = options.getRuntime;
        this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
        this.bridges = new Map();
        this.sweepTimer = setInterval(() => this.revokeDisconnected(), options.sweepIntervalMs || 5000);
        this.sweepTimer.unref?.();
    }

    folderProfiles(folderId) {
        const runtime = this.getRuntime();
        const folders = runtime.listFolders();
        if (!folders.some(f => f.id === folderId)) throw new Error('SSH 文件夹不存在');
        const ids = new Set([folderId]);
        let size;
        do { size = ids.size; for (const f of folders) if (ids.has(f.parentId)) ids.add(f.id); } while (ids.size !== size);
        return runtime.listProfiles().filter(p => ids.has(p.folderId));
    }
    list() {
        return [...[...this.bridges.values()].filter(b => b.shared && !isExpired(b.expiresAt)).map(b => ({
            id: b.id, profileId: b.profileId, folderId: b.folderId, expiresAt: b.expiresAt, status: 'running',
        })), ...this.failedEntries()];
    }
    info(id) {
        const b = this.bridges.get(id);
        if (!b?.shared || isExpired(b.expiresAt)) throw new Error('MCP 服务未运行');
        return { ...this.list().find(b => b.id === id), url: b.url, token: b.token,
            config: { mcpServers: { [`ran-pak-ssh-${id.slice(0, 8)}`]: { url: b.url, headers: { Authorization: `Bearer ${b.token}` } } } } };
    }
    async restoreRecord(record) {
        return this.create(record.profileId, { shared: true, folderId: record.folderId, restored: record });
    }

    connectionStatus(profileId) {
        try {
            this.getRuntime().getSession(String(profileId || ''));
            return { connected: true };
        } catch (error) {
            return { connected: false, error: error.message };
        }
    }

    async create(profileId, options = {}) {
        const id = options.restored?.id || crypto.randomUUID();
        const token = options.restored?.token || crypto.randomBytes(32).toString('hex');
        const runtime = this.getRuntime();
        const folderId = options.shared ? options.folderId : undefined;
        if (folderId) this.folderProfiles(folderId);
        const session = options.shared ? (folderId ? null : (runtime.getStoredProfile(profileId), null)) : runtime.getSession(profileId);
        const expiresAt = expiry(options.restored ? options.restored.expiresAt : options.expiresAt, this.ttlMs);
        const context = new AsyncLocalStorage();
        const selectedProfile = () => context.getStore() || profileId;

        const tools = new Map();
        const createMcp = () => {
            const mcp = new McpServer({ name: 'ran-pak-ssh', version: '1.0.0' });
            const register = (name, config, handler) => {
                if (folderId && name !== 'ssh_list_connections') config = { ...config, inputSchema: { ...config.inputSchema, profileId: z.string().min(1).describe('先调用 ssh_list_connections 获取文件夹内的连接 ID') } };
                tools.set(name, { schema: config.inputSchema ? z.object(config.inputSchema) : null, handler });
                mcp.registerTool(name, config, handler);
            };
            const guarded = (handler) => async (args = {}) => {
                try {
                    const bridge = this.bridges.get(id);
                    if (!bridge || isExpired(bridge.expiresAt)) throw new Error('连接共享已失效');
                    let target = profileId;
                    if (folderId) {
                        target = args.profileId;
                        if (!this.folderProfiles(folderId).some(p => p.id === target)) throw new Error('连接不在授权文件夹内');
                    }
                    if (options.shared) runtime.getStoredProfile(target);
                    else if (runtime.getSession(target) !== session) throw new Error('连接共享已失效');
                    const { profileId: ignored, ...payload } = args;
                    return await context.run(target, () => handler(payload));
                } catch (error) { return errorResult(error); }
            };
            if (options.shared) register('ssh_list_connections', {
                description: '列出当前授权的 SSH 连接及脱敏配置。文件夹授权包括子文件夹，按当前成员动态判断。', annotations: { readOnlyHint: true },
            }, async () => {
                try {
                    const bridge = this.bridges.get(id);
                    if (!bridge || isExpired(bridge.expiresAt)) throw new Error('连接共享已失效');
                    return textResult(folderId ? this.folderProfiles(folderId) : [runtime.publicProfile(runtime.getStoredProfile(profileId))]);
                } catch (e) { return errorResult(e); }
            });

            register('ssh_connection_status', {
                description: '检查共享的 ran-pak SSH 连接是否仍然有效。',
                annotations: { readOnlyHint: true },
            }, guarded(async () => textResult(options.shared ? this.connectionStatus(selectedProfile()) : { connected: true })));
            register('ssh_exec', {
                description: '通过 ran-pak 当前已认证的 SSH 会话执行远程 shell 命令。无需也不得询问服务器连接凭据。',
                inputSchema: {
                    command: z.string().min(1).describe('要在远程服务器执行的 shell 命令'),
                    timeoutSeconds: z.number().int().min(1).max(300).optional().describe('超时时间，默认 60 秒，最大 300 秒'),
                },
            }, guarded(async ({ command, timeoutSeconds }) => {
                const timeoutMs = Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(1000, Number(timeoutSeconds || 60) * 1000));
                return textResult(await execWithLimits(runtime, selectedProfile(), command, timeoutMs));
            }));
            register('ssh_read_file', {
                description: '通过当前 SSH 会话读取远程 UTF-8 文本文件，最大 2MB。',
                inputSchema: { path: z.string().min(1).describe('远程文件绝对路径或相对路径') },
                annotations: { readOnlyHint: true },
            }, guarded(async ({ path }) => textResult(await runtime.readRemoteFile({ profileId: selectedProfile(), remotePath: path }))));
            register('ssh_write_file', {
                description: '通过当前 SSH 会话以 UTF-8 覆盖写入远程文本文件。',
                inputSchema: {
                    path: z.string().min(1).describe('远程文件绝对路径或相对路径'),
                    content: z.string().describe('完整 UTF-8 文件内容'),
                },
            }, guarded(async ({ path, content }) => textResult(await runtime.writeRemoteFile({ profileId: selectedProfile(), remotePath: path, content }))));
            register('ssh_list_directory', {
                description: '通过当前 SSH 会话列出远程目录。',
                inputSchema: { path: z.string().optional().describe('远程目录，默认当前目录') },
                annotations: { readOnlyHint: true },
            }, guarded(async ({ path }) => textResult(await runtime.listDir({ profileId: selectedProfile(), remotePath: path || '.' }))));

            if (options.shared) {
                const path = z.string().min(1);
                register('ssh_get_connection', {
                    description: '查看授权连接的配置和在线状态，认证秘密保持脱敏。', annotations: { readOnlyHint: true },
                }, guarded(async () => textResult(runtime.publicProfile(runtime.getStoredProfile(selectedProfile())))));
                const jumpHost = z.object({
                    host: path, port: z.number().int().min(1).max(65535).optional(), username: path,
                    password: z.string().optional(), passphrase: z.string().optional(),
                    privateKeyName: z.string().optional(), privateKeyPath: z.string().optional(),
                });
                register('ssh_update_connection', {
                    description: '局部更新此授权连接的配置或认证信息并保存。省略字段保持原值；更新后需断开再连接才对 SSH 生效。不能指定其他连接 ID。',
                    inputSchema: {
                        name: path.optional(), host: path.optional(), port: z.number().int().min(1).max(65535).optional(),
                        username: path.optional(), remark: z.string().optional(), folderId: z.string().optional(),
                        password: z.string().optional(), passphrase: z.string().optional(),
                        privateKeyName: z.string().optional(), privateKeyPath: z.string().optional(),
                        keepaliveInterval: z.number().int().min(0).optional(), jumpHosts: z.array(jumpHost).optional(),
                    },
                }, guarded(async args => textResult(await runtime.saveProfile({ ...runtime.getStoredProfile(selectedProfile()), ...args, id: selectedProfile() }))));
                register('ssh_connect', {
                    description: '使用已保存的配置主动连接此授权服务器；已连接时复用连接。',
                }, guarded(async () => { await runtime.connect(selectedProfile()); return textResult(this.connectionStatus(selectedProfile())); }));
                register('ssh_disconnect', {
                    description: '断开此 SSH 连接。共享授权仍然有效，可随后调用 ssh_connect 重连。',
                }, guarded(async () => {
                    await runtime.disconnect(selectedProfile());
                    await this.revokeProfile(selectedProfile(), { preserveShared: true });
                    return textResult(this.connectionStatus(selectedProfile()));
                }));
                const operations = [
                    ['ssh_sftp_mkdir', '创建远程目录', 'mkdir', { remotePath: path }],
                    ['ssh_sftp_rename', '重命名或移动远程文件或目录', 'rename', { from: path, to: path }],
                    ['ssh_sftp_delete', '删除远程文件或目录；recursive=true 时递归删除目录', 'deletePath', { remotePath: path, recursive: z.boolean().optional() }],
                    ['ssh_sftp_upload', '上传本机文件或目录至远程路径', 'upload', { localPath: path, remotePath: path }],
                    ['ssh_sftp_download', '下载远程文件到本机目录，可指定保存文件名', 'download', { remotePath: path, localDir: path, localName: path.optional() }],
                    ['ssh_sftp_download_directory', '递归下载远程目录至本机目录', 'downloadDir', { remotePath: path, localDir: path }],
                ];
                for (const [name, description, method, inputSchema] of operations) {
                    register(name, { description, inputSchema }, guarded(async args => textResult(await runtime[method]({ ...args, profileId: selectedProfile() }))));
                }
            }

            return mcp;
        };
        const mcp = createMcp();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
        await mcp.connect(transport);
        const app = createMcpExpressApp({ host: HOST });
        const authorize = (req, res, next) => {
            if (!this.bridges.has(id) || isExpired(this.bridges.get(id).expiresAt)) return res.status(401).json({ error: '连接共享已失效' });
            if (req.headers.authorization !== `Bearer ${token}`) return res.status(401).json({ error: 'Unauthorized' });
            next();
        };
        app.all('/mcp', authorize, async (req, res) => {
            try {
                if (options.shared) {
                    const requestMcp = createMcp();
                    const requestTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
                    res.on('close', () => { requestMcp.close().catch(() => {}); });
                    await requestMcp.connect(requestTransport);
                    await requestTransport.handleRequest(req, res, req.body);
                } else await transport.handleRequest(req, res, req.body);
            } catch (error) {
                console.error('[codex-ssh-bridge] MCP request failed:', error);
                if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' });
            }
        });
        if (options.shared) app.post('/tools/:name', authorize, async (req, res) => {
            try {
                const tool = tools.get(req.params.name);
                if (!tool) return res.status(404).json({ error: '未知 SSH 工具' });
                const args = tool.schema ? await tool.schema.parseAsync(req.body || {}) : {};
                res.json(await tool.handler(args));
            } catch (error) { res.status(400).json({ error: error.message }); }
        });
        app.delete('/revoke', authorize, (req, res) => {
            res.status(204).end();
            setImmediate(() => this.revoke(id));
        });

        const httpServer = await new Promise((resolve, reject) => {
            const server = app.listen(options.restored?.port || 0, HOST, () => resolve(server));
            server.once('error', reject);
        });
        const address = httpServer.address();
        const bridge = {
            id,
            profileId,
            shared: !!options.shared,
            folderId,
            session,
            token,
            url: `http://${HOST}:${address.port}/mcp`,
            revokeUrl: `http://${HOST}:${address.port}/revoke`,
            mcp,
            transport,
            httpServer,
            expiresAt,
            timer: null,
        };
        this.bridges.set(id, bridge);
        if (options.shared) {
            try { this.save({ id, token, profileId, folderId, port: address.port, expiresAt }); }
            catch (e) { await this.revoke(id, { keepSaved: true }); throw e; }
        }
        armExpiry(bridge, () => this.revoke(id));
        return { id, token, url: bridge.url, revokeUrl: bridge.revokeUrl, expiresAt: bridge.expiresAt };
    }

    async revoke(id, options = {}) {
        if (!options.keepSaved) this.forget(id);
        const bridge = this.bridges.get(id);
        if (!bridge) return false;
        this.bridges.delete(id);
        clearTimeout(bridge.timer);
        await Promise.allSettled([
            bridge.mcp.close(),
            bridge.transport.close(),
            new Promise((resolve) => bridge.httpServer.close(resolve)),
        ]);
        return true;
    }

    async revokeDisconnected() {
        const disconnected = Array.from(this.bridges.values())
            .filter((bridge) => {
                if (bridge.shared) {
                    try { if (bridge.folderId) this.folderProfiles(bridge.folderId); else this.getRuntime().getStoredProfile(bridge.profileId); return false; } catch { return true; }
                }
                return !this.connectionStatus(bridge.profileId).connected || this.getRuntime().getSession(bridge.profileId) !== bridge.session;
            })
            .map((bridge) => bridge.id);
        await Promise.allSettled(disconnected.map((id) => this.revoke(id)));
    }

    async revokeProfile(profileId, options = {}) {
        const ids = Array.from(this.bridges.values())
            .filter((bridge) => bridge.profileId === profileId && (!options.preserveShared || !bridge.shared))
            .map((bridge) => bridge.id);
        await Promise.allSettled(ids.map((id) => this.revoke(id)));
    }

    async dispose() {
        clearInterval(this.sweepTimer);
        await Promise.allSettled(Array.from(this.bridges.keys()).map((id) => this.revoke(id, { keepSaved: true })));
    }
}

module.exports = {
    CodexSshBridgeManager,
    execWithLimits,
    MAX_EXEC_OUTPUT_BYTES,
};
