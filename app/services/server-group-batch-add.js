const net = require('net');
const { domainToASCII } = require('url');
const { TYPES } = require('./server-groups');

function canonicalIp(value) {
    const text = value.trim().replace(/^\[([^\]]+)\]$/, '$1');
    const family = net.isIP(text);
    if (!family || text.includes('%')) return null;
    return family === 6 ? new URL(`http://[${text}]/`).hostname.slice(1, -1) : text;
}
function canonicalHost(value) {
    if (typeof value !== 'string') return null;
    const ip = canonicalIp(value);
    if (ip) return ip;
    const text = value.trim().replace(/[。．｡]/gu, '.').replace(/\.$/, '');
    if (!text || !/^[\p{L}\p{N}\p{M}._-]+$/u.test(text)) return null;
    const domain = domainToASCII(text).toLowerCase();
    if (!domain || domain.length > 253) return null;
    const labels = domain.split('.');
    // Numeric final labels are ambiguous with malformed IPv4 addresses.
    if (/^\d+$/.test(labels.at(-1))) return null;
    // SSH providers also use DNS names containing underscores, including at label edges.
    return labels.every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)) ? domain : null;
}
function parseHostList(input) {
    if (typeof input !== 'string' || Buffer.byteLength(input) > 256 * 1024) throw new Error('请输入服务器地址列表，内容不能超过 256 KiB');
    const tokens = input.split(/[\s,，;；]+/u).filter(Boolean);
    if (!tokens.length) throw new Error('请至少输入一个服务器 IP 或域名');
    const hosts = [], invalid = [];
    const seen = new Set();
    for (const token of tokens) {
        const host = canonicalHost(token);
        if (!host) { invalid.push(token); continue; }
        if (!seen.has(host)) { seen.add(host); hosts.push(host); }
    }
    if (invalid.length) throw new Error(`服务器地址格式无效：${invalid.slice(0, 8).join('、')}${invalid.length > 8 ? ' 等' : ''}。请填写 IP 或域名，不支持端口、地址段或 URL`);
    if (hosts.length > 1000) throw new Error('每次最多添加 1000 个不同服务器地址');
    return { hosts, duplicateCount: tokens.length - hosts.length };
}
function batchAddServers({ service, store, runtime }, input = {}) {
    const group = service.group(input.groupId);
    const { hosts, duplicateCount } = parseHostList(input.hosts);
    const common = input.shared;
    if (!common || typeof common !== 'object' || Array.isArray(common)) throw new Error('请填写共用认证配置');
    const username = typeof common.username === 'string' ? common.username.trim() : '';
    if (!username) throw new Error('请填写共用 SSH 用户名');
    const port = common.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须为 1–65535 的整数');
    const password = common.password ?? '', passphrase = common.passphrase ?? '';
    const privateKeyName = typeof common.privateKeyName === 'string' ? common.privateKeyName.trim() : '';
    if (typeof password !== 'string' || typeof passphrase !== 'string' || password.length > 16384 || passphrase.length > 16384) throw new Error('密码或私钥口令格式无效');
    if (!password && !privateKeyName) throw new Error('请填写共用密码或选择私钥');
    const keyNames = new Set(store.list('ssh_private_key').map(row => row.value.name));
    const checkKey = name => { if (name && !keyNames.has(name)) throw new Error(`私钥「${name}」不存在，请重新选择`); };
    checkKey(privateKeyName);
    const jumpHosts = common.jumpHosts ?? [];
    if (!Array.isArray(jumpHosts) || jumpHosts.length > 10) throw new Error('最多支持 10 个跳板机');
    const hops = jumpHosts.map(hop => {
        if (!hop || typeof hop.host !== 'string' || !hop.host.trim() || typeof hop.username !== 'string' || !hop.username.trim()) throw new Error('请完整填写跳板机的 Host 和用户名');
        if (hop.port !== undefined && (!Number.isInteger(hop.port) || hop.port < 1 || hop.port > 65535)) throw new Error('跳板机端口无效');
        checkKey(hop.privateKeyName);
        return { host: hop.host, port: hop.port ?? 22, username: hop.username, password: hop.password, passphrase: hop.passphrase, privateKeyName: hop.privateKeyName };
    });
    const prefix = typeof input.namePrefix === 'string' ? input.namePrefix.trim() : '';
    if (prefix.length > 80) throw new Error('名称前缀不能超过 80 个字符');
    const existing = store.list('ssh_profile').map(row => row.value);
    const groupIds = new Set(group.profileIds);
    const endpoints = new Set(existing.filter(p => groupIds.has(p.id)).map(p => `${canonicalHost(p.host) || p.host}|${p.port || 22}|${p.username}`));
    const skippedHosts = hosts.filter(host => endpoints.has(`${host}|${port}|${username}`));
    const newHosts = hosts.filter(host => !endpoints.has(`${host}|${port}|${username}`));
    if (group.profileIds.length + newHosts.length > 1000) throw new Error('添加后组内服务器将超过 1000 台，请拆分服务器组');
    if (typeof runtime.normalizeProfile !== 'function') throw new Error('批量录入接口不可用，请重启桌面应用');
    const reservedNames = new Set(existing.map(p => p.name));
    const profiles = newHosts.map(host => {
        const baseName = prefix ? `${prefix} - ${host}` : host;
        let name = baseName, suffix = 2;
        while (reservedNames.has(name)) name = `${baseName} (${suffix++})`;
        reservedNames.add(name);
        return runtime.normalizeProfile({ name, host, port, username, password, passphrase, privateKeyName, jumpHosts: hops });
    });
    if (profiles.length) {
        // Persist SSH credentials and group membership together. No network connections
        // or DNS lookups occur during batch creation, and no existing profile is edited.
        store.transaction(() => {
            for (const profile of profiles) store.put('ssh_profile', profile.id, profile);
            store.put(TYPES.group, group.id, { ...group, profileIds: [...group.profileIds, ...profiles.map(p => p.id)], updatedAt: new Date().toISOString() });
        });
        service.emit('changed', { groupId: group.id });
    }
    return { groupId: group.id, createdCount: profiles.length, duplicateCount, skippedCount: skippedHosts.length, skippedHosts, profileIds: profiles.map(p => p.id) };
}
module.exports = { parseHostList, canonicalIp, canonicalHost, batchAddServers };
