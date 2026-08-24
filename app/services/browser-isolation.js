const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const CHROMIUM_NAMES = /chrome|chromium|edge|brave|vivaldi|opera/i;

function safeSegment(value, fallback = 'profile') {
    const text = String(value || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return text.slice(0, 80) || fallback;
}

function browserId(name, executablePath) {
    const digest = crypto.createHash('sha1').update(String(executablePath).toLowerCase()).digest('hex').slice(0, 10);
    return `${safeSegment(name, 'browser').toLowerCase()}-${digest}`;
}

function windowsCandidates(env = process.env) {
    const local = env.LOCALAPPDATA || '';
    const programs = [env.PROGRAMFILES || '', env['PROGRAMFILES(X86)'] || ''];
    return [
        ['Google Chrome', path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')],
        ['Microsoft Edge', path.join(programs[0], 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
        ['Microsoft Edge', path.join(programs[1], 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
        ['Mozilla Firefox', path.join(programs[0], 'Mozilla Firefox', 'firefox.exe')],
        ['Mozilla Firefox', path.join(programs[1], 'Mozilla Firefox', 'firefox.exe')],
        ['Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
        ['Brave', path.join(programs[0], 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
        ['Vivaldi', path.join(local, 'Vivaldi', 'Application', 'vivaldi.exe')],
        ['Opera', path.join(local, 'Programs', 'Opera', 'opera.exe')],
    ];
}

function registryBrowsers(exec = execFileSync) {
    const results = [];
    for (const hive of ['HKCU', 'HKLM']) {
        try {
            const root = `${hive}\\SOFTWARE\\Clients\\StartMenuInternet`;
            const output = exec('reg.exe', ['query', root, '/s'], { encoding: 'utf8', windowsHide: true });
            const lines = String(output).split(/\r?\n/);
            let currentName = '';
            for (const line of lines) {
                const key = line.trim();
                const appMatch = key.match(/StartMenuInternet\\([^\\]+)$/i);
                if (appMatch) currentName = appMatch[1].replace(/\.exe$/i, '');
                const commandMatch = line.match(/REG_SZ\s+"?([^"\r\n]*?\.exe)"?(?:\s|$)/i);
                if (commandMatch) results.push([currentName || path.basename(commandMatch[1], '.exe'), commandMatch[1]]);
            }
        } catch {}
    }
    return results;
}

function detectBrowsers(options = {}) {
    const platform = options.platform || process.platform;
    const exists = options.exists || fs.existsSync;
    let candidates = [];
    if (platform === 'win32') {
        candidates = [...windowsCandidates(options.env), ...registryBrowsers(options.execFileSync)];
    } else if (platform === 'darwin') {
        candidates = [
            ['Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
            ['Safari', '/Applications/Safari.app/Contents/MacOS/Safari'],
            ['Mozilla Firefox', '/Applications/Firefox.app/Contents/MacOS/firefox'],
            ['Microsoft Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
            ['Brave', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
        ];
    } else {
        candidates = [
            ['Google Chrome', '/usr/bin/google-chrome'], ['Chromium', '/usr/bin/chromium'],
            ['Chromium', '/usr/bin/chromium-browser'], ['Mozilla Firefox', '/usr/bin/firefox'],
            ['Microsoft Edge', '/usr/bin/microsoft-edge'], ['Brave', '/usr/bin/brave-browser'],
        ];
    }
    const seen = new Set();
    return candidates.filter(([, executablePath]) => {
        const key = path.normalize(executablePath || '').toLowerCase();
        if (!executablePath || seen.has(key) || !exists(executablePath)) return false;
        seen.add(key);
        return true;
    }).map(([name, executablePath]) => ({
        id: browserId(name, executablePath),
        name,
        executablePath: path.normalize(executablePath),
        engine: /firefox/i.test(name) ? 'firefox' : CHROMIUM_NAMES.test(name) ? 'chromium' : 'unsupported',
    })).filter((item) => item.engine !== 'unsupported');
}

function normalizeUrl(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(text);
    const parsed = new URL(hasScheme ? text : `https://${text}`);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('启动页只支持 HTTP 或 HTTPS 地址');
    return parsed.toString();
}

function buildLaunch(browser, profileDir, settings = {}) {
    const startUrl = normalizeUrl(settings.startUrl);
    const userAgent = String(settings.userAgent || '').trim();
    const proxyServer = String(settings.proxyServer || '').trim();
    const language = String(settings.language || '').trim();
    const extraArgs = Array.isArray(settings.extraArgs) ? settings.extraArgs.map(String).filter((arg) => arg.startsWith('-')).slice(0, 30) : [];
    if (browser.engine === 'firefox') {
        const prefs = [];
        if (userAgent) prefs.push(`user_pref("general.useragent.override", ${JSON.stringify(userAgent)});`);
        if (language) prefs.push(`user_pref("intl.accept_languages", ${JSON.stringify(language)});`);
        if (proxyServer) {
            try {
                const proxy = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(proxyServer) ? proxyServer : `http://${proxyServer}`);
                const port = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
                if (proxy.protocol.startsWith('socks')) {
                    prefs.push('user_pref("network.proxy.type", 1);');
                    prefs.push(`user_pref("network.proxy.socks", ${JSON.stringify(proxy.hostname)});`);
                    prefs.push(`user_pref("network.proxy.socks_port", ${port});`);
                    prefs.push(`user_pref("network.proxy.socks_version", ${proxy.protocol === 'socks4:' ? 4 : 5});`);
                } else {
                    prefs.push('user_pref("network.proxy.type", 1);');
                    prefs.push(`user_pref("network.proxy.http", ${JSON.stringify(proxy.hostname)});`);
                    prefs.push(`user_pref("network.proxy.http_port", ${port});`);
                    prefs.push(`user_pref("network.proxy.ssl", ${JSON.stringify(proxy.hostname)});`);
                    prefs.push(`user_pref("network.proxy.ssl_port", ${port});`);
                    prefs.push('user_pref("network.proxy.share_proxy_settings", true);');
                }
            } catch { throw new Error('代理服务器地址格式无效'); }
        }
        fs.mkdirSync(profileDir, { recursive: true });
        if (prefs.length) fs.writeFileSync(path.join(profileDir, 'user.js'), `${prefs.join('\n')}\n`, 'utf8');
        const args = ['-no-remote', '-profile', profileDir, ...extraArgs];
        if (settings.privateMode) args.push('-private-window');
        if (startUrl) args.push(startUrl);
        return { command: browser.executablePath, args };
    }
    const cacheDir = path.join(profileDir, 'cache');
    const args = [`--user-data-dir=${profileDir}`, `--disk-cache-dir=${cacheDir}`, '--no-first-run', '--no-default-browser-check'];
    if (userAgent) args.push(`--user-agent=${userAgent}`);
    if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
    if (language) args.push(`--lang=${language}`);
    if (settings.disableExtensions) args.push('--disable-extensions');
    if (settings.ignoreCertificateErrors) args.push('--ignore-certificate-errors');
    if (settings.privateMode) args.push('--incognito');
    args.push(...extraArgs);
    if (startUrl) args.push(startUrl);
    return { command: browser.executablePath, args };
}

class BrowserIsolationService {
    constructor(options = {}) {
        this.runtimeDir = options.runtimeDir || process.env.RAN_PAK_RUNTIME_DIR || path.resolve(__dirname, '..', '..');
        this.detect = options.detect || (() => detectBrowsers());
        this.spawn = options.spawn || spawn;
        this.configPath = path.join(this.runtimeDir, 'config', 'browser-isolations.json');
        this.profileRoot = path.join(this.runtimeDir, 'browser-isolations');
    }

    readCustom() {
        try {
            const data = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
            return Array.isArray(data.profiles) ? data.profiles : [];
        } catch { return []; }
    }

    writeCustom(profiles) {
        fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
        const temp = `${this.configPath}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({ version: 1, profiles }, null, 2), 'utf8');
        fs.renameSync(temp, this.configPath);
    }

    list() {
        const browsers = this.detect();
        const browserIds = new Set(browsers.map((item) => item.id));
        const defaults = browsers.map((browser) => ({
            id: `default:${browser.id}`, name: '默认隔离区', browserId: browser.id,
            isDefault: true, settings: {}, profilePath: '',
        }));
        const profiles = this.readCustom().filter((item) => browserIds.has(item.browserId)).map((item) => ({
            ...item, isDefault: false, profilePath: path.join(this.profileRoot, item.browserId, safeSegment(item.id)),
        }));
        return { browsers, profiles: [...defaults, ...profiles] };
    }

    create(payload = {}) {
        const name = String(payload.name || '').trim();
        if (!name || name.length > 60) throw new Error('隔离区名称长度应为 1–60 个字符');
        const browser = this.detect().find((item) => item.id === payload.browserId);
        if (!browser) throw new Error('所选浏览器不存在或已不可用');
        const profiles = this.readCustom();
        const item = {
            id: crypto.randomUUID(), name, browserId: browser.id, createdAt: Date.now(),
            settings: this.normalizeSettings(payload.settings),
        };
        profiles.push(item);
        this.writeCustom(profiles);
        return item;
    }

    update(id, payload = {}) {
        const profiles = this.readCustom();
        const index = profiles.findIndex((item) => item.id === id);
        if (index < 0) throw new Error('隔离区不存在');
        const name = String(payload.name || '').trim();
        if (!name || name.length > 60) throw new Error('隔离区名称长度应为 1–60 个字符');
        if (!this.detect().some((item) => item.id === payload.browserId)) throw new Error('所选浏览器不存在或已不可用');
        profiles[index] = { ...profiles[index], name, browserId: payload.browserId, settings: this.normalizeSettings(payload.settings), updatedAt: Date.now() };
        this.writeCustom(profiles);
        return profiles[index];
    }

    normalizeSettings(value = {}) {
        const reservedArg = /^(?:--?(?:user-data-dir|disk-cache-dir|profile-directory|profile|p))(?:=|$)/i;
        return {
            startUrl: normalizeUrl(value.startUrl), userAgent: String(value.userAgent || '').trim().slice(0, 1000),
            proxyServer: String(value.proxyServer || '').trim().slice(0, 500), language: String(value.language || '').trim().slice(0, 40),
            disableExtensions: Boolean(value.disableExtensions), ignoreCertificateErrors: Boolean(value.ignoreCertificateErrors),
            privateMode: Boolean(value.privateMode),
            extraArgs: Array.isArray(value.extraArgs) ? value.extraArgs.map(String).map((v) => v.trim())
                .filter((v) => /^--?[\w-]+(?:=.*)?$/.test(v) && !reservedArg.test(v)).slice(0, 30) : [],
        };
    }

    remove(id, options = {}) {
        const profiles = this.readCustom();
        const item = profiles.find((entry) => entry.id === id);
        if (!item) throw new Error('默认隔离区不能删除，或隔离区不存在');
        const profilePath = path.resolve(this.profileRoot, item.browserId, safeSegment(item.id));
        const resolvedRoot = path.resolve(this.profileRoot);
        if (!profilePath.startsWith(`${resolvedRoot}${path.sep}`) || profilePath === resolvedRoot) throw new Error('隔离区数据目录无效');
        if (options.deleteData && fs.existsSync(profilePath)) {
            try { fs.rmSync(profilePath, { recursive: true, force: true }); }
            catch (error) { throw new Error(`无法清空隔离区数据，请先关闭对应浏览器：${error.message}`); }
        }
        this.writeCustom(profiles.filter((entry) => entry.id !== id));
        return { removed: true, dataRemoved: Boolean(options.deleteData), profilePath };
    }

    prepareLaunch(id) {
        const { browsers, profiles } = this.list();
        const profile = profiles.find((item) => item.id === id);
        if (!profile) throw new Error('隔离区不存在');
        const browser = browsers.find((item) => item.id === profile.browserId);
        if (!browser) throw new Error('关联的浏览器不可用');
        if (profile.isDefault) {
            return { command: browser.executablePath, args: [], profilePath: '', usesSystemProfile: true, profile, browser };
        }
        fs.mkdirSync(profile.profilePath, { recursive: true });
        const launch = buildLaunch(browser, profile.profilePath, profile.settings);
        return { ...launch, profilePath: profile.profilePath, usesSystemProfile: false, profile, browser };
    }

    open(id) {
        const launch = this.prepareLaunch(id);
        const child = this.spawn(launch.command, launch.args, { detached: true, stdio: 'ignore', windowsHide: false });
        child.once?.('error', () => {});
        child.unref?.();
        return { opened: true, pid: child.pid || null, profilePath: launch.profilePath, usesSystemProfile: launch.usesSystemProfile };
    }
}

module.exports = { BrowserIsolationService, buildLaunch, detectBrowsers, normalizeUrl, safeSegment };
