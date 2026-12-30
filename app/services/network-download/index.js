const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const localStore = require('../local-store');
const { readToolsConfig, resolveFfmpegBins } = require('../tools-config');

const GITHUB_LATEST = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const MAX_PLAYLIST_ITEMS = 500;
const MAX_URLS = 50;
const MAX_HISTORY = 200;
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const BROWSERS = new Set(['chrome', 'edge', 'firefox', 'brave', 'chromium', 'opera', 'vivaldi']);
const PRESETS = new Set(['best', '2160', '1440', '1080', '720', '480', '360', 'audio-original', 'mp3', 'm4a', 'advanced']);
const jobs = new Map();
let initialized = false;
let activeJob = null;
let latestCache = { version: '', checkedAt: 0, assetUrl: '', digest: '', checksumUrl: '' };

function runtimeRoot() { return process.env.RAN_PAK_RUNTIME_DIR || path.resolve(__dirname, '..', '..'); }
function toolDir() { return path.join(runtimeRoot(), 'tools', 'yt-dlp'); }
function binaryPath() { return path.join(toolDir(), process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'); }
function defaultOutputDir() {
  try { return path.join(require('electron').app.getPath('downloads'), 'RanPak'); }
  catch { return path.join(os.homedir(), 'Downloads', 'RanPak'); }
}
function nowIso() { return new Date().toISOString(); }
function errorWithStatus(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
function publicJob(job) { const { process: _process, args: _args, ...value } = job; return value; }
function persistJobs() {
  const rows = Array.from(jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_HISTORY).map((job) => {
    const { process: _process, ...stored } = job;
    return stored;
  });
  localStore.put('app_config', 'network_download_jobs', rows);
}
function initialize() {
  if (initialized) return;
  initialized = true;
  const rows = localStore.get('app_config', 'network_download_jobs');
  for (const row of Array.isArray(rows) ? rows.slice(0, MAX_HISTORY) : []) {
    const status = ['queued', 'running', 'processing'].includes(row.status) ? 'interrupted' : row.status;
    jobs.set(row.id, { ...row, status, process: null, args: null });
  }
  persistJobs();
}

function run(bin, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { windowsHide: true, ...options });
    let stdout = '', stderr = '', settled = false;
    const max = options.maxBuffer || 32 * 1024 * 1024;
    const finish = (value) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(value); } };
    child.stdout?.on('data', (chunk) => { if (stdout.length < max) stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { if (stderr.length < max) stderr += chunk.toString(); });
    child.on('error', (error) => finish({ ok: false, code: -1, stdout, stderr, error: error.message }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }));
    const timer = options.timeout ? setTimeout(() => { killTree(child); finish({ ok: false, code: -1, stdout, stderr, error: '操作超时' }); }, options.timeout) : null;
  });
}
function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else child.kill('SIGTERM');
}
async function binaryVersion(bin = binaryPath()) {
  if (!fs.existsSync(bin)) return '';
  const result = await run(bin, ['--version'], { timeout: 15000, maxBuffer: 1024 * 1024 });
  return result.ok ? String(result.stdout).trim().split(/\r?\n/)[0] : '';
}
async function commandAvailable(bin) {
  const result = await run(bin, ['-version'], { timeout: 10000, maxBuffer: 1024 * 1024 });
  return result.ok;
}
async function fetchResponse(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'RanPak yt-dlp manager', Accept: 'application/vnd.github+json' }, redirect: 'follow' });
  if (!response.ok) throw errorWithStatus(`GitHub 请求失败 (${response.status})`, 502);
  return response;
}
function parseRelease(release = {}) {
  const exe = (release.assets || []).find((asset) => asset.name === 'yt-dlp.exe');
  const sums = (release.assets || []).find((asset) => asset.name === 'SHA2-256SUMS');
  if (!exe?.browser_download_url) throw errorWithStatus('官方 Release 中未找到 yt-dlp.exe', 502);
  return {
    version: String(release.tag_name || release.name || '').replace(/^v/, ''),
    assetUrl: exe.browser_download_url,
    digest: String(exe.digest || '').replace(/^sha256:/i, '').toLowerCase(),
    checksumUrl: sums?.browser_download_url || '',
  };
}
function parseChecksum(text, filename = 'yt-dlp.exe') {
  const match = String(text || '').split(/\r?\n/).find((line) => line.trim().endsWith(`  ${filename}`) || line.trim().endsWith(` *${filename}`));
  return match ? match.trim().split(/\s+/)[0].toLowerCase() : '';
}
function verifyDigest(buffer, expected) {
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  return Boolean(expected) && actual === String(expected).toLowerCase();
}
async function checkUpdate(force = false) {
  initialize();
  if (!force && latestCache.checkedAt && Date.now() - latestCache.checkedAt < CHECK_INTERVAL) return getStatus(false);
  const release = await (await fetchResponse(GITHUB_LATEST)).json();
  const info = parseRelease(release);
  latestCache = {
    ...info, checkedAt: Date.now(),
  };
  localStore.setMeta('yt_dlp_latest_cache', JSON.stringify(latestCache));
  return getStatus(false);
}
function loadLatestCache() {
  if (latestCache.checkedAt) return;
  try { latestCache = { ...latestCache, ...JSON.parse(localStore.getMeta('yt_dlp_latest_cache') || '{}') }; } catch {}
}
async function expectedDigest() {
  if (latestCache.digest) return latestCache.digest.toLowerCase();
  if (!latestCache.checksumUrl) throw errorWithStatus('官方 Release 未提供 SHA-256 校验信息', 502);
  const text = await (await fetchResponse(latestCache.checksumUrl)).text();
  const digest = parseChecksum(text);
  if (!digest) throw errorWithStatus('校验文件中未找到 yt-dlp.exe', 502);
  return digest;
}
async function install() {
  initialize(); loadLatestCache();
  if (activeJob || Array.from(jobs.values()).some((job) => ['queued', 'running', 'processing'].includes(job.status))) throw errorWithStatus('存在下载任务，暂不能更新 yt-dlp', 409);
  await checkUpdate(true);
  fs.mkdirSync(toolDir(), { recursive: true });
  const temp = path.join(toolDir(), `yt-dlp-download-${Date.now()}.exe`);
  const backup = `${binaryPath()}.bak`;
  try {
    const buffer = Buffer.from(await (await fetchResponse(latestCache.assetUrl)).arrayBuffer());
    if (buffer.length < 1024 * 1024 || buffer.length > 100 * 1024 * 1024) throw new Error('下载的可执行文件大小异常');
    const expected = await expectedDigest();
    if (!verifyDigest(buffer, expected)) throw new Error('yt-dlp.exe SHA-256 校验失败');
    fs.writeFileSync(temp, buffer);
    const version = await binaryVersion(temp);
    if (!version) throw new Error('yt-dlp.exe 运行验证失败');
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    if (fs.existsSync(binaryPath())) fs.renameSync(binaryPath(), backup);
    fs.renameSync(temp, binaryPath());
    if (fs.existsSync(backup)) fs.unlinkSync(backup);
    return getStatus(false);
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    try { if (!fs.existsSync(binaryPath()) && fs.existsSync(backup)) fs.renameSync(backup, binaryPath()); } catch {}
    throw error;
  }
}
async function getStatus(autoCheck = true) {
  initialize(); loadLatestCache();
  if (autoCheck && (!latestCache.checkedAt || Date.now() - latestCache.checkedAt >= CHECK_INTERVAL)) {
    try { return await checkUpdate(true); } catch {}
  }
  const version = await binaryVersion();
  const bins = resolveFfmpegBins();
  const ffmpegAvailable = await commandAvailable(bins.ffmpeg);
  return {
    installed: Boolean(version), version, latestVersion: latestCache.version || '',
    updateAvailable: Boolean(version && latestCache.version && version !== latestCache.version),
    checkedAt: latestCache.checkedAt || 0, binaryPath: binaryPath(), ffmpegAvailable,
    busy: Boolean(activeJob || Array.from(jobs.values()).some((job) => job.status === 'queued')),
  };
}

function validateUrl(value) {
  let url; try { url = new URL(String(value || '').trim()); } catch { throw errorWithStatus(`无效链接：${value}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw errorWithStatus('仅支持 HTTP/HTTPS 链接');
  return url.href;
}
function authArgs(auth = {}) {
  const cfg = readToolsConfig().ytDlp || {};
  const mode = auth.mode || cfg.cookieMode || 'none';
  if (mode === 'file') {
    const file = String(auth.cookieFile || cfg.cookieFile || '').trim();
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw errorWithStatus('Cookie 文件不存在');
    return ['--cookies', file];
  }
  if (mode === 'browser') {
    const browser = BROWSERS.has(auth.browser) ? auth.browser : cfg.browser;
    if (!BROWSERS.has(browser)) throw errorWithStatus('不支持的浏览器类型');
    const profile = String(auth.browserProfile ?? cfg.browserProfile ?? '').trim();
    return ['--cookies-from-browser', profile ? `${browser}:${profile}` : browser];
  }
  return [];
}
function normalizeFormats(formats) {
  return (Array.isArray(formats) ? formats : []).filter((f) => f && f.format_id).map((f) => ({
    id: String(f.format_id), extension: f.ext || '', resolution: f.resolution || (f.height ? `${f.width || '?'}x${f.height}` : ''),
    height: Number(f.height || 0), fps: Number(f.fps || 0), videoCodec: f.vcodec || '', audioCodec: f.acodec || '',
    bitrate: Number(f.tbr || f.abr || 0), fileSize: Number(f.filesize || f.filesize_approx || 0), note: f.format_note || '',
  }));
}
function normalizeEntry(value, parent = {}) {
  const url = value.webpage_url || value.original_url || value.url || '';
  return {
    id: String(value.id || crypto.randomBytes(5).toString('hex')), url, title: value.title || value.fulltitle || '未命名媒体',
    author: value.uploader || value.channel || value.artist || '', duration: Number(value.duration || 0),
    thumbnail: value.thumbnail || value.thumbnails?.at?.(-1)?.url || '', platform: value.extractor_key || value.extractor || parent.extractor_key || '',
    formats: normalizeFormats(value.formats), playlistTitle: parent.title || '',
  };
}
async function analyze(body = {}) {
  initialize();
  if (!(await binaryVersion())) throw errorWithStatus('请先在设置中下载安装 yt-dlp', 409);
  const source = Array.isArray(body.urls) ? body.urls : String(body.urls || body.url || '').split(/\r?\n/);
  const urls = source.map((item) => String(item).trim()).filter(Boolean);
  if (!urls.length) throw errorWithStatus('请输入链接');
  if (urls.length > MAX_URLS) throw errorWithStatus(`一次最多解析 ${MAX_URLS} 个链接`);
  const results = [];
  for (const item of urls) {
    const url = validateUrl(item);
    const result = await run(binaryPath(), ['--dump-single-json', '--skip-download', '--no-warnings', '--playlist-end', String(MAX_PLAYLIST_ITEMS), ...authArgs(body.auth), '--', url], { timeout: 180000 });
    if (!result.ok) throw errorWithStatus(result.stderr.trim() || result.error || '链接解析失败', 422);
    let data; try { data = JSON.parse(result.stdout); } catch { throw errorWithStatus('yt-dlp 返回了无法识别的解析结果', 502); }
    const rawEntries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
    if (rawEntries.length) results.push({ type: 'playlist', title: data.title || '播放列表', platform: data.extractor_key || data.extractor || '', truncated: rawEntries.length >= MAX_PLAYLIST_ITEMS, entries: rawEntries.map((entry) => normalizeEntry(entry, data)) });
    else results.push({ type: 'single', ...normalizeEntry(data) });
  }
  return results;
}

function formatArgs(options = {}) {
  const preset = PRESETS.has(options.preset) ? options.preset : 'best';
  if (preset === 'advanced') {
    const id = String(options.formatId || '').trim();
    if (!/^[A-Za-z0-9._-]+(?:\+[A-Za-z0-9._-]+)?$/.test(id)) throw errorWithStatus('格式 ID 无效');
    return ['-f', id];
  }
  if (preset === 'mp3' || preset === 'm4a') return ['-f', 'ba/b', '-x', '--audio-format', preset];
  if (preset === 'audio-original') return ['-f', 'ba/b'];
  if (/^\d+$/.test(preset)) return ['-f', `bv*[height<=${preset}]+ba/b[height<=${preset}]`];
  return ['-f', 'bv*+ba/b'];
}
function buildArgs(item, options = {}, auth = {}) {
  const url = validateUrl(item.url);
  const preset = PRESETS.has(options.preset) ? options.preset : 'best';
  const config = readToolsConfig();
  const outputDir = path.resolve(String(options.outputDir || config.ytDlp?.outputDir || defaultOutputDir()).trim());
  fs.mkdirSync(outputDir, { recursive: true });
  const args = ['--newline', '--no-playlist', '--windows-filenames', '--trim-filenames', '180', '--continue', '--no-overwrites',
    '--progress-template', 'download:__RANPAK_PROGRESS__%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '--print', 'after_move:__RANPAK_FILE__%(filepath)s', '-P', outputDir, '-o', '%(title).180B [%(id)s].%(ext)s', ...formatArgs({ ...options, preset }), ...authArgs(auth)];
  const ffmpeg = resolveFfmpegBins().ffmpeg;
  if (path.isAbsolute(ffmpeg)) args.push('--ffmpeg-location', path.dirname(ffmpeg));
  args.push('--', url);
  return { args, outputDir, preset };
}
function parseNumber(value) { const n = Number(String(value || '').replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? n : 0; }
function createJobs(body = {}) {
  initialize();
  if (!fs.existsSync(binaryPath())) throw errorWithStatus('请先在设置中下载安装 yt-dlp', 409);
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > MAX_PLAYLIST_ITEMS) throw errorWithStatus('请选择要下载的媒体');
  const created = [];
  for (const item of items) {
    const built = buildArgs(item, body.options || {}, body.auth || {});
    const id = crypto.randomBytes(8).toString('hex');
    const job = { id, status: 'queued', progress: 0, downloadedBytes: 0, totalBytes: 0, speed: 0, eta: 0,
      title: String(item.title || '未命名媒体'), url: validateUrl(item.url), platform: String(item.platform || ''), preset: built.preset,
      outputDir: built.outputDir, outputPath: '', error: '', logs: [], createdAt: nowIso(), updatedAt: nowIso(), args: built.args, process: null };
    jobs.set(id, job); created.push(publicJob(job));
  }
  trimJobs(); persistJobs(); queueMicrotask(pumpQueue); return created;
}
function trimJobs() {
  const ordered = Array.from(jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const row of ordered.slice(MAX_HISTORY)) jobs.delete(row.id);
}
function pumpQueue() {
  initialize(); if (activeJob) return;
  const job = Array.from(jobs.values()).filter((row) => row.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!job) return;
  activeJob = job; job.status = 'running'; job.updatedAt = nowIso(); persistJobs();
  const child = spawn(binaryPath(), job.args, { windowsHide: true }); job.process = child;
  const consume = (chunk, isError = false) => {
    for (const raw of chunk.toString().split(/\r?\n/)) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim(); if (!line) continue;
      if (line.startsWith('__RANPAK_PROGRESS__')) {
        const [percent, downloaded, total, speed, eta] = line.slice('__RANPAK_PROGRESS__'.length).split('|');
        job.progress = Math.max(0, Math.min(100, parseNumber(percent))); job.downloadedBytes = parseNumber(downloaded); job.totalBytes = parseNumber(total); job.speed = parseNumber(speed); job.eta = parseNumber(eta);
      } else if (line.startsWith('__RANPAK_FILE__')) { job.outputPath = line.slice('__RANPAK_FILE__'.length); job.status = 'processing'; }
      else if (isError) { job.logs.push(line); if (job.logs.length > 100) job.logs = job.logs.slice(-100); }
      job.updatedAt = nowIso();
    }
  };
  child.stdout?.on('data', (chunk) => consume(chunk)); child.stderr?.on('data', (chunk) => consume(chunk, true));
  child.on('error', (error) => { job.error = error.message; });
  child.on('close', (code) => {
    if (job.status !== 'canceled') { job.status = code === 0 ? 'success' : 'failed'; job.progress = code === 0 ? 100 : job.progress; if (code !== 0) job.error = job.error || job.logs.at(-1) || `yt-dlp 退出码 ${code}`; }
    job.exitCode = code; job.process = null; job.updatedAt = nowIso(); activeJob = null; persistJobs(); queueMicrotask(pumpQueue);
  });
}
function listJobs() { initialize(); return Array.from(jobs.values()).map(publicJob).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
function cancelJob(id) {
  initialize(); const job = jobs.get(String(id)); if (!job) throw errorWithStatus('任务不存在', 404);
  if (job.status === 'queued') job.status = 'canceled';
  else if (job.process && ['running', 'processing'].includes(job.status)) { job.status = 'canceled'; killTree(job.process); }
  job.updatedAt = nowIso(); persistJobs(); return publicJob(job);
}
function retryJob(id) {
  initialize(); const old = jobs.get(String(id)); if (!old) throw errorWithStatus('任务不存在', 404);
  if (!['failed', 'canceled', 'interrupted'].includes(old.status)) throw errorWithStatus('当前任务不能重试', 409);
  old.status = 'queued'; old.error = ''; old.progress = 0; old.updatedAt = nowIso(); persistJobs(); queueMicrotask(pumpQueue); return publicJob(old);
}
function shutdown() {
  initialize();
  for (const job of jobs.values()) if (['queued', 'running', 'processing'].includes(job.status)) { job.status = 'interrupted'; job.updatedAt = nowIso(); if (job.process) killTree(job.process); }
  activeJob = null; persistJobs();
}

module.exports = { getStatus, checkUpdate, install, analyze, createJobs, listJobs, cancelJob, retryJob, shutdown, buildArgs, normalizeEntry, formatArgs, parseRelease, parseChecksum, verifyDigest, _binaryPath: binaryPath };
