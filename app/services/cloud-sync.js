const DEFAULT_CLOUD_CONFIG = {
    url: "",
    username: "",
    userId: 0,
    token: "",
    refreshToken: "",
    role: "",
    lastSyncAt: 0,
    enabled: false,
};

let _config = null;
let _syncTimer = null;
let _syncInProgress = false;
let _writingFromCloud = false;
let _refreshPromise = null;

function loadCloudConfig() {
    if (_config) return _config;
    try {
        _config = { ...DEFAULT_CLOUD_CONFIG, ...(require('./local-store').get('cloud_config', 'default') || {}) };
    } catch {
        _config = { ...DEFAULT_CLOUD_CONFIG };
    }
    return _config;
}

function saveCloudConfig(config) {
    _config = { ...DEFAULT_CLOUD_CONFIG, ...config };
    require('./local-store').put('cloud_config', 'default', _config);
    return _config;
}

function getCloudConfig() {
    const cfg = loadCloudConfig();
    return { ...cfg, token: cfg.token ? "***" : "", refreshToken: cfg.refreshToken ? "***" : "" };
}

function reloadConfig() {
    _config = null;
    return loadCloudConfig();
}

function isLoggedIn() {
    const cfg = loadCloudConfig();
    return !!(cfg.url && cfg.token);
}

async function refreshAccessToken() {
    if (_refreshPromise) return _refreshPromise;
    _refreshPromise = (async () => {
        const cfg = loadCloudConfig();
        if (!cfg.url || !cfg.refreshToken) throw new Error("云端认证已过期，请重新登录");
        const response = await fetch(`${cfg.url.replace(/\/+$/, "")}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: cfg.refreshToken }),
        });
        const data = await response.json();
        if (data.code !== 200 || !data.data?.token) throw new Error(data.message || "云端登录状态刷新失败");
        saveCloudConfig({
            ...loadCloudConfig(),
            token: data.data.token,
            refreshToken: data.data.refreshToken || cfg.refreshToken,
            userId: data.data.user?.id || cfg.userId,
            username: data.data.user?.username || cfg.username,
            role: data.data.user?.role || cfg.role,
            enabled: true,
        });
        return data.data.token;
    })().finally(() => { _refreshPromise = null; });
    return _refreshPromise;
}

async function cloudRequest(method, endpoint, body = null, retried = false) {
    const cfg = loadCloudConfig();
    if (!cfg.url || !cfg.token) {
        throw new Error("未配置云端服务或未登录");
    }

    const url = `${cfg.url.replace(/\/+$/, "")}${endpoint}`;
    const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
    };

    const options = { method, headers };
    if (body) {
        options.body = JSON.stringify(body);
    }

    const response = await fetch(url, options);
    const data = await response.json();

    if (data.code === 401) {
        if (!retried && cfg.refreshToken) {
            await refreshAccessToken();
            return cloudRequest(method, endpoint, body, true);
        }
        _config = { ...loadCloudConfig(), token: "", enabled: false };
        saveCloudConfig(_config);
        throw new Error("云端认证已过期，请重新登录");
    }

    if (data.code !== 200) {
        throw new Error(data.message || "云端请求失败");
    }

    return data.data;
}

async function login(url, username, password, totpCode = "") {
    const reqUrl = `${url.replace(/\/+$/, "")}/api/auth/login`;
    const body = { username, password };
    if (totpCode) body.totpCode = totpCode;

    const response = await fetch(reqUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });

    const data = await response.json();

    // 特殊状态码透传给前端
    if ([4001, 4002, 4003].includes(data.code)) {
        return { code: data.code, message: data.message };
    }

    if (data.code !== 200) {
        throw new Error(data.message || "登录失败");
    }

    saveCloudConfig({
        url,
        username,
        userId: data.data.user.id,
        token: data.data.token,
        refreshToken: data.data.refreshToken || "",
        role: data.data.user.role,
        enabled: true,
        lastSyncAt: Date.now(),
    });

    startPolling();
    return { code: 200, user: data.data.user, config: getCloudConfig() };
}

async function register(url, username, password) {
    const reqUrl = `${url.replace(/\/+$/, "")}/api/auth/register`;
    const response = await fetch(reqUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
    });

    const data = await response.json();
    if (data.code === 403) {
        throw new Error(data.message || "当前不允许注册");
    }
    if (data.code !== 200) {
        throw new Error(data.message || "注册失败");
    }

    // 需要审核的用户不保存 token
    if (data.data.pending) {
        return { code: 200, pending: true, message: data.message, user: data.data.user };
    }

    saveCloudConfig({
        url,
        username,
        userId: data.data.user.id,
        token: data.data.token,
        refreshToken: data.data.refreshToken || "",
        role: data.data.user.role,
        enabled: true,
        lastSyncAt: Date.now(),
    });

    startPolling();
    return { code: 200, user: data.data.user, config: getCloudConfig() };
}

function logout() {
    stopPolling();
    _baselineInitialized = false;
    try { require('./local-store').setMeta('active_sync_space', ''); } catch {}
    saveCloudConfig({ ...DEFAULT_CLOUD_CONFIG });
    return { success: true };
}

// --- 同步逻辑 ---

const DATA_TYPE_READERS = {};
const DATA_TYPE_WRITERS = {};
const _syncVersions = {};
const _lastRemoteUpdatedAt = {};
let _pollInterval = null;
let _onDataUpdated = null;

function registerDataType(type, reader, writer) {
    DATA_TYPE_READERS[type] = reader;
    DATA_TYPE_WRITERS[type] = writer;
}

function onDataUpdated(callback) {
    _onDataUpdated = callback;
}
function applyStoredType(type) {
    const writer = DATA_TYPE_WRITERS[type];
    if (!writer) return;
    const rows = require('./local-store').list(type);
    const value = rows.length === 1 && rows[0].entity_id === 'default' ? rows[0].value : rows.map((row) => row.value);
    _writingFromCloud = true;
    try { writer(value); } finally { _writingFromCloud = false; }
    if (_onDataUpdated) _onDataUpdated(type, value);
}

async function fetchRemoteStatus() {
    return cloudRequest("GET", "/api/sync/status");
}

async function fetchAllRemoteData() {
    return cloudRequest("GET", "/api/sync/all");
}

async function writeRemoteData(type, rawData, errorPrefix) {
    const writer = DATA_TYPE_WRITERS[type];
    if (!writer) throw new Error(`未注册的数据写入类型: ${type}`);

    let parsed;
    try {
        parsed = typeof rawData === "string" ? JSON.parse(rawData) : rawData;
    } catch (e) {
        throw new Error(`${errorPrefix}(${type})：云端数据不是合法 JSON：${e.message}`);
    }

    _writingFromCloud = true;
    try {
        await Promise.resolve(writer(parsed));
    } catch (e) {
        throw new Error(`${errorPrefix}(${type})：${e.message}`);
    } finally {
        _writingFromCloud = false;
    }
    if (_onDataUpdated) _onDataUpdated(type, parsed);
    return parsed;
}

function comparableData(value) {
    if (Array.isArray(value)) {
        return value.map(comparableData).sort((a, b) => {
            const aKey = String(a?.id || JSON.stringify(a));
            const bKey = String(b?.id || JSON.stringify(b));
            return aKey.localeCompare(bKey);
        });
    }
    if (value && typeof value === "object") {
        return Object.keys(value).sort().reduce((result, key) => {
            if (key !== "_updatedAt" && key !== "_syncType") result[key] = comparableData(value[key]);
            return result;
        }, {});
    }
    return value;
}

function dataEquals(left, right) {
    return JSON.stringify(comparableData(left)) === JSON.stringify(comparableData(right));
}

function dataContains(local, remote) {
    if (!Array.isArray(remote)) return dataEquals(local, remote);
    if (!Array.isArray(local)) return false;
    const localItems = local.map(comparableData);
    return remote.map(comparableData).every((remoteItem) =>
        localItems.some((localItem) => JSON.stringify(localItem) === JSON.stringify(remoteItem))
    );
}

function mergeLegacyMigrationData(type, local, remote) {
    if (dataEquals(local, remote)) return local;
    if (Array.isArray(local) && Array.isArray(remote)) {
        const result = [...local];
        const byId = new Map(local.filter(item => item?.id).map(item => [String(item.id), item]));
        for (const item of remote) {
            const id = item?.id == null ? '' : String(item.id);
            if (!id) { if (!result.some(existing => dataEquals(existing, item))) result.push(item); continue; }
            const existing = byId.get(id);
            if (!existing) { result.push(item); byId.set(id, item); continue; }
            if (!dataEquals(existing, item)) throw new Error(`旧云端迁移冲突(${type}/${id})：本机与云端内容不同，请先使用旧客户端处理或清空旧云端数据`);
        }
        return result;
    }
    if (local && remote && typeof local === 'object' && typeof remote === 'object') {
        const result = { ...remote, ...local };
        for (const key of Object.keys(local)) {
            if (key === '_updatedAt' || key === '_syncType' || !(key in remote)) continue;
            if (!dataEquals(local[key], remote[key])) throw new Error(`旧云端迁移冲突(${type}/${key})：本机与云端内容不同，请先使用旧客户端处理或清空旧云端数据`);
        }
        return result;
    }
    throw new Error(`旧云端迁移冲突(${type})：本机与云端内容不同，请先处理后再启用 v2`);
}

async function pullDataType(type) {
    if (!isLoggedIn()) return null;

    const result = await cloudRequest("GET", `/api/sync/${type}`);
    if (!result || !result.data || result.data === "{}") return null;

    _syncVersions[type] = result.version;
    _lastRemoteUpdatedAt[type] = result.updatedAt;

    await writeRemoteData(type, result.data, "拉取写回失败");

    return result;
}

async function syncDataType(type) {
    if (!isLoggedIn()) return null;

    const reader = DATA_TYPE_READERS[type];
    if (!reader) throw new Error(`未注册的同步类型: ${type}`);

    const localData = reader();
    const localJSON = JSON.stringify(localData);

    const result = await cloudRequest("POST", `/api/sync/${type}/merge`, {
        data: localJSON,
        version: _syncVersions[type] || 0,
        lastSyncAt: loadCloudConfig().lastSyncAt,
    });

    _syncVersions[type] = result.version;
    _lastRemoteUpdatedAt[type] = result.updatedAt;

    if (result.data) await writeRemoteData(type, result.data, "合并写回失败");

    return result;
}

const SYNC_CATEGORY_META = {
    'app_config:ai': { type: 'ai_config', label: 'AI 配置' },
    'app_config:feature_visibility': { type: 'feature_visibility', label: '功能可见性' },
    ssh_profile: { type: 'ssh_profile', label: 'SSH 连接' },
    ssh_folder: { type: 'ssh_folder', label: 'SSH 连接分组' },
    ssh_private_key: { type: 'ssh_private_key', label: 'SSH 私钥' },
    ssh_import_source: { type: 'ssh_import_source', label: 'SSH 导入源' },
    ssh_preset_command: { type: 'ssh_preset_command', label: 'SSH 预设指令' },
    ssh_history: { type: 'ssh_history', label: 'SSH 历史' },
    dns_account: { type: 'dns_account', label: '域名账号' },
    local_storage: { type: 'local_storage', label: '应用偏好数据' },
};

function syncCategoryFor(entityType, entityId = '') {
    return SYNC_CATEGORY_META[`${entityType}:${entityId}`] || SYNC_CATEGORY_META[entityType] || { type: entityType, label: entityType };
}

function getDataOverview() {
    const store = require('./local-store');
    const space = store.getMeta('active_sync_space') || '';
    const categories = new Map(Object.values(SYNC_CATEGORY_META).map((meta) => [meta.type, { ...meta, count: 0, pending: 0, updatedAt: 0 }]));
    for (const row of store.all()) {
        if (!store.isSyncable(row.entity_type, row.entity_id)) continue;
        const meta = syncCategoryFor(row.entity_type, row.entity_id);
        const item = categories.get(meta.type) || { ...meta, count: 0, pending: 0, updatedAt: 0 };
        item.count += 1;
        item.updatedAt = Math.max(item.updatedAt, Number(row.updated_at || 0));
        categories.set(meta.type, item);
    }
    for (const row of space ? store.pending(space, 10000) : []) {
        const meta = syncCategoryFor(row.entity_type, row.entity_id);
        const item = categories.get(meta.type) || { ...meta, count: 0, pending: 0, updatedAt: 0 };
        item.pending += 1;
        categories.set(meta.type, item);
    }
    const items = Array.from(categories.values());
    return { items, total: items.reduce((sum, item) => sum + item.count, 0), pending: items.reduce((sum, item) => sum + item.pending, 0) };
}

function recordSyncAudit(entry = {}) {
    const store = require('./local-store');
    const cfg = loadCloudConfig();
    const id = `sync-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    store.put('sync_audit', id, { id, username: cfg.username || '', createdAt: Date.now(), ...entry }, { noChangeLog: true });
    const rows = store.list('sync_audit').sort((a, b) => Number(b.value?.createdAt || 0) - Number(a.value?.createdAt || 0));
    for (const row of rows.slice(100)) store.remove('sync_audit', row.entity_id, { noChangeLog: true });
}

function listSyncAudits(limit = 50) {
    const store = require('./local-store');
    const cfg = loadCloudConfig();
    const space = getStatus().syncSpaceId;
    return store.list('sync_audit').map((row) => row.value)
        .filter((item) => (space && item.syncSpaceId ? item.syncSpaceId === space : item.username === cfg.username))
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .slice(0, Math.min(Math.max(Number(limit) || 50, 1), 100));
}

async function syncAll() {
    if (!isLoggedIn()) throw new Error("未配置云端服务或未登录");
    const cryptoStatus = require('./sync-crypto').status();
    if (cryptoStatus.locked) throw new Error('请先创建或导入恢复密钥以启用端到端加密同步');
    const result = await require('./cloud-sync-v2').sync();
    saveCloudConfig({ ...loadCloudConfig(), lastSyncAt: Date.now() });
    return { summary: { protocolVersion: 2, ...result } };
}

// 防抖同步（本地数据变更后触发上传）
let _debounceTimers = {};
function triggerSync(type, delayMs = 3000) {
    if (_writingFromCloud) return;
    if (!isLoggedIn() || require('./sync-crypto').status().locked) return;
    require('./cloud-sync-v2').schedule(delayMs);
}

// 定时轮询云端状态，检测远端数据变更
let _baselineInitialized = false;

async function checkRemoteUpdates() {
    if (!isLoggedIn() || _syncInProgress) return;

    try {
        const remoteStatus = await fetchRemoteStatus();
        if (!remoteStatus) return;

        // 首次轮询仅记录基线时间戳，不触发拉取
        if (!_baselineInitialized) {
            for (const [type, remoteTs] of Object.entries(remoteStatus)) {
                _lastRemoteUpdatedAt[type] = remoteTs;
            }
            _baselineInitialized = true;
            return;
        }

        const updatedTypes = [];
        for (const [type, remoteTs] of Object.entries(remoteStatus)) {
            const localTs = _lastRemoteUpdatedAt[type] || 0;
            if (remoteTs > localTs) {
                updatedTypes.push(type);
            }
        }

        if (updatedTypes.length === 0) return;

        _syncInProgress = true;
        for (const type of updatedTypes) {
            if (DATA_TYPE_WRITERS[type]) {
                try {
                    await pullDataType(type);
                } catch (e) {
                    console.error(`[cloud-sync] 拉取远端更新失败(${type}):`, e.message);
                }
            }
        }
        saveCloudConfig({ ...loadCloudConfig(), lastSyncAt: Date.now() });
        _syncInProgress = false;
    } catch (e) {
        console.error("[cloud-sync] 轮询状态失败:", e.message);
    }
}

function startPolling(intervalMs = 30000) {
    stopPolling();
    if (!isLoggedIn() || require('./sync-crypto').status().locked) return;
    require('./cloud-sync-v2').startPolling(intervalMs);
}

function stopPolling() {
    try { require('./cloud-sync-v2').stopPolling(); } catch {}
    if (_pollInterval) {
        clearInterval(_pollInterval);
        _pollInterval = null;
    }
}

function getStatus() {
    const cfg = loadCloudConfig();
    const localStore = require('./local-store');
    const cryptoStatus = require('./sync-crypto').status();
    const v2Status = cryptoStatus.locked ? {} : require('./cloud-sync-v2').status();
    return {
        loggedIn: isLoggedIn(),
        username: cfg.username,
        role: cfg.role,
        url: cfg.url,
        lastSyncAt: cfg.lastSyncAt,
        enabled: cfg.enabled,
        syncing: _syncInProgress || Boolean(v2Status.syncing),
        protocolVersion: 2,
        deviceId: localStore.getMeta('device_id'),
        locked: cryptoStatus.locked,
        keyId: cryptoStatus.keyId,
        conflictCount: localStore.conflicts(v2Status.syncSpaceId).length,
        pendingCount: v2Status.pendingCount || 0,
        syncSpaceId: v2Status.syncSpaceId || '',
        cursor: v2Status.cursor || 0,
        lastError: v2Status.lastError || '',
    };
}

async function refreshStatus() {
    if (!isLoggedIn()) throw new Error('未配置云端服务或未登录');
    const cryptoStatus = require('./sync-crypto').status();
    const remote = cryptoStatus.locked ? null : await require('./cloud-sync-v2').remoteStatus();
    return { ...getStatus(), remote, overview: getDataOverview(), syncAudits: listSyncAudits(50) };
}

async function forcePullAll() {
    if (!isLoggedIn()) throw new Error('未配置云端服务或未登录');
    if (require('./sync-crypto').status().locked) throw new Error('请先创建或导入恢复密钥');
    const result = await require('./cloud-sync-v2').forcePull();
    saveCloudConfig({ ...loadCloudConfig(), lastSyncAt: Date.now() });
    return result;
}

// --- 管理员 API ---

async function getUsers() {
    return cloudRequest("GET", "/api/admin/users");
}

async function createUser(data) {
    return cloudRequest("POST", "/api/admin/users", data);
}

async function updateUser(id, data) {
    return cloudRequest("PUT", `/api/admin/users/${id}`, data);
}

async function deleteUser(id) {
    return cloudRequest("DELETE", `/api/admin/users/${id}`);
}

async function approveUser(id) {
    return cloudRequest("PUT", `/api/admin/users/${id}/approve`);
}

// --- 服务器设置 ---

async function getServerSettings() {
    return cloudRequest("GET", "/api/admin/settings");
}

async function updateServerSettings(data) {
    return cloudRequest("PUT", "/api/admin/settings", data);
}

// --- TOTP 两步验证 ---

async function totpSetup() {
    return cloudRequest("POST", "/api/auth/totp/setup");
}

async function totpEnable(data) {
    return cloudRequest("POST", "/api/auth/totp/enable", data);
}

async function totpDisable(data) {
    return cloudRequest("POST", "/api/auth/totp/disable", data);
}

module.exports = {
    loadCloudConfig,
    saveCloudConfig,
    getCloudConfig,
    reloadConfig,
    refreshAccessToken,
    isLoggedIn,
    login,
    register,
    logout,
    getStatus,
    refreshStatus,
    forcePullAll,
    syncAll,
    syncDataType,
    pullDataType,
    triggerSync,
    registerDataType,
    applyStoredType,
    onDataUpdated,
    startPolling,
    stopPolling,
    checkRemoteUpdates,
    getUsers,
    createUser,
    updateUser,
    deleteUser,
    approveUser,
    getServerSettings,
    updateServerSettings,
    getDataOverview,
    recordSyncAudit,
    listSyncAudits,
    totpSetup,
    totpEnable,
    totpDisable,
};
