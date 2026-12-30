const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tar = require('tar');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { extractExecutable } = require('./proxy-binary');

const WEBSITE = 'https://github.com/3proxy/3proxy/releases';
const LIMIT = 512 * 1024 * 1024;
const TYPE = 'server_group_3proxy_packages';
const CATALOG_TYPE = 'server_group_3proxy_catalog';
const digest = async file => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
};
function relative(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(value) || value.startsWith('/') || value.split('/').some(p => p === '..') || value.length > 256) throw new Error('包内路径无效');
    return value.replace(/^\.\//, '');
}
function targetInfo(text) {
    const read = key => String(text).match(new RegExp(`^RANPAK_${key}=([^\\r\\n]+)`, 'm'))?.[1]?.trim() || '';
    const raw = read('ARCH');
    const arch = ({ amd64: 'x86_64', arm64: 'aarch64' })[raw] || raw;
    const info = { os: read('OS'), arch, libc: read('LIBC'), systemd: read('SYSTEMD') === 'yes' };
    const osValue = key => String(text).match(new RegExp(`^${key}=["']?([^"'\\r\\n]+)`, 'm'))?.[1]?.trim() || '';
    if (osValue('ID')) Object.assign(info, { distribution: osValue('ID'), versionId: osValue('VERSION_ID'), idLike: osValue('ID_LIKE') });
    return info;
}
class ProxyPackages {
    constructor({ store, root, fetchImpl = global.fetch }) {
        this.store = store;
        this.root = path.resolve(root);
        this.fetch = fetchImpl;
        this.catalog = new Map((store.get(CATALOG_TYPE, 'official')?.assets || []).map(row => [row.id, row]));
        this.downloads = new Map();
    }
    versionAssets(tag) {
        if (typeof tag !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(tag)) throw new Error('请选择一个 3proxy 版本');
        const rows = [...this.catalog.values()].filter(row => row.releaseTag === tag);
        // Cached executables remain usable offline, including records saved before
        // the version selector was introduced.
        for (const item of this.list()) {
            if (!item.url || !item.sourceName || !item.sourceSize) continue;
            const releaseTag = item.releaseTag || new URL(item.url).pathname.match(/^\/3proxy\/3proxy\/releases\/download\/([^/]+)\//)?.[1];
            if (releaseTag !== tag || rows.some(row => row.url === item.url)) continue;
            rows.push({ ...item, id: `${tag}:${item.sourceName}`, releaseTag, name: item.sourceName, size: item.sourceSize, sha256: item.sourceSha256 });
        }
        if (!rows.length) throw new Error('该版本尚无发布信息，请刷新版本列表后重试');
        return JSON.parse(JSON.stringify(rows));
    }
    versions() {
        const versions = new Map();
        for (const item of [...this.catalog.values(), ...this.list()]) {
            const tag = item.releaseTag || (item.url && new URL(item.url).pathname.match(/^\/3proxy\/3proxy\/releases\/download\/([^/]+)\//)?.[1]);
            if (tag && !versions.has(tag)) versions.set(tag, { tag, name: item.version || tag });
        }
        return [...versions.values()];
    }
    list() { return this.store.list(TYPE).map(r => r.value).filter(p => p.kind === 'binary'); }
    get(id) {
        const item = this.store.get(TYPE, id);
        if (!item || item.kind !== 'binary' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('本地可执行包不存在，请重新下载预编译包或导入 ELF 文件');
        return item;
    }
    file(item) { return path.join(this.root, item.sha256); }
    async request(url, api = false, redirects = 0) {
        if (redirects > 5) throw new Error('下载重定向次数过多');
        // Validate every redirect before fetching, including GitHub's signed asset URLs.
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !['www.3proxy.org', '3proxy.org', 'api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(parsed.hostname)) throw new Error('下载地址不在 3proxy 官方来源范围内');
        const response = await this.fetch(url, { headers: { 'User-Agent': 'RanPak 3proxy Manager', Accept: api ? 'application/vnd.github+json' : '*/*' }, signal: AbortSignal.timeout(120000), redirect: 'manual' });
        if ([301, 302, 303, 307, 308].includes(response.status)) return this.request(new URL(response.headers.get('location'), url).href, api, redirects + 1);
        if (!response.ok) throw new Error(`官方下载失败（HTTP ${response.status}），请检查网络或稍后刷新`);
        return response;
    }
    async refresh() {
        const releases = await (await this.request('https://api.github.com/repos/3proxy/3proxy/releases?per_page=10', true)).json();
        const rows = [];
        for (const release of releases.filter(r => !r.draft && !r.prerelease)) {
            const tag = release.tag_name;
            for (const asset of release.assets || []) {
                const deb = /^3proxy-[0-9.]+\.(x86_64|arm64|arm)\.deb$/.exec(asset.name);
                const rpm = /^3proxy-[0-9.]+\.(el[0-9]+)\.(x86_64|aarch64)\.rpm$/.exec(asset.name);
                if ((!deb && !rpm) || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > LIMIT) continue;
                const url = new URL(asset.browser_download_url);
                if (url.origin !== 'https://github.com' || !url.pathname.startsWith(`/3proxy/3proxy/releases/download/${tag}/`)) continue;
                const arch = deb ? ({ x86_64: 'x86_64', arm64: 'aarch64', arm: 'armv7l' })[deb[1]] : rpm[2];
                const item = { id: `${tag}:${asset.id}`, releaseTag: tag, version: release.name || tag, name: asset.name, size: asset.size, kind: 'binary', container: deb ? 'deb' : 'rpm', platform: deb ? 'deb' : rpm[1], arch, libc: 'glibc', url: url.href, website: WEBSITE, sha256: /^sha256:[a-f0-9]{64}$/.test(asset.digest || '') ? asset.digest.slice(7) : null };
                rows.push(item);
            }
        }
        if (!rows.length) throw new Error('官方 Releases 中没有可用的 Linux DEB / RPM 预编译包');
        const newIds = new Set(rows.map(row => row.id));
        this.catalog = new Map([...rows, ...this.catalog.values()].filter((row, index) => index < rows.length || !newIds.has(row.id)).slice(0, 2000).map(row => [row.id, row]));
        this.store.put(CATALOG_TYPE, 'official', { assets: [...this.catalog.values()], updatedAt: new Date().toISOString() });
        return rows;
    }
    async validateArchive(file, kind, entryPath, arch) {
        let total = 0, count = 0, entryFound = false;
        let executableHeader = Buffer.alloc(0);
        const errors = [];
        await tar.t({ file, strict: true, onReadEntry(entry) {
            count++; total += entry.size;
            if (count > 100000 || total > 2 * 1024 * 1024 * 1024) errors.push('应用包展开后过大');
            const name = entry.path.replace(/^\.\//, '').replace(/\/$/, '');
            if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || /^[a-zA-Z]:/.test(name) || !['File', 'Directory', 'OldFile'].includes(entry.type)) errors.push('应用包包含不安全路径、链接或特殊文件');
            if (name === entryPath && entry.type === 'File') {
                entryFound = true;
                entry.on('data', chunk => { if (executableHeader.length < 20) executableHeader = Buffer.concat([executableHeader, chunk.subarray(0, 20 - executableHeader.length)]); });
            }
        } });
        if (errors.length) throw new Error(errors[0]);
        if (kind !== 'binary' || !entryFound) throw new Error('压缩包中找不到指定的 3proxy ELF 可执行文件，不支持源码包');
        if (kind === 'binary') this.checkElf(executableHeader, arch);
    }
    checkElf(header, arch) {
        if (header.length < 20 || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) || header[5] !== 1) throw new Error('请选择 Linux ELF 可执行文件或包含 ELF 的 .tar.gz 应用包');
        const actual = ({ 62: 'x86_64', 183: 'aarch64', 40: 'armv7l', 3: 'i686' })[header.readUInt16LE(18)];
        if (actual !== arch) throw new Error('可执行文件的 CPU 架构与选择的架构不一致');
    }
    async save(file, metadata) {
        const sha256 = await digest(file);
        if (metadata.sha256 && sha256 !== metadata.sha256) throw new Error('应用包 SHA-256 校验失败');
        if (metadata.format === 'tar.gz') await this.validateArchive(file, metadata.kind, metadata.entryPath, metadata.arch);
        else {
            const handle = await fs.promises.open(file, 'r');
            try {
                const header = Buffer.alloc(20); await handle.read(header, 0, 20, 0);
                this.checkElf(header, metadata.arch);
            } finally { await handle.close(); }
        }
        const target = path.join(this.root, sha256);
        if (!fs.existsSync(target) || await digest(target) !== sha256) await fs.promises.rename(file, target);
        const existing = this.list().find(p => p.sha256 === sha256 && p.kind === metadata.kind && p.name === metadata.name && p.version === metadata.version && p.arch === metadata.arch && p.libc === metadata.libc && p.entryPath === metadata.entryPath && p.url === metadata.url && p.sourceSha256 === metadata.sourceSha256 && p.platform === metadata.platform);
        if (existing) return existing;
        const item = { ...metadata, id: crypto.randomUUID(), sha256, size: (await fs.promises.stat(target)).size, createdAt: new Date().toISOString() };
        this.store.put(TYPE, item.id, item);
        return item;
    }
    download(id, options) {
        const item = this.catalog.get(id);
        if (!item) throw new Error('请先刷新官网版本列表，再选择下载');
        return this.downloadAsset(item, options);
    }
    async downloadAsset(item, { signal, onProgress = () => {} } = {}) {
        if (signal?.aborted) throw new Error('安装任务已取消或超时');
        const key = `${item.url}|${item.sha256 || ''}`;
        if (this.downloads.has(key)) {
            onProgress('等待同一可执行文件的缓存准备，共享下载结果');
            return this.waitFor(this.downloads.get(key), signal);
        }
        // Reserve the shared promise before any asynchronous hash/file operation.
        // This also prevents duplicate downloads when a corrupted cache is repaired.
        const promise = (async () => {
            const existing = this.list().find(p => p.url === item.url && (!item.sha256 || p.sourceSha256 === item.sha256));
            if (existing) {
                try { await this.verify(existing); onProgress(`命中本地缓存：${existing.name}，跳过下载`); return existing; }
                catch { onProgress('本地缓存缺失或校验失败，重新获取所选发布包'); }
            }
            onProgress(`下载官方发布包：${item.name}`);
            await fs.promises.mkdir(this.root, { recursive: true });
            const temp = path.join(this.root, `${crypto.randomUUID()}.part`);
            try {
                const response = await this.request(item.url);
                let size = 0;
                const counter = new Transform({ transform(chunk, _encoding, callback) { size += chunk.length; callback(size > LIMIT ? new Error('应用包超过 512 MiB') : null, chunk); } });
                await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(temp, { flags: 'wx' }));
                if (size !== item.size) throw new Error('下载大小与官网发布信息不一致');
                const sourceSha256 = await digest(temp);
                if (item.sha256 && sourceSha256 !== item.sha256) throw new Error('官方发布包 SHA-256 校验失败');
                const executable = await extractExecutable(await fs.promises.readFile(temp), item.container);
                this.checkElf(executable.subarray(0, 20), item.arch);
                const raw = temp + '.elf';
                await fs.promises.writeFile(raw, executable, { flag: 'wx' });
                const saved = await this.save(raw, { ...item, name: item.name.replace(/\.(deb|rpm)$/, '.elf'), sourceName: item.name, sourceSha256, sourceSize: item.size, sha256: null, format: 'elf', entryPath: 'bin/3proxy', trustedDigest: Boolean(item.sha256) });
                onProgress(`已缓存可执行文件：${saved.name}`);
                return saved;
            } finally { await fs.promises.rm(temp, { force: true }); await fs.promises.rm(temp + '.elf', { force: true }); }
        })().finally(() => this.downloads.delete(key));
        this.downloads.set(key, promise);
        return this.waitFor(promise, signal);
    }
    waitFor(promise, signal) {
        // A cancelled server stops waiting; it must not abort the shared download
        // still needed by other targets. Completed downloads remain in local cache.
        if (!signal) return promise;
        return new Promise((resolve, reject) => {
            const abort = () => reject(new Error('安装任务已取消或超时'));
            if (signal.aborted) { promise.catch(() => {}); abort(); return; }
            signal.addEventListener('abort', abort, { once: true });
            promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        });
    }
    async importFile(file, input) {
        if (!['x86_64', 'aarch64', 'armv7l', 'i686'].includes(input.arch) || !['glibc', 'musl', 'static'].includes(input.libc)) throw new Error('请选择预编译包的 CPU 架构和 libc 类型');
        const attrs = await fs.promises.stat(file);
        if (!attrs.isFile() || !attrs.size || attrs.size > LIMIT) throw new Error('应用包必须为 1 字节至 512 MiB 的文件');
        const name = path.basename(file), format = name.endsWith('.tar.gz') || name.endsWith('.tgz') ? 'tar.gz' : 'elf';
        await fs.promises.mkdir(this.root, { recursive: true });
        const temp = path.join(this.root, `${crypto.randomUUID()}.part`);
        try {
            await fs.promises.copyFile(file, temp);
            return await this.save(temp, { name, version: String(input.version || name).slice(0, 100), arch: input.arch, libc: input.libc, kind: 'binary', format, entryPath: format === 'elf' ? 'bin/3proxy' : relative(input.entryPath || 'bin/3proxy'), url: null, website: null, trustedDigest: false });
        } finally { await fs.promises.rm(temp, { force: true }); }
    }
    async verify(item) {
        const file = this.file(item);
        if (await digest(file) !== item.sha256) throw new Error('本地应用包已改变或损坏，请重新下载');
        return file;
    }
    async upload(runtime, profileId, files, signal, log) {
        const sftp = await runtime.getSftp(profileId);
        for (const file of files) {
            const item = this.get(file.packageId);
            if (item.sha256 !== file.sha256 || !/^\/tmp\/ranpak-3proxy-[a-f0-9-]+\/package$/.test(file.remotePath)) throw new Error('任务应用包快照无效');
            const localPath = await this.verify(item);
            if (signal.aborted) throw new Error('上传已取消');
            const directory = path.posix.dirname(file.remotePath);
            await new Promise((resolve, reject) => sftp.mkdir(directory, { mode: 0o700 }, error => error ? reject(error) : resolve()));
            log('stdout', Buffer.from(`上传 ${item.name} (${item.size} 字节)，SHA-256 ${item.sha256}\n`), false);
            await pipeline(fs.createReadStream(localPath), sftp.createWriteStream(file.remotePath, { flags: 'wx', mode: 0o600 }), { signal });
        }
    }
}
module.exports = { ProxyPackages, targetInfo, digest, WEBSITE };
