const crypto = require('crypto');
const { inventory, digest, normalize } = require('./nginx-config');
const { RemoteReader } = require('./nginx-remote');
const { messageOf, safeText, createDiagnostics } = require('./nginx-diagnostics');
const TYPES = { index: 'server_group_nginx_index', file: 'server_group_nginx_file', status: 'server_group_nginx_status' };
const address = p => digest(JSON.stringify([p.host, p.port || 22, p.username, (p.jumpHosts || []).map(h => [h.host, h.port || 22, h.username])]));
const keyOf = (groupId, profileId) => digest(JSON.stringify([groupId, profileId]));
const timestamp = () => new Date().toISOString();
function page(value, fallback, max) { const n = value ?? fallback; if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('分页参数无效'); return n; }

class NginxCache {
    constructor({ service, store, guard, readerFactory = (...args) => new RemoteReader(...args) }) {
        Object.assign(this, { service, store, guard, readerFactory }); this.running = new Map(); this.jobs = new Set();
    }
    scope(groupId, ids) { this.guard(); return this.service.select(groupId, ids); }
    changed(groupId, profileId, progress) {
        const running = this.running.get(keyOf(groupId, profileId));
        if (progress && running?.notifiedAt && Date.now() - running.notifiedAt < 500) return;
        if (running) running.notifiedAt = Date.now();
        this.service.emit('changed', { groupId, profileId, pluginId: 'nginx-manager', cacheChanged: true, progress });
    }
    valid(groupId, profileId, target) {
        this.scope(groupId, [profileId]);
        if (target && address(this.service.getProfile(profileId)) !== target) throw new Error('SSH 目标已改变，请重新采集');
    }
    collect(input) {
        const job = this.collectTargets(input); this.jobs.add(job);
        job.finally(() => this.jobs.delete(job)).catch(() => {});
        return job;
    }
    async dispose() { await Promise.allSettled([...this.jobs]); }
    async collectTargets({ groupId, profileIds, action, config = {} }) {
        if (!['status', 'sync'].includes(action)) throw new Error('不支持的 Nginx 只读检查');
        const ids = this.scope(groupId, profileIds), rows = new Array(ids.length); let cursor = 0;
        if (ids.some(id => this.running.has(keyOf(groupId, id)))) throw new Error('目标服务器已有 Nginx 采集正在进行');
        const tokens = new Map(ids.map(id => [id, crypto.randomUUID()]));
        for (const id of ids) this.running.set(keyOf(groupId, id), { token: tokens.get(id), filesRead: 0, phase: 'queued', startedAt: timestamp() });
        this.changed(groupId);
        try {
            await Promise.all(Array.from({ length: Math.min(5, ids.length) }, async () => {
                while (cursor < ids.length) {
                    const index = cursor++, id = ids[index], key = keyOf(groupId, id), token = tokens.get(id);
                    const controller = new AbortController(); let runtime, timer, abortListener;
                    const { diagnostics, log } = createDiagnostics(action);
                    let phase = '连接前检查';
                    this.service.probes.add(controller);
                    try {
                        if (this.service.closed) throw new Error('应用正在关闭');
                        const target = address(this.service.getProfile(id));
                        const guard = () => { this.valid(groupId, id, target); if (this.running.get(key)?.token !== token) throw new Error('采集已被清理缓存操作取消'); };
                        guard();
                        const opts = { ...config, ...(config.profiles?.[id] || {}) }; normalize(opts);
                        runtime = this.service.createRuntime();
                        this.running.set(key, { token, filesRead: 0, phase: 'connecting', startedAt: diagnostics.startedAt, diagnostics }); this.changed(groupId, id);
                        phase = 'SSH 连接'; log('info', '开始建立独立 SSH 连接');
                        const abort = new Promise((_, reject) => { abortListener = () => reject(new Error('Nginx 采集已中止或超过 300 秒')); controller.signal.addEventListener('abort', abortListener, { once: true }); });
                        timer = setTimeout(() => controller.abort(), 300000);
                        const work = (async () => {
                            await runtime.connect(id);
                            log('info', 'SSH 连接成功'); phase = 'Nginx 探测';
                            if (controller.signal.aborted) { await runtime.disconnect(id); throw new Error('采集已取消'); }
                            const reader = this.readerFactory(runtime, id, controller.signal, guard, log);
                            const status = await reader.detect(opts); guard();
                            log('info', status.installed ? `Nginx 探测完成：${status.version || '版本未知'}` : '已确认未安装 Nginx', { path: status.configPath });
                            phase = action === 'sync' ? '读取与解析配置' : '保存状态';
                            const snapshot = action === 'sync' ? await inventory(reader, status, opts, filesRead => {
                                guard(); Object.assign(this.running.get(key), { filesRead, phase: 'reading' }); this.changed(groupId, id, { filesRead });
                            }) : null;
                            guard();
                            if (controller.signal.aborted) throw new Error('采集已取消');
                            if (snapshot?.warnings.length) {
                                const error = new Error('配置解析异常，已保留旧快照：' + snapshot.warnings.join('；').slice(0, 2000));
                                error.anomalies = snapshot.sites.filter(site => site.error).map(site => ({ path: site.path, error: site.error }));
                                throw error;
                            }
                            phase = '保存本地缓存';
                            if (snapshot) this.commit(groupId, id, target, snapshot);
                            log('info', snapshot ? `完整快照已保存：${snapshot.sites.length} 个站点文件` : '服务状态已更新，站点缓存未变更');
                            diagnostics.finishedAt = timestamp();
                            this.store.put(TYPES.status, key, { target, ...status, lastAttemptAt: timestamp(), result: 'succeeded', error: '', diagnostics });
                            return { profileId: id, status: 'succeeded' };
                        })();
                        rows[index] = await Promise.race([work, abort]);
                    } catch (error) {
                        let detail = messageOf(error);
                        if (phase === 'SSH 连接' && /All configured authentication methods failed/i.test(detail)) detail = '服务器拒绝当前 SSH 凭据，请核对用户名、密码或所选私钥（' + detail + '）';
                        const reason = safeText(`${phase}失败：${detail}`);
                        log('error', reason); diagnostics.finishedAt = timestamp();
                        rows[index] = { profileId: id, status: 'failed', error: reason };
                        try {
                            this.valid(groupId, id);
                            if (this.running.get(key)?.token === token) {
                                const old = this.store.get(TYPES.status, key) || {};
                                this.store.put(TYPES.status, key, { ...old, lastAttemptAt: timestamp(), result: 'failed', error: reason, anomalies: (error?.anomalies || []).map(item => ({ path: safeText(item.path), error: safeText(item.error) })), diagnostics });
                            }
                        } catch {}
                    } finally {
                        clearTimeout(timer); controller.signal.removeEventListener('abort', abortListener); controller.abort(); this.service.probes.delete(controller);
                        try { await runtime?.disconnect(id); } catch {}
                        if (this.running.get(key)?.token === token) this.running.delete(key);
                        this.changed(groupId, id);
                    }
                }
            }));
            return rows;
        } finally {
            for (const id of ids) if (this.running.get(keyOf(groupId, id))?.token === tokens.get(id)) this.running.delete(keyOf(groupId, id));
        }
    }
    commit(groupId, profileId, target, snapshot) {
        const key = keyOf(groupId, profileId), old = this.store.get(TYPES.index, key), revision = crypto.randomUUID();
        const fileIds = new Map(snapshot.files.map(file => [file.path, digest(JSON.stringify([key, revision, file.path]))]));
        const index = { target, revision, cachedAt: timestamp(), detected: Object.fromEntries(Object.entries(snapshot).filter(([k]) => !['files', 'sites'].includes(k))), files: [...fileIds.values()], sites: snapshot.sites.map(site => ({ ...site, fileId: fileIds.get(site.path), profileId })) };
        const write = () => {
            for (const file of snapshot.files) this.store.put(TYPES.file, fileIds.get(file.path), { ...file, groupId, profileId, target, revision });
            this.store.put(TYPES.index, key, index);
            for (const id of old?.files || []) this.store.remove(TYPES.file, id);
        };
        if (this.store.transaction) this.store.transaction(write); else write();
    }
    get({ groupId, query = {} }) {
        this.guard(); const group = this.service.group(groupId), servers = [], allSites = [];
        const term = String(query.keyword || '').trim().toLocaleLowerCase().slice(0, 500);
        for (const profileId of group.profileIds) {
            let profile; try { profile = this.service.getProfile(profileId); } catch { continue; }
            const key = keyOf(groupId, profileId), index = this.store.get(TYPES.index, key), status = this.store.get(TYPES.status, key), target = address(profile);
            const stale = Boolean(index && index.target !== target), currentStatus = status?.target === target ? status : null;
            const progress = this.running.get(key); const { token, diagnostics, ...publicProgress } = progress || {};
            const { diagnostics: savedDiagnostics, ...detectedStatus } = currentStatus || {};
            const attempt = diagnostics || status?.diagnostics;
            servers.push({ profileId, name: profile.name || profile.host, host: profile.host, stale, cachedAt: index?.cachedAt || '', count: index ? index.sites.filter(site => !site.error).length : null, anomalyCount: status?.anomalies?.length || 0, loadedCount: index?.sites.filter(site => site.loaded === true && !site.error).length ?? null, warnings: [...(index?.detected.warnings || []), ...(status?.anomalies || []).map(item => item.path + '：' + item.error)], detected: currentStatus ? detectedStatus : (stale ? {} : index?.detected) || {}, result: status?.result || 'not-collected', error: status?.error || '', lastAttemptAt: status?.lastAttemptAt || '', hasDiagnostics: Boolean(attempt), diagnostics: query.includeDiagnostics === true && query.profileId === profileId ? attempt || null : undefined, progress: progress ? publicProgress : null });
            if (!index) continue;
            for (const site of index.sites) {
                if (query.profileId && query.profileId !== profileId) continue;
                if (term && ![site.filename, ...(site.filenames || [])].some(name => name.toLocaleLowerCase().includes(term)) && !site.domains.some(name => name.toLocaleLowerCase().includes(term))) continue;
                allSites.push({ ...site, serverName: profile.name || profile.host, stale, cachedAt: index.cachedAt });
            }
        }
        servers.sort((a, b) => a.count === null ? b.count === null ? a.name.localeCompare(b.name) : 1 : b.count === null ? -1 : (query.order === 'asc' ? a.count - b.count : b.count - a.count) || a.name.localeCompare(b.name));
        const ranks = new Map(servers.map((server, i) => [server.profileId, i]));
        allSites.sort((a, b) => ranks.get(a.profileId) - ranks.get(b.profileId) || a.path.localeCompare(b.path));
        const currentPage = page(query.page, 1, 100000), pageSize = page(query.pageSize, 30, 100), showSites = term || query.profileId || query.listSites;
        return { servers, sites: showSites ? allSites.slice((currentPage - 1) * pageSize, currentPage * pageSize) : [], total: showSites ? allSites.length : 0, page: currentPage, pageSize };
    }
    file({ groupId, fileId }) {
        this.guard();
        if (typeof fileId !== 'string' || !/^[a-f0-9]{64}$/.test(fileId)) throw new Error('缓存文件 ID 无效');
        const file = this.store.get(TYPES.file, fileId);
        if (!file || file.groupId !== groupId) throw new Error('缓存文件不存在，请刷新列表');
        this.valid(groupId, file.profileId);
        const index = this.store.get(TYPES.index, keyOf(groupId, file.profileId));
        if (!index || index.revision !== file.revision) throw new Error('缓存已更新，请重新打开文件');
        const site = index.sites.find(item => item.fileId === fileId);
        if (!site) throw new Error('文件不属于缓存站点');
        return { ...file, ...site, fileId, detected: index.detected, stale: file.target !== address(this.service.getProfile(file.profileId)) };
    }
    detected(groupId, profileId) {
        this.valid(groupId, profileId);
        const key = keyOf(groupId, profileId), target = address(this.service.getProfile(profileId));
        const status = this.store.get(TYPES.status, key), index = this.store.get(TYPES.index, key);
        return status?.target === target ? status : index?.target === target ? index.detected : {};
    }
    clear({ groupId, profileIds }) {
        const ids = this.scope(groupId, profileIds);
        for (const profileId of ids) {
            const key = keyOf(groupId, profileId), index = this.store.get(TYPES.index, key);
            this.running.delete(key);
            const remove = () => { for (const id of index?.files || []) this.store.remove(TYPES.file, id); this.store.remove(TYPES.index, key); this.store.remove(TYPES.status, key); };
            if (this.store.transaction) this.store.transaction(remove); else remove();
        }
        this.changed(groupId); return true;
    }
}
module.exports = { NginxCache, TYPES, address, keyOf };
