const { createPluginManager } = require('../ssh/plugin-manager');
const proxy = require('./proxy');
const nginx = require('./nginx');
const { NginxCache } = require('./nginx-cache');
const { buildDeployment, buildDeploymentTemplate, bindDeployment, PLATFORM_CHECK, targetInfo, compatible } = require('./proxy-deploy');

const address = p => JSON.stringify([p.host, p.port || 22, p.username, (p.jumpHosts || []).map(h => [h.host, h.port || 22, h.username])]);
function inspectConnected(runtime, profileId, signal) {
    return new Promise((resolve, reject) => {
        let channel, settled = false, length = 0;
        const stdout = [], stderr = [];
        const finish = (error, text) => {
            if (settled) return;
            settled = true; signal.removeEventListener('abort', abort);
            try { channel?.close(); } catch {}
            if (error) reject(error); else resolve(text);
        };
        const abort = () => finish(new Error('安装准备已取消或超时'));
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
        try {
            runtime.getSession(profileId).client.exec('sh -s', (error, stream) => {
                if (settled) { try { stream?.close(); } catch {} return; }
                if (error) return finish(error);
                channel = stream;
                const append = (chunks, data) => {
                    length += data.length;
                    if (length > 65536) finish(new Error('服务器系统信息输出超过 64 KiB'));
                    else chunks.push(Buffer.from(data));
                };
                channel.on('data', data => append(stdout, data));
                channel.stderr.on('data', data => append(stderr, data));
                channel.on('error', error => finish(error));
                channel.on('close', code => finish(code === 0 ? null : new Error(`服务器系统检查失败：${Buffer.concat(stderr).toString('utf8') || '连接中断'}`), Buffer.concat(stdout).toString('utf8')));
                try { channel.end(PLATFORM_CHECK + '\n'); } catch (error) { finish(error); }
            });
        } catch (error) { finish(error); }
    });
}

function createBatchPluginManager(options = {}) {
    return createPluginManager({ ...options, pluginsDirName: 'server-group-plugins', bundledDirName: 'batch-plugins', fallbackDirName: 'bundled-batch-plugins', scope: 'server-group' });
}
class BatchPluginService {
    constructor({ service, store, manager = createBatchPluginManager(), packages }) {
        this.service = service;
        this.store = store;
        this.manager = manager;
        this.adapters = { '3proxy-manager': proxy, 'nginx-manager': nginx };
        this.nginxCache = new NginxCache({ service, store, guard: () => this.enabled('nginx-manager') });
        this.initialized = false;
        this.packages = packages;
        this.platforms = new Map();
    }
    initialize() { if (!this.initialized) { this.manager.syncBundledPlugins(); this.initialized = true; } }
    list() { this.initialize(); return this.manager.listPlugins().filter(p => p.id !== 'squid-manager'); }
    enabled(pluginId) {
        const manifest = this.list().find(p => p.id === pluginId);
        if (!manifest?.enabled) throw new Error('批量插件不存在或已禁用');
        return manifest;
    }
    adapter(pluginId) { this.enabled(pluginId); const adapter = this.adapters[pluginId]; if (!adapter) throw new Error('该插件没有应用内置的只读检查或操作适配器，可提交脚本任务'); return adapter; }
    inspect({ pluginId, groupId, profileIds, action, config = {} }) {
        if (pluginId === 'nginx-manager') return this.nginxCache.collect({ groupId, profileIds, action, config });
        if (pluginId === '3proxy-manager' && action === 'platform') {
            this.enabled(pluginId);
            return this.service.runInspection({ groupId, profileIds, body: PLATFORM_CHECK }, undefined, () => this.enabled(pluginId)).then(rows => {
                for (const row of rows) {
                    this.platforms.delete(row.profileId);
                    if (row.status === 'succeeded') this.platforms.set(row.profileId, { info: targetInfo(row.stdout), endpoint: this.service.getProfile(row.profileId), checkedAt: Date.now() });
                }
                return rows;
            });
        }
        const body = this.adapter(pluginId).inspection(action, config);
        return this.service.runInspection({ groupId, profileIds, body }, undefined, () => this.enabled(pluginId));
    }
    submit({ pluginId, groupId, profileIds, action, config = {}, concurrency, timeoutSeconds, stopOnFailure }) {
        const manifest = this.enabled(pluginId);
        if (pluginId === 'nginx-manager') {
            const ids = this.service.select(groupId, profileIds), overrides = {};
            if (action === 'configure' && (ids.length !== 1 || !config.fileId)) throw new Error('请为单台服务器的缓存站点创建配置任务');
            for (const id of ids) {
                const settings = { ...config, ...(config.profiles?.[id] || {}) };
                const detected = this.nginxCache.detected(groupId, id);
                for (const field of ['binaryPath', 'configPath', 'prefix', 'serviceName']) if (!settings[field] && detected[field]) settings[field] = detected[field];
                if (action === 'configure') {
                    const file = this.nginxCache.file({ groupId, fileId: config.fileId });
                    if (file.profileId !== id) throw new Error('缓存文件不属于选中的服务器');
                    Object.assign(settings, file.detected, { file, content: config.content });
                }
                overrides[id] = nginx.buildTask(action, settings).body;
            }
            return this.service.submit({ name: `${manifest.name} · ${nginx.ACTIONS[action]}`, groupId, profileIds: ids, overrides, concurrency, timeoutSeconds: timeoutSeconds ?? (['install', 'upgrade'].includes(action) ? 1800 : 600), stopOnFailure }, { pluginId, pluginName: manifest.name, pluginAction: action });
        }
        if (pluginId === '3proxy-manager' && ['deploy', 'install', 'upgrade'].includes(action)) {
            if (!this.packages) throw new Error('应用包管理服务不可用');
            if (config.releaseTag) {
                const assets = this.packages.versionAssets(config.releaseTag);
                if (JSON.stringify(config).includes('{{RANPAK_')) throw new Error('配置不能包含保留的任务参数标记 {{RANPAK_...}}');
                const ids = this.service.select(groupId, profileIds), overrides = {}, uploads = {};
                for (const id of ids) {
                    const draft = buildDeploymentTemplate(config.releaseTag, config);
                    overrides[id] = draft.body; uploads[id] = draft.file.remotePath;
                }
                return this.service.submit({ name: `${manifest.name} · 安装 ${config.releaseTag}`, groupId, profileIds: ids, overrides, concurrency, timeoutSeconds: timeoutSeconds ?? 3600, stopOnFailure }, {
                    pluginId, pluginName: manifest.name, pluginAction: 'deploy',
                    deployment: { type: '3proxy-release', versionTag: config.releaseTag, assets, uploads },
                });
            }
            const ids = this.service.select(groupId, profileIds), overrides = {}, files = {};
            const selected = (config.packageIds || []).map(id => this.packages.get(id));
            if (!selected.length) throw new Error('请先下载或导入并选择本地应用包');
            for (const id of ids) {
                const platform = this.platforms.get(id);
                const current = this.service.getProfile(id);
                const address = p => JSON.stringify([p.host, p.port || 22, p.username, (p.jumpHosts || []).map(h => [h.host, h.port || 22, h.username])]);
                if (!platform || Date.now() - platform.checkedAt > 30 * 60 * 1000 || address(current) !== address(platform.endpoint)) throw new Error('请先检查所有目标服务器的系统信息（30 分钟内有效）');
                const matches = selected.filter(item => compatible(item, platform.info));
                const candidates = matches;
                if (candidates.length !== 1) throw new Error(`${current.name || current.host} 没有唯一匹配的可执行包，请为目标发行版、架构和 libc 选择一个预编译包`);
                const draft = buildDeployment(candidates[0], platform.info, config);
                overrides[id] = draft.body; files[id] = [draft.file];
            }
            return this.service.submit({ name: `${manifest.name} · 部署应用包与 systemd`, groupId, profileIds: ids, overrides, concurrency, timeoutSeconds: timeoutSeconds ?? 3600, stopOnFailure }, { pluginId, pluginName: manifest.name, pluginAction: 'deploy', files });
        }
        const draft = this.adapter(pluginId).buildTask(action, config);
        return this.service.submit({ ...draft, name: `${manifest.name} · ${draft.name}`, groupId, profileIds, concurrency, timeoutSeconds, stopOnFailure }, { pluginId, pluginName: manifest.name, pluginAction: action });
    }
    submitScript({ pluginId, groupId, profileIds, ...input }) {
        const manifest = this.enabled(pluginId);
        return this.service.submit({ ...input, groupId, profileIds }, { pluginId, pluginName: manifest.name });
    }
    async prepareDeployment({ runtime, target, task, signal, log, markDispatched, record }) {
        const plan = task.deployment;
        if (plan?.type !== '3proxy-release' || task.pluginId !== '3proxy-manager') throw new Error('安装任务类型无效');
        const ensureTarget = () => {
            if (signal.aborted) throw new Error('安装任务已取消或超时');
            this.service.select(task.groupId, [target.id]);
            if (address(this.service.getProfile(target.id)) !== address(target)) throw new Error('SSH 目标已改变，请重新确认安装任务');
        };
        const progress = message => log('stdout', Buffer.from(message + '\n'));
        ensureTarget();
        progress(`读取服务器系统信息，准备安装固定版本 ${plan.versionTag}`);
        const info = targetInfo(await inspectConnected(runtime, target.id, signal));
        ensureTarget();
        progress(`服务器：${info.os} ${info.distribution || ''} ${info.versionId || ''}，${info.arch} / ${info.libc}`);
        const matches = plan.assets.filter(asset => compatible(asset, info));
        if (matches.length !== 1) throw new Error(`所选版本 ${plan.versionTag} 没有唯一匹配的官方可执行包（${info.distribution || info.os} ${info.versionId || ''} / ${info.arch} / ${info.libc}）`);
        const item = await this.packages.downloadAsset(matches[0], { signal, onProgress: progress });
        ensureTarget();
        if (!compatible(item, info)) throw new Error('本地可执行文件与服务器平台不匹配');
        const body = bindDeployment(target.body, item, info);
        const file = { packageId: item.id, name: item.name, version: plan.versionTag, sourceName: item.sourceName,
            sourceSha256: item.sourceSha256, sha256: item.sha256, size: item.size, arch: item.arch, libc: item.libc,
            kind: 'binary', remotePath: plan.uploads[target.id] };
        record({ body, files: [file], platform: info });
        ensureTarget();
        markDispatched();
        await this.packages.upload(runtime, target.id, [file], signal, log);
        ensureTarget();
        progress('上传完成，开始执行本次确认的安装步骤');
        return { body };
    }
    async downloadPackages({ pluginId, groupId, profileIds }) {
        if (pluginId !== '3proxy-manager') throw new Error('该插件不支持 3proxy 可执行包管理');
        this.enabled(pluginId);
        const ids = this.service.select(groupId, profileIds);
        await this.packages.refresh();
        const rows = [...this.packages.catalog.values()], selected = new Set();
        for (const id of ids) {
            const platform = this.platforms.get(id), current = this.service.getProfile(id);
            const address = p => JSON.stringify([p.host, p.port || 22, p.username, (p.jumpHosts || []).map(h => [h.host, h.port || 22, h.username])]);
            if (!platform || Date.now() - platform.checkedAt > 30 * 60 * 1000 || address(current) !== address(platform.endpoint)) throw new Error('请先检查全部目标服务器的系统与架构');
            const match = rows.find(row => compatible(row, platform.info));
            if (!match) throw new Error(`${current.name || current.host} 没有匹配的官方 Linux 预编译包，可导入匹配的 ELF 文件`);
            selected.add(match.id);
        }
        const result = [];
        for (const id of selected) result.push(await this.packages.download(id));
        return result;
    }
    settingsId(pluginId, groupId) { this.enabled(pluginId); this.service.group(groupId); return `${groupId}:${pluginId}`; }
    cacheScope(input) { if (input.pluginId !== 'nginx-manager') throw new Error('该插件不支持 Nginx 缓存接口'); this.enabled(input.pluginId); this.service.group(input.groupId); }
    getCache(input) { this.cacheScope(input); return this.nginxCache.get(input); }
    getCachedFile(input) { this.cacheScope(input); return this.nginxCache.file(input); }
    clearCache(input) { this.cacheScope(input); return this.nginxCache.clear(input); }
    getSettings({ pluginId, groupId }) { return this.store.get('server_group_plugin_config', this.settingsId(pluginId, groupId)) || {}; }
    saveSettings({ pluginId, groupId, config }) {
        const id = this.settingsId(pluginId, groupId);
        if (!config || Array.isArray(config) || typeof config !== 'object' || Buffer.byteLength(JSON.stringify(config)) > 1024 * 1024) throw new Error('配置草稿格式无效或超过 1 MiB');
        this.store.put('server_group_plugin_config', id, config);
        return true;
    }
}
module.exports = { BatchPluginService, createBatchPluginManager };
