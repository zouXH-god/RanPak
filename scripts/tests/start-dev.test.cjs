const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const http = require('node:http');
const { DevSupervisor, configuration, assertPortFree, waitReady } = require('../start-dev.cjs');

function fixture(overrides = {}) {
    const calls = [], killed = [], errors = [], logs = [];
    const options = {
        spawn(executable, args, options) { const child = new EventEmitter(); child.pid = 100 + calls.length; child.stdout = new PassThrough(); child.stderr = new PassThrough(); calls.push({ executable, args, options, child }); return child; },
        killTree: async pid => { killed.push(pid); }, assertPortFree: async () => {}, waitReady: async () => {},
        onFailure: error => errors.push(error.message), log: line => logs.push(line), ...overrides,
    };
    return { supervisor: new DevSupervisor(configuration('E:/test folder/测试', {}), options), calls, killed, errors, logs };
}
(async () => {
    {
        const gates = [];
        const f = fixture({ waitReady: () => new Promise(resolve => gates.push(resolve)) });
        const starting = f.supervisor.start(); await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.calls.length, 2, 'Electron must wait until both services are ready');
        gates[0](); await new Promise(resolve => setImmediate(resolve)); assert.equal(f.calls.length, 2);
        gates[1](); await starting; assert.equal(f.calls.length, 3);
        assert.equal(f.calls[0].executable, 'go'); assert(f.calls[1].args.includes('--strictPort'));
        assert.equal(f.calls[2].options.env.RAN_PAK_DEV_URL, 'http://127.0.0.1:5174/');
        assert.equal(f.calls[2].options.env.ELECTRON_RUN_AS_NODE, undefined);
        f.calls[0].child.stdout.write('cloud log\n'); assert(f.logs.includes('[Cloud] cloud log'));
        f.calls[1].child.emit('exit', 7); assert(f.errors[0].includes('Web'));
        await f.supervisor.stop(); assert.deepEqual(f.killed.sort(), [100, 101, 102]);
        f.calls[2].child.emit('exit', 0); assert.equal(f.errors.length, 1, 'cleanup should not report intentional exits');
    }
    {
        const f = fixture({ assertPortFree: async () => { throw new Error('port in use'); } });
        await assert.rejects(() => f.supervisor.start(), /port in use/); assert.equal(f.calls.length, 0); await f.supervisor.stop(); assert.deepEqual(f.killed, []);
    }
    {
        const f = fixture({ waitReady: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })) });
        const starting = f.supervisor.start(); const rejected = assert.rejects(starting, /cancelled/);
        await new Promise(resolve => setImmediate(resolve)); await f.supervisor.stop(); await rejected;
        assert.equal(f.calls.length, 2, 'restart during startup must not launch Electron'); assert.deepEqual(f.killed.sort(), [100, 101]);
    }
    {
        const server = http.createServer((_req, response) => response.end('ready'));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const port = server.address().port, signal = new AbortController().signal;
            await assert.rejects(() => assertPortFree(port), /已被其他进程占用/);
            await waitReady({ port, url: `http://127.0.0.1:${port}/`, signal, timeoutMs: 1000, name: 'test' });
            await waitReady({ port, signal, timeoutMs: 1000, name: 'test' });
        } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    }
    assert.throws(() => configuration('test', { PORT: '5174' }), /不同/);
    assert.throws(() => configuration('test', { RAN_PAK_API_PORT: 'invalid' }), /有效/);
    console.log('dev launcher lifecycle and readiness tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
