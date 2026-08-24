const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { BrowserIsolationService, buildLaunch, detectBrowsers, normalizeUrl } = require('../services/browser-isolation');

const found = detectBrowsers({
    platform: 'linux',
    exists: (file) => file === '/usr/bin/google-chrome' || file === '/usr/bin/firefox',
});
assert.deepStrictEqual(found.map((item) => item.engine), ['chromium', 'firefox']);
assert.strictEqual(normalizeUrl('example.com'), 'https://example.com/');
assert.throws(() => normalizeUrl('file:///tmp/a'), /HTTP/);

const chromiumLaunch = buildLaunch({ engine: 'chromium', executablePath: '/chrome' }, '/profiles/a', {
    userAgent: 'Test UA', proxyServer: 'http://127.0.0.1:7890', language: 'zh-CN', startUrl: 'example.com',
});
assert(chromiumLaunch.args.includes('--user-data-dir=/profiles/a'));
assert(chromiumLaunch.args.includes('--user-agent=Test UA'));
assert.strictEqual(chromiumLaunch.args.at(-1), 'https://example.com/');

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-browser-test-'));
const browser = { id: 'chrome-test', name: 'Chrome', engine: 'chromium', executablePath: '/chrome' };
let spawned;
const service = new BrowserIsolationService({
    runtimeDir,
    detect: () => [browser],
    spawn: (command, args, options) => { spawned = { command, args, options }; return { pid: 42, once() {}, unref() {} }; },
});
assert.strictEqual(service.list().profiles[0].id, 'default:chrome-test');
service.open('default:chrome-test');
assert.deepStrictEqual(spawned.args, []);
assert.strictEqual(service.prepareLaunch('default:chrome-test').usesSystemProfile, true);
const created = service.create({ name: '工作账号', browserId: browser.id, settings: { userAgent: 'UA' } });
assert.strictEqual(service.list().profiles.length, 2);
const sanitized = service.create({ name: '安全参数', browserId: browser.id, settings: { extraArgs: ['--window-size=800,600', '--user-data-dir=C:\\other'] } });
assert.deepStrictEqual(sanitized.settings.extraArgs, ['--window-size=800,600']);
service.open(created.id);
assert.strictEqual(spawned.command, '/chrome');
assert(spawned.args.some((arg) => arg.includes(created.id)));
service.remove(created.id);
const sanitizedPath = service.list().profiles.find((item) => item.id === sanitized.id).profilePath;
fs.mkdirSync(sanitizedPath, { recursive: true });
fs.writeFileSync(path.join(sanitizedPath, 'Cookies'), 'test');
service.remove(sanitized.id, { deleteData: true });
assert.strictEqual(fs.existsSync(sanitizedPath), false);
assert.strictEqual(service.list().profiles.length, 1);
fs.rmSync(runtimeDir, { recursive: true, force: true });
console.log('browser isolation tests passed');
