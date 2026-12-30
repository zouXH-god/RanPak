const assert = require('assert/strict');
const { EventEmitter } = require('events');
const { ServerGroupService, TYPES, OUTPUT_LIMIT, inspectionScript, runRemote } = require('../services/server-groups');
const { createPrompt } = require('../services/local-codex');

const copy = value => JSON.parse(JSON.stringify(value));
function fixture(count = 8, handler) {
    const rows = new Map(), profiles = new Map();
    for (let i = 1; i <= count; i++) profiles.set(`p${i}`, { id: `p${i}`, name: `Server ${i}`, host: `10.0.0.${i}`, username: 'root', secrets: { password: 'never-return-this' }, jumpHosts: [{ host: 'jump', username: 'jump-user', password: 'never-return-hop' }] });
    const store = { put(type, id, value) { rows.set(`${type}:${id}`, { type, id, value: copy(value) }); }, get(type, id) { return copy(rows.get(`${type}:${id}`)?.value || null); }, list(type) { return [...rows.values()].filter(r => r.type === type).map(r => ({ value: copy(r.value) })); }, remove(type, id) { rows.delete(`${type}:${id}`); } };
    const stats = { active: 0, max: 0, calls: [], runtimes: [], bodies: [] };
    const createRuntime = () => {
        let stream, timer, active = false;
        const runtime = {
            async connect(id) { if (!profiles.has(id)) throw new Error('missing profile'); runtime.id = id; if (handler?.connect) await handler.connect(id); },
            getSession() { return { client: { exec(command, callback) {
                stats.calls.push({ id: runtime.id, command }); stats.active++; stats.max = Math.max(stats.max, stats.active); active = true;
                stream = new EventEmitter(); stream.stderr = new EventEmitter();
                stream.close = () => { clearTimeout(timer); stream.emit('close', null); };
                stream.end = body => {
                    stats.bodies.push(body);
                    if (handler?.body) handler.body(body);
                    const scenario = handler?.scenario?.(runtime.id, body) || {};
                    if (scenario.hang) return;
                    timer = setTimeout(() => {
                        stream.emit('data', Buffer.from(scenario.stdout || `output:${runtime.id}`));
                        if (scenario.stderr) stream.stderr.emit('data', Buffer.from(scenario.stderr));
                        stream.emit('close', scenario.code || 0);
                    }, scenario.delay || 15);
                };
                callback(null, stream);
            } } }; },
            async disconnect() { clearTimeout(timer); if (active) { active = false; stats.active--; } },
        };
        stats.runtimes.push(runtime); return runtime;
    };
    const options = { store, getProfile: id => { if (!profiles.has(id)) throw new Error('SSH missing'); return profiles.get(id); }, createRuntime };
    const service = new ServerGroupService(options);
    const group = service.saveGroup({ name: 'Production', profileIds: [...profiles.keys()] });
    return { service, store, profiles, stats, group, options };
}
async function complete(service, id) {
    const running = service.running.get(id);
    if (running) await running.promise;
    return service.task(id);
}
async function test() {
    {
        const f = fixture();
        const second = f.service.saveGroup({ name: 'Second', profileIds: ['p1', 'p1'] });
        assert.deepEqual(second.profileIds, ['p1']);
        const task = f.service.submit({ groupId: f.group.id, body: 'echo hello' });
        assert.equal(f.stats.calls.length, 0, 'submission must never execute');
        assert(!JSON.stringify(task).includes('never-return'));
        assert(!JSON.stringify(f.service.profiles(f.group.id)).includes('never-return'));
        f.service.confirm({ id: task.id, version: 1 });
        f.service.confirm({ id: task.id, version: 1 });
        assert.throws(() => f.service.edit({ id: task.id, version: 1 }), /任务已变化/);
        const done = await complete(f.service, task.id);
        assert.equal(done.status, 'succeeded'); assert.equal(done.runs.length, 8);
        assert.equal(f.stats.max, 5); assert.equal(f.stats.calls.length, 8);
        assert(f.stats.calls.every(c => c.command === 'sh -s'));
        assert(f.stats.bodies.every(b => b === 'echo hello\n'));
        assert.equal(new Set(f.stats.runtimes).size, 8);
        f.service.deleteGroup(second.id); assert(f.profiles.has('p1'));
        const script = f.service.saveScript({ name: 'script', shell: 'bash', body: 'echo ok' });
        assert.equal(f.service.scripts()[0].body, 'echo ok'); f.service.deleteScript(script.id); assert.equal(f.service.scripts().length, 0);
        await f.service.dispose();
    }
    {
        const f = fixture(3, { scenario: id => id === 'p1' ? { code: 7, stderr: 'failed' } : {} });
        const task = f.service.submit({ groupId: f.group.id, body: 'false', concurrency: 1, stopOnFailure: true });
        f.service.confirm({ id: task.id, version: 1 });
        const done = await complete(f.service, task.id);
        assert.equal(f.stats.calls.length, 1); assert.equal(done.runs[0].code, 7);
        assert.equal(done.runs.filter(r => r.status === 'skipped').length, 2); assert.equal(done.status, 'failed');
        await f.service.dispose();
    }
    {
        const f = fixture(3, { scenario: id => ({ code: id === 'p1' ? 3 : 0 }) });
        const task = f.service.submit({ groupId: f.group.id, body: 'true', concurrency: 1 });
        f.service.confirm({ id: task.id, version: 1 }); const done = await complete(f.service, task.id);
        assert.equal(f.stats.max, 1); assert.equal(done.runs.filter(r => r.status === 'succeeded').length, 2);
        await f.service.dispose();
    }
    {
        const f = fixture(1, { scenario: () => ({ hang: true }) });
        const task = f.service.submit({ groupId: f.group.id, body: 'sleep 100', timeoutSeconds: 1 });
        f.service.confirm({ id: task.id, version: 1 }); const done = await complete(f.service, task.id);
        assert.equal(done.runs[0].status, 'timeout'); assert.equal(done.status, 'failed');
        await f.service.dispose();
    }
    {
        const f = fixture(3, { scenario: () => ({ hang: true }) });
        const task = f.service.submit({ groupId: f.group.id, body: 'sleep 100', concurrency: 1 });
        f.service.confirm({ id: task.id, version: 1 }); await new Promise(resolve => setImmediate(resolve));
        f.service.cancel(task.id); const done = await complete(f.service, task.id);
        assert.equal(done.status, 'unknown'); assert.equal(done.runs[0].status, 'unknown');
        assert.equal(done.runs.filter(r => r.status === 'skipped').length, 2);
        assert.equal(f.stats.active, 0); await f.service.dispose();
    }
    {
        const f = fixture(1, { scenario: () => ({ stdout: 'x'.repeat(OUTPUT_LIMIT + 200), stderr: 'y'.repeat(OUTPUT_LIMIT + 3) }) });
        const task = f.service.submit({ groupId: f.group.id, body: 'output' });
        f.service.confirm({ id: task.id, version: 1 }); const done = await complete(f.service, task.id);
        assert.equal(done.runs[0].stdout.length, OUTPUT_LIMIT); assert(done.runs[0].stdoutTruncated); assert(done.runs[0].stderrTruncated);
        const logs = f.service.logs({ taskId: task.id, profileId: 'p1', offset: 5, limit: 23 }); assert.equal(logs.text.length, 23); assert.equal(logs.nextOffset, 28);
        await f.service.dispose();
    }
    {
        const f = fixture(2);
        let task = f.service.submit({ groupId: f.group.id, body: 'echo base', overrides: { p2: 'echo special' } });
        assert.equal(task.targets[1].body, 'echo special');
        f.profiles.get('p1').host = 'changed-host';
        assert.throws(() => f.service.confirm({ id: task.id, version: 1 }), /连接目标已改变/);
        task = f.service.edit({ id: task.id, version: 1 });
        assert.equal(task.version, 2); assert.equal(task.targets[0].host, 'changed-host'); assert.equal(task.targets[1].body, 'echo special');
        assert.throws(() => f.service.confirm({ id: task.id, version: 1 }), /任务已变化/);
        f.service.confirm({ id: task.id, version: 2 }); await complete(f.service, task.id);
        const pending = f.service.submit({ groupId: f.group.id, body: 'true' }); f.service.reject({ id: pending.id, version: 1 });
        f.service.confirm({ id: pending.id, version: 1 }); assert.equal(f.stats.calls.length, 2);
        await f.service.dispose();
    }
    {
        const f = fixture(3, { scenario: () => ({ delay: 30 }) });
        const task = f.service.submit({ groupId: f.group.id, body: 'true', concurrency: 1 });
        f.service.confirm({ id: task.id, version: 1 });
        f.service.saveGroup({ ...f.group, profileIds: ['p1'] });
        const done = await complete(f.service, task.id); assert.equal(f.stats.calls.length, 1); assert.equal(done.status, 'failed');
        assert.throws(() => f.service.submit({ groupId: f.group.id, body: 'true', profileIds: ['p2'] }), /授权服务器组/);
        f.profiles.delete('p1'); assert(f.service.profiles(f.group.id)[0].missing);
        await f.service.dispose();
    }
    {
        const f = fixture(1);
        const task = f.service.submit({ groupId: f.group.id, body: 'true' });
        f.store.put(TYPES.task, task.id, { ...task, status: 'running' });
        f.store.put(TYPES.run, `${task.id}:p1`, { id: `${task.id}:p1`, taskId: task.id, profileId: 'p1', status: 'running', updatedAt: new Date().toISOString() });
        const restarted = new ServerGroupService(f.options);
        assert.equal(restarted.task(task.id).status, 'interrupted'); assert.equal(restarted.task(task.id).runs[0].status, 'interrupted'); assert.equal(f.stats.calls.length, 0);
        await restarted.dispose(); await f.service.dispose();
    }
    {
        const f = fixture(1, { connect: async () => { throw new Error('authentication failed'); } });
        const result = await f.service.inspect({ groupId: f.group.id }); assert.equal(result[0].status, 'connection_failed');
        assert.equal(f.service.profileStatus('p1').status, 'connection_failed');
        assert.throws(() => inspectionScript(['nginx;reboot']), /软件名/);
        assert.throws(() => inspectionScript(['$(id)']), /软件名/);
        assert(inspectionScript(['nginx', 'libc6:amd64']).includes('dpkg-query'));
        await f.service.dispose();
    }
    {
        // Cancelling during a pending SSH handshake must not send the script later.
        let connected;
        const f = fixture(1, { connect: () => new Promise(resolve => { connected = resolve; }) });
        const controller = new AbortController();
        const pending = runRemote(f.options.createRuntime(), 'p1', 'must-not-run', 'sh', 5, controller.signal);
        controller.abort(); assert.equal((await pending).status, 'cancelled'); connected(); await new Promise(resolve => setImmediate(resolve)); assert.equal(f.stats.calls.length, 0);
        await f.service.dispose();
    }
    assert(createPrompt('check', 'guide', 'server-group').includes('server_group_*'));
    assert(createPrompt('check', 'guide').includes('当前应用中已连接的 SSH'));
    console.log('server group scheduler tests passed');
}
if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { fixture, complete };
