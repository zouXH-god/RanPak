const crypto = require('crypto');
const { EventEmitter } = require('events');

const TYPES = { group: 'server_group', script: 'server_group_script', task: 'server_group_task', run: 'server_group_run' };
const OUTPUT_LIMIT = 1024 * 1024;
const clone = (value) => JSON.parse(JSON.stringify(value));
const now = () => new Date().toISOString();
function required(value, label, max = 1024 * 1024) {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) throw new Error(`${label}不能为空且不能超过 ${max} 字节`);
    return value;
}
function integer(value, fallback, min, max) {
    const result = value === undefined ? fallback : value;
    if (!Number.isInteger(result) || result < min || result > max) throw new Error(`参数必须为 ${min}–${max} 的整数`);
    return result;
}
function endpoint(profile) {
    return {
        id: profile.id, name: profile.name || profile.host, host: profile.host, port: profile.port || 22, username: profile.username,
        jumpHosts: (profile.jumpHosts || []).map(h => ({ host: h.host, port: h.port || 22, username: h.username })),
    };
}
function sameEndpoint(a, b) {
    const { name: ignoredA, ...left } = a;
    const { name: ignoredB, ...right } = b;
    return JSON.stringify(left) === JSON.stringify(right);
}

// Every remote operation owns its runtime: closing it cannot affect an interactive SSH session.
function runRemote(runtime, profileId, body, shell, timeoutSeconds, signal, onChunk = () => {}, prepare) {
    return new Promise((resolve) => {
        let stream, settled = false, dispatched = false, phase = 'connect', scriptBody = body;
        const preparation = new AbortController();
        const output = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutTruncated: false, stderrTruncated: false };
        const finish = (status, extra = {}) => {
            if (settled) return;
            settled = true;
            preparation.abort();
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            resolve({ status, ...extra, stdout: output.stdout.toString('utf8'), stderr: output.stderr.toString('utf8'), stdoutTruncated: output.stdoutTruncated, stderrTruncated: output.stderrTruncated });
            try { stream?.close(); } catch {}
            // Do not wait for a remote process to acknowledge channel closure.
            try { Promise.resolve(runtime.disconnect(profileId)).catch(() => {}); } catch {}
        };
        const abort = () => finish(dispatched ? 'unknown' : 'cancelled', { error: dispatched ? '已尝试停止执行，远端结果未知' : phase === 'prepare' ? '安装准备已取消，未执行部署脚本' : '已取消连接' });
        const timer = setTimeout(() => finish(dispatched || phase === 'prepare' ? 'timeout' : 'connection_failed', { error: dispatched ? '执行超时，远端结果需检查' : phase === 'prepare' ? '安装准备超时，未执行部署脚本' : '连接超时' }), timeoutSeconds * 1000);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) return abort();
        const append = (kind, chunk) => {
            if (settled) return;
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = OUTPUT_LIMIT - output[kind].length;
            const kept = data.subarray(0, Math.max(0, remaining));
            const wasTruncated = output[`${kind}Truncated`];
            if (kept.length) output[kind] = Buffer.concat([output[kind], kept]);
            if (data.length > remaining) output[`${kind}Truncated`] = true;
            if (kept.length || (!wasTruncated && output[`${kind}Truncated`])) onChunk(kind, kept, output[`${kind}Truncated`]);
        };
        (async () => {
            try {
                await runtime.connect(profileId);
                if (settled) { await runtime.disconnect(profileId); return; }
                if (prepare) {
                    phase = 'prepare';
                    const prepared = await prepare(runtime, append, () => { dispatched = true; }, preparation.signal);
                    if (settled) return;
                    if (prepared?.body) scriptBody = prepared.body;
                }
                phase = 'execute';
                runtime.getSession(profileId).client.exec(`${shell} -s`, (error, channel) => {
                    if (settled) { try { channel?.close(); } catch {} return; }
                    if (error) return finish('failed', { error: error.message });
                    stream = channel;
                    stream.on('data', chunk => append('stdout', chunk));
                    stream.stderr.on('data', chunk => append('stderr', chunk));
                    stream.on('error', error => finish(dispatched ? 'unknown' : 'failed', { error: error.message }));
                    stream.on('close', (code, remoteSignal) => finish(code === 0 ? 'succeeded' : Number.isInteger(code) ? 'failed' : 'unknown', { code: Number.isInteger(code) ? code : null, signal: remoteSignal || null }));
                    dispatched = true;
                    try { stream.end(scriptBody.replace(/\r\n/g, '\n') + '\n'); }
                    catch (error) { finish('unknown', { error: error.message }); }
                });
            } catch (error) { finish(dispatched ? 'unknown' : phase === 'prepare' ? 'failed' : 'connection_failed', { error: error.message }); }
        })();
    });
}

function inspectionScript(packages = []) {
    if (!Array.isArray(packages) || packages.length > 50 || packages.some(p => typeof p !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9+_.:-]{0,127}$/.test(p))) throw new Error('软件名仅支持字母、数字及 + _ . : -，最多 50 个');
    return [
        'printf "=== os ===\\n"; cat /etc/os-release 2>/dev/null || true',
        'printf "=== architecture ===\\n"; uname -m',
        'printf "=== user ===\\n"; id',
        'printf "=== disk ===\\n"; df -Pk',
        'printf "=== package_manager ===\\n"; for p in apt-get dnf yum apk pacman zypper; do command -v "$p" || true; done',
        'printf "=== packages ===\\n"',
        ...packages.map(p => `printf '%s\\n' '${p}'; if command -v dpkg-query >/dev/null 2>&1; then dpkg-query -W -- '${p}' 2>/dev/null || true; elif command -v rpm >/dev/null 2>&1; then rpm -q -- '${p}' 2>/dev/null || true; elif command -v apk >/dev/null 2>&1; then apk info -v -- '${p}' 2>/dev/null || true; elif command -v pacman >/dev/null 2>&1; then pacman -Q -- '${p}' 2>/dev/null || true; fi`),
    ].join('\n');
}

class ServerGroupService extends EventEmitter {
    constructor({ store, getProfile, createRuntime }) {
        super();
        this.store = store;
        this.getProfile = getProfile;
        this.createRuntime = createRuntime;
        this.running = new Map();
        this.probes = new Set();
        this.checks = new Map();
        this.closed = false;
        for (const { value: task } of store.list(TYPES.task)) {
            if (task.status !== 'running') continue;
            for (const target of task.targets) {
                const id = `${task.id}:${target.id}`;
                if (!store.get(TYPES.run, id)) this.save('run', { id, taskId: task.id, profileId: target.id, status: 'skipped', stdout: '', stderr: '', error: '应用执行中断，未派发', updatedAt: now(), finishedAt: now() });
            }
            for (const run of this.runs(task.id)) {
                if (['queued', 'running'].includes(run.status)) this.save('run', { ...run, status: run.status === 'running' ? 'interrupted' : 'skipped', error: '应用执行中断，结果待检查', finishedAt: now() });
            }
            this.save('task', { ...task, status: 'interrupted', finishedAt: now() });
        }
    }
    save(type, value) { this.store.put(TYPES[type], value.id, value); return clone(value); }
    list(type) { return this.store.list(TYPES[type]).map(r => r.value).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
    get(type, id) { const row = this.store.get(TYPES[type], id); if (!row) throw new Error('记录不存在'); return clone(row); }
    group(id) { return this.get('group', id); }
    groups() { return this.list('group'); }
    saveGroup(input) {
        const existing = input.id ? this.group(input.id) : null;
        const profileIds = [...new Set(input.profileIds ?? existing?.profileIds ?? [])];
        if (profileIds.length > 1000 || profileIds.some(id => typeof id !== 'string')) throw new Error('服务器列表无效');
        // Existing missing references remain visible so users can remove them.
        profileIds.filter(id => !existing?.profileIds.includes(id)).forEach(id => this.getProfile(id));
        const group = this.save('group', { id: existing?.id || crypto.randomUUID(), name: required(input.name, '组名称', 200).trim(), remark: String(input.remark ?? existing?.remark ?? '').slice(0, 2000), profileIds, createdAt: existing?.createdAt || now(), updatedAt: now() });
        this.emit('changed', { groupId: group.id });
        return group;
    }
    deleteGroup(id) { this.group(id); this.store.remove(TYPES.group, id); this.emit('changed', { groupId: id }); return true; }
    profiles(groupId, allowed) {
        return this.group(groupId).profileIds.filter(id => !allowed || allowed.includes(id)).map(id => {
            try { return { ...endpoint(this.getProfile(id)), missing: false }; }
            catch { return { id, name: 'SSH 配置已删除', missing: true }; }
        });
    }
    scripts() { return this.list('script'); }
    saveScript(input) {
        const existing = input.id ? this.get('script', input.id) : null;
        if (!['sh', 'bash'].includes(input.shell || 'sh')) throw new Error('仅支持 sh 或 bash');
        return this.save('script', { id: existing?.id || crypto.randomUUID(), name: required(input.name, '脚本名称', 200).trim(), description: String(input.description || '').slice(0, 2000), shell: input.shell || 'sh', body: required(input.body, '脚本正文'), createdAt: existing?.createdAt || now(), updatedAt: now() });
    }
    deleteScript(id) { this.store.remove(TYPES.script, id); return true; }
    select(groupId, ids, allowed) {
        const group = this.group(groupId);
        const targets = ids === undefined ? group.profileIds.filter(id => !allowed || allowed.includes(id)) : ids;
        if (!Array.isArray(targets) || !targets.length) throw new Error('请选择服务器');
        const unique = [...new Set(targets)];
        if (unique.some(id => !group.profileIds.includes(id) || (allowed && !allowed.includes(id)))) throw new Error('目标不在授权服务器组内');
        unique.forEach(id => this.getProfile(id));
        return unique;
    }
    inspect({ groupId, profileIds, packages = [], connectionOnly = false }, allowed) {
        const body = connectionOnly ? 'true' : inspectionScript(packages);
        return this.runInspection({ groupId, profileIds, body }, allowed);
    }
    async runInspection({ groupId, profileIds, body }, allowed, guard = () => {}) {
        const ids = this.select(groupId, profileIds, allowed);
        const results = new Array(ids.length);
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(5, ids.length) }, async () => {
            while (cursor < ids.length && !this.closed) {
                const index = cursor++, id = ids[index];
                const controller = new AbortController();
                this.probes.add(controller);
                try {
                    guard();
                    this.select(groupId, [id], allowed);
                    results[index] = { profileId: id, ...await runRemote(this.createRuntime(), id, body, 'sh', 60, controller.signal) };
                } catch (error) { results[index] = { profileId: id, status: 'connection_failed', error: error.message }; }
                finally { this.probes.delete(controller); this.checks.set(id, { status: results[index]?.status || 'unknown', checkedAt: now() }); }
            }
        }));
        return results;
    }
    profileStatus(id) { return this.checks.get(id) || { status: 'not_checked' }; }
    buildTask(input, context = {}) {
        const ids = this.select(input.groupId, input.profileIds, context.allowed);
        const shell = input.shell || 'sh';
        if (!['sh', 'bash'].includes(shell)) throw new Error('仅支持 sh 或 bash');
        const overrides = input.overrides || {};
        if (Object.keys(overrides).some(id => !ids.includes(id))) throw new Error('脚本覆盖目标不在本次任务内');
        const targets = ids.map(id => ({ ...endpoint(this.getProfile(id)), body: required(overrides[id] ?? input.body, '命令或脚本正文') }));
        if (Buffer.byteLength(JSON.stringify(targets)) > 10 * 1024 * 1024) throw new Error('任务脚本总大小不能超过 10 MiB');
        return {
            id: crypto.randomUUID(), groupId: input.groupId, name: required(input.name || '批量执行', '任务名称', 200),
            shell, body: typeof input.body === 'string' ? input.body : '', targets,
            concurrency: integer(input.concurrency, 5, 1, 20), timeoutSeconds: integer(input.timeoutSeconds, 600, 1, 7200),
            stopOnFailure: Boolean(input.stopOnFailure), status: 'pending', version: 1,
            source: context.bridgeId ? 'codex' : context.pluginId ? 'plugin' : 'manual', bridgeId: context.bridgeId || null,
            ...(context.pluginId ? { pluginId: context.pluginId, pluginName: context.pluginName, pluginAction: context.pluginAction || null } : {}),
            ...(context.files ? { files: clone(Object.fromEntries(ids.filter(id => context.files[id]?.length).map(id => [id, context.files[id]]))) } : {}),
            ...(context.deployment ? { deployment: clone(context.deployment) } : {}),
            createdAt: now(), updatedAt: now(),
        };
    }
    submit(input, context = {}) {
        const task = this.save('task', this.buildTask(input, context));
        this.emit('changed', { groupId: task.groupId, taskId: task.id });
        return task;
    }
    tasks(groupId) { return this.list('task').filter(t => !groupId || t.groupId === groupId).map(({ targets, body, ...task }) => ({ ...task, targetCount: targets.length })); }
    runs(taskId) { return this.get('task', taskId).targets.map(t => this.store.get(TYPES.run, `${taskId}:${t.id}`)).filter(Boolean); }
    task(id) { return { ...this.get('task', id), runs: this.runs(id) }; }
    logs({ taskId, profileId, offset = 0, limit = 16384, stream = 'stdout' }) {
        integer(offset, 0, 0, OUTPUT_LIMIT * 2);
        integer(limit, 16384, 1, 65536);
        if (!['stdout', 'stderr'].includes(stream)) throw new Error('日志通道无效');
        this.get('task', taskId);
        const run = this.runs(taskId).find(r => r.profileId === profileId);
        const text = run?.[stream] || '';
        return { text: text.slice(offset, offset + limit), nextOffset: Math.min(text.length, offset + limit), total: text.length, truncated: Boolean(run?.[`${stream}Truncated`]), status: run?.status || 'pending' };
    }
    edit(input) {
        const task = this.get('task', input.id);
        if (task.status !== 'pending' || task.version !== input.version) throw new Error('任务已变化，请刷新后重试');
        const profileIds = input.profileIds ?? task.targets.map(t => t.id);
        const overrides = input.overrides ?? (Object.prototype.hasOwnProperty.call(input, 'body') ? {} : Object.fromEntries(task.targets.filter(t => profileIds.includes(t.id)).map(t => [t.id, t.body])));
        const replacement = this.buildTask({ ...task, ...input, profileIds, overrides }, { files: task.files, deployment: task.deployment });
        const updated = this.save('task', { ...replacement, id: task.id, version: task.version + 1, source: task.source, bridgeId: task.bridgeId, ...(task.pluginId ? { pluginId: task.pluginId, pluginName: task.pluginName, pluginAction: task.pluginAction } : {}), createdAt: task.createdAt, updatedAt: now() });
        this.emit('changed', { groupId: task.groupId, taskId: task.id });
        return updated;
    }
    confirm({ id, version }) {
        const task = this.get('task', id);
        if (task.status !== 'pending') return this.task(id);
        if (task.version !== version) throw new Error('任务已变化，请刷新并重新确认');
        this.select(task.groupId, task.targets.map(t => t.id));
        if (task.targets.some(target => !sameEndpoint(target, { ...endpoint(this.getProfile(target.id)), body: target.body }))) throw new Error('SSH 连接目标已改变，请编辑任务刷新目标后重新确认');
        if (this.closed) throw new Error('任务服务正在关闭');
        const updated = { ...task, status: 'running', updatedAt: now(), startedAt: now() };
        const state = { cancelled: false, stopped: false, controllers: new Set() };
        this.save('task', updated);
        this.running.set(id, state);
        for (const target of task.targets) this.save('run', { id: `${id}:${target.id}`, taskId: id, profileId: target.id, status: 'queued', stdout: '', stderr: '', updatedAt: now() });
        state.promise = this.execute(updated, state).catch(error => {
            this.save('task', { ...updated, status: 'interrupted', error: error.message, updatedAt: now(), finishedAt: now() });
        }).finally(() => { this.running.delete(id); this.emit('changed', { groupId: task.groupId, taskId: id }); });
        this.emit('changed', { groupId: task.groupId, taskId: id });
        return this.task(id);
    }
    reject({ id, version }) {
        const task = this.get('task', id);
        if (task.status !== 'pending' || task.version !== version) throw new Error('任务已变化');
        this.save('task', { ...task, status: 'rejected', updatedAt: now(), finishedAt: now() });
        this.emit('changed', { groupId: task.groupId, taskId: id });
        return this.task(id);
    }
    cancel(id) {
        const state = this.running.get(id);
        if (state) { state.cancelled = true; state.controllers.forEach(c => c.abort()); }
        return this.task(id);
    }
    retry({ id, profileIds }) {
        const task = this.task(id);
        if (task.status === 'running' || !Array.isArray(profileIds) || !profileIds.length) throw new Error('请选择已结束任务中的失败目标');
        if (profileIds.some(id => !task.targets.some(t => t.id === id) || !task.runs.some(r => r.profileId === id && ['failed', 'connection_failed', 'timeout', 'unknown', 'interrupted', 'skipped', 'cancelled'].includes(r.status)))) throw new Error('只能重试失败或未派发的目标');
        const files = clone(task.files || {});
        const deployment = task.deployment ? clone(task.deployment) : undefined;
        const overrides = Object.fromEntries(task.targets.filter(t => profileIds.includes(t.id)).map(t => {
            let body = t.body;
            for (const file of files[t.id] || []) {
                const directory = file.remotePath.slice(0, file.remotePath.lastIndexOf('/'));
                const replacement = `/tmp/ranpak-3proxy-${crypto.randomUUID()}`;
                body = body.split(directory).join(replacement);
                file.remotePath = replacement + '/package';
            }
            if (deployment?.uploads[t.id]) {
                const directory = deployment.uploads[t.id].slice(0, deployment.uploads[t.id].lastIndexOf('/'));
                const replacement = `/tmp/ranpak-3proxy-${crypto.randomUUID()}`;
                body = body.split(directory).join(replacement);
                deployment.uploads[t.id] = replacement + '/package';
            }
            return [t.id, body];
        }));
        return this.submit({ ...task, name: `${task.name}（重新执行）`, profileIds, overrides }, { pluginId: task.pluginId, pluginName: task.pluginName, pluginAction: task.pluginAction, files, deployment });
    }
    async execute(task, state) {
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(task.concurrency, task.targets.length) }, async () => {
            while (cursor < task.targets.length && !state.cancelled && !state.stopped) {
                const target = task.targets[cursor++];
                const run = this.get('run', `${task.id}:${target.id}`);
                const controller = new AbortController();
                state.controllers.add(controller);
                const started = Date.now();
                let flushTimer;
                const chunks = { stdout: [], stderr: [] };
                const flush = () => {
                    clearTimeout(flushTimer); flushTimer = null;
                    for (const kind of ['stdout', 'stderr']) run[kind] = Buffer.concat(chunks[kind]).toString('utf8');
                    this.save('run', { ...run, updatedAt: now() });
                    this.emit('changed', { groupId: task.groupId, taskId: task.id });
                };
                run.status = 'running'; run.startedAt = now(); flush();
                try {
                    this.select(task.groupId, [target.id]);
                    const current = { ...endpoint(this.getProfile(target.id)), body: target.body };
                    if (!sameEndpoint(target, current)) throw new Error('SSH 连接目标已改变，需要重新确认');
                    const files = task.files?.[target.id];
                    if (files?.length && !this.prepareFiles) throw new Error('应用包上传服务不可用');
                    if (task.deployment && !this.prepareDeployment) throw new Error('自动安装准备服务不可用');
                    const result = await runRemote(this.createRuntime(), target.id, target.body, task.shell, task.timeoutSeconds, controller.signal, (kind, chunk, truncated) => {
                        if (chunk.length) chunks[kind].push(chunk); run[`${kind}Truncated`] = truncated;
                        if (!flushTimer) flushTimer = setTimeout(flush, 200);
                    }, task.deployment ? (runtime, log, markDispatched, signal) => this.prepareDeployment({ runtime, target, task, signal, log, markDispatched, record: prepared => {
                        run.resolvedBody = prepared.body; run.files = prepared.files; run.platform = prepared.platform;
                        this.save('run', { ...run, updatedAt: now() });
                        this.emit('changed', { groupId: task.groupId, taskId: task.id });
                    } }) : files?.length ? (runtime, log, markDispatched, signal) => { markDispatched(); return this.prepareFiles(runtime, target.id, files, signal, log); } : undefined);
                    Object.assign(run, result);
                } catch (error) { run.status = 'connection_failed'; run.error = error.message; }
                finally { state.controllers.delete(controller); }
                clearTimeout(flushTimer);
                run.finishedAt = now(); run.durationMs = Date.now() - started;
                // Final output comes directly from runRemote, preserving UTF-8 across chunks.
                this.save('run', { ...run, updatedAt: now() });
                if (task.stopOnFailure && run.status !== 'succeeded') state.stopped = true;
                this.emit('changed', { groupId: task.groupId, taskId: task.id });
            }
        }));
        for (const run of this.runs(task.id)) if (run.status === 'queued') this.save('run', { ...run, status: 'skipped', error: state.cancelled ? '任务已取消，未派发' : '前序服务器失败，未派发', updatedAt: now(), finishedAt: now() });
        const runs = this.runs(task.id);
        const status = state.cancelled ? (runs.some(r => r.status === 'unknown') ? 'unknown' : 'cancelled') : runs.every(r => r.status === 'succeeded') ? 'succeeded' : 'failed';
        this.save('task', { ...task, status, updatedAt: now(), finishedAt: now() });
    }
    async dispose() {
        this.closed = true;
        this.probes.forEach(c => c.abort());
        for (const [id] of this.running) this.cancel(id);
        await Promise.allSettled([...this.running.values()].map(s => s.promise));
    }
}

module.exports = { ServerGroupService, runRemote, inspectionScript, endpoint, TYPES, OUTPUT_LIMIT };
