const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { CodexError } = require('./runtime');

const CHUNK = 192 * 1024;
const MAX_FILE = 1024 * 1024 * 1024;
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.7z': 'application/x-7z-compressed', '.rar': 'application/vnd.rar',
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
  '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.ts': 'text/plain',
  '.kt': 'text/plain', '.java': 'text/plain', '.py': 'text/plain', '.yml': 'text/yaml', '.yaml': 'text/yaml', '.log': 'text/plain',
};

function mimeType(filename) { return MIME[path.extname(filename).toLowerCase()] || 'application/octet-stream'; }
function version(stat) { return `${stat.size}:${stat.mtimeMs}:${stat.ino || 0}`; }
function decodePath(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096 || input.includes('\0')) throw new CodexError('INVALID_ARGUMENT', '文件路径无效');
  let value = input.trim();
  try {
    if (/^file:/i.test(value)) value = fileURLToPath(value);
    else if (/%[0-9a-f]{2}/i.test(value)) value = decodeURIComponent(value);
  } catch { throw new CodexError('INVALID_ARGUMENT', '文件路径编码无效'); }
  if (value.includes('\0')) throw new CodexError('INVALID_ARGUMENT', '文件路径无效');
  // Desktop Markdown links sometimes prefix Windows drive paths with a slash.
  if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
  return value;
}
function resolvePath(cwd, requested = '') {
  // cwd is a base for relative links, not a filesystem access boundary.
  const root = path.resolve(cwd || process.cwd());
  let target = requested ? decodePath(requested) : root;
  if (/^[A-Za-z]:[\\/]/.test(target) && process.platform === 'win32') target = path.win32.normalize(target);
  else target = path.resolve(root, target);
  let real;
  try { real = fs.realpathSync.native(target); } catch { throw new CodexError('FILE_UNAVAILABLE', '文件或文件夹已移动或删除'); }
  return { root, real, relativePath: path.relative(root, real).split(path.sep).join('/') };
}
function metadata(cwd, requested) {
  const { real } = resolvePath(cwd, requested);
  let stat;
  try { stat = fs.statSync(real); } catch { throw new CodexError('FILE_UNAVAILABLE', '文件或文件夹已移动或删除'); }
  if (!stat.isFile() && !stat.isDirectory()) throw new CodexError('FILE_UNAVAILABLE', '不支持预览此类文件系统对象');
  const parent = path.dirname(real);
  return { path: real.split(path.sep).join('/'), parentPath: parent === real ? null : parent.split(path.sep).join('/'),
    name: path.basename(real) || real, type: stat.isDirectory() ? 'directory' : 'file', size: stat.isFile() ? stat.size : 0,
    modifiedAt: stat.mtimeMs, version: version(stat), mimeType: stat.isFile() ? mimeType(real) : 'inode/directory' };
}
function pageOffset(cursor) {
  if (cursor == null || cursor === '') return 0;
  if (!/^\d{1,8}$/.test(String(cursor))) throw new CodexError('INVALID_ARGUMENT', '文件夹分页位置无效');
  return Number(cursor);
}
async function listDirectory(cwd, requested, cursor, rawLimit) {
  const folder = metadata(cwd, requested || '');
  if (folder.type !== 'directory') throw new CodexError('INVALID_ARGUMENT', '该路径不是文件夹');
  const limit = Math.min(100, Math.max(1, Number(rawLimit) || 50));
  let rows;
  try { rows = await fs.promises.readdir(folder.path, { withFileTypes: true }); }
  catch { throw new CodexError('FILE_UNAVAILABLE', '无法读取此文件夹'); }
  rows.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const offset = pageOffset(cursor);
  if (offset > rows.length) throw new CodexError('INVALID_ARGUMENT', '文件夹分页位置已失效，请重新打开');
  const data = [];
  for (const entry of rows.slice(offset, offset + limit)) {
    try { data.push(metadata(cwd, path.join(folder.path, entry.name))); }
    catch (error) { if (error.code !== 'FILE_UNAVAILABLE') throw error; }
  }
  const next = offset + limit < rows.length ? String(offset + limit) : null;
  return { folder, data, nextCursor: next };
}
async function readChunk(cwd, requested, offset, expectedVersion) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_FILE) throw new CodexError('INVALID_ARGUMENT', '文件读取位置无效');
  const info = metadata(cwd, requested);
  if (info.type !== 'file') throw new CodexError('INVALID_ARGUMENT', '不能读取文件夹内容');
  if (info.size > MAX_FILE) throw new CodexError('FILE_TOO_LARGE', '单个文件超过 1 GiB，无法通过手机读取');
  if (expectedVersion !== undefined && expectedVersion !== info.version) throw new CodexError('FILE_CHANGED', '文件在读取期间发生变化，请重新打开');
  if (offset > info.size) throw new CodexError('INVALID_ARGUMENT', '文件读取位置超出范围');
  let handle;
  try { handle = await fs.promises.open(resolvePath(cwd, requested).real, 'r'); }
  catch { throw new CodexError('FILE_UNAVAILABLE', '无法打开文件'); }
  try {
    const stat = await handle.stat();
    if (version(stat) !== info.version) throw new CodexError('FILE_CHANGED', '文件在读取期间发生变化，请重新打开');
    const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(0, stat.size - offset)));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return { data: buffer.subarray(0, bytesRead).toString('base64'), offset, total: stat.size, version: info.version,
      nextOffset: offset + bytesRead < stat.size ? offset + bytesRead : null };
  } finally { await handle.close(); }
}

module.exports = { listDirectory, metadata, readChunk, mimeType, resolvePath, MAX_FILE };
