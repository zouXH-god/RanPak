const crypto = require('crypto');
const path = require('path');
const { execFile } = require('child_process');

const READER_PATH = path.join(__dirname, 'qq-cookie-reader.ps1');
const ALLOWED_FIELDS = new Set(['qqmusic_uin', 'qqmusic_key', 'qm_keyst', 'refresh_key', 'refresh_token', 'psrf_qqrefresh_token']);

function readerError(code) {
  const messages = {
    unsupported: '仅 Windows 支持从本机 QQ 音乐同步登录态',
    not_running: '本机 QQ 音乐未运行',
    access_denied: '无法读取 QQ 音乐进程，请尝试以管理员身份运行 RanPak',
    credential_not_found: 'QQ 音乐正在运行，但未找到已登录的播放凭证',
    invalid_response: '本机 QQ 音乐凭证读取器返回异常',
    reader_failed: '本机 QQ 音乐凭证读取失败',
  };
  return Object.assign(new Error(messages[code] || messages.reader_failed), { code });
}

function normalizeFields(value) {
  const fields = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fields;
  for (const [name, raw] of Object.entries(value)) {
    if (!ALLOWED_FIELDS.has(name)) continue;
    const item = String(raw || '').trim();
    if (!item || item.length > 2048 || !/^[A-Za-z0-9_./+\-=]+$/.test(item)) continue;
    if (name === 'qqmusic_uin' && !/^\d{5,20}$/.test(item)) continue;
    fields[name] = item;
  }
  return fields;
}

function parseReaderOutput(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1);
  let parsed;
  try { parsed = JSON.parse(line); } catch { throw readerError('invalid_response'); }
  if (!parsed?.ok) throw readerError(String(parsed?.code || 'reader_failed'));
  const fields = normalizeFields(parsed.fields);
  const uin = fields.qqmusic_uin;
  const musicKey = fields.qm_keyst || fields.qqmusic_key;
  if (!uin || !musicKey) throw readerError('credential_not_found');
  return { pid:Number(parsed.pid || 0), fields, uin, musicKey };
}

function buildCookie(result) {
  const { fields, uin, musicKey } = result;
  const values = {
    uin, musicid:uin, qqmusic_uin:uin,
    qm_keyst:musicKey, qqmusic_key:musicKey, musickey:musicKey,
    loginType:'2',
  };
  if (fields.refresh_key) values.refresh_key = fields.refresh_key;
  const refreshToken = fields.refresh_token || fields.psrf_qqrefresh_token;
  if (refreshToken) {
    values.refresh_token = refreshToken;
    values.psrf_qqrefresh_token = refreshToken;
  }
  return Object.entries(values).map(([name, value]) => `${name}=${value}`).join('; ');
}

function fingerprint(result) {
  return crypto.createHash('sha256').update(`${result.uin}\0${result.musicKey}\0${result.fields.refresh_token || result.fields.psrf_qqrefresh_token || ''}`).digest('hex');
}

function runReader({ platform = process.platform, execFileImpl = execFile } = {}) {
  if (platform !== 'win32') return Promise.reject(readerError('unsupported'));
  return new Promise((resolve, reject) => {
    execFileImpl('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', READER_PATH], {
      windowsHide:true, timeout:30000, maxBuffer:256 * 1024,
    }, (error, stdout) => {
      if (error) return reject(readerError(error.killed ? 'reader_failed' : 'reader_failed'));
      try {
        const result = parseReaderOutput(stdout);
        resolve({ cookie:buildCookie(result), fingerprint:fingerprint(result), pid:result.pid, fields:{
          musicKey:true,
          refreshKey:Boolean(result.fields.refresh_key),
          refreshToken:Boolean(result.fields.refresh_token || result.fields.psrf_qqrefresh_token),
        } });
      } catch (parseError) { reject(parseError); }
    });
  });
}

module.exports = { READER_PATH, normalizeFields, parseReaderOutput, buildCookie, fingerprint, runReader };
