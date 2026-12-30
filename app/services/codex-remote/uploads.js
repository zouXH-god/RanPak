const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CodexError } = require('./runtime');

function check(ok) {
  if (!ok) throw new CodexError('INVALID_ARGUMENT', '附件无效、已过期或传输不完整，请重新上传');
}
class Uploads {
  constructor(root = path.join(require('node:os').homedir(), 'RanPak', 'CodexUploads')) {
    this.root = root;
    this.rows = new Map();
  }
  expire(all = false) {
    for (const [id, row] of this.rows) if (all || row.until < Date.now()) {
      this.rows.delete(id);
      if (!row.ready) {
        try { fs.unlinkSync(row.temp); fs.rmdirSync(path.dirname(row.temp)); } catch {}
      }
    }
  }
  chunk(device, p) {
    this.expire();
    check(typeof p.threadId === 'string' && p.threadId.length > 0 && p.threadId.length <= 256);
    check(typeof p.data === 'string' && p.data.length <= 262144 && Number.isSafeInteger(p.offset) && p.offset >= 0);
    const bytes = Buffer.from(p.data, 'base64');
    check(bytes.toString('base64') === p.data);
    let id = p.uploadId;
    if (!id) {
      check(p.offset === 0 && bytes.length <= p.total && (bytes.length > 0 || p.total === 0) && this.rows.size < 512 && Number.isSafeInteger(p.total) && p.total >= 0 && p.total <= 20 * 1024 * 1024 &&
        typeof p.name === 'string' && p.name.length && p.name.length <= 512);
      const name = p.name.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '_').slice(-120).replace(/[. ]+$/, '');
      check(name && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name));
      id = crypto.randomUUID();
      const dir = path.join(this.root, id);
      fs.mkdirSync(this.root, { recursive: true });
      fs.mkdirSync(dir);
      this.rows.set(id, { device, thread: p.threadId, total: p.total, offset: 0, temp: path.join(dir, '.part-'+id),
        file: path.join(dir, name), hash: crypto.createHash('sha256'), until: Date.now()+900000 });
    }
    const row = this.rows.get(id);
    check(row && row.device === device && row.thread === p.threadId && !row.ready && p.offset === row.offset &&
      row.offset + bytes.length <= row.total && (bytes.length || !row.total));
    try {
      fs.writeFileSync(row.temp, bytes, { flag: row.offset ? 'a' : 'wx', mode: 0o600 });
      row.hash.update(bytes);
      row.offset += bytes.length;
      row.until = Date.now()+900000;
      if (row.offset === row.total) {
        check(row.hash.digest('hex') === p.sha256);
        fs.renameSync(row.temp, row.file);
        row.ready = true;
      }
      return { uploadId: id, offset: row.offset, complete: !!row.ready };
    } catch (error) {
      this.rows.delete(id);
      try { fs.unlinkSync(row.temp); fs.rmdirSync(path.dirname(row.temp)); } catch {}
      throw error;
    }
  }
  resolve(device, thread, ids) {
    this.expire();
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= 4 && new Set(ids).size === ids.length);
    return ids.map(id => {
      const row = this.rows.get(id);
      check(row?.ready && row.device === device && row.thread === thread && fs.statSync(row.file).size === row.total);
      return row.file;
    });
  }
}
module.exports = { Uploads };
