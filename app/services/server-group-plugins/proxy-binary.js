// Read release containers as data. Never install a deb/rpm or run maintainer scripts.
const zlib = require('zlib');
const tar = require('tar');
const MAX = 128 * 1024 * 1024;
async function decompress(buffer) {
    if (buffer.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) return zlib.gunzipSync(buffer, { maxOutputLength: MAX });
    if (buffer.subarray(0, 4).toString('hex') === '28b52ffd') {
        if (!zlib.zstdDecompressSync) throw new Error('当前运行时不支持 zstd，请用桌面应用下载或升级 Node.js 至 22.15+');
        return zlib.zstdDecompressSync(buffer, { maxOutputLength: MAX });
    }
    if (buffer.subarray(0, 6).toString('hex') === 'fd377a585a00') {
        return new Promise((resolve, reject) => {
            const decoder = require('lzma-native').createDecompressor({ memlimit: MAX });
            const chunks = []; let size = 0;
            decoder.on('data', chunk => { size += chunk.length; if (size > MAX) decoder.destroy(new Error('应用包展开后过大')); else chunks.push(chunk); });
            decoder.on('error', reject); decoder.on('end', () => resolve(Buffer.concat(chunks))); decoder.end(buffer);
        });
    }
    if (buffer.length > MAX) throw new Error('应用包展开后过大');
    return buffer;
}
function debData(buffer) {
    if (buffer.subarray(0, 8).toString() !== '!<arch>\n') throw new Error('DEB 文件头无效');
    let offset = 8;
    while (offset + 60 <= buffer.length) {
        const header = buffer.subarray(offset, offset + 60).toString('ascii');
        const name = header.slice(0, 16).trim().replace(/\/$/, '');
        const length = Number(header.slice(48, 58).trim());
        if (header.slice(58) !== '`\n' || !Number.isSafeInteger(length) || length < 0 || offset + 60 + length > buffer.length) throw new Error('DEB 归档成员无效');
        if (/^data\.tar(?:\.(?:gz|xz|zst))?$/.test(name)) return buffer.subarray(offset + 60, offset + 60 + length);
        offset += 60 + length + length % 2;
    }
    throw new Error('DEB 中未找到可读取的 data.tar');
}
function rpmData(buffer) {
    if (buffer.length < 112 || buffer.subarray(0, 4).toString('hex') !== 'edabeedb') throw new Error('RPM 文件头无效');
    function headerEnd(offset) {
        if (offset + 16 > buffer.length || buffer.subarray(offset, offset + 3).toString('hex') !== '8eade8') throw new Error('RPM 归档头无效');
        const end = offset + 16 + buffer.readUInt32BE(offset + 8) * 16 + buffer.readUInt32BE(offset + 12);
        if (!Number.isSafeInteger(end) || end > buffer.length) throw new Error('RPM 归档长度无效');
        return end;
    }
    const signatureEnd = headerEnd(96);
    const payload = headerEnd(signatureEnd + (8 - signatureEnd % 8) % 8);
    return buffer.subarray(payload);
}
const isExecutablePath = name => /(?:^|\/)(?:s?bin)\/3proxy$/.test(name.replace(/^\.\//, '')) && !name.split('/').includes('..');
async function fromTar(buffer) {
    const files = [];
    await new Promise((resolve, reject) => {
        const parser = new tar.Parser({ strict: true, onReadEntry(entry) {
            if (!isExecutablePath(entry.path) || entry.type !== 'File') { entry.resume(); return; }
            if (entry.size > 16 * 1024 * 1024) { parser.abort(new Error('3proxy 可执行文件过大')); return; }
            const chunks = []; entry.on('data', b => chunks.push(b)); entry.on('end', () => files.push(Buffer.concat(chunks)));
        } });
        parser.on('error', reject); parser.on('end', resolve); parser.end(buffer);
    });
    if (files.length !== 1) throw new Error('DEB 中没有唯一的 3proxy 可执行文件');
    return files[0];
}
function fromCpio(buffer) {
    let offset = 0; const files = [];
    while (offset + 110 <= buffer.length) {
        const header = buffer.subarray(offset, offset + 110).toString('ascii');
        if (!['070701', '070702'].includes(header.slice(0, 6))) throw new Error('RPM cpio 格式无效');
        const size = parseInt(header.slice(54, 62), 16), nameSize = parseInt(header.slice(94, 102), 16), mode = parseInt(header.slice(14, 22), 16);
        if (!Number.isSafeInteger(size) || !Number.isSafeInteger(nameSize) || nameSize < 1 || offset + 110 + nameSize > buffer.length) throw new Error('RPM cpio 长度无效');
        const name = buffer.subarray(offset + 110, offset + 110 + nameSize - 1).toString();
        const start = Math.ceil((offset + 110 + nameSize) / 4) * 4;
        if (start + size > buffer.length) throw new Error('RPM cpio 内容不完整');
        if (name === 'TRAILER!!!') break;
        if ((mode & 0o170000) === 0o100000 && isExecutablePath(name)) files.push(buffer.subarray(start, start + size));
        offset = Math.ceil((start + size) / 4) * 4;
    }
    if (files.length !== 1 || files[0].length > 16 * 1024 * 1024) throw new Error('RPM 中没有唯一的 3proxy 可执行文件');
    return files[0];
}
async function extractExecutable(buffer, format) {
    if (format === 'deb') return fromTar(await decompress(debData(buffer)));
    if (format === 'rpm') return fromCpio(await decompress(rpmData(buffer)));
    throw new Error('仅支持官方 Linux DEB / RPM 预编译包');
}
module.exports = { extractExecutable, debData, rpmData, fromCpio, decompress };
