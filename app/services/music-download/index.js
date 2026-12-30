const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const extract = require('extract-zip');
const localStore = require('../local-store');
const { readToolsConfig } = require('../tools-config');
const qqLocalCookie = require('./qq-local-cookie');

const GITHUB_LATEST = 'https://api.github.com/repos/zouXH-god/go-music-api/releases/latest';
const ASSET_NAME = 'go-music-api_windows_amd64.zip';
const CHECKSUM_NAME = 'go-music-api_checksums.txt';
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 200;
const MAX_ITEMS = 500;
const PORT_ATTEMPTS = 100;
const QQ_LOCAL_SYNC_INTERVAL = 5 * 60 * 1000;
const SOURCES = new Set(['netease', 'qq', 'kugou', 'kuwo', 'migu', 'qianqian', 'soda', 'fivesing', 'jamendo', 'joox', 'bilibili']);
const SEARCH_TYPES = new Set(['song', 'playlist', 'album']);
const jobs = new Map();
const playbackTickets = new Map();
let initialized = false;
let activeJob = null;
let child = null;
let port = 0;
let apiToken = '';
let serviceInfo = null;
let starting = null;
let expectedStop = false;
let qqLoginWindow = null;
let qqLoginTimer = null;
let qqLoginState = { status:'idle', message:'' };
let qqCredentialValidation = null;
let qqLocalSyncTimer = null;
let qqLocalSyncPromise = null;
let qqLocalCredentialFingerprint = '';
let qqLocalSyncState = { supported:process.platform === 'win32', status:'idle', message:process.platform === 'win32' ? '等待检测本机 QQ 音乐' : '当前系统不支持本机 QQ 音乐同步', checkedAt:'', syncedAt:'', fields:{ musicKey:false, refreshKey:false, refreshToken:false } };
let latestCache = { version: '', checkedAt: 0, assetUrl: '', checksumUrl: '', digest: '' };

function runtimeRoot() { return process.env.RAN_PAK_RUNTIME_DIR || path.resolve(__dirname, '..', '..'); }
function toolDir() { return path.join(runtimeRoot(), 'tools', 'go-music-api'); }
function dataDir() { return path.join(toolDir(), 'data'); }
function binaryPath() { return path.join(toolDir(), 'go-music-api.exe'); }
function defaultOutputDir() {
  try { return path.join(require('electron').app.getPath('downloads'), 'RanPak', 'Music'); }
  catch { return path.join(os.homedir(), 'Downloads', 'RanPak', 'Music'); }
}
function errorWithStatus(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
function nowIso() { return new Date().toISOString(); }
function publicJob(job) { const { controller: _controller, ...value } = job; return value; }

function initialize() {
  if (initialized) return;
  initialized = true;
  const rows = localStore.get('app_config', 'music_download_jobs');
  for (const row of Array.isArray(rows) ? rows.slice(0, MAX_HISTORY) : []) {
    const status = ['queued', 'running', 'processing'].includes(row.status) ? 'interrupted' : row.status;
    jobs.set(row.id, { ...row, status, controller: null });
  }
  persistJobs();
}
function persistJobs() {
  const rows = Array.from(jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_HISTORY).map(publicJob);
  localStore.put('app_config', 'music_download_jobs', rows);
}

function run(bin, args, options = {}) {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { windowsHide: true, ...options });
    let stdout = '', stderr = '', settled = false;
    const finish = (value) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(value); };
    proc.stdout?.on('data', chunk => { if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString(); });
    proc.stderr?.on('data', chunk => { if (stderr.length < 4 * 1024 * 1024) stderr += chunk.toString(); });
    proc.on('error', error => finish({ ok:false, code:-1, stdout, stderr, error:error.message }));
    proc.on('close', code => finish({ ok:code === 0, code, stdout, stderr }));
    const timer = options.timeout ? setTimeout(() => { killTree(proc); finish({ ok:false, code:-1, stdout, stderr, error:'操作超时' }); }, options.timeout) : null;
  });
}
function killTree(proc) {
  if (!proc?.pid) return;
  if (process.platform === 'win32') execFile('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide:true }, () => {});
  else proc.kill('SIGTERM');
}

async function binaryVersion(bin = binaryPath()) {
  if (!fs.existsSync(bin)) return null;
  const result = await run(bin, ['--version-json'], { timeout:15000 });
  if (!result.ok) return null;
  try {
    const value = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    return value.version && value.apiVersion ? value : null;
  } catch { return null; }
}
async function fetchResponse(url) {
  const response = await fetch(url, { headers:{ 'User-Agent':'RanPak go-music-api manager', Accept:'application/vnd.github+json' }, redirect:'follow' });
  if (!response.ok) throw errorWithStatus(`GitHub 请求失败 (${response.status})`, 502);
  return response;
}
function parseRelease(release = {}) {
  const asset = (release.assets || []).find(item => item.name === ASSET_NAME);
  const checksum = (release.assets || []).find(item => item.name === CHECKSUM_NAME);
  if (!asset?.browser_download_url || !checksum?.browser_download_url) throw errorWithStatus('Release 缺少 Windows x64 程序或校验文件', 502);
  return { version:String(release.tag_name || '').replace(/^v/, ''), assetUrl:asset.browser_download_url, checksumUrl:checksum.browser_download_url };
}
function parseChecksum(text, filename = ASSET_NAME) {
  const line = String(text || '').split(/\r?\n/).find(item => item.trim().endsWith(`  ${filename}`) || item.trim().endsWith(` *${filename}`));
  return line ? line.trim().split(/\s+/)[0].toLowerCase() : '';
}
function loadLatestCache() {
  if (latestCache.checkedAt) return;
  try { latestCache = { ...latestCache, ...JSON.parse(localStore.getMeta('go_music_api_latest_cache') || '{}') }; } catch {}
}
async function checkUpdate(force = false) {
  initialize(); loadLatestCache();
  if (!force && latestCache.checkedAt && Date.now() - latestCache.checkedAt < CHECK_INTERVAL) return getStatus(false);
  const info = parseRelease(await (await fetchResponse(GITHUB_LATEST)).json());
  const digest = parseChecksum(await (await fetchResponse(info.checksumUrl)).text());
  if (!digest) throw errorWithStatus('校验文件中未找到 Windows x64 压缩包', 502);
  latestCache = { ...info, digest, checkedAt:Date.now() };
  localStore.setMeta('go_music_api_latest_cache', JSON.stringify(latestCache));
  return getStatus(false);
}
async function install() {
  initialize(); loadLatestCache();
  if (child || activeJob || Array.from(jobs.values()).some(job => ['queued','running','processing'].includes(job.status))) throw errorWithStatus('服务或下载任务运行中，暂不能更新', 409);
  await checkUpdate(true);
  fs.mkdirSync(toolDir(), { recursive:true });
  const stamp = Date.now();
  const zipPath = path.join(toolDir(), `download-${stamp}.zip`);
  const extractDir = path.join(toolDir(), `extract-${stamp}`);
  const staging = path.join(toolDir(), `go-music-api-${stamp}.new.exe`);
  const backup = `${binaryPath()}.bak`;
  try {
    const buffer = Buffer.from(await (await fetchResponse(latestCache.assetUrl)).arrayBuffer());
    if (crypto.createHash('sha256').update(buffer).digest('hex') !== latestCache.digest) throw new Error('go-music-api SHA-256 校验失败');
    fs.writeFileSync(zipPath, buffer);
    fs.mkdirSync(extractDir, { recursive:true });
    await extract(zipPath, { dir:extractDir });
    const candidates = [];
    const visit = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes:true })) { const target = path.join(dir, entry.name); if (entry.isDirectory()) visit(target); else if (/^go-music-api\.exe$/i.test(entry.name)) candidates.push(target); } };
    visit(extractDir);
    if (!candidates.length) throw new Error('压缩包内未找到 go-music-api.exe');
    fs.copyFileSync(candidates[0], staging);
    const info = await binaryVersion(staging);
    if (!info || info.apiVersion !== '1') throw new Error('二进制版本或 API 版本验证失败');
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    if (fs.existsSync(binaryPath())) fs.renameSync(binaryPath(), backup);
    fs.renameSync(staging, binaryPath());
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    return getStatus(false);
  } catch (error) {
    try { if (fs.existsSync(backup)) { if (fs.existsSync(binaryPath())) fs.unlinkSync(binaryPath()); fs.renameSync(backup, binaryPath()); } } catch {}
    throw error;
  } finally {
    try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
    try { if (fs.existsSync(staging)) fs.unlinkSync(staging); } catch {}
    try { if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive:true, force:true }); } catch {}
  }
}

function randomPort() { return crypto.randomInt(10000, 65536); }
function parseJsonLine(line) { try { return JSON.parse(String(line).trim()); } catch { return null; } }
function spawnAttempt(candidatePort, token) {
  return new Promise((resolve) => {
    fs.mkdirSync(dataDir(), { recursive:true });
    const proc = spawn(binaryPath(), ['--ranpak-mode','--host','127.0.0.1','--port',String(candidatePort),'--data-dir',dataDir(),'--disable-swagger','--disable-compat'], {
      cwd:toolDir(), windowsHide:true, env:{ ...process.env, RANPAK_MUSIC_API_TOKEN:token }, stdio:['ignore','pipe','pipe'],
    });
    let buffer = '', stderr = '', settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ...value, proc, stderr }); };
    proc.stdout.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
      for (const line of lines) { const event = parseJsonLine(line); if (event?.event === 'ready') finish({ ok:true, event }); }
    });
    proc.stderr.on('data', chunk => { if (stderr.length < 64 * 1024) stderr += chunk.toString(); });
    proc.on('error', error => finish({ ok:false, error:error.message }));
    proc.on('close', code => {
      const event = parseJsonLine(buffer);
      finish({ ok:false, conflict:code === 12 || event?.code === 'address_in_use', code, event });
    });
    const timer = setTimeout(() => { killTree(proc); finish({ ok:false, error:'等待服务启动超时' }); }, 20000);
  });
}
async function start() {
  initialize();
  if (child && serviceInfo) return getStatus(false);
  if (starting) return starting;
  starting = (async () => {
    if (!(await binaryVersion())) throw errorWithStatus('请先在设置中安装 go-music-api', 409);
    const tried = new Set();
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
      let candidate; do { candidate = randomPort(); } while (tried.has(candidate)); tried.add(candidate);
      const token = crypto.randomBytes(32).toString('hex');
      const result = await spawnAttempt(candidate, token);
      if (!result.ok) {
        killTree(result.proc);
        if (result.conflict) continue;
        throw errorWithStatus(result.error || result.stderr || result.event?.message || 'go-music-api 启动失败', 502);
      }
      child = result.proc; port = candidate; apiToken = token; expectedStop = false;
      child.on('close', () => {
        if (child === result.proc) { child = null; port = 0; apiToken = ''; serviceInfo = null; if (!expectedStop && activeJob) activeJob.logs.push('音乐服务异常退出，将在重试时重新启动'); }
      });
      try {
        const response = await apiRequest('/api/v1/system/status', { ensure:false });
        const info = response?.data || response;
        if (info?.app !== 'go-music-api' || String(info?.apiVersion) !== '1' || !info?.ranpakMode) throw new Error('服务身份验证失败');
        serviceInfo = info;
        scheduleQQLocalSync();
        setImmediate(() => { syncQQLocalCookie({ reason:'service_start', silent:true }).catch(() => {}); });
        return getStatus(false);
      } catch (error) { expectedStop = true; killTree(child); child = null; port = 0; apiToken = ''; serviceInfo = null; throw error; }
    }
    throw errorWithStatus('未能找到可用的五位本地端口', 503);
  })();
  try { return await starting; } finally { starting = null; }
}
async function stop() {
  expectedStop = true;
  stopQQLocalSyncSchedule();
  const proc = child;
  if (proc && port && apiToken) {
    try { await apiRequest('/api/v1/system/shutdown', { method:'POST', ensure:false, timeout:5000 }); } catch {}
    if (proc.exitCode === null) await Promise.race([new Promise(resolve => proc.once('close', resolve)), new Promise(resolve => setTimeout(resolve, 2000))]);
  }
  if (proc?.exitCode === null) killTree(proc);
  if (child === proc) child = null;
  port = 0; apiToken = ''; serviceInfo = null;
  return getStatus(false);
}
async function apiRequest(apiPath, options = {}) {
  if (options.ensure !== false) await start();
  if (!port || !apiToken) throw errorWithStatus('音乐服务未启动', 503);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout || 60000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
      method:options.method || 'GET', headers:{ Authorization:`Bearer ${apiToken}`, ...(options.body ? {'Content-Type':'application/json'} : {}), ...(options.headers || {}) },
      body:options.body ? JSON.stringify(options.body) : undefined, signal:options.signal || controller.signal,
    });
    if (options.raw) {
      if (!response.ok && response.status !== 206) {
        const rawError = await response.text();
        let message = rawError;
        try { const parsed = JSON.parse(rawError); message = parsed?.msg || parsed?.message || parsed?.error || rawError; } catch {}
        throw errorWithStatus(message || `音乐服务请求失败 (${response.status})`, response.status >= 400 ? response.status : 502);
      }
      return response;
    }
    const text = await response.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { throw errorWithStatus(text || '音乐服务返回了无法识别的数据', 502); }
    if (!response.ok || (data?.code && data.code !== 200)) throw errorWithStatus(data?.msg || data?.error || `音乐服务请求失败 (${response.status})`, response.status >= 400 ? response.status : 502);
    return data;
  } catch (error) {
    if (error.name === 'AbortError') throw errorWithStatus('音乐服务请求超时或已取消', 504);
    throw error;
  } finally { clearTimeout(timer); }
}
async function getStatus(autoCheck = true) {
  initialize(); loadLatestCache();
  if (autoCheck && (!latestCache.checkedAt || Date.now() - latestCache.checkedAt >= CHECK_INTERVAL)) { try { return await checkUpdate(true); } catch {} }
  const info = await binaryVersion();
  return { installed:Boolean(info), version:info?.version || '', apiVersion:info?.apiVersion || '', latestVersion:latestCache.version || '', updateAvailable:Boolean(info?.version && latestCache.version && info.version !== latestCache.version), checkedAt:latestCache.checkedAt || 0, running:Boolean(child && serviceInfo), busy:Boolean(activeJob || Array.from(jobs.values()).some(job => job.status === 'queued')), binaryPath:binaryPath(), capabilities:serviceInfo?.capabilities || [] };
}

function text(value, max = 500) { return String(value ?? '').trim().slice(0, max); }
function validateSource(value) { const source = text(value, 30); if (!SOURCES.has(source)) throw errorWithStatus(`不支持的音乐源：${source}`); return source; }
function normalizeExtra(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 20)) { if (/^[A-Za-z0-9_.-]{1,60}$/.test(key)) result[key] = text(typeof item === 'object' ? JSON.stringify(item) : item, 200); }
  return result;
}
function normalizeSong(value = {}) {
  const rawExtra = value.extra ?? value.Extra;
  const membership = {};
  for (const name of ['vip','is_vip','isVip','fee','pay','need_pay','needPay','privilege','copyright']) {
    if (value[name] !== undefined && value[name] !== null) membership[name] = value[name];
  }
  const extra = normalizeExtra({ ...(rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra) ? rawExtra : {}), ...membership });
  const rawVip = value.is_vip ?? value.isVip ?? value.vip ?? extra.is_vip ?? extra.isVip ?? extra.vip ?? extra.pay_play;
  const normalizedVip = rawVip === undefined || rawVip === null || String(rawVip).trim() === ''
    ? null
    : !['0','false','free','none','null','undefined'].includes(String(rawVip).trim().toLowerCase());
  return { kind:'song', id:text(value.id ?? value.ID, 300), source:text(value.source ?? value.Source, 30), name:text(value.name ?? value.Name, 500) || '未命名歌曲', artist:text(value.artist ?? value.Artist, 500), album:text(value.album ?? value.Album, 500), albumId:text(value.album_id ?? value.albumId ?? value.AlbumID, 300), duration:Number(value.duration ?? value.Duration ?? 0), cover:text(value.cover ?? value.Cover, 2000), link:text(value.link ?? value.Link, 2000), isVip:normalizedVip, extra };
}
function normalizeCollection(value = {}, kind) {
  return { kind, id:text(value.id ?? value.ID, 300), source:text(value.source ?? value.Source, 30), name:text(value.name ?? value.Name, 500) || (kind === 'album' ? '未命名专辑' : '未命名歌单'), creator:text(value.creator ?? value.Creator ?? value.artist ?? value.Artist, 500), description:text(value.description ?? value.Description, 1000), cover:text(value.cover ?? value.Cover, 2000), trackCount:Number(value.track_count ?? value.trackCount ?? value.TrackCount ?? 0), link:text(value.link ?? value.Link, 2000) };
}
function normalizeCategory(value = {}, fallbackSource = '') {
  return { id:text(value.id ?? value.ID, 300), name:text(value.name ?? value.Name, 300), group:text(value.group ?? value.Group, 200), source:text(value.source ?? value.Source ?? fallbackSource, 30), count:Number(value.count ?? value.Count ?? 0), hot:Boolean(value.hot ?? value.Hot) };
}
async function search(body = {}) {
  const query = text(body.query ?? body.q, 500);
  if (!query) throw errorWithStatus('请输入搜索关键词或分享链接');
  const type = SEARCH_TYPES.has(body.type) ? body.type : 'song';
  const sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(validateSource))].slice(0, SOURCES.size) : [];
  const params = new URLSearchParams({ q:query, type }); sources.forEach(source => params.append('sources', source));
  const result = await apiRequest(`/api/v1/music/search?${params}` , { timeout:120000 });
  const data = result?.data || {};
  return { type:data.type || type, songs:(data.songs || []).slice(0, MAX_ITEMS).map(normalizeSong), playlists:(data.playlists || []).slice(0, MAX_ITEMS).map(item => normalizeCollection(item, 'playlist')), albums:(data.albums || []).slice(0, MAX_ITEMS).map(item => normalizeCollection(item, 'album')) };
}
async function collectionDetail(kind, body = {}) {
  const source = validateSource(body.source); const id = text(body.id, 300);
  if (!id) throw errorWithStatus('缺少媒体 ID');
  const endpoint = kind === 'album' ? '/api/v1/album/detail' : '/api/v1/playlist/detail';
  const result = await apiRequest(`${endpoint}?${new URLSearchParams({ source, id })}`, { timeout:120000 });
  const data = result?.data || result;
  const songs = Array.isArray(data) ? data : data?.songs || [];
  return songs.slice(0, MAX_ITEMS).map(normalizeSong);
}
function pagination(body = {}) { return { page:Math.max(1, Math.min(10000, Number(body.page) || 1)), limit:Math.max(1, Math.min(100, Number(body.limit) || 30)) }; }
async function recommendPlaylists(body = {}) {
  const sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(validateSource))].slice(0, SOURCES.size) : [];
  const params = new URLSearchParams(); sources.forEach(source => params.append('sources', source));
  const result = await apiRequest(`/api/v1/playlist/recommend?${params}`, { timeout:120000 });
  return (result?.data || []).slice(0, MAX_ITEMS).map(item => normalizeCollection(item, 'playlist'));
}
async function playlistCategories(body = {}) {
  const sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(validateSource))].slice(0, SOURCES.size) : [];
  const params = new URLSearchParams(); sources.forEach(source => params.append('sources', source));
  const result = await apiRequest(`/api/v1/playlist/categories?${params}`, { timeout:120000 });
  return (result?.data || []).map(group => ({ source:text(group.source,30), name:text(group.name,200), error:text(group.error,500), categories:(group.categories || []).slice(0, MAX_ITEMS).map(item => normalizeCategory(item, group.source)).filter(item => item.id && item.name) }));
}
async function categoryPlaylists(body = {}) {
  const source = validateSource(body.source), categoryId = text(body.categoryId ?? body.category_id, 300); if (!categoryId) throw errorWithStatus('请选择分类标签');
  const pageInfo = pagination(body); const params = new URLSearchParams({ source, category_id:categoryId, page:String(pageInfo.page), limit:String(pageInfo.limit) });
  const result = await apiRequest(`/api/v1/playlist/category?${params}`, { timeout:120000 }); const data = result?.data || {};
  return { ...pageInfo, source, categoryId, playlists:(data.playlists || []).slice(0, MAX_ITEMS).map(item => normalizeCollection(item, 'playlist')) };
}
async function userPlaylists(body = {}) {
  const source = validateSource(body.source); if (!['netease','qq','kugou'].includes(source)) throw errorWithStatus('该平台不支持个人歌单');
  const pageInfo = pagination(body); const params = new URLSearchParams({ source, page:String(pageInfo.page), limit:String(pageInfo.limit) });
  const result = await apiRequest(`/api/v1/playlist/user?${params}`, { timeout:120000 }); const data = result?.data || {};
  return { ...pageInfo, source, playlists:(data.playlists || []).slice(0, MAX_ITEMS).map(item => normalizeCollection(item, 'playlist')) };
}
async function loginSources() { const result = await apiRequest('/api/v1/system/qr_login/sources'); return result?.data || []; }
async function createLogin(source) { source = text(source, 20); if (!['netease','qq','qq_wx','kugou','bilibili'].includes(source)) throw errorWithStatus('该平台不支持扫码登录'); return (await apiRequest(`/api/v1/system/qr_login/${source}`, { method:'POST' }))?.data; }
async function loginStatus(source, key) { source = text(source, 20); key = text(key, 1000); if (!key) throw errorWithStatus('缺少登录 key'); return (await apiRequest(`/api/v1/system/qr_login/${source}?${new URLSearchParams({ key })}`))?.data; }
async function cookieStatus() { return (await apiRequest('/api/v1/system/cookies/status'))?.data || {}; }
async function cookieDiagnostics() {
  try { return (await apiRequest('/api/v1/system/cookies/diagnostics'))?.data || {}; }
  catch {
    const status = await cookieStatus();
    return Object.fromEntries(Object.entries(status).map(([source, configured]) => [source, { configured:Boolean(configured), credentialReady:null }]));
  }
}
function diagnosticBoolean(value, keys) {
  for (const key of keys) if (typeof value?.[key] === 'boolean') return value[key];
  return null;
}
function normalizeQQDiagnostic(value = {}, configured = false) {
  const isConfigured = Boolean(value.configured ?? configured);
  const loginValid = diagnosticBoolean(value, ['loginValid', 'login_valid', 'authenticated', 'cookieValid', 'cookie_valid', 'valid']);
  const credentialVerified = diagnosticBoolean(value, ['vkeyValid', 'vkey_valid']);
  let credentialReady = credentialVerified ?? diagnosticBoolean(value, ['vkeyReady', 'vkey_ready', 'playbackReady', 'playback_ready', 'playbackCredentialReady', 'credentialReady', 'credential_ready']);
  const missing = value.missingFields ?? value.missing_fields ?? value.missing;
  if (credentialReady === null && Array.isArray(missing)) credentialReady = isConfigured && missing.length === 0;
  return { configured:isConfigured, loginValid, credentialReady, credentialVerified };
}
function cacheQQValidation(value) { qqCredentialValidation = value; return value; }
function cachedQQValidation() {
  if (!qqCredentialValidation?.checkedAt || Date.now() - Date.parse(qqCredentialValidation.checkedAt) > 5 * 60 * 1000) return null;
  return qqCredentialValidation;
}
async function probeQQVkey() {
  const params = new URLSearchParams({ q:'稻香', type:'song' }); params.append('sources', 'qq');
  const result = await apiRequest(`/api/v1/music/search?${params}`, { timeout:60000 });
  const songs = (result?.data?.songs || []).map(normalizeSong).filter(item => item.source === 'qq' && item.id).slice(0, 6);
  if (!songs.length) return { state:'unknown', message:'QQ 音乐未返回可用于 vkey 校验的歌曲' };
  let checked = 0;
  for (const song of songs) {
    try {
      const inspected = await apiRequest(`/api/v1/music/inspect?${songParams(song)}`, { timeout:30000 });
      checked += 1;
      if (inspected?.valid) return { state:'valid', message:`vkey 已通过歌曲“${text(song.name, 80)}”的播放地址校验` };
    } catch {}
  }
  return { state:checked ? 'invalid' : 'unknown', message:checked ? `连续 ${checked} 首 QQ 歌曲未能签发播放 vkey，请重新登录` : 'vkey 在线探测请求失败' };
}
async function validateQQCredentials(options = {}) {
  if (options.localSync !== false) { try { await syncQQLocalCookie({ reason:'validation', silent:true }); } catch {} }
  const checkedAt = nowIso();
  let status = {}, diagnostics = {};
  try { [status, diagnostics] = await Promise.all([cookieStatus(), cookieDiagnostics()]); }
  catch (error) {
    return cacheQQValidation({ configured:false, loginState:'unknown', vkeyState:'unknown', loginMessage:'无法读取 QQ 音乐登录配置', vkeyMessage:'无法读取 vkey 状态', checkedAt, error:text(error?.message, 300) });
  }
  const normalized = normalizeQQDiagnostic(diagnostics?.qq || {}, status?.qq);
  if (!normalized.configured) return cacheQQValidation({ configured:false, loginState:'missing', vkeyState:'missing', loginMessage:'尚未配置 QQ 音乐 Cookie', vkeyMessage:'尚未获取 vkey', checkedAt });

  let loginState = normalized.loginValid === true ? 'valid' : normalized.loginValid === false ? 'invalid' : 'unknown';
  let loginMessage = loginState === 'valid' ? 'QQ 音乐登录有效' : loginState === 'invalid' ? 'QQ 音乐登录已失效' : '正在验证 QQ 音乐登录';
  try {
    await apiRequest('/api/v1/playlist/user?source=qq&page=1&limit=1', { timeout:30000 });
    loginState = 'valid'; loginMessage = 'QQ 音乐账号登录有效';
  } catch (error) {
    const message = text(error?.message, 300);
    const authFailure = /cookie|登录|未登录|凭证|授权|认证|unauth|forbidden|expired|失效|过期/i.test(message) || [401, 403].includes(error?.statusCode);
    loginState = authFailure ? 'invalid' : 'unknown';
    loginMessage = authFailure ? 'QQ 音乐登录已失效，请重新登录' : `暂时无法验证 QQ 登录：${message || '请求失败'}`;
  }

  let vkeyState = normalized.credentialVerified === true ? 'valid' : normalized.credentialReady === true ? 'ready' : normalized.credentialReady === false ? 'invalid' : 'unknown';
  let vkeyMessage = vkeyState === 'valid' ? 'vkey 播放凭证有效' : vkeyState === 'ready' ? 'vkey 字段完整，准备进行在线播放校验' : vkeyState === 'invalid' ? '缺少有效的 vkey 播放凭证' : '准备进行 vkey 在线探测';
  if (loginState === 'invalid') { vkeyState = 'invalid'; vkeyMessage = '登录已失效，vkey 不可用'; }
  else if (loginState === 'valid' && ['ready','unknown'].includes(vkeyState)) {
    try { const probe = await probeQQVkey(); vkeyState = probe.state; vkeyMessage = probe.message; }
    catch (error) { vkeyState = 'ready'; vkeyMessage = `账号鉴权有效，vkey 可按歌曲签发；在线探测暂时失败：${text(error?.message, 160)}`; }
    if (vkeyState === 'unknown') { vkeyState = 'ready'; vkeyMessage = '账号鉴权有效，vkey 可按歌曲签发；将在实际播放时再次校验'; }
  }
  return cacheQQValidation({ configured:true, loginState, vkeyState, loginMessage, vkeyMessage, checkedAt });
}
async function setCookie(source, cookie) { source = validateSource(source); cookie = text(cookie, 20000); if (!cookie) throw errorWithStatus('Cookie 不能为空'); const result = (await apiRequest(`/api/v1/system/cookies/${source}`, { method:'PUT', body:{ cookie } }))?.data; if (source === 'qq') qqCredentialValidation = null; return result; }
async function deleteCookie(source) { source = validateSource(source); const result = (await apiRequest(`/api/v1/system/cookies/${source}`, { method:'DELETE' }))?.data; if (source === 'qq') qqCredentialValidation = null; return result; }

function publicQQLocalSyncState() {
  return { ...qqLocalSyncState, fields:{ ...qqLocalSyncState.fields } };
}
function updateQQLocalSyncState(value) {
  qqLocalSyncState = { ...qqLocalSyncState, ...value, fields:{ ...qqLocalSyncState.fields, ...(value.fields || {}) } };
  return publicQQLocalSyncState();
}
function stopQQLocalSyncSchedule() {
  if (qqLocalSyncTimer) clearInterval(qqLocalSyncTimer);
  qqLocalSyncTimer = null;
}
function scheduleQQLocalSync() {
  stopQQLocalSyncSchedule();
  if (process.platform !== 'win32') return;
  qqLocalSyncTimer = setInterval(() => {
    if (child && serviceInfo) syncQQLocalCookie({ reason:'timer', silent:true }).catch(() => {});
  }, QQ_LOCAL_SYNC_INTERVAL);
  qqLocalSyncTimer.unref?.();
}
function qqLocalSyncStatus() { return publicQQLocalSyncState(); }
async function syncQQLocalCookie(options = {}) {
  const force = Boolean(options.force);
  const silent = Boolean(options.silent);
  if (qqLocalSyncPromise) return qqLocalSyncPromise;
  if (process.platform !== 'win32') {
    const state = updateQQLocalSyncState({ supported:false, status:'unsupported', message:'仅 Windows 支持从本机 QQ 音乐同步登录态', checkedAt:nowIso() });
    if (silent) return state;
    throw errorWithStatus(state.message, 409);
  }
  const lastCheck = Date.parse(qqLocalSyncState.checkedAt || '');
  if (!force && Number.isFinite(lastCheck) && Date.now() - lastCheck < 60 * 1000) return publicQQLocalSyncState();
  qqLocalSyncPromise = (async () => {
    updateQQLocalSyncState({ status:'checking', message:'正在读取本机 QQ 音乐登录态', checkedAt:nowIso() });
    try {
      const extracted = await qqLocalCookie.runReader();
      const changed = force || extracted.fingerprint !== qqLocalCredentialFingerprint;
      if (changed) {
        await setCookie('qq', extracted.cookie);
        qqLocalCredentialFingerprint = extracted.fingerprint;
      }
      qqCredentialValidation = null;
      const state = updateQQLocalSyncState({
        status:changed ? 'synced' : 'current',
        message:changed ? '已从本机 QQ 音乐同步播放凭证' : '本机 QQ 音乐凭证已是最新',
        checkedAt:nowIso(), syncedAt:changed ? nowIso() : qqLocalSyncState.syncedAt,
        fields:extracted.fields,
      });
      if (options.validate) return { ...state, validation:await validateQQCredentials({ localSync:false }) };
      return state;
    } catch (error) {
      const code = String(error?.code || 'reader_failed');
      const state = updateQQLocalSyncState({ status:code, message:text(error?.message || '本机 QQ 音乐凭证同步失败', 300), checkedAt:nowIso() });
      if (silent) return state;
      throw errorWithStatus(state.message, code === 'access_denied' ? 403 : 409);
    }
  })();
  try { return await qqLocalSyncPromise; } finally { qqLocalSyncPromise = null; }
}
function qqPlaybackCookieReady(cookie) {
  const values = Object.fromEntries(String(cookie || '').split(';').map(part => part.trim().split(/=(.*)/s).slice(0,2)).filter(pair => pair.length === 2));
  return Boolean(values.uin || values.musicid || values.wxuin) && Boolean(values.qm_keyst || values.qqmusic_key || values.musickey);
}
function closeQQBrowserLogin(status = '', message = '') {
  if (qqLoginTimer) clearInterval(qqLoginTimer); qqLoginTimer = null;
  const window = qqLoginWindow; qqLoginWindow = null;
  if (status) qqLoginState = { status, message };
  if (window && !window.isDestroyed()) window.close();
}
async function startQQBrowserLogin() {
  const { BrowserWindow, session } = require('electron');
  if (qqLoginWindow && !qqLoginWindow.isDestroyed()) { qqLoginWindow.focus(); return qqLoginState; }
  const loginSession = session.fromPartition('ranpak-qq-music-login');
  qqLoginState = { status:'waiting', message:'请在 QQ 音乐官方页面完成登录' };
  const window = new BrowserWindow({ width:1000, height:760, show:true, title:'QQ 音乐登录', autoHideMenuBar:true, webPreferences:{ session:loginSession, contextIsolation:true, nodeIntegration:false, sandbox:true } });
  qqLoginWindow = window;
  const allowed = value => { try { const parsed = new URL(value); return parsed.protocol === 'https:' && (parsed.hostname === 'qq.com' || parsed.hostname.endsWith('.qq.com')); } catch { return false; } };
  window.webContents.setWindowOpenHandler(({ url }) => { if (allowed(url)) window.loadURL(url); return { action:'deny' }; });
  window.webContents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  window.on('closed', () => { if (qqLoginWindow === window) { qqLoginWindow = null; if (qqLoginState.status === 'waiting') qqLoginState = { status:'canceled', message:'登录窗口已关闭' }; } if (qqLoginTimer) clearInterval(qqLoginTimer); qqLoginTimer = null; });
  await window.loadURL('https://y.qq.com/');
  const startedAt = Date.now(); let checking = false;
  qqLoginTimer = setInterval(async () => {
    if (checking || !qqLoginWindow || qqLoginWindow.isDestroyed()) return; checking = true;
    try {
      const values = await loginSession.cookies.get({});
      const cookie = values.filter(item => item.value && (item.domain === 'qq.com' || item.domain.endsWith('.qq.com'))).map(item => `${item.name}=${item.value}`).join('; ');
      if (qqPlaybackCookieReady(cookie)) {
        await setCookie('qq', cookie);
        qqLoginState = { status:'success', message:'QQ 音乐播放凭证已保存' };
        closeQQBrowserLogin();
      } else if (Date.now() - startedAt > 5 * 60 * 1000) closeQQBrowserLogin('expired', '登录等待超时，请重试');
    } catch (error) { qqLoginState = { status:'failed', message:error.message || '读取 QQ 音乐登录态失败' }; }
    finally { checking = false; }
  }, 1000);
  return qqLoginState;
}
function qqBrowserLoginStatus() { return qqLoginState; }

function safePart(value, fallback = '未命名') {
  const name = text(value, 300).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  return (reserved.test(name) ? `_${name}` : name || fallback).slice(0, 120);
}
function uniquePath(dir, base, ext) {
  let target = path.join(dir, `${base}.${ext}`), index = 1;
  while (fs.existsSync(target)) target = path.join(dir, `${base} (${index++}).${ext}`);
  return target;
}
function detectExtension(file, contentType = '') {
  let head = Buffer.alloc(0); try { const fd = fs.openSync(file, 'r'); head = Buffer.alloc(16); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd); } catch {}
  if (head.subarray(0,4).toString() === 'fLaC') return 'flac';
  if (head.subarray(0,3).toString() === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'mp3';
  if (head.subarray(0,4).toString() === 'OggS') return 'ogg';
  if (head.subarray(4,8).toString() === 'ftyp') return 'm4a';
  if (/flac/i.test(contentType)) return 'flac'; if (/ogg/i.test(contentType)) return 'ogg'; if (/mp4|m4a|aac/i.test(contentType)) return 'm4a'; return 'mp3';
}
function sniffAudioMime(chunk, fallback = '') {
  const head = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || []);
  if (head.subarray(0,4).toString() === 'fLaC') return 'audio/flac';
  if (head.subarray(0,3).toString() === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (head.subarray(0,4).toString() === 'OggS') return 'audio/ogg';
  if (head.subarray(4,8).toString() === 'ftyp') return 'audio/mp4';
  return fallback;
}
function songParams(item) {
  const source = validateSource(item.source), id = text(item.id, 300); if (!id) throw errorWithStatus('歌曲 ID 不能为空');
  const params = new URLSearchParams({ id, source, name:text(item.name,500), artist:text(item.artist,500), album:text(item.album,500), cover:text(item.cover,2000), duration:String(Number(item.duration || 0)), extra:JSON.stringify(normalizeExtra(item.extra)) });
  return params;
}
function cleanupPlaybackTickets() { const now = Date.now(); for (const [ticket, value] of playbackTickets) if (value.expiresAt <= now) playbackTickets.delete(ticket); while (playbackTickets.size > 500) playbackTickets.delete(playbackTickets.keys().next().value); }
function createPlayback(body = {}) {
  cleanupPlaybackTickets(); const item = normalizeSong(body.item || body); validateSource(item.source); if (!item.id) throw errorWithStatus('歌曲 ID 不能为空');
  const ticket = crypto.randomBytes(32).toString('hex'); playbackTickets.set(ticket, { item, expiresAt:Date.now() + 2 * 60 * 60 * 1000 });
  return { ticket, streamPath:`/music-download/play/${ticket}`, item };
}
async function preparePlayback(body = {}) {
  const item = normalizeSong(body.item || body); validateSource(item.source); if (!item.id) throw errorWithStatus('歌曲 ID 不能为空');
  let inspected = await apiRequest(`/api/v1/music/inspect?${songParams(item)}`, { timeout:30000 });
  if (!inspected?.valid && item.source === 'qq') {
    const synced = await syncQQLocalCookie({ reason:'playback_recovery', force:true, silent:true });
    if (['synced','current'].includes(synced.status)) {
      try { inspected = await apiRequest(`/api/v1/music/inspect?${songParams(item)}`, { timeout:30000 }); } catch {}
    }
  }
  if (!inspected?.valid) {
    if (item.source === 'qq') {
      let validation = cachedQQValidation();
      if (!validation) { try { validation = await validateQQCredentials(); } catch {} }
      const ready = validation?.loginState === 'valid' && ['valid','ready'].includes(validation?.vkeyState);
      throw errorWithStatus(ready
        ? 'QQ 音乐未返回播放地址，该歌曲可能受会员等级、版权或地区限制'
        : 'QQ 音乐登录态缺少有效播放凭证，请重新扫码登录后再试', 403);
    }
    throw errorWithStatus('该歌曲当前没有可用的播放地址', 404);
  }
  return createPlayback({ item });
}
async function lyric(body = {}) {
  const item = normalizeSong(body.item || body);
  validateSource(item.source);
  if (!item.id) throw errorWithStatus('歌曲 ID 不能为空');
  const response = await apiRequest(`/api/v1/music/lyric/file?${songParams(item)}`, { raw:true, timeout:120000 });
  const content = await response.text();
  return { text:String(content || '').slice(0, 2 * 1024 * 1024), format:'lrc' };
}
async function pipePlayback(ticket, range, req, res) {
  cleanupPlaybackTickets(); const entry = playbackTickets.get(text(ticket, 128)); if (!entry) throw errorWithStatus('播放链接已失效', 404); entry.expiresAt = Date.now() + 2 * 60 * 60 * 1000;
  const controller = new AbortController(); res.on('close', () => controller.abort());
  const response = await apiRequest(`/api/v1/music/stream?${songParams(entry.item)}`, { raw:true, signal:controller.signal, timeout:24*60*60*1000, headers:range ? { Range:text(range,200) } : {} });
  res.status(response.status); for (const header of ['content-length','content-range','accept-ranges','cache-control']) { const value=response.headers.get(header); if (value) res.setHeader(header,value); }
  const upstreamType = response.headers.get('content-type') || 'application/octet-stream';
  res.setHeader('Content-Type', entry.mime || upstreamType);
  const mimeSniffer = new Transform({ transform(chunk, _encoding, callback) { if (!entry.mime) { entry.mime = sniffAudioMime(chunk, upstreamType); res.setHeader('Content-Type', entry.mime); } callback(null, chunk); } });
  res.setHeader('Cache-Control','private, no-store'); await pipeline(Readable.fromWeb(response.body), mimeSniffer, res);
}
function revokePlayback(ticket) { return playbackTickets.delete(text(ticket, 128)); }
function createJobs(body = {}) {
  initialize();
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > MAX_ITEMS) throw errorWithStatus(`一次请选择 1-${MAX_ITEMS} 首歌曲`);
  const config = readToolsConfig(); const outputDir = path.resolve(text(body.outputDir || config.musicDownload?.outputDir || defaultOutputDir(), 2000)); fs.mkdirSync(outputDir, { recursive:true });
  const created = items.map(raw => {
    const item = normalizeSong(raw); validateSource(item.source); if (!item.id) throw errorWithStatus('歌曲 ID 不能为空');
    const id = crypto.randomUUID(); const job = { id, title:item.name, artist:item.artist, source:item.source, mediaId:item.id, status:'queued', progress:0, downloadedBytes:0, totalBytes:0, speed:0, outputDir, outputPath:'', error:'', logs:[], withLyrics:Boolean(body.withLyrics), withCover:Boolean(body.withCover), createdAt:nowIso(), updatedAt:nowIso(), item, controller:null };
    jobs.set(id, job); return publicJob(job);
  });
  persistJobs(); queueMicrotask(processQueue); return created;
}
async function processQueue() {
  if (activeJob) return;
  const job = Array.from(jobs.values()).find(item => item.status === 'queued'); if (!job) return;
  activeJob = job; job.status = 'running'; job.updatedAt = nowIso(); job.controller = new AbortController(); persistJobs();
  try { await downloadJob(job); if (job.status !== 'canceled') { job.status = 'success'; job.progress = 100; } }
  catch (error) { if (job.status !== 'canceled') { job.status = error.name === 'AbortError' ? 'canceled' : 'failed'; job.error = error.message || '下载失败'; job.logs.push(job.error); } }
  finally { job.controller = null; job.updatedAt = nowIso(); activeJob = null; persistJobs(); queueMicrotask(processQueue); }
}
async function downloadJob(job) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await downloadJobOnce(job); }
    catch (error) {
      lastError = error;
      if (job.status === 'canceled' || child || attempt >= 3) throw error;
      job.logs.push(`音乐服务异常退出，正在自动重启（${attempt + 1}/3）`);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}
async function downloadJobOnce(job) {
  await start();
  const params = songParams(job.item); const partPath = path.join(job.outputDir, `.${job.id}.part`); const existing = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
  const response = await apiRequest(`/api/v1/music/stream?${params}`, { raw:true, signal:job.controller.signal, timeout:24*60*60*1000, headers:existing ? { Range:`bytes=${existing}-` } : {} });
  const append = existing > 0 && response.status === 206; if (!append && existing) fs.truncateSync(partPath, 0);
  const startBytes = append ? existing : 0; const responseBytes = Number(response.headers.get('content-length') || 0); job.totalBytes = responseBytes ? startBytes + responseBytes : 0;
  let downloaded = startBytes, lastBytes = downloaded, lastAt = Date.now();
  const progress = new Transform({ transform(chunk, _encoding, callback) { downloaded += chunk.length; const now = Date.now(); if (now - lastAt >= 500) { job.downloadedBytes = downloaded; job.progress = job.totalBytes ? Math.min(99, downloaded / job.totalBytes * 100) : 0; job.speed = (downloaded - lastBytes) / ((now - lastAt) / 1000); lastBytes = downloaded; lastAt = now; job.updatedAt = nowIso(); } callback(null, chunk); } });
  await pipeline(Readable.fromWeb(response.body), progress, fs.createWriteStream(partPath, { flags:append ? 'a' : 'w' }));
  job.downloadedBytes = downloaded; const ext = detectExtension(partPath, response.headers.get('content-type') || ''); const base = `${safePart(job.item.name)} - ${safePart(job.item.artist || '未知歌手')} [${safePart(job.item.source)}-${safePart(job.item.id)}]`; const target = uniquePath(job.outputDir, base, ext); fs.renameSync(partPath, target); job.outputPath = target;
  if (job.withLyrics) await downloadSidecar(job, `/api/v1/music/lyric/file?${params}`, uniquePath(job.outputDir, base, 'lrc'));
  if (job.withCover && /^https?:\/\//i.test(job.item.cover)) await downloadSidecar(job, `/api/v1/music/cover?${new URLSearchParams({ url:job.item.cover, source:job.item.source, name:job.item.name, artist:job.item.artist })}`, uniquePath(job.outputDir, base, 'jpg'));
}
async function downloadSidecar(job, endpoint, target) {
  try { const response = await apiRequest(endpoint, { raw:true, signal:job.controller.signal, timeout:120000 }); await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(target)); }
  catch (error) { job.logs.push(`附加文件下载失败：${error.message}`); }
}
function listJobs() { initialize(); return Array.from(jobs.values()).sort((a,b) => b.createdAt.localeCompare(a.createdAt)).map(publicJob); }
function cancelJob(id) { initialize(); const job = jobs.get(id); if (!job) throw errorWithStatus('任务不存在', 404); if (job.status === 'queued') job.status = 'canceled'; else if (job === activeJob) { job.status = 'canceled'; job.controller?.abort(); } job.updatedAt = nowIso(); persistJobs(); return publicJob(job); }
function retryJob(id) { initialize(); const job = jobs.get(id); if (!job) throw errorWithStatus('任务不存在', 404); if (!['failed','canceled','interrupted'].includes(job.status)) throw errorWithStatus('当前任务不能重试', 409); Object.assign(job, { status:'queued', progress:0, speed:0, error:'', updatedAt:nowIso() }); persistJobs(); queueMicrotask(processQueue); return publicJob(job); }
function deleteJob(id) {
  initialize(); const job = jobs.get(id); if (!job) throw errorWithStatus('任务不存在', 404);
  if (['queued','running','processing'].includes(job.status)) throw errorWithStatus('运行中的任务不能删除，请先取消', 409);
  jobs.delete(id); persistJobs(); return { id, deleted:true };
}
function clearFinishedJobs() {
  initialize(); let deleted = 0;
  for (const [id, job] of jobs) if (!['queued','running','processing'].includes(job.status)) { jobs.delete(id); deleted++; }
  persistJobs(); return { deleted };
}
function shutdown() { expectedStop = true; stopQQLocalSyncSchedule(); closeQQBrowserLogin(); playbackTickets.clear(); qqCredentialValidation = null; if (activeJob) { activeJob.status = 'interrupted'; activeJob.controller?.abort(); } for (const job of jobs.values()) if (['queued','running','processing'].includes(job.status)) job.status = 'interrupted'; persistJobs(); killTree(child); child = null; port = 0; apiToken = ''; serviceInfo = null; }

module.exports = { ASSET_NAME, CHECKSUM_NAME, SOURCES, PORT_ATTEMPTS, QQ_LOCAL_SYNC_INTERVAL, parseRelease, parseChecksum, randomPort, validateSource, normalizeSong, normalizeCollection, normalizeCategory, normalizeExtra, safePart, detectExtension, sniffAudioMime, binaryVersion, checkUpdate, install, start, stop, getStatus, search, playlist:body => collectionDetail('playlist', body), album:body => collectionDetail('album', body), recommendPlaylists, playlistCategories, categoryPlaylists, userPlaylists, createPlayback, preparePlayback, lyric, pipePlayback, revokePlayback, loginSources, createLogin, loginStatus, startQQBrowserLogin, qqBrowserLoginStatus, qqPlaybackCookieReady, normalizeQQDiagnostic, validateQQCredentials, cookieStatus, cookieDiagnostics, setCookie, deleteCookie, qqLocalSyncStatus, syncQQLocalCookie, createJobs, listJobs, cancelJob, retryJob, deleteJob, clearFinishedJobs, shutdown };
