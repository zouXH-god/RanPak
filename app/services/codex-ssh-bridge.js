const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpExpressApp } = require('@modelcontextprotocol/sdk/server/express.js');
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

class CodexSshBridgeManager {
    constructor(options = {}) {
        this.getRuntime = options.getRuntime;
        this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
        this.bridges = new Map();
        this.sweepTimer = setInterval(() => this.revokeDisconnected(), options.sweepIntervalMs || 5000);
        this.sweepTimer.unref?.();
    }

    connectionStatus(profileId) {
        try {
            this.getRuntime().getSession(String(profileId || ''));
            return { connected: true };
        } catch (error) {
            return { connected: false, error: error.message };
        }
    }

    async create(profileId) {
        const id = crypto.randomUUID();
        const token = crypto.randomBytes(32).toString('hex');
        const runtime = this.getRuntime();
        runtime.getSession(profileId);

        const mcp = new McpServer({ name: 'ran-pak-ssh', version: '1.0.0' });
        const guarded = (handler) => async (args) => {
            try {
                runtime.getSession(profileId);
                return await handler(args || {});
            } catch (error) {
                return errorResult(error);
            }
        };

        mcp.registerTool('ssh_connection_status', {
            description: '检查绑定到本次 Codex 会话的 ran-pak SSH 连接是否仍然有效。',
            annotations: { readOnlyHint: true },
        }, guarded(async () => textResult({ connected: true })));
        mcp.registerTool('ssh_exec', {
            description: '通过 ran-pak 当前已认证的 SSH 会话执行远程 shell 命令。无需也不得询问服务器连接凭据。',
            inputSchema: {
                command: z.string().min(1).describe('要在远程服务器执行的 shell 命令'),
                timeoutSeconds: z.number().int().min(1).max(300).optional().describe('超时时间，默认 60 秒，最大 300 秒'),
            },
        }, guarded(async ({ command, timeoutSeconds }) => {
            const timeoutMs = Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(1000, Number(timeoutSeconds || 60) * 1000));
            return textResult(await execWithLimits(runtime, profileId, command, timeoutMs));
        }));
        mcp.registerTool('ssh_read_file', {
            description: '通过当前 SSH 会话读取远程 UTF-8 文本文件，最大 2MB。',
            inputSchema: { path: z.string().min(1).describe('远程文件绝对路径或相对路径') },
            annotations: { readOnlyHint: true },
        }, guarded(async ({ path }) => textResult(await runtime.readRemoteFile({ profileId, remotePath: path }))));
        mcp.registerTool('ssh_write_file', {
            description: '通过当前 SSH 会话以 UTF-8 覆盖写入远程文本文件。',
            inputSchema: {
                path: z.string().min(1).describe('远程文件绝对路径或相对路径'),
                content: z.string().describe('完整 UTF-8 文件内容'),
            },
        }, guarded(async ({ path, content }) => textResult(await runtime.writeRemoteFile({ profileId, remotePath: path, content }))));
        mcp.registerTool('ssh_list_directory', {
            description: '通过当前 SSH 会话列出远程目录。',
            inputSchema: { path: z.string().optional().describe('远程目录，默认当前目录') },
            annotations: { readOnlyHint: true },
        }, guarded(async ({ path }) => textResult(await runtime.listDir({ profileId, remotePath: path || '.' }))));

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
        await mcp.connect(transport);
        const app = createMcpExpressApp({ host: HOST });
        const authorize = (req, res, next) => {
            if (req.headers.authorization !== `Bearer ${token}`) return res.status(401).json({ error: 'Unauthorized' });
            next();
        };
        app.all('/mcp', authorize, async (req, res) => {
            try {
                await transport.handleRequest(req, res, req.body);
            } catch (error) {
                console.error('[codex-ssh-bridge] MCP request failed:', error);
                if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' });
            }
        });
        app.delete('/revoke', authorize, (req, res) => {
            res.status(204).end();
            setImmediate(() => this.revoke(id));
        });

        const httpServer = await new Promise((resolve, reject) => {
            const server = app.listen(0, HOST, () => resolve(server));
            server.once('error', reject);
        });
        const address = httpServer.address();
        const bridge = {
            id,
            profileId,
            token,
            url: `http://${HOST}:${address.port}/mcp`,
            revokeUrl: `http://${HOST}:${address.port}/revoke`,
            mcp,
            transport,
            httpServer,
            expiresAt: Date.now() + this.ttlMs,
            timer: null,
        };
        bridge.timer = setTimeout(() => this.revoke(id), this.ttlMs);
        bridge.timer.unref?.();
        this.bridges.set(id, bridge);
        return { id, token, url: bridge.url, revokeUrl: bridge.revokeUrl, expiresAt: bridge.expiresAt };
    }

    async revoke(id) {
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
            .filter((bridge) => !this.connectionStatus(bridge.profileId).connected)
            .map((bridge) => bridge.id);
        await Promise.allSettled(disconnected.map((id) => this.revoke(id)));
    }

    async revokeProfile(profileId) {
        const ids = Array.from(this.bridges.values())
            .filter((bridge) => bridge.profileId === profileId)
            .map((bridge) => bridge.id);
        await Promise.allSettled(ids.map((id) => this.revoke(id)));
    }

    async dispose() {
        clearInterval(this.sweepTimer);
        await Promise.allSettled(Array.from(this.bridges.keys()).map((id) => this.revoke(id)));
    }
}

module.exports = {
    CodexSshBridgeManager,
    execWithLimits,
    MAX_EXEC_OUTPUT_BYTES,
};
