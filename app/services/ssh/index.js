const fs = require("fs");
const path = require("path");
const net = require("net");
const dns = require("dns");
const { Client } = require("ssh2");
const localStore = require('../local-store');

const SENSITIVE_FIELDS = ["password", "passphrase"];
const PORTABLE_SECRET_PREFIX = "ranpak-secret-v1:";
const DEFAULT_KEEPALIVE_INTERVAL = 15000;
const IMPORT_COLLECTION_KEYS = ["data", "items", "profiles", "servers", "list", "records"];
const IP_V4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/;
const IP_V6_REGEX = /^[\da-fA-F:]+$/;
const MEDIA_RESOLUTIONS = new Set(["source", "1080", "720", "480", "360", "custom"]);
const MEDIA_BITRATE_MODES = new Set(["source", "auto", "custom"]);
const MEDIA_HLS_PLAYERS = new Set(["internal", "auto", "potplayer", "vlc", "mpv", "mpc-be", "mpc-hc"]);

function normalizeMediaPreferences(value = {}) {
    const resolution = MEDIA_RESOLUTIONS.has(String(value.resolution)) ? String(value.resolution) : "source";
    const bitrateMode = MEDIA_BITRATE_MODES.has(String(value.bitrateMode)) ? String(value.bitrateMode) : "source";
    return {
        resolution,
        customHeight: Math.max(144, Math.min(4320, Math.round(Number(value.customHeight) || 480))),
        bitrateMode,
        customBitrateKbps: Math.max(128, Math.min(50000, Math.round(Number(value.customBitrateKbps) || 1000))),
        hlsPlayer: MEDIA_HLS_PLAYERS.has(String(value.hlsPlayer)) ? String(value.hlsPlayer) : "internal",
    };
}

function normalizePort(value, label) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${label} 必须是 1-65535 之间的端口`);
    }
    return port;
}

function cleanText(value) {
    return String(value || "").trim();
}

function maskSecret(value) {
    if (!value) return "";
    return "******";
}

function nowIso() {
    return new Date().toISOString();
}

function fileNameFromRemote(remotePath) {
    return path.posix.basename(String(remotePath || "").replace(/\\/g, "/")) || "download";
}

function tempFileNameFromRemote(remotePath) {
    let filename = fileNameFromRemote(remotePath)
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
        .replace(/[. ]+$/g, "_");
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)) filename = `_${filename}`;
    return filename || "download";
}

function createShellId() {
    return `shell-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

function createFolderId() {
    return `folder-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

function createProfileId() {
    return `ssh-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

function createRemoteImportSourceId() {
    return `ssh-import-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

/** 生成密钥条目唯一 ID */
function createPrivateKeyId() {
    return `key-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

/** 判断主机地址是否为 IP（非域名） */
function isIpAddress(host) {
    return IP_V4_REGEX.test(host) || IP_V6_REGEX.test(host);
}

/** 异步解析域名为 IP 地址，失败返回空字符串 */
async function resolveDomainIp(host) {
    try {
        const lookup = dns.promises.lookup(host);
        const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 1500));
        const result = await Promise.race([lookup, timeout]);
        const address = result?.address;
        return address || "";
    } catch {
        return "";
    }
}

/** 将解析 IP 标记写入/更新备注内容 */
function updateRemarkWithIp(remark, ip) {
    const tag = `[解析IP: ${ip}]`;
    const cleaned = String(remark || "").replace(/\[解析IP: [^\]]*\]\s*/g, "").trim();
    return cleaned ? `${cleaned} ${tag}` : tag;
}

function hasOwnValue(source, keys) {
    return keys.some((key) => Object.prototype.hasOwnProperty.call(source || {}, key));
}

function firstValue(source, keys) {
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(source || {}, key)) return source[key];
    }
    return "";
}

function parseHeaders(rows) {
    if (!rows) return {};
    if (!Array.isArray(rows) && typeof rows === "object") return rows;
    const headers = {};
    for (const row of rows || []) {
        if (row?.enabled === false) continue;
        const key = cleanText(row?.key);
        if (!key) continue;
        headers[key] = String(row?.value ?? "");
    }
    return headers;
}

function isProbablyBinary(buffer) {
    if (!buffer?.length) return false;
    if (buffer.includes(0)) return true;
    const text = buffer.toString("utf-8");
    // 抽样可能刚好截断最后一个 UTF-8 多字节字符，忽略末尾单个替换符以免误判。
    if (text.replace(/\uFFFD$/, "").includes("\uFFFD")) return true;
    let controlBytes = 0;
    for (const byte of buffer) {
        if (byte < 32 && ![8, 9, 10, 12, 13].includes(byte)) controlBytes += 1;
    }
    return controlBytes / buffer.length > 0.08;
}

function extractImportRows(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== "object") return [];
    for (const key of IMPORT_COLLECTION_KEYS) {
        if (Array.isArray(payload[key])) return payload[key];
    }
    return Object.values(payload).every((item) => item && typeof item === "object")
        ? Object.values(payload)
        : [];
}

class SshRuntime {
    constructor(options = {}) {
        this.configPath = options.configPath;
        this.safeStorage = options.safeStorage;
        this.onShellData = typeof options.onShellData === "function" ? options.onShellData : () => {};
        this.onTransferProgress = typeof options.onTransferProgress === "function" ? options.onTransferProgress : () => {};
        this.onSessionClosed = typeof options.onSessionClosed === "function" ? options.onSessionClosed : () => {};
        this.transfers = new Map();
        this.sessions = new Map();
        this.tunnels = new Map();
        this.nextTunnelId = 1;
        this.migratePortableSecrets();
    }

    ensureEncryptionAvailable() {
        if (!this.safeStorage?.isEncryptionAvailable?.()) {
            throw new Error("当前系统不支持凭据加密，已拒绝保存 SSH 敏感信息");
        }
    }

    encrypt(value) {
        const text = String(value || "");
        if (!text) return "";
        return PORTABLE_SECRET_PREFIX + Buffer.from(text, "utf8").toString("base64");
    }

    decrypt(value) {
        const text = String(value || "");
        if (!text) return "";
        if (text.startsWith(PORTABLE_SECRET_PREFIX)) {
            return Buffer.from(text.slice(PORTABLE_SECRET_PREFIX.length), "base64").toString("utf8");
        }
        this.ensureEncryptionAvailable();
        try {
            return this.safeStorage.decryptString(Buffer.from(text, "base64"));
        } catch {
            throw new Error("SSH 凭据仍使用其他设备的本地密钥加密。请先在原设备升级并完成一次同步，然后在本机执行强制同步；也可以重新输入该连接的凭据。");
        }
    }

    migratePortableSecrets() {
        if (localStore.getMeta("ssh_portable_secrets_v1") === "done") return { migrated: 0, failed: 0 };
        let migrated = 0;
        let failed = 0;
        const migrateValue = (value) => {
            const text = String(value || "");
            if (!text || text.startsWith(PORTABLE_SECRET_PREFIX)) return text;
            try { migrated += 1; return this.encrypt(this.safeStorage.decryptString(Buffer.from(text, "base64"))); }
            catch { failed += 1; return text; }
        };
        for (const row of localStore.list("ssh_profile")) {
            const profile = row.value;
            for (const field of SENSITIVE_FIELDS) if (profile.secrets?.[field]) profile.secrets[field] = migrateValue(profile.secrets[field]);
            for (const hop of profile.jumpHosts || []) for (const field of SENSITIVE_FIELDS) if (hop.secrets?.[field]) hop.secrets[field] = migrateValue(hop.secrets[field]);
            localStore.put("ssh_profile", row.entity_id, profile);
        }
        for (const row of localStore.list("ssh_private_key")) {
            const key = row.value;
            if (key.content) key.content = migrateValue(key.content);
            if (key.password) key.password = migrateValue(key.password);
            localStore.put("ssh_private_key", row.entity_id, key);
        }
        if (!failed) localStore.setMeta("ssh_portable_secrets_v1", "done");
        else localStore.setMeta("ssh_portable_secrets_v1_errors", String(failed));
        return { migrated, failed };
    }

    readStore() {
        return {
            profiles: localStore.list('ssh_profile').map(row=>row.value),
            folders: localStore.list('ssh_folder').map(row=>row.value),
            remoteImportSources: localStore.list('ssh_import_source').map(row=>row.value),
            privates: localStore.list('ssh_private_key').map(row=>row.value),
            presetCommands: localStore.list('ssh_preset_command').map(row=>row.value),
        };
    }

    writeStore(store) {
        const normalized = {
            ...store,
            profiles: Array.isArray(store?.profiles) ? store.profiles : [],
            folders: Array.isArray(store?.folders) ? store.folders : [],
            remoteImportSources: Array.isArray(store?.remoteImportSources) ? store.remoteImportSources : [],
            privates: Array.isArray(store?.privates) ? store.privates : [],
            presetCommands: Array.isArray(store?.presetCommands) ? store.presetCommands : [],
        };
        localStore.transaction(()=>{
            localStore.replaceType('ssh_profile', normalized.profiles, item=>item.id);
            localStore.replaceType('ssh_folder', normalized.folders, item=>item.id);
            localStore.replaceType('ssh_import_source', normalized.remoteImportSources, item=>item.id);
            localStore.replaceType('ssh_private_key', normalized.privates, item=>item.id);
            localStore.replaceType('ssh_preset_command', normalized.presetCommands, item=>item.id);
        });

        return normalized;
    }

    normalizeJumpHost(hop = {}, currentHop = null) {
        const host = cleanText(hop.host);
        const username = cleanText(hop.username);
        if (!host) throw new Error("跳板机 Host 不能为空");
        if (!username) throw new Error("跳板机用户名不能为空");
        const normalized = {
            id: cleanText(currentHop?.id) || createProfileId(),
            host,
            port: normalizePort(hop.port || currentHop?.port || 22, "跳板机端口"),
            username,
            privateKeyName: cleanText(hop.privateKeyName ?? currentHop?.privateKeyName),
            privateKeyPath: cleanText(hop.privateKeyPath),
            secrets: { ...(currentHop?.secrets || {}) },
        };
        for (const field of SENSITIVE_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(hop, field)) {
                const value = String(hop[field] || "");
                if (value || !currentHop?.secrets?.[field]) {
                    normalized.secrets[field] = this.encrypt(value);
                }
            }
        }
        return normalized;
    }

    normalizeProfile(profile = {}, current = null) {
        const id = cleanText(profile.id) || cleanText(current?.id) || createProfileId();
        const name = cleanText(profile.name);
        const host = cleanText(profile.host);
        const username = cleanText(profile.username);
        if (!name) throw new Error("连接名称不能为空");
        if (!host) throw new Error("Host 不能为空");
        if (!username) throw new Error("用户名不能为空");

        const rawJumpHosts = Array.isArray(profile.jumpHosts) ? profile.jumpHosts : [];
        const currentJumpHosts = Array.isArray(current?.jumpHosts) ? current.jumpHosts : [];
        const jumpHosts = rawJumpHosts.map((h) => {
            if (h?.sourceMode === 'existing' || (h?.sourceMode !== 'manual' && cleanText(h?.sourceProfileId))) {
                const sourceId = cleanText(h.sourceProfileId);
                if (!sourceId) throw new Error("请选择跳板机的已有服务器");
                if (sourceId === id) throw new Error("不能选择当前连接作为跳板机");
                this.getStoredProfile(sourceId);
                return {
                    id: currentJumpHosts.find(item => item.id === h.id)?.id || createProfileId(),
                    sourceProfileId: sourceId,
                };
            }
            const previous = cleanText(h?.id)
                ? currentJumpHosts.find(item => item.id === h.id)
                : currentJumpHosts.find(item => !item.id && item.host === cleanText(h?.host)
                    && item.username === cleanText(h?.username) && item.port === (h?.port || 22));
            return this.normalizeJumpHost(h, previous?.sourceProfileId ? null : previous || null);
        });
        this.validateJumpHostReferences({ id, jumpHosts });

        const normalized = {
            id,
            name,
            folderId: cleanText(profile.folderId ?? current?.folderId),
            host,
            port: normalizePort(profile.port || current?.port || 22, "SSH 端口"),
            username,
            remark: cleanText(profile.remark ?? current?.remark),
            privateKeyPath: cleanText(profile.privateKeyPath),
            privateKeyName: cleanText(profile.privateKeyName ?? current?.privateKeyName),
            keepaliveInterval: Math.max(0, Number(profile.keepaliveInterval ?? current?.keepaliveInterval ?? DEFAULT_KEEPALIVE_INTERVAL)),
            mediaPreferences: normalizeMediaPreferences(profile.mediaPreferences ?? current?.mediaPreferences),
            jumpHosts,
            createdAt: current?.createdAt || nowIso(),
            updatedAt: nowIso(),
            secrets: { ...(current?.secrets || {}) },
        };
        for (const field of SENSITIVE_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(profile, field)) {
                const value = String(profile[field] || "");
                if (value || !current?.secrets?.[field]) {
                    normalized.secrets[field] = this.encrypt(value);
                }
            }
        }
        return normalized;
    }

    validateJumpHostReferences(profile) {
        if (!(profile.jumpHosts || []).some(hop => hop.sourceProfileId)) return;
        const profiles = new Map((this.readStore().profiles || []).map(item => [item.id, item]));
        profiles.set(profile.id, profile);
        const visiting = new Set();
        const visited = new Set();
        const visit = (entry) => {
            if (visiting.has(entry.id)) throw new Error("跳板机服务器配置存在循环引用");
            if (visited.has(entry.id)) return;
            visiting.add(entry.id);
            for (const hop of entry.jumpHosts || []) {
                if (!hop.sourceProfileId) continue;
                const source = profiles.get(hop.sourceProfileId);
                if (!source) throw new Error(`关联的跳板机服务器不存在，请重新选择：${hop.sourceProfileId}`);
                visit(source);
            }
            visiting.delete(entry.id);
            visited.add(entry.id);
        };
        visit(profile);
    }

    resolveJumpHosts(profile) {
        this.validateJumpHostReferences(profile);
        return (profile.jumpHosts || []).map(hop => hop.sourceProfileId
            ? this.getStoredProfile(hop.sourceProfileId)
            : hop);
    }

    publicJumpHost(hop = {}) {
        if (hop.sourceProfileId) {
            const source = (this.readStore().profiles || []).find(item => item.id === hop.sourceProfileId);
            return {
                id: hop.id || "",
                sourceProfileId: hop.sourceProfileId,
                sourceMissing: !source,
                host: source?.host || "",
                port: source?.port || 22,
                username: source?.username || "",
            };
        }
        return {
            id: hop.id || "",
            host: hop.host || "",
            port: hop.port || 22,
            username: hop.username || "",
            privateKeyName: hop.privateKeyName || "",
            privateKeyPath: hop.privateKeyPath || "",
            hasPassword: Boolean(hop.secrets?.password),
            hasPassphrase: Boolean(hop.secrets?.passphrase),
            password: maskSecret(hop.secrets?.password),
            passphrase: maskSecret(hop.secrets?.passphrase),
        };
    }

    publicProfile(profile = {}) {
        const session = this.sessions.get(profile.id);
        return {
            id: profile.id,
            name: profile.name,
            folderId: profile.folderId || "",
            host: profile.host,
            port: profile.port,
            username: profile.username,
            remark: profile.remark || "",
            privateKeyPath: profile.privateKeyPath || "",
            privateKeyName: profile.privateKeyName || "",
            keepaliveInterval: profile.keepaliveInterval,
            mediaPreferences: normalizeMediaPreferences(profile.mediaPreferences),
            jumpHosts: (profile.jumpHosts || []).map((h) => this.publicJumpHost(h)),
            hasPassword: Boolean(profile.secrets?.password),
            hasPassphrase: Boolean(profile.secrets?.passphrase),
            password: maskSecret(profile.secrets?.password),
            passphrase: maskSecret(profile.secrets?.passphrase),
            createdAt: profile.createdAt,
            updatedAt: profile.updatedAt,
            status: session?.status || "disconnected",
            error: session?.error || "",
            connectedAt: session?.connectedAt || "",
        };
    }

    listProfiles() {
        const store = this.readStore();
        return (store.profiles || []).map((profile) => this.publicProfile(profile));
    }

    listFolders() {
        const store = this.readStore();
        return (store.folders || []).map((folder) => ({
            id: folder.id,
            name: folder.name,
            parentId: folder.parentId || "",
            createdAt: folder.createdAt,
            updatedAt: folder.updatedAt,
        }));
    }

    saveFolder(folder = {}) {
        const store = this.readStore();
        const folders = Array.isArray(store.folders) ? store.folders : [];
        const id = cleanText(folder.id) || createFolderId();
        const name = cleanText(folder.name);
        const parentId = cleanText(folder.parentId);
        if (!name) throw new Error("文件夹名称不能为空");
        if (parentId && !folders.some((item) => item.id === parentId)) throw new Error("父文件夹不存在");
        if (parentId === id) throw new Error("父文件夹不能是自身");
        const current = folders.find((item) => item.id === id);
        const duplicated = folders.find((item) => item.parentId === parentId && item.name === name && item.id !== id);
        if (duplicated) throw new Error("同级文件夹名称已存在");
        const nextFolder = {
            id,
            name,
            parentId,
            createdAt: current?.createdAt || nowIso(),
            updatedAt: nowIso(),
        };
        const index = folders.findIndex((item) => item.id === id);
        if (index >= 0) folders.splice(index, 1, nextFolder);
        else folders.push(nextFolder);
        this.writeStore({ ...store, folders });
        return nextFolder;
    }

    async deleteFolder(input) {
        const payload = input && typeof input === "object" ? input : { id: input };
        const folderId = cleanText(payload.id);
        if (!folderId) throw new Error("文件夹 ID 不能为空");
        const store = this.readStore();
        const folders = Array.isArray(store.folders) ? store.folders : [];
        const profiles = Array.isArray(store.profiles) ? store.profiles : [];
        if (!folders.some((folder) => folder.id === folderId)) throw new Error("文件夹不存在");

        const folderIds = new Set([folderId]);
        let changed = true;
        while (changed) {
            changed = false;
            for (const folder of folders) {
                if (folderIds.has(folder.parentId) && !folderIds.has(folder.id)) {
                    folderIds.add(folder.id);
                    changed = true;
                }
            }
        }
        const affectedProfiles = profiles.filter((profile) => folderIds.has(profile.folderId));
        const nonEmpty = folderIds.size > 1 || affectedProfiles.length > 0;
        if (nonEmpty && !payload.recursive) {
            throw new Error("文件夹非空，需要确认递归删除");
        }

        await Promise.all(affectedProfiles.map((profile) => this.disconnect(profile.id)));
        this.writeStore({
            ...store,
            folders: folders.filter((folder) => !folderIds.has(folder.id)),
            profiles: profiles.filter((profile) => !folderIds.has(profile.folderId)),
        });
        return this.listFolders();
    }

    /**
     * 拖拽移动节点：支持文件夹/连接的重新归类和排序
     * @param {object} payload - { type: 'folder'|'profile', id, targetParentId, afterId?, afterType? }
     */
    moveNode(payload = {}) {
        const type = cleanText(payload.type);
        const id = cleanText(payload.id);
        const targetParentId = cleanText(payload.targetParentId);
        if (!type || !id) throw new Error("移动参数不完整");
        if (!["folder", "profile"].includes(type)) throw new Error("节点类型不支持");

        const store = this.readStore();
        const folders = Array.isArray(store.folders) ? store.folders : [];
        const profiles = Array.isArray(store.profiles) ? store.profiles : [];

        if (targetParentId && !folders.some((f) => f.id === targetParentId)) {
            throw new Error("目标文件夹不存在");
        }

        if (type === "folder") {
            const folder = folders.find((f) => f.id === id);
            if (!folder) throw new Error("文件夹不存在");
            if (targetParentId === id) throw new Error("不能移动到自身");
            if (this.isDescendantFolder(folders, targetParentId, id)) {
                throw new Error("不能移动到自己的子文件夹中");
            }
            folder.parentId = targetParentId;
            folder.updatedAt = nowIso();
            const siblings = folders.filter((f) => (f.parentId || "") === targetParentId && f.id !== id);
            const sortOrder = this.calcSortOrder(siblings, folders, payload.afterId, payload.afterType);
            folder.sortOrder = sortOrder;
        } else {
            const profile = profiles.find((p) => p.id === id);
            if (!profile) throw new Error("连接不存在");
            profile.folderId = targetParentId;
            profile.updatedAt = nowIso();
            const siblingProfiles = profiles.filter((p) => (p.folderId || "") === targetParentId && p.id !== id);
            const sortOrder = this.calcSortOrder(siblingProfiles, profiles, payload.afterId, payload.afterType);
            profile.sortOrder = sortOrder;
        }

        this.writeStore({ ...store, folders, profiles });
        return { ok: true };
    }

    /** 检查 candidateId 是否是 targetId 的后代文件夹 */
    isDescendantFolder(folders, candidateId, targetId) {
        if (!candidateId || !targetId) return false;
        let cursor = folders.find((f) => f.id === candidateId);
        while (cursor) {
            if (cursor.parentId === targetId) return true;
            cursor = folders.find((f) => f.id === cursor.parentId);
        }
        return false;
    }

    /** 根据 afterId 计算新的 sortOrder 值 */
    calcSortOrder(siblings, allItems, afterId, afterType) {
        if (!afterId) return 0;
        const afterItem = allItems.find((item) => item.id === afterId);
        if (!afterItem) return (siblings.length + 1) * 1000;
        const afterOrder = afterItem.sortOrder ?? 0;
        const sorted = [...siblings].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        const afterIndex = sorted.findIndex((item) => item.id === afterId);
        if (afterIndex < 0) return afterOrder + 1000;
        const nextItem = sorted[afterIndex + 1];
        if (!nextItem) return afterOrder + 1000;
        return Math.round((afterOrder + (nextItem.sortOrder ?? 0)) / 2);
    }

    getStoredProfile(id) {
        const store = this.readStore();
        const profile = (store.profiles || []).find((item) => item.id === id);
        if (!profile) throw new Error("SSH 连接配置不存在");
        return profile;
    }

    /** 获取连接认证信息，优先使用应用内密钥，回退到本地文件路径 */
    getAuthOptions(entry) {
        const auth = {};
        const password = this.decrypt(entry.secrets?.password);
        const passphrase = this.decrypt(entry.secrets?.passphrase);
        if (password) auth.password = password;
        if (passphrase) auth.passphrase = passphrase;
        if (entry.privateKeyName) {
            const store = this.readStore();
            const keyEntry = (store.privates || []).find((k) => k.name === entry.privateKeyName);
            if (keyEntry) {
                const content = this.decrypt(keyEntry.content);
                if (content) auth.privateKey = content;
                const keyPass = this.decrypt(keyEntry.password);
                if (keyPass && !auth.passphrase) auth.passphrase = keyPass;
            }
        } else if (entry.privateKeyPath) {
            auth.privateKey = fs.readFileSync(entry.privateKeyPath, "utf-8");
        }
        return auth;
    }

    getProfileAuth(profile) {
        return this.getAuthOptions(profile);
    }

    /** 保存连接配置，当 host 为域名时自动解析 IP 写入备注 */
    async saveProfile(profile = {}) {
        const store = this.readStore();
        const profiles = Array.isArray(store.profiles) ? store.profiles : [];
        const folderId = cleanText(profile.folderId);
        if (folderId && !(store.folders || []).some((folder) => folder.id === folderId)) {
            throw new Error("连接所属文件夹不存在");
        }
        const id = cleanText(profile.id);
        const current = id ? profiles.find((item) => item.id === id) : null;
        const normalized = this.normalizeProfile(profile, current);
        if (!isIpAddress(normalized.host)) {
            const ip = await resolveDomainIp(normalized.host);
            if (ip) normalized.remark = updateRemarkWithIp(normalized.remark, ip);
        }
        const index = profiles.findIndex((item) => item.id === normalized.id);
        if (index >= 0) profiles.splice(index, 1, normalized);
        else profiles.push(normalized);
        this.writeStore({ ...store, profiles });
        return this.publicProfile(normalized);
    }

    saveMediaPreferences(profileId, preferences = {}) {
        const store = this.readStore();
        const profiles = Array.isArray(store.profiles) ? store.profiles : [];
        const profile = profiles.find((item) => item.id === cleanText(profileId));
        if (!profile) throw new Error("SSH 连接配置不存在");
        profile.mediaPreferences = normalizeMediaPreferences(preferences);
        profile.updatedAt = nowIso();
        this.writeStore({ ...store, profiles });
        return profile.mediaPreferences;
    }

    uniqueProfileName(name, profileId, profiles) {
        const baseName = cleanText(name) || "SSH 连接";
        if (!profiles.some((item) => item.name === baseName && item.id !== profileId)) return baseName;
        let index = 2;
        let candidate = `${baseName} (${index})`;
        while (profiles.some((item) => item.name === candidate && item.id !== profileId)) {
            index += 1;
            candidate = `${baseName} (${index})`;
        }
        return candidate;
    }

    /** 标准化导入的连接配置，映射各种字段别名 */
    normalizeImportedProfile(raw = {}, current = null, folderId = "") {
        const host = cleanText(firstValue(raw, ["ip", "host", "hostname", "address"]));
        const username = cleanText(firstValue(raw, ["username", "user", "account", "loginUser"]));
        const payload = {
            id: current?.id || "",
            name: cleanText(firstValue(raw, ["name", "label", "title"])) || host,
            folderId: cleanText(firstValue(raw, ["folderId", "groupId"])) || folderId || current?.folderId || "",
            host,
            port: firstValue(raw, ["port", "sshPort"]) || current?.port || 22,
            username,
            remark: cleanText(firstValue(raw, ["remark", "note", "memo", "description"])) || current?.remark || "",
            privateKeyPath: cleanText(firstValue(raw, ["privateKeyPath", "keyPath"])) || current?.privateKeyPath || "",
            privateKeyName: cleanText(firstValue(raw, ["private", "privateKeyName", "keyName"])) || current?.privateKeyName || "",
            keepaliveInterval: firstValue(raw, ["keepaliveInterval", "keepAliveInterval"]) || current?.keepaliveInterval || DEFAULT_KEEPALIVE_INTERVAL,
        };
        if (hasOwnValue(raw, ["password", "pass"])) payload.password = firstValue(raw, ["password", "pass"]);
        if (hasOwnValue(raw, ["passphrase", "privateKeyPassphrase"])) payload.passphrase = firstValue(raw, ["passphrase", "privateKeyPassphrase"]);
        return payload;
    }

    normalizeRemoteImportSource(source = {}, current = null) {
        const id = cleanText(source.id) || cleanText(current?.id) || createRemoteImportSourceId();
        const name = cleanText(source.name);
        const url = cleanText(source.url);
        const method = cleanText(source.method || current?.method || "GET").toUpperCase();
        if (!name) throw new Error("远端导入名称不能为空");
        if (!/^https?:\/\//i.test(url)) throw new Error("远端 URL 必须以 http:// 或 https:// 开头");
        const allowedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
        if (!allowedMethods.has(method)) throw new Error("请求方式不支持");
        return {
            id,
            name,
            url,
            method,
            folderId: cleanText(source.folderId ?? current?.folderId),
            headers: Array.isArray(source.headers)
                ? source.headers.map((header) => ({
                    enabled: header?.enabled !== false,
                    key: cleanText(header?.key),
                    value: String(header?.value ?? ""),
                })).filter((header) => header.key)
                : [],
            body: String(source.body ?? current?.body ?? ""),
            createdAt: current?.createdAt || nowIso(),
            updatedAt: nowIso(),
            lastSyncAt: current?.lastSyncAt || "",
            lastSyncResult: current?.lastSyncResult || null,
        };
    }

    publicRemoteImportSource(source = {}) {
        return {
            id: source.id,
            name: source.name,
            url: source.url,
            method: source.method || "GET",
            folderId: source.folderId || "",
            headers: Array.isArray(source.headers) ? source.headers : [],
            body: source.body || "",
            createdAt: source.createdAt,
            updatedAt: source.updatedAt,
            lastSyncAt: source.lastSyncAt || "",
            lastSyncResult: source.lastSyncResult || null,
        };
    }

    listRemoteImportSources() {
        const store = this.readStore();
        return (store.remoteImportSources || []).map((source) => this.publicRemoteImportSource(source));
    }

    saveRemoteImportSource(source = {}) {
        const store = this.readStore();
        const sources = Array.isArray(store.remoteImportSources) ? store.remoteImportSources : [];
        const id = cleanText(source.id);
        const current = id ? sources.find((item) => item.id === id) : null;
        const normalized = this.normalizeRemoteImportSource(source, current);
        const duplicated = sources.find((item) => item.name === normalized.name && item.id !== normalized.id);
        if (duplicated) throw new Error("远端导入名称已存在");
        const index = sources.findIndex((item) => item.id === normalized.id);
        if (index >= 0) sources.splice(index, 1, normalized);
        else sources.push(normalized);
        this.writeStore({ ...store, remoteImportSources: sources });
        return this.publicRemoteImportSource(normalized);
    }

    deleteRemoteImportSource(id) {
        const sourceId = cleanText(id);
        if (!sourceId) throw new Error("远端导入 ID 不能为空");
        const store = this.readStore();
        const sources = (store.remoteImportSources || []).filter((item) => item.id !== sourceId);
        this.writeStore({ ...store, remoteImportSources: sources });
        return sources.map((source) => this.publicRemoteImportSource(source));
    }

    importFromParsedJson(parsed, folderId = "") {
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.privates)) {
            for (const rawKey of parsed.privates) {
                const keyName = cleanText(rawKey?.name);
                const keyContent = cleanText(rawKey?.private || rawKey?.content);
                if (!keyName || !keyContent) continue;
                try {
                    this.savePrivateKey({ name: keyName, content: keyContent, password: cleanText(rawKey?.password || rawKey?.passphrase) });
                } catch { /* 同名密钥已存在则跳过 */ }
            }
        }

        const store = this.readStore();
        const profiles = Array.isArray(store.profiles) ? store.profiles : [];
        const folders = Array.isArray(store.folders) ? store.folders : [];
        const resolvedFolderId = cleanText(folderId);
        if (resolvedFolderId && !folders.some((folder) => folder.id === resolvedFolderId)) {
            throw new Error("导入目标文件夹不存在");
        }

        const importedFolderIds = new Map();
        const folderRows = [];
        const importedFolders = parsed && typeof parsed === "object" && Array.isArray(parsed.folders)
            ? parsed.folders
            : [];
        const result = {
            total: 0,
            created: 0,
            updated: 0,
            skipped: 0,
            foldersCreated: 0,
            foldersReused: 0,
            errors: [],
            profiles: [],
        };

        const rememberFolder = (rawFolder, actualId) => {
            for (const key of ["id", "folderId", "groupId", "key"]) {
                const sourceId = cleanText(rawFolder?.[key]);
                if (sourceId) importedFolderIds.set(sourceId, actualId);
            }
        };
        const collectFolderProfiles = (rawFolder, actualId) => {
            for (const key of ["profiles", "connections", "servers", "hosts"]) {
                if (Array.isArray(rawFolder[key])) {
                    for (const profile of rawFolder[key]) folderRows.push({ raw: profile, folderId: actualId });
                    break;
                }
            }
        };
        const ensureFolder = (rawFolder, parentId) => {
            const name = cleanText(firstValue(rawFolder, ["name", "label", "title"]));
            if (!name) throw new Error("文件夹缺少 name");
            let folder = folders.find((item) => (item.parentId || "") === parentId && item.name === name);
            if (folder) {
                result.foldersReused += 1;
            } else {
                const timestamp = nowIso();
                folder = {
                    id: createFolderId(),
                    name,
                    parentId,
                    sortOrder: folders.filter((item) => (item.parentId || "") === parentId).length,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                };
                folders.push(folder);
                result.foldersCreated += 1;
            }
            rememberFolder(rawFolder, folder.id);
            return folder.id;
        };
        const collectNestedFolder = (rawFolder, parentId) => {
            if (!rawFolder || typeof rawFolder !== "object") throw new Error("文件夹配置项必须是对象");
            const actualId = ensureFolder(rawFolder, parentId);
            collectFolderProfiles(rawFolder, actualId);
            const children = Array.isArray(rawFolder.folders)
                ? rawFolder.folders
                : (Array.isArray(rawFolder.children) ? rawFolder.children : (Array.isArray(rawFolder.groups) ? rawFolder.groups : []));
            for (const child of children) collectNestedFolder(child, actualId);
            return actualId;
        };

        // 先处理带 parentId 的扁平目录，再递归处理嵌套目录；两种格式可以混用。
        const flatFolders = importedFolders.filter((item) => item && typeof item === "object" && cleanText(item.parentId));
        const resolving = new Set();
        const resolveFlatFolder = (rawFolder) => {
            const sourceId = cleanText(firstValue(rawFolder, ["id", "folderId", "groupId", "key"]));
            if (sourceId && importedFolderIds.has(sourceId)) return importedFolderIds.get(sourceId);
            if (resolving.has(rawFolder)) throw new Error("文件夹 parentId 存在循环引用");
            resolving.add(rawFolder);
            const sourceParentId = cleanText(rawFolder.parentId);
            const sourceParent = importedFolders.find((item) => cleanText(firstValue(item, ["id", "folderId", "groupId", "key"])) === sourceParentId);
            const actualParentId = sourceParent ? resolveFlatFolder(sourceParent) : resolvedFolderId;
            const actualId = ensureFolder(rawFolder, actualParentId);
            collectFolderProfiles(rawFolder, actualId);
            resolving.delete(rawFolder);
            return actualId;
        };
        for (const rawFolder of flatFolders) resolveFlatFolder(rawFolder);
        for (const rawFolder of importedFolders) {
            const sourceId = cleanText(firstValue(rawFolder, ["id", "folderId", "groupId", "key"]));
            if (sourceId && importedFolderIds.has(sourceId)) continue;
            collectNestedFolder(rawFolder, resolvedFolderId);
        }

        const rows = extractImportRows(parsed).map((raw) => ({ raw, folderId: "" })).concat(folderRows);
        if (rows.length === 0 && importedFolders.length === 0) throw new Error("未找到可导入的 SSH 配置数组或文件夹结构");
        result.total = rows.length;
        for (const [index, row] of rows.entries()) {
            try {
                const raw = row.raw;
                if (!raw || typeof raw !== "object") throw new Error("配置项必须是对象");
                const host = cleanText(firstValue(raw, ["ip", "host", "hostname", "address"]));
                if (!host) throw new Error("缺少 ip/host");
                const current = profiles.find((item) => item.host === host) || null;
                const sourceFolderId = cleanText(firstValue(raw, ["folderId", "groupId"]));
                const mappedFolderId = importedFolderIds.get(sourceFolderId) || row.folderId || resolvedFolderId;
                const payload = this.normalizeImportedProfile({ ...raw, folderId: mappedFolderId }, current, mappedFolderId);
                payload.name = this.uniqueProfileName(payload.name, current?.id || "", profiles);
                const normalized = this.normalizeProfile(payload, current);
                const profileIndex = profiles.findIndex((item) => item.id === normalized.id);
                if (profileIndex >= 0) {
                    profiles.splice(profileIndex, 1, normalized);
                    result.updated += 1;
                } else {
                    profiles.push(normalized);
                    result.created += 1;
                }
                result.profiles.push(this.publicProfile(normalized));
            } catch (error) {
                result.skipped += 1;
                result.errors.push({ index, error: error?.message || "导入失败" });
            }
        }

        this.writeStore({ ...store, folders, profiles });
        return result;
    }

    async importProfilesFromRemote(options = {}) {
        const url = cleanText(options.url);
        if (!/^https?:\/\//i.test(url)) throw new Error("远端 URL 必须以 http:// 或 https:// 开头");

        const method = cleanText(options.method || "GET").toUpperCase();
        const allowedMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
        if (!allowedMethods.has(method)) throw new Error("请求方式不支持");

        const headers = parseHeaders(options.headers);
        const body = String(options.body ?? "");
        const requestOptions = { method, headers };
        if (!["GET", "HEAD"].includes(method) && body) requestOptions.body = body;

        const response = await fetch(url, requestOptions);
        const text = await response.text();
        if (!response.ok) throw new Error(`远端请求失败：HTTP ${response.status} ${text.slice(0, 180)}`);

        let parsed;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            throw new Error("远端响应不是合法 JSON");
        }

        return this.importFromParsedJson(parsed, options.folderId);
    }

    importProfilesFromText(options = {}) {
        const text = String(options.text ?? "").trim();
        if (!text) throw new Error("导入文本不能为空");

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new Error("文本内容不是合法 JSON");
        }

        return this.importFromParsedJson(parsed, options.folderId);
    }

    async syncRemoteImportSource(id) {
        const sourceId = cleanText(id);
        if (!sourceId) throw new Error("远端导入 ID 不能为空");
        const store = this.readStore();
        const source = (store.remoteImportSources || []).find((item) => item.id === sourceId);
        if (!source) throw new Error("远端导入配置不存在");
        const result = await this.importProfilesFromRemote(source);
        const nextStore = this.readStore();
        const sources = Array.isArray(nextStore.remoteImportSources) ? nextStore.remoteImportSources : [];
        const index = sources.findIndex((item) => item.id === sourceId);
        if (index >= 0) {
            sources[index] = {
                ...sources[index],
                lastSyncAt: nowIso(),
                lastSyncResult: {
                    total: result.total,
                    created: result.created,
                    updated: result.updated,
                    skipped: result.skipped,
                },
                updatedAt: nowIso(),
            };
            this.writeStore({ ...nextStore, remoteImportSources: sources });
        }
        return result;
    }

    async deleteProfile(id) {
        await this.disconnect(id);
        const store = this.readStore();
        const profiles = (store.profiles || []).filter((item) => item.id !== id);
        this.writeStore({ ...store, profiles });
        return this.listProfiles();
    }

    connectClient(client, options) {
        return new Promise((resolve, reject) => {
            client.once("ready", () => resolve());
            client.once("error", (err) => reject(err));
            client.connect(options);
        });
    }

    forwardOut(client, destHost, destPort) {
        return new Promise((resolve, reject) => {
            client.forwardOut("127.0.0.1", 0, destHost, destPort, (err, stream) => {
                if (err) reject(err);
                else resolve(stream);
            });
        });
    }

    async connect(id) {
        const profile = this.getStoredProfile(id);
        const existing = this.sessions.get(id);
        if (existing?.status === "connected") return this.publicProfile(profile);
        if (existing?.client) existing.client.end();
        if (existing?.hopClients) existing.hopClients.forEach((c) => c.end());

        const jumpHosts = this.resolveJumpHosts(profile);
        const hopClients = [];

        const session = {
            profileId: id,
            client: null,
            hopClients,
            status: "connecting",
            error: "",
            sftp: null,
            shells: new Map(),
            connectedAt: "",
            tcpHandler: null,
        };
        this.sessions.set(id, session);

        const cleanupOnFail = () => {
            hopClients.forEach((c) => { try { c.end(); } catch {} });
            hopClients.length = 0;
        };

        try {
            let prevClient = null;

            for (let i = 0; i < jumpHosts.length; i++) {
                const hop = jumpHosts[i];
                const hopClient = new Client();
                hopClients.push(hopClient);

                const hopOptions = {
                    host: hop.host,
                    port: hop.port || 22,
                    username: hop.username,
                    keepaliveInterval: profile.keepaliveInterval,
                    ...this.getAuthOptions(hop),
                };

                if (prevClient) {
                    const stream = await this.forwardOut(prevClient, hop.host, hop.port || 22);
                    hopOptions.sock = stream;
                    delete hopOptions.host;
                    delete hopOptions.port;
                }

                await this.connectClient(hopClient, hopOptions);
                prevClient = hopClient;
            }

            const finalClient = new Client();
            const finalOptions = {
                host: profile.host,
                port: profile.port,
                username: profile.username,
                keepaliveInterval: profile.keepaliveInterval,
                // Pin this connection's public host key for server-to-server SSH.
                hostVerifier: (key) => { session.hostKey = Buffer.from(key); return true; },
                ...this.getProfileAuth(profile),
            };

            if (prevClient) {
                const stream = await this.forwardOut(prevClient, profile.host, profile.port);
                finalOptions.sock = stream;
                delete finalOptions.host;
                delete finalOptions.port;
            }

            session.client = finalClient;

            finalClient.on("close", () => this.markDisconnected(id, session));
            finalClient.on("end", () => this.markDisconnected(id, session));
            finalClient.on("error", (error) => {
                const current = this.sessions.get(id);
                if (current === session) {
                    current.error = error?.message || "SSH 连接错误";
                    current.status = "error";
                }
            });

            await this.connectClient(finalClient, finalOptions);
            session.status = "connected";
            session.connectedAt = nowIso();
            return this.publicProfile(profile);
        } catch (error) {
            cleanupOnFail();
            session.status = "error";
            session.error = error?.message || "SSH 连接失败";
            throw new Error(session.error);
        }
    }

    async disconnect(id) {
        const session = this.sessions.get(id);
        if (!session) return true;
        session.status = "disconnecting";
        this.stopAllShells(id);
        this.sessions.delete(id);
        for (const [transferId, transfer] of this.transfers) {
            if (transfer.profileId !== id) continue;
            this.cancelTransfer(transferId);
            this.transfers.delete(transferId);
        }
        const tunnelIds = Array.from(this.tunnels.values())
            .filter((tunnel) => tunnel.profileId === id)
            .map((tunnel) => tunnel.id);
        await Promise.allSettled(tunnelIds.map((tunnelId) => this.stopTunnel(tunnelId)));
        if (session.sftp) {
            try { session.sftp.end(); } catch {}
            try { session.sftp.destroy?.(); } catch {}
        }
        if (session.client) {
            try { session.client.end(); } catch {}
        }
        if (session.hopClients) {
            for (let i = session.hopClients.length - 1; i >= 0; i--) {
                try { session.hopClients[i].end(); } catch {}
            }
        }
        await this.onSessionClosed(id);
        return true;
    }

    markDisconnected(id, expectedSession = null) {
        const session = this.sessions.get(id);
        if (!session || (expectedSession && session !== expectedSession)) return;
        if (session.status === "disconnected") return;
        session.status = "disconnected";
        session.sftp = null;
        session.shells?.clear?.();
        if (session.hopClients) {
            session.hopClients.forEach((c) => { try { c.end(); } catch {} });
        }
        const tunnelIds = Array.from(this.tunnels.values())
            .filter((tunnel) => tunnel.profileId === id)
            .map((tunnel) => {
                tunnel.status = "stopped";
                tunnel.error = tunnel.error || "SSH 连接已断开";
                return tunnel.id;
            });
        Promise.allSettled(tunnelIds.map((tunnelId) => this.stopTunnel(tunnelId))).catch(() => {});
        Promise.resolve(this.onSessionClosed(id)).catch(() => {});
    }

    getSession(id) {
        const session = this.sessions.get(id);
        if (!session || session.status !== "connected") throw new Error("SSH 未连接");
        return session;
    }

    appendShellData(profileId, shellId, data) {
        const session = this.sessions.get(profileId);
        if (!session) return;
        const shell = session.shells?.get(shellId);
        if (!shell) return;
        const text = Buffer.isBuffer(data) ? data.toString("utf-8") : String(data || "");
        shell.buffer = `${shell.buffer || ""}${text}`.slice(-50000);
        this.onShellData({ profileId, shellId, data: text });
    }

    async startShell(payload = {}) {
        const profileId = cleanText(payload.profileId);
        let session = this.sessions.get(profileId);
        if (!session || session.status !== "connected") {
            await this.connect(profileId);
            session = this.getSession(profileId);
        }
        const requestedShellId = cleanText(payload.shellId);
        if (requestedShellId) {
            const existing = session.shells.get(requestedShellId);
            if (existing?.stream && !existing.stream.destroyed) {
                return { profileId, shellId: requestedShellId, active: true, buffer: existing.buffer || "" };
            }
        }
        const shellId = requestedShellId || createShellId();
        const cols = Math.max(20, Number(payload.cols || 100));
        const rows = Math.max(8, Number(payload.rows || 30));
        const term = cleanText(payload.term) || "xterm-256color";
        const stream = await new Promise((resolve, reject) => {
            session.client.shell({ term, cols, rows }, (error, shellStream) => {
                if (error) reject(error);
                else resolve(shellStream);
            });
        });
        session.shells.set(shellId, { id: shellId, stream, buffer: "", createdAt: nowIso() });
        stream.on("data", (data) => this.appendShellData(profileId, shellId, data));
        stream.stderr?.on?.("data", (data) => this.appendShellData(profileId, shellId, data));
        stream.on("close", () => {
            const current = this.sessions.get(profileId);
            const shell = current?.shells?.get(shellId);
            if (shell?.stream === stream) current.shells.delete(shellId);
            this.onShellData({ profileId, shellId, data: "\r\n[Shell 已关闭]\r\n" });
        });
        return { profileId, shellId, active: true, buffer: "" };
    }

    writeShell(payload = {}) {
        const session = this.getSession(payload.profileId);
        const shellId = cleanText(payload.shellId);
        const shell = session.shells.get(shellId);
        if (!shell?.stream || shell.stream.destroyed) throw new Error("Shell 未启动");
        shell.stream.write(String(payload.data ?? ""));
        return true;
    }

    resizeShell(payload = {}) {
        const session = this.getSession(payload.profileId);
        const shellId = cleanText(payload.shellId);
        const shell = session.shells.get(shellId);
        if (!shell?.stream || shell.stream.destroyed) return true;
        const cols = Math.max(20, Number(payload.cols || 100));
        const rows = Math.max(8, Number(payload.rows || 30));
        shell.stream.setWindow(rows, cols, 0, 0);
        return true;
    }

    stopShell(payload = {}) {
        const profileId = typeof payload === "string" ? payload : payload.profileId;
        const shellId = typeof payload === "string" ? "" : cleanText(payload.shellId);
        const session = this.sessions.get(profileId);
        if (!session) return true;
        if (!shellId) return this.stopAllShells(profileId);
        const shell = session.shells.get(shellId);
        if (!shell) return true;
        shell.stream.end();
        session.shells.delete(shellId);
        return true;
    }

    stopAllShells(profileId) {
        const session = this.sessions.get(profileId);
        if (!session?.shells) return true;
        session.shells.forEach((shell) => shell.stream.end());
        session.shells.clear();
        return true;
    }

    async getSftp(id) {
        const session = this.getSession(id);
        if (session.sftp) return session.sftp;
        session.sftp = await new Promise((resolve, reject) => {
            session.client.sftp((error, sftp) => {
                if (error) reject(error);
                else resolve(sftp);
            });
        });
        return session.sftp;
    }

    createTransfer(transferId, localPath, profileId = "") {
        if (!transferId) return null;
        if (this.transfers.has(transferId)) throw new Error("传输任务已存在");
        const transfer = {
            id: transferId,
            profileId: cleanText(profileId),
            localPath,
            readStream: null,
            writeStream: null,
            paused: false,
            cancelled: false,
        };
        this.transfers.set(transferId, transfer);
        return transfer;
    }

    pauseTransfer(transferId) {
        const transfer = this.transfers.get(cleanText(transferId));
        if (!transfer || transfer.cancelled) return { active: false };
        transfer.paused = true;
        transfer.readStream?.pause();
        return { active: true, status: "paused" };
    }

    resumeTransfer(transferId) {
        const transfer = this.transfers.get(cleanText(transferId));
        if (!transfer || transfer.cancelled) return { active: false };
        transfer.paused = false;
        transfer.readStream?.resume();
        return { active: true, status: "running" };
    }

    cancelTransfer(transferId) {
        const transfer = this.transfers.get(cleanText(transferId));
        if (!transfer) return { active: false };
        transfer.cancelled = true;
        const error = new Error("传输已取消");
        transfer.readStream?.destroy(error);
        transfer.writeStream?.destroy(error);
        return { active: true, status: "cancelled" };
    }

    async downloadWithControl(sftp, remotePath, localPath, fileSize, transferId) {
        const suffix = cleanText(transferId).replace(/[^a-zA-Z0-9_-]/g, "") || `${Date.now()}`;
        const temporaryPath = `${localPath}.ranpak-${suffix}.part`;
        const transfer = transferId ? (this.transfers.get(transferId) || this.createTransfer(transferId, temporaryPath)) : null;
        if (transfer) transfer.localPath = temporaryPath;
        try {
            await new Promise((resolve, reject) => {
                let settled = false;
                const finish = (handler, value) => {
                    if (settled) return;
                    settled = true;
                    handler(value);
                };
                const readStream = sftp.createReadStream(remotePath);
                const writeStream = fs.createWriteStream(temporaryPath, { flags: "w" });
                if (transfer) {
                    transfer.readStream = readStream;
                    transfer.writeStream = writeStream;
                }
                let transferred = 0;
                readStream.on("data", (chunk) => {
                    transferred += chunk.length;
                    if (transferId) this.onTransferProgress({ transferId, transferred, total: fileSize });
                });
                const fail = (error) => {
                    if (!readStream.destroyed) readStream.destroy();
                    if (!writeStream.destroyed) writeStream.destroy();
                    finish(reject, error);
                };
                readStream.on("error", fail);
                writeStream.on("error", fail);
                writeStream.on("finish", () => finish(resolve));
                readStream.pipe(writeStream);
                if (transfer?.paused) readStream.pause();
                if (transfer?.cancelled) this.cancelTransfer(transferId);
            });
            if (transfer?.cancelled) throw new Error("传输已取消");
            try {
                await fs.promises.rename(temporaryPath, localPath);
            } catch (error) {
                if (!["EEXIST", "EPERM"].includes(error?.code)) throw error;
                await fs.promises.unlink(localPath).catch((unlinkError) => {
                    if (unlinkError?.code !== "ENOENT") throw unlinkError;
                });
                await fs.promises.rename(temporaryPath, localPath);
            }
        } finally {
            if (transferId && this.transfers.get(transferId) === transfer) this.transfers.delete(transferId);
            await fs.promises.unlink(temporaryPath).catch((error) => {
                if (error?.code !== "ENOENT") throw error;
            });
        }
    }

    async listDir(payload = {}) {
        const requestedPath = cleanText(payload.remotePath) || ".";
        const sftp = await this.getSftp(payload.profileId);
        const remotePath = await new Promise((resolve) => {
            sftp.realpath(requestedPath, (error, resolvedPath) => resolve(error ? requestedPath : resolvedPath));
        });
        const items = await new Promise((resolve, reject) => {
            sftp.readdir(remotePath, (error, list) => error ? reject(error) : resolve(list || []));
        });
        return {
            remotePath,
            items: items.map((item) => ({
                name: item.filename,
                longname: item.longname,
                size: item.attrs?.size || 0,
                mtime: item.attrs?.mtime || 0,
                atime: item.attrs?.atime || 0,
                isDirectory: Boolean(item.attrs?.isDirectory?.()),
                isFile: Boolean(item.attrs?.isFile?.()),
            })),
        };
    }

    async upload(payload = {}) {
        const localPath = cleanText(payload.localPath);
        const remotePath = cleanText(payload.remotePath);
        const transferId = cleanText(payload.transferId);
        if (!localPath || !remotePath) throw new Error("上传路径不能为空");
        const localAttrs = await fs.promises.stat(localPath);
        const sftp = await this.getSftp(payload.profileId);
        const fastPut = (source, target, options = {}) => new Promise((resolve, reject) => {
            sftp.fastPut(source, target, options, (error) => error ? reject(error) : resolve());
        });
        if (!localAttrs.isDirectory()) {
            const fileSize = localAttrs.size;
            const stepCallback = transferId ? (transferred, _chunk, total) => {
                this.onTransferProgress({ transferId, transferred, total: total || fileSize });
            } : undefined;
            await fastPut(localPath, remotePath, { step: stepCallback });
            return { remotePath, fileSize, isDirectory: false };
        }

        const directories = [""];
        const files = [];
        const scanDirectory = async (directory, relativeDirectory = "") => {
            const entries = await fs.promises.readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
                // Avoid following directory symlinks, which can escape the selected tree or create cycles.
                if (entry.isSymbolicLink()) continue;
                const source = path.join(directory, entry.name);
                const relativePath = path.join(relativeDirectory, entry.name);
                if (entry.isDirectory()) {
                    directories.push(relativePath);
                    await scanDirectory(source, relativePath);
                } else if (entry.isFile()) {
                    const attrs = await fs.promises.stat(source);
                    files.push({ source, relativePath, size: attrs.size });
                }
            }
        };
        await scanDirectory(localPath);
        const fileSize = files.reduce((total, file) => total + file.size, 0);
        const ensureRemoteDirectory = async (target) => {
            const exists = await new Promise((resolve) => {
                sftp.stat(target, (error, attrs) => resolve(!error && Boolean(attrs?.isDirectory?.())));
            });
            if (exists) return;
            await new Promise((resolve, reject) => {
                sftp.mkdir(target, (error) => error ? reject(error) : resolve());
            });
        };

        for (const relativeDirectory of directories) {
            const target = relativeDirectory
                ? path.posix.join(remotePath, ...relativeDirectory.split(path.sep))
                : remotePath;
            await ensureRemoteDirectory(target);
        }

        let completedBytes = 0;
        for (const file of files) {
            const target = path.posix.join(remotePath, ...file.relativePath.split(path.sep));
            const stepCallback = transferId ? (transferred) => {
                this.onTransferProgress({ transferId, transferred: completedBytes + transferred, total: fileSize });
            } : undefined;
            await fastPut(file.source, target, { step: stepCallback });
            completedBytes += file.size;
        }
        if (transferId && files.length === 0) {
            this.onTransferProgress({ transferId, transferred: 0, total: 0 });
        }
        return { remotePath, fileSize, isDirectory: true, fileCount: files.length, directoryCount: directories.length };
    }

    async download(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        const localDir = cleanText(payload.localDir);
        const transferId = cleanText(payload.transferId);
        if (!remotePath || !localDir) throw new Error("下载路径不能为空");
        const transfer = this.createTransfer(transferId, "", payload.profileId);
        try {
            const requestedName = cleanText(payload.localName);
            const localName = requestedName && path.basename(requestedName) === requestedName
                ? requestedName
                : fileNameFromRemote(remotePath);
            const localPath = path.join(localDir, localName);
            const sftp = await this.getSftp(payload.profileId);
            const attrs = await new Promise((resolve) => {
                sftp.stat(remotePath, (error, stat) => error ? resolve(null) : resolve(stat));
            });
            if (transfer?.cancelled) throw new Error("传输已取消");
            const fileSize = attrs?.size || 0;
            await this.downloadWithControl(sftp, remotePath, localPath, fileSize, transferId);
            return { localPath, fileSize };
        } finally {
            if (transferId && this.transfers.get(transferId) === transfer) this.transfers.delete(transferId);
        }
    }

    /** 下载远程文件到临时目录，用于拖拽到系统文件夹 */
    async downloadToTemp(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        const transferId = cleanText(payload.transferId);
        if (!remotePath) throw new Error("远程路径不能为空");
        const os = require("os");
        const tempRoot = path.join(os.tmpdir(), payload.purpose === "open" ? "ran-pak-sftp-open" : "ran-pak-sftp-drag");
        fs.mkdirSync(tempRoot, { recursive: true });
        const tempDir = payload.purpose === "open"
            ? await fs.promises.mkdtemp(path.join(tempRoot, "file-"))
            : tempRoot;
        const localPath = path.join(tempDir, payload.purpose === "open" ? tempFileNameFromRemote(remotePath) : fileNameFromRemote(remotePath));
        const sftp = await this.getSftp(payload.profileId);
        const attrs = await new Promise((resolve, reject) => {
            sftp.stat(remotePath, (error, stat) => error ? resolve(null) : resolve(stat));
        });
        const fileSize = attrs?.size || 0;
        const stepCallback = transferId ? (transferred, chunk, total) => {
            this.onTransferProgress({ transferId, transferred, total: total || fileSize });
        } : undefined;
        try {
            await new Promise((resolve, reject) => {
                sftp.fastGet(remotePath, localPath, { step: stepCallback }, (error) => error ? reject(error) : resolve());
            });
            return { localPath, fileSize };
        } catch (error) {
            if (payload.purpose === "open") await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
            throw error;
        }
    }

    async getServerStats(profileId) {
        const cmds = {
            hostname: "hostname 2>/dev/null",
            os: "cat /etc/os-release 2>/dev/null | head -4",
            kernel: "uname -r 2>/dev/null",
            arch: "uname -m 2>/dev/null",
            uptime: "uptime 2>/dev/null",
            load: "cat /proc/loadavg 2>/dev/null",
            cpu: "grep -c '^processor' /proc/cpuinfo 2>/dev/null",
            cpuModel: "grep 'model name' /proc/cpuinfo 2>/dev/null | head -1 | cut -d: -f2",
            memory: "free -b 2>/dev/null | grep Mem",
            swap: "free -b 2>/dev/null | grep Swap",
            disk: "df -B1 -x tmpfs -x devtmpfs -x squashfs 2>/dev/null | tail -n+2",
            netTraffic: "cat /proc/net/dev 2>/dev/null | tail -n+3",
            topProcesses: "ps aux --sort=-%cpu 2>/dev/null | head -51",
            listeningPorts: "command -v ss >/dev/null 2>&1 && ss -H -lntup 2>/dev/null || true",
            processOwners: "ps -eo pid=,user=,comm= 2>/dev/null",
            nethogsAvailable: "command -v nethogs >/dev/null 2>&1 && echo 1 || echo 0",
            processBandwidth: "command -v nethogs >/dev/null 2>&1 && timeout 3 nethogs -t -c 2 -d 1 2>/dev/null || true",
            gpu: "nvidia-smi --query-gpu=index,name,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,temperature.gpu,power.draw,power.limit,fan.speed,driver_version --format=csv,noheader,nounits 2>/dev/null",
            blockDevices: "lsblk -b -o NAME,TYPE,SIZE,MODEL,SERIAL,ROTA,MOUNTPOINT,FSTYPE -P 2>/dev/null",
            diskIo: "cat /proc/diskstats 2>/dev/null",
        };
        const script = Object.entries(cmds)
            .map(([key, cmd]) => `echo "===STAT:${key}==="; ${cmd}`)
            .join("; ");
        const result = await this.execCommand(profileId, script);
        const output = result.stdout || "";
        const stats = {};
        for (const [key] of Object.entries(cmds)) {
            const marker = `===STAT:${key}===`;
            const start = output.indexOf(marker);
            if (start < 0) { stats[key] = ""; continue; }
            const after = start + marker.length + 1;
            const nextMarker = output.indexOf("===STAT:", after);
            stats[key] = (nextMarker > 0 ? output.slice(after, nextMarker) : output.slice(after)).trim();
        }
        return stats;
    }

    async killProcess(profileId, pid, signal = 9) {
        const safePid = parseInt(pid);
        if (!safePid || safePid <= 0) throw new Error("无效的 PID");
        const result = await this.execCommand(profileId, `kill -${signal} ${safePid} 2>&1`);
        if (result.code !== 0) throw new Error(result.stderr || result.stdout || `kill 失败 (exit ${result.code})`);
        return { pid: safePid, signal };
    }

    async execCommand(profileId, command) {
        const session = this.getSession(profileId);
        return new Promise((resolve, reject) => {
            session.client.exec(command, (error, stream) => {
                if (error) return reject(error);
                let stdout = "", stderr = "";
                stream.on("data", (data) => { stdout += data; });
                stream.stderr.on("data", (data) => { stderr += data; });
                stream.on("close", (code) => resolve({ code, stdout, stderr }));
            });
        });
    }

    async openExecStream(profileId, command) {
        const session = this.getSession(profileId);
        return await new Promise((resolve, reject) => {
            session.client.exec(String(command || ""), (error, stream) => {
                if (error) reject(error);
                else resolve(stream);
            });
        });
    }

    async downloadDir(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        const localDir = cleanText(payload.localDir);
        const transferId = cleanText(payload.transferId);
        const autoExtract = Boolean(payload.autoExtract);
        if (!remotePath || !localDir) throw new Error("路径不能为空");

        const dirName = path.posix.basename(remotePath);
        const parentDir = path.posix.dirname(remotePath);
        const archiveName = `/tmp/.ran-pak-${Date.now()}-${dirName}.tar.gz`;

        const compressResult = await this.execCommand(payload.profileId, `tar -czf "${archiveName}" -C "${parentDir}" "${dirName}"`);
        if (compressResult.code !== 0) throw new Error(`远程压缩失败: ${compressResult.stderr || "exit " + compressResult.code}`);

        try {
            const sftp = await this.getSftp(payload.profileId);
            const attrs = await new Promise((resolve, reject) => {
                sftp.stat(archiveName, (error, stat) => error ? resolve(null) : resolve(stat));
            });
            const fileSize = attrs?.size || 0;
            const localArchive = path.join(localDir, `${dirName}.tar.gz`);
            await this.downloadWithControl(sftp, archiveName, localArchive, fileSize, transferId);

            if (autoExtract) {
                const { execFileSync } = require("child_process");
                execFileSync("tar", ["-xzf", localArchive, "-C", localDir]);
                try { fs.unlinkSync(localArchive); } catch {}
                return { localPath: path.join(localDir, dirName), fileSize, extracted: true };
            }
            return { localPath: localArchive, fileSize, extracted: false };
        } finally {
            this.execCommand(payload.profileId, `rm -f "${archiveName}"`).catch(() => {});
        }
    }

    async readRemoteFile(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        if (!remotePath) throw new Error("远程路径不能为空");
        const maxSize = 2 * 1024 * 1024;
        const sftp = await this.getSftp(payload.profileId);
        const attrs = await new Promise((resolve, reject) => {
            sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat));
        });
        if (attrs.isDirectory()) throw new Error("不能编辑目录");
        if (attrs.size > maxSize) throw new Error(`文件过大（${(attrs.size / 1024 / 1024).toFixed(1)}MB），仅支持编辑 2MB 以内的文件`);
        const chunks = [];
        const stream = sftp.createReadStream(remotePath);
        await new Promise((resolve, reject) => {
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("end", resolve);
            stream.on("error", reject);
        });
        return { remotePath, content: Buffer.concat(chunks).toString("utf-8"), size: attrs.size };
    }

    async inspectRemoteFile(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        if (!remotePath) throw new Error("远程路径不能为空");
        const sftp = await this.getSftp(payload.profileId);
        const attrs = await new Promise((resolve, reject) => {
            sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat));
        });
        if (attrs.isDirectory()) throw new Error("不能编辑目录");
        const sampleSize = Math.min(Number(attrs.size || 0), 8192);
        if (!sampleSize) return { remotePath, size: attrs.size || 0, binary: false };
        const chunks = [];
        const stream = sftp.createReadStream(remotePath, { start: 0, end: sampleSize - 1 });
        await new Promise((resolve, reject) => {
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("end", resolve);
            stream.on("error", reject);
        });
        return { remotePath, size: attrs.size || 0, binary: isProbablyBinary(Buffer.concat(chunks)) };
    }

    async writeRemoteFile(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        const content = payload.content ?? "";
        if (!remotePath) throw new Error("远程路径不能为空");
        const sftp = await this.getSftp(payload.profileId);
        const buffer = Buffer.from(content, "utf-8");
        const attrs = await new Promise((resolve, reject) => {
            sftp.stat(remotePath, (error, stat) => {
                if (error?.code === 2) resolve(null); // SFTP: no such file (new file).
                else if (error) reject(error);
                else resolve(stat);
            });
        });
        if (attrs?.isDirectory()) throw new Error("不能编辑目录");
        if (attrs && !Number.isInteger(attrs.mode)) throw new Error("无法读取文件原权限，已取消保存");
        const mode = attrs ? attrs.mode & 0o7777 : undefined;
        // ssh2 WriteStream applies its mode with fchmod, even to existing files.
        const stream = sftp.createWriteStream(remotePath, mode === undefined ? {} : { mode });
        await new Promise((resolve, reject) => {
            stream.on("close", resolve);
            stream.on("error", reject);
            stream.write(buffer, (error) => {
                if (error) reject(error);
                else stream.end();
            });
        });
        if (mode !== undefined) {
            const savedAttrs = await new Promise((resolve, reject) => {
                sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat));
            });
            // Writing can clear setuid/setgid bits on the remote filesystem.
            if ((savedAttrs.mode & 0o7777) !== mode) {
                await new Promise((resolve, reject) => {
                    sftp.chmod(remotePath, mode, (error) => error ? reject(error) : resolve());
                });
            }
        }
        return { remotePath, size: buffer.length };
    }

    async mkdir(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        if (!remotePath) throw new Error("目录路径不能为空");
        const sftp = await this.getSftp(payload.profileId);
        await new Promise((resolve, reject) => {
            sftp.mkdir(remotePath, (error) => error ? reject(error) : resolve());
        });
        return { remotePath };
    }

    async rename(payload = {}) {
        const from = cleanText(payload.from);
        const to = cleanText(payload.to);
        if (!from || !to) throw new Error("重命名路径不能为空");
        const sftp = await this.getSftp(payload.profileId);
        await new Promise((resolve, reject) => {
            sftp.rename(from, to, (error) => error ? reject(error) : resolve());
        });
        return { from, to };
    }

    async deletePath(payload = {}) {
        const remotePath = cleanText(payload.remotePath);
        if (!remotePath) throw new Error("删除路径不能为空");
        const sftp = await this.getSftp(payload.profileId);
        const callSftp = (method, ...args) => new Promise((resolve, reject) => {
            const callback = (error) => error ? reject(error) : resolve();
            sftp[method](...args, callback);
        });

        // lstat prevents a symlink to a directory from being followed during recursive deletion.
        const getAttrs = (target) => new Promise((resolve, reject) => {
            sftp.lstat(target, (error, stat) => error ? reject(error) : resolve(stat));
        });
        const attrs = await getAttrs(remotePath);
        if (!attrs.isDirectory()) {
            await callSftp("unlink", remotePath);
            return { remotePath };
        }

        if (!payload.recursive) {
            await callSftp("rmdir", remotePath);
            return { remotePath };
        }

        const normalizedPath = path.posix.normalize(remotePath.replace(/\\/g, "/"));
        if (normalizedPath === "/" || normalizedPath === "." || normalizedPath === "..") {
            throw new Error("拒绝递归删除远程根目录");
        }
        const removeDirectory = async (directory) => {
            const entries = await new Promise((resolve, reject) => {
                sftp.readdir(directory, (error, list) => error ? reject(error) : resolve(list || []));
            });
            for (const entry of entries) {
                if (!entry?.filename || entry.filename === "." || entry.filename === "..") continue;
                const childPath = path.posix.join(directory, entry.filename);
                const childAttrs = await getAttrs(childPath);
                if (childAttrs.isDirectory()) await removeDirectory(childPath);
                else await callSftp("unlink", childPath);
            }
            await callSftp("rmdir", directory);
        };
        await removeDirectory(remotePath);
        return { remotePath };
    }

    publicTunnel(tunnel = {}) {
        return {
            id: tunnel.id,
            profileId: tunnel.profileId,
            profileName: tunnel.profileName,
            type: tunnel.type,
            status: tunnel.status,
            localHost: tunnel.localHost,
            localPort: tunnel.localPort,
            remoteHost: tunnel.remoteHost,
            remotePort: tunnel.remotePort,
            bindHost: tunnel.bindHost,
            bindPort: tunnel.bindPort,
            startedAt: tunnel.startedAt,
            error: tunnel.error || "",
        };
    }

    listSessions() {
        const store = this.readStore();
        return {
            profiles: (store.profiles || []).map((profile) => this.publicProfile(profile)),
            folders: (store.folders || []).map((folder) => ({
                id: folder.id,
                name: folder.name,
                parentId: folder.parentId || "",
                createdAt: folder.createdAt,
                updatedAt: folder.updatedAt,
            })),
            tunnels: Array.from(this.tunnels.values()).map((tunnel) => this.publicTunnel(tunnel)),
            shells: Array.from(this.sessions.values()).flatMap((session) =>
                Array.from(session.shells?.values?.() || []).map((shell) => ({
                    profileId: session.profileId,
                    shellId: shell.id,
                    active: Boolean(shell.stream && !shell.stream.destroyed),
                    createdAt: shell.createdAt,
                }))
            ),
        };
    }

    ensureNoDuplicateLocalPort(localHost, localPort) {
        const duplicate = Array.from(this.tunnels.values()).find((tunnel) =>
            tunnel.type === "local" &&
            tunnel.status === "running" &&
            tunnel.localHost === localHost &&
            tunnel.localPort === localPort
        );
        if (duplicate) throw new Error("本地监听端口已被当前 SSH 工具占用");
    }

    async startTunnel(payload = {}) {
        const session = this.getSession(payload.profileId);
        const profile = this.getStoredProfile(payload.profileId);
        const type = cleanText(payload.type) || "local";
        if (!["local", "remote"].includes(type)) throw new Error("端口映射类型不支持");
        if (type === "local") return await this.startLocalTunnel(session, profile, payload);
        return await this.startRemoteTunnel(session, profile, payload);
    }

    async startLocalTunnel(session, profile, payload) {
        const localHost = cleanText(payload.localHost) || "127.0.0.1";
        const localPort = normalizePort(payload.localPort, "本地端口");
        const remoteHost = cleanText(payload.remoteHost);
        const remotePort = normalizePort(payload.remotePort, "远程目标端口");
        if (!remoteHost) throw new Error("远程目标主机不能为空");
        this.ensureNoDuplicateLocalPort(localHost, localPort);
        const id = `tunnel-${this.nextTunnelId++}`;
        const tunnel = {
            id,
            profileId: profile.id,
            profileName: profile.name,
            type: "local",
            status: "starting",
            localHost,
            localPort,
            remoteHost,
            remotePort,
            startedAt: nowIso(),
            error: "",
            server: null,
            sockets: new Set(),
        };
        const server = net.createServer((socket) => {
            tunnel.sockets.add(socket);
            socket.once("close", () => tunnel.sockets.delete(socket));
            socket.once("error", (error) => {
                tunnel.error = error.message || "本地转发连接失败";
            });
            if (
                this.sessions.get(profile.id) !== session ||
                session.status !== "connected" ||
                this.tunnels.get(id) !== tunnel ||
                tunnel.status !== "running"
            ) {
                socket.destroy();
                return;
            }
            try {
                session.client.forwardOut(localHost, localPort, remoteHost, remotePort, (error, stream) => {
                    if (error) {
                        tunnel.error = error.message || "本地转发失败";
                        socket.destroy();
                        return;
                    }
                    if (
                        this.sessions.get(profile.id) !== session ||
                        session.status !== "connected" ||
                        this.tunnels.get(id) !== tunnel ||
                        tunnel.status !== "running"
                    ) {
                        stream.destroy();
                        socket.destroy();
                        return;
                    }
                    stream.once("error", (streamError) => {
                        tunnel.error = streamError.message || "SSH 转发通道异常";
                        socket.destroy();
                    });
                    socket.pipe(stream).pipe(socket);
                });
            } catch (error) {
                tunnel.error = error?.message || "本地转发失败";
                if (tunnel.error === "Not connected") tunnel.error = "SSH 连接已断开";
                socket.destroy();
            }
        });
        tunnel.server = server;
        this.tunnels.set(id, tunnel);
        try {
            await new Promise((resolve, reject) => {
                server.once("error", reject);
                server.listen(localPort, localHost, resolve);
            });
            tunnel.status = "running";
            return this.publicTunnel(tunnel);
        } catch (error) {
            this.tunnels.delete(id);
            throw error;
        }
    }

    ensureTcpHandler(session) {
        if (session.tcpHandler) return;
        session.tcpHandler = (details, accept, reject) => {
            const tunnel = Array.from(this.tunnels.values()).find((item) =>
                item.type === "remote" &&
                item.profileId === session.profileId &&
                ["starting", "running"].includes(item.status) &&
                item.bindPort === details.destPort
            );
            if (!tunnel) {
                reject();
                return;
            }
            let stream;
            try {
                stream = accept();
            } catch (error) {
                tunnel.error = error?.message || "接受远程转发连接失败";
                return;
            }
            const socket = net.connect({ host: tunnel.localHost, port: tunnel.localPort });
            tunnel.connections.add(socket);
            socket.once("connect", () => stream.pipe(socket).pipe(stream));
            socket.once("close", () => tunnel.connections.delete(socket));
            socket.once("error", (error) => {
                tunnel.error = error.message || "远程转发连接本地目标失败";
                if (!stream.destroyed) stream.destroy();
            });
            stream.once("error", (error) => {
                tunnel.error = error.message || "SSH 远程转发通道异常";
                socket.destroy();
            });
            stream.once("close", () => socket.destroy());
        };
        session.client.on("tcp connection", session.tcpHandler);
    }

    async startRemoteTunnel(session, profile, payload) {
        const bindHost = cleanText(payload.bindHost) || "127.0.0.1";
        const bindPort = normalizePort(payload.bindPort, "远程监听端口");
        const localHost = cleanText(payload.localHost) || "127.0.0.1";
        const localPort = normalizePort(payload.localPort, "本地目标端口");
        const id = `tunnel-${this.nextTunnelId++}`;
        const tunnel = {
            id,
            profileId: profile.id,
            profileName: profile.name,
            type: "remote",
            status: "starting",
            localHost,
            localPort,
            bindHost,
            bindPort,
            startedAt: nowIso(),
            error: "",
            connections: new Set(),
        };
        this.tunnels.set(id, tunnel);
        this.ensureTcpHandler(session);
        try {
            await new Promise((resolve, reject) => {
                session.client.forwardIn(bindHost, bindPort, (error) => error ? reject(error) : resolve());
            });
            tunnel.status = "running";
            return this.publicTunnel(tunnel);
        } catch (error) {
            this.tunnels.delete(id);
            throw error;
        }
    }

    async stopTunnel(id) {
        const tunnel = this.tunnels.get(id);
        if (!tunnel) return true;
        tunnel.status = "stopping";
        if (tunnel.type === "local" && tunnel.server) {
            tunnel.sockets?.forEach((socket) => socket.destroy());
            if (tunnel.server.listening) {
                await new Promise((resolve) => {
                    try { tunnel.server.close(() => resolve()); }
                    catch { resolve(); }
                });
            }
        }
        if (tunnel.type === "remote") {
            tunnel.connections?.forEach((socket) => socket.destroy());
            const session = this.sessions.get(tunnel.profileId);
            if (session?.status === "connected") {
                await new Promise((resolve) => {
                    try { session.client.unforwardIn(tunnel.bindHost, tunnel.bindPort, () => resolve()); }
                    catch { resolve(); }
                });
            }
        }
        this.tunnels.delete(id);
        return true;
    }

    /** 列出所有密钥条目（不返回明文内容） */
    listPrivateKeys() {
        const store = this.readStore();
        return (store.privates || []).map((key) => ({
            id: key.id,
            name: key.name,
            hasContent: Boolean(key.content),
            hasPassword: Boolean(key.password),
            createdAt: key.createdAt,
            updatedAt: key.updatedAt,
        }));
    }

    /** 保存密钥条目，name 唯一；编辑时 content/password 留空则保留原值 */
    savePrivateKey(payload = {}) {
        const store = this.readStore();
        const privates = Array.isArray(store.privates) ? store.privates : [];
        const id = cleanText(payload.id);
        const name = cleanText(payload.name);
        if (!name) throw new Error("密钥名称不能为空");
        const current = id ? privates.find((k) => k.id === id) : null;
        const duplicated = privates.find((k) => k.name === name && k.id !== (current?.id || id));
        if (duplicated) throw new Error("密钥名称已存在");
        const content = cleanText(payload.content);
        const password = cleanText(payload.password);
        const nextKey = {
            id: current?.id || createPrivateKeyId(),
            name,
            content: content ? this.encrypt(content) : (current?.content || ""),
            password: password ? this.encrypt(password) : (current?.password || ""),
            createdAt: current?.createdAt || nowIso(),
            updatedAt: nowIso(),
        };
        if (!nextKey.content && !current) throw new Error("密钥内容不能为空");
        const index = privates.findIndex((k) => k.id === nextKey.id);
        if (index >= 0) privates.splice(index, 1, nextKey);
        else privates.push(nextKey);
        this.writeStore({ ...store, privates });
        return { id: nextKey.id, name: nextKey.name, hasContent: Boolean(nextKey.content), hasPassword: Boolean(nextKey.password), createdAt: nextKey.createdAt, updatedAt: nextKey.updatedAt };
    }

    /** 删除密钥条目，被连接引用时拒绝删除 */
    deletePrivateKey(id) {
        const keyId = cleanText(id);
        if (!keyId) throw new Error("密钥 ID 不能为空");
        const store = this.readStore();
        const keyEntry = (store.privates || []).find((k) => k.id === keyId);
        if (!keyEntry) throw new Error("密钥不存在");
        const referenced = (store.profiles || []).find((p) => p.privateKeyName === keyEntry.name);
        if (referenced) throw new Error(`密钥正在被连接「${referenced.name}」使用，无法删除`);
        this.writeStore({ ...store, privates: (store.privates || []).filter((k) => k.id !== keyId) });
        return this.listPrivateKeys();
    }

    /** 预设指令 CRUD */
    listPresetCommands() {
        return this.readStore().presetCommands || [];
    }

    savePresetCommand(payload = {}) {
        const store = this.readStore();
        const commands = store.presetCommands || [];
        const id = cleanText(payload.id) || `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        const type = payload.type === "group" ? "group" : "command";
        const name = cleanText(payload.name);
        if (!name) throw new Error("名称不能为空");
        if (type === "command" && !cleanText(payload.command)) throw new Error("指令不能为空");
        const existing = commands.find((c) => c.id === id);
        const entry = {
            id,
            type,
            name,
            command: type === "command" ? cleanText(payload.command) : "",
            params: cleanText(payload.params),
            remark: cleanText(payload.remark),
            parentId: cleanText(payload.parentId),
            sortOrder: existing?.sortOrder ?? commands.length,
        };
        if (existing) {
            Object.assign(existing, entry);
        } else {
            commands.push(entry);
        }
        this.writeStore({ ...store, presetCommands: commands });
        return entry;
    }

    deletePresetCommand(id) {
        const cmdId = cleanText(id);
        if (!cmdId) throw new Error("指令 ID 不能为空");
        const store = this.readStore();
        const commands = store.presetCommands || [];
        const target = commands.find((c) => c.id === cmdId);
        if (!target) throw new Error("指令不存在");
        if (target.type === "group") {
            const hasChildren = commands.some((c) => c.parentId === cmdId);
            if (hasChildren) throw new Error("指令组下有子项，请先删除子项");
        }
        this.writeStore({ ...store, presetCommands: commands.filter((c) => c.id !== cmdId) });
    }

    /** 导出为带 items 子节点的 JSON 结构，便于人工维护并完整保留指令组层级 */
    exportPresetCommandsJson() {
        const commands = this.listPresetCommands();
        const ids = new Set(commands.map((item) => item.id));
        const childrenByParent = new Map();
        for (const item of commands) {
            const parentId = ids.has(item.parentId) ? item.parentId : "";
            if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
            childrenByParent.get(parentId).push(item);
        }
        for (const children of childrenByParent.values()) {
            children.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        }
        const visited = new Set();
        const build = (parentId) => (childrenByParent.get(parentId) || []).flatMap((item) => {
            if (visited.has(item.id)) return [];
            visited.add(item.id);
            const output = {
                type: item.type === "group" ? "group" : "command",
                name: item.name,
            };
            if (item.remark) output.remark = item.remark;
            if (output.type === "group") output.items = build(item.id);
            else {
                output.command = item.command || "";
                output.params = (() => { try { return JSON.parse(item.params || "[]"); } catch { return item.params || []; } })();
            }
            return [output];
        });
        const items = build("");
        // 异常的循环父级也不应在备份中丢失。
        for (const item of commands) {
            if (!visited.has(item.id)) {
                childrenByParent.set("", [...(childrenByParent.get("") || []), item]);
                items.push(...build(""));
            }
        }
        return { format: "ran-pak-ssh-preset-commands", version: 1, items };
    }

    /** 批量追加导入。兼容嵌套 items 结构及原有 parentId 扁平数组。 */
    importPresetCommandsJson(payload) {
        const source = typeof payload === "string" ? JSON.parse(payload) : payload;
        const rows = Array.isArray(source) ? source : (source?.items || source?.presetCommands);
        if (!Array.isArray(rows)) throw new Error("预设指令 JSON 格式错误：缺少 items 数组");

        const store = this.readStore();
        const existingIds = new Set((store.presetCommands || []).map((item) => item.id));
        const idMap = new Map();
        const imported = [];
        let sequence = 0;
        const createId = () => {
            let id;
            do { id = `cmd-${Date.now()}-${sequence++}-${Math.random().toString(16).slice(2, 8)}`; } while (existingIds.has(id));
            existingIds.add(id);
            return id;
        };
        const normalizeParams = (value) => {
            if (Array.isArray(value)) return JSON.stringify(value.map((item) => cleanText(item)).filter(Boolean));
            if (!value) return "";
            if (typeof value === "string") {
                try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? JSON.stringify(parsed) : value; } catch { return value; }
            }
            throw new Error("指令 params 必须是字符串或数组");
        };
        const addNested = (items, parentId = "") => {
            for (const raw of items) {
                if (!raw || typeof raw !== "object") throw new Error("预设指令条目必须是对象");
                const type = raw.type === "group" ? "group" : "command";
                const name = cleanText(raw.name);
                const command = cleanText(raw.command);
                if (!name) throw new Error("预设指令名称不能为空");
                if (type === "command" && !command) throw new Error(`指令「${name}」的 command 不能为空`);
                if (raw.items != null && !Array.isArray(raw.items)) throw new Error(`指令组「${name}」的 items 必须是数组`);
                const id = createId();
                imported.push({ id, type, name, command: type === "command" ? command : "", params: normalizeParams(raw.params), remark: cleanText(raw.remark), parentId, sortOrder: imported.length });
                if (type === "group" && raw.items?.length) addNested(raw.items, id);
            }
        };

        const isFlat = rows.some((item) => item && Object.prototype.hasOwnProperty.call(item, "parentId"));
        if (isFlat) {
            for (const raw of rows) {
                if (!raw?.id) continue;
                const sourceId = String(raw.id);
                if (idMap.has(sourceId)) throw new Error(`预设指令 JSON 中存在重复 ID：${sourceId}`);
                idMap.set(sourceId, createId());
            }
            for (const raw of rows) {
                if (!raw || typeof raw !== "object") throw new Error("预设指令条目必须是对象");
                const type = raw.type === "group" ? "group" : "command";
                const name = cleanText(raw.name);
                const command = cleanText(raw.command);
                if (!name) throw new Error("预设指令名称不能为空");
                if (type === "command" && !command) throw new Error(`指令「${name}」的 command 不能为空`);
                const id = idMap.get(String(raw.id || "")) || createId();
                imported.push({ id, type, name, command: type === "command" ? command : "", params: normalizeParams(raw.params), remark: cleanText(raw.remark), parentId: idMap.get(String(raw.parentId || "")) || "", sortOrder: imported.length });
            }
        } else addNested(rows);
        if (!imported.length) throw new Error("JSON 中没有可导入的预设指令");
        store.presetCommands.push(...imported);
        this.writeStore(store);
        return { imported: imported.length, commands: store.presetCommands };
    }

    exportProfilesForSync() {
        const store = this.readStore();
        const folders = (store.folders || []).map((folder) => ({
            ...folder,
            _syncType: "folder",
        }));
        const profiles = store.profiles.map((p) => {
            const { secrets, ...rest } = p;
            return {
                ...rest,
                password: this.decrypt(secrets?.password),
                passphrase: this.decrypt(secrets?.passphrase),
                jumpHosts: (p.jumpHosts || []).map((hop) => {
                    if (hop.sourceProfileId) return { id: hop.id, sourceProfileId: hop.sourceProfileId };
                    const { secrets: hopSecrets, ...hopRest } = hop;
                    return {
                        ...hopRest,
                        password: this.decrypt(hopSecrets?.password),
                        passphrase: this.decrypt(hopSecrets?.passphrase),
                    };
                }),
                _syncType: "profile",
            };
        });
        const remoteImportSources = (store.remoteImportSources || []).map((source) => ({
            ...source,
            _syncType: "remoteImportSource",
        }));
        const privates = (store.privates || []).map((key) => ({
            id: key.id,
            name: key.name,
            content: this.decrypt(key.content),
            password: this.decrypt(key.password),
            createdAt: key.createdAt,
            updatedAt: key.updatedAt,
            _syncType: "private",
        }));
        return [...folders, ...profiles, ...remoteImportSources, ...privates];
    }

    importProfilesFromSync(data) {
        if (!Array.isArray(data)) throw new Error("SSH 云端数据格式错误：应为连接与文件夹记录数组");
        const store = this.readStore();
        const incomingFolders = data.filter((item) => item?._syncType === "folder");
        const incomingProfiles = data.filter((item) => !item?._syncType || item?._syncType === "profile");
        const incomingSources = data.filter((item) => item?._syncType === "remoteImportSource");
        const incomingPrivates = data.filter((item) => item?._syncType === "private");

        const folderIndex = new Map(store.folders.map((folder) => [folder.id, folder]));
        for (const incoming of incomingFolders) {
            if (!incoming.id) continue;
            const { _syncType, ...folder } = incoming;
            const existing = folderIndex.get(folder.id);
            if (!existing) {
                store.folders.push(folder);
            } else if (new Date(folder.updatedAt || 0).getTime() > new Date(existing.updatedAt || 0).getTime()) {
                Object.assign(existing, folder);
            }
        }

        const existingIndex = new Map(store.profiles.map((p) => [p.id, p]));

        for (const rawIncoming of incomingProfiles) {
            const { _syncType, password, passphrase, ...incoming } = rawIncoming || {};
            if (!incoming.id) continue;
            const existing = existingIndex.get(incoming.id);
            const syncedProfile = {
                ...incoming,
                jumpHosts: (incoming.jumpHosts || []).map((hop, index) => {
                    if (hop?.sourceProfileId) return { id: hop.id || createProfileId(), sourceProfileId: cleanText(hop.sourceProfileId) };
                    const currentHop = existing?.jumpHosts?.[index];
                    const { password: hopPassword, passphrase: hopPassphrase, ...hopData } = hop || {};
                    return {
                        ...hopData,
                        secrets: {
                            password: hopPassword ? this.encrypt(hopPassword) : (currentHop?.secrets?.password || ""),
                            passphrase: hopPassphrase ? this.encrypt(hopPassphrase) : (currentHop?.secrets?.passphrase || ""),
                        },
                    };
                }),
                secrets: {
                    password: password ? this.encrypt(password) : (existing?.secrets?.password || ""),
                    passphrase: passphrase ? this.encrypt(passphrase) : (existing?.secrets?.passphrase || ""),
                },
            };
            if (!existing) {
                store.profiles.push(syncedProfile);
            } else {
                const incomingTime = new Date(incoming.updatedAt || 0).getTime();
                const existingTime = new Date(existing.updatedAt || 0).getTime();
                if (incomingTime > existingTime) {
                    Object.assign(existing, syncedProfile);
                }
            }
        }

        const sourceIndex = new Map(store.remoteImportSources.map((source) => [source.id, source]));
        for (const rawIncoming of incomingSources) {
            const { _syncType, ...incoming } = rawIncoming || {};
            if (!incoming.id) continue;
            const existing = sourceIndex.get(incoming.id);
            if (!existing) {
                store.remoteImportSources.push(incoming);
            } else if (new Date(incoming.updatedAt || 0).getTime() > new Date(existing.updatedAt || 0).getTime()) {
                Object.assign(existing, incoming);
            }
        }

        const privateIndex = new Map(store.privates.map((key) => [key.id, key]));
        for (const rawIncoming of incomingPrivates) {
            const { _syncType, content, password, ...incoming } = rawIncoming || {};
            if (!incoming.id || !content) continue;
            const existing = privateIndex.get(incoming.id);
            if (!existing) {
                store.privates.push({
                    ...incoming,
                    content: this.encrypt(content),
                    password: password ? this.encrypt(password) : "",
                });
            } else if (new Date(incoming.updatedAt || 0).getTime() > new Date(existing.updatedAt || 0).getTime()) {
                Object.assign(existing, incoming, {
                    content: this.encrypt(content),
                    password: password ? this.encrypt(password) : "",
                });
            }
        }
        this.writeStore(store);
    }

    exportPresetCommandsForSync() {
        const store = this.readStore();
        return store.presetCommands || [];
    }

    importPresetCommandsFromSync(data) {
        if (!Array.isArray(data)) return;
        const store = this.readStore();
        const existingIndex = new Map((store.presetCommands || []).map((c) => [c.id, c]));

        for (const incoming of data) {
            if (!incoming.id) continue;
            const existing = existingIndex.get(incoming.id);
            if (!existing) {
                store.presetCommands.push(incoming);
            } else {
                const incomingTime = new Date(incoming.updatedAt || 0).getTime();
                const existingTime = new Date(existing.updatedAt || 0).getTime();
                if (incomingTime > existingTime) {
                    Object.assign(existing, incoming);
                }
            }
        }
        this.writeStore(store);
    }

    async dispose() {
        await Promise.allSettled(Array.from(this.tunnels.keys()).map((id) => this.stopTunnel(id)));
        await Promise.allSettled(Array.from(this.sessions.keys()).map((id) => this.disconnect(id)));
    }
}

module.exports = {
    SshRuntime,
};
