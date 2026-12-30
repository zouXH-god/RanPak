const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
function configuration(root = ROOT, env = process.env) {
    const ports = { cloud: Number(env.PORT || 8080), web: 5174, api: Number(env.RAN_PAK_API_PORT || 8000) };
    if (Object.values(ports).some(p => !Number.isInteger(p) || p < 1 || p > 65535) || new Set(Object.values(ports)).size !== 3) throw new Error('云端、Vite 和本地 API 必须使用不同且有效的端口');
    return { root, ports, webUrl: `http://127.0.0.1:${ports.web}/`, vite: path.join(root, 'web/node_modules/vite/bin/vite.js'), electron: path.join(root, 'app/node_modules/electron/dist/electron.exe') };
}
function checkDependencies(config) {
    for (const [file, message] of [[config.vite, '缺少前端依赖，请在 web 目录执行 npm install'], [config.electron, '缺少 Electron，请在 app 目录执行 npm install']]) if (!fs.existsSync(file)) throw new Error(message);
    const go = spawnSync('go', ['version'], { windowsHide: true, encoding: 'utf8' });
    if (go.error || go.status !== 0) throw new Error('未找到可用的 Go，请安装 Go 并加入 PATH');
}
function assertPortFree(port) {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', error => reject(new Error(`端口 ${port} 无法使用：${error.code === 'EADDRINUSE' ? '已被其他进程占用，请先关闭旧启动窗口或应用' : error.message}`)));
        server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(resolve));
    });
}
function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(new Error('启动已取消')); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
    });
}
function probe(port, url) {
    return new Promise(resolve => {
        let finished = false;
        const finish = ready => { if (finished) return; finished = true; resolve(ready); };
        if (url) {
            const request = http.get(url, response => { response.resume(); finish(response.statusCode === 200); });
            request.setTimeout(600, () => request.destroy());
            request.once('error', () => finish(false));
        } else {
            const socket = net.connect({ host: '127.0.0.1', port });
            socket.setTimeout(600);
            socket.once('connect', () => { socket.destroy(); finish(true); });
            socket.once('error', () => finish(false));
            socket.once('timeout', () => { socket.destroy(); finish(false); });
        }
    });
}
async function waitReady({ port, url, signal, timeoutMs, name }) {
    const deadline = Date.now() + timeoutMs;
    while (!signal.aborted && Date.now() < deadline) {
        if (await probe(port, url)) return;
        await delay(200, signal);
    }
    throw new Error(signal.aborted ? '启动已取消' : `${name} 在 ${timeoutMs / 1000} 秒内未就绪，请查看上方日志`);
}
function killTree(pid) {
    if (!pid) return Promise.resolve();
    return new Promise(resolve => {
        const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        const timer = setTimeout(() => { killer.kill(); resolve(); }, 5000);
        const done = () => { clearTimeout(timer); resolve(); };
        killer.once('error', done); killer.once('close', done);
    });
}
class DevSupervisor {
    constructor(config, options = {}) {
        this.config = config;
        this.spawn = options.spawn || spawn;
        this.killTree = options.killTree || killTree;
        this.waitReady = options.waitReady || waitReady;
        this.assertPortFree = options.assertPortFree || assertPortFree;
        this.onFailure = options.onFailure || (() => {});
        this.log = options.log || console.log;
        this.children = [];
        this.controller = new AbortController();
        this.stopping = false;
    }
    launch(name, executable, args, cwd, env = process.env) {
        if (this.controller.signal.aborted) throw new Error('启动已取消');
        const child = this.spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        this.children.push(child);
        for (const stream of [child.stdout, child.stderr].filter(Boolean)) {
            const lines = readline.createInterface({ input: stream });
            lines.on('line', line => this.log(`[${name}] ${line}`));
        }
        child.once('error', error => { if (!this.stopping) this.onFailure(new Error(`${name} 启动失败：${error.message}`)); });
        child.once('exit', (code, signal) => { if (!this.stopping) this.onFailure(new Error(`${name} 已退出（${signal || code}）`)); });
        return child;
    }
    async start() {
        const { root, ports, vite, electron, webUrl } = this.config;
        // Never kill or reuse an unrelated application's listener.
        await Promise.all(Object.values(ports).map(port => this.assertPortFree(port)));
        if (this.controller.signal.aborted) throw new Error('启动已取消');
        this.log('[启动器] 启动云端与 Vite，等待服务就绪…');
        this.launch('Cloud', 'go', ['run', '.'], path.join(root, 'cloud'));
        this.launch('Web', process.execPath, [vite, '--host', '127.0.0.1', '--port', String(ports.web), '--strictPort'], path.join(root, 'web'));
        const signal = this.controller.signal;
        await Promise.all([
            this.waitReady({ port: ports.cloud, signal, timeoutMs: 180000, name: '云端服务' }),
            this.waitReady({ port: ports.web, url: webUrl, signal, timeoutMs: 60000, name: 'Vite' }),
        ]);
        if (signal.aborted) throw new Error('启动已取消');
        const env = { ...process.env, RAN_PAK_DEV_URL: webUrl, RAN_PAK_LOAD_DIST: '0' };
        delete env.ELECTRON_RUN_AS_NODE;
        this.launch('App', electron, ['.'], path.join(root, 'app'), env);
        this.log(`[启动器] 已启动。Cloud :${ports.cloud} / Vite :${ports.web} / API :${ports.api}`);
        this.log('[启动器] R 重启全部服务；Q 或 Ctrl+C 停止退出。');
    }
    async stop() {
        this.stopping = true;
        this.controller.abort();
        const children = this.children.splice(0);
        await Promise.allSettled(children.map(child => this.killTree(child.pid)));
    }
}
async function main() {
    const config = configuration();
    checkDependencies(config);
    if (process.argv.includes('--check')) { console.log('Node、Go、Vite、Electron 路径检查通过；未启动服务。'); return; }
    let supervisor, closing = false, exitCode = 0;
    async function shutdown(code) {
        if (closing) { if (code === 0) exitCode = 0; return; }
        closing = true; exitCode = code;
        console.log(code === 75 ? '[启动器] 正在停止全部服务，随后重新启动…' : '[启动器] 正在停止本次启动的全部服务…');
        await supervisor?.stop();
        process.exit(exitCode);
    }
    supervisor = new DevSupervisor(config, { onFailure: error => { console.error(`[启动器] ${error.message}`); shutdown(1); } });
    const input = readline.createInterface({ input: process.stdin });
    let started = false;
    const start = () => {
        if (started || closing) return;
        started = true;
        supervisor.start().catch(error => { if (!closing) { console.error(`[启动器] ${error.message}`); shutdown(1); } });
    };
    input.on('line', command => {
        switch (command.trim().toLowerCase()) {
            case 'start': start(); break;
            case 'r': case 'restart': shutdown(75); break;
            case 'q': case 'stop': shutdown(0); break;
        }
    });
    input.once('close', () => shutdown(0));
    process.on('SIGINT', () => shutdown(0)); process.on('SIGTERM', () => shutdown(0));
    // The PowerShell owner assigns this process to a Windows Job before sending START.
    if (!process.argv.includes('--managed')) start();
}
if (require.main === module) main().catch(error => { console.error(`[启动器] ${error.message}`); process.exitCode = 1; });
module.exports = { DevSupervisor, configuration, assertPortFree, waitReady };
