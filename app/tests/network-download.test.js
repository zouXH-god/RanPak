const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-network-download-'));
process.env.RAN_PAK_RUNTIME_DIR = runtime;
const store = require('../services/local-store');
store.configure({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => Buffer.from(value).toString(),
  },
});
store.init();

try {
  const service = require('../services/network-download');
  const release = service.parseRelease({ tag_name: '2026.08.19', assets: [
    { name: 'yt-dlp.exe', browser_download_url: 'https://example.test/yt-dlp.exe', digest: `sha256:${'a'.repeat(64)}` },
    { name: 'SHA2-256SUMS', browser_download_url: 'https://example.test/SHA2-256SUMS' },
  ] });
  assert.strictEqual(release.version, '2026.08.19');
  assert.strictEqual(release.digest, 'a'.repeat(64));
  assert.strictEqual(service.parseChecksum(`${'b'.repeat(64)}  yt-dlp.exe\n`), 'b'.repeat(64));
  const verifiedPayload = Buffer.from('verified payload');
  const verifiedHash = require('crypto').createHash('sha256').update(verifiedPayload).digest('hex');
  assert.strictEqual(service.verifyDigest(verifiedPayload, verifiedHash), true);
  assert.strictEqual(service.verifyDigest(verifiedPayload, '0'.repeat(64)), false);
  assert.deepStrictEqual(service.formatArgs({ preset: 'best' }), ['-f', 'bv*+ba/b']);
  assert.deepStrictEqual(service.formatArgs({ preset: '1080' }), ['-f', 'bv*[height<=1080]+ba/b[height<=1080]']);
  assert.deepStrictEqual(service.formatArgs({ preset: 'mp3' }), ['-f', 'ba/b', '-x', '--audio-format', 'mp3']);
  assert.deepStrictEqual(service.formatArgs({ preset: 'advanced', formatId: '137+140' }), ['-f', '137+140']);
  assert.throws(() => service.formatArgs({ preset: 'advanced', formatId: '137;Remove-Item *' }), /格式 ID 无效/);

  const normalized = service.normalizeEntry({
    id: 'abc', webpage_url: 'https://example.com/watch?v=abc', title: '示例', uploader: '作者', duration: 61,
    formats: [{ format_id: '22', ext: 'mp4', width: 1280, height: 720, vcodec: 'h264', acodec: 'aac' }],
  });
  assert.strictEqual(normalized.url, 'https://example.com/watch?v=abc');
  assert.strictEqual(normalized.formats[0].resolution, '1280x720');

  const outputDir = path.join(runtime, 'output folder');
  const built = service.buildArgs({ url: 'https://example.com/watch?v=abc&x=1' }, { preset: '720', outputDir }, { mode: 'none' });
  assert.strictEqual(built.outputDir, path.resolve(outputDir));
  assert.strictEqual(built.args.at(-1), 'https://example.com/watch?v=abc&x=1');
  assert.strictEqual(built.args.includes('--'), true);
  assert.strictEqual(built.args.includes('-P'), true);
  assert.strictEqual(fs.existsSync(outputDir), true);
  console.log('network download tests passed');
} finally {
  store.close();
  fs.rmSync(runtime, { recursive: true, force: true });
}
