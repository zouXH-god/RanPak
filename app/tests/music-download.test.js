const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-music-download-'));
process.env.RAN_PAK_RUNTIME_DIR = runtime;
const store = require('../services/local-store');
store.configure({ safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => Buffer.from(value).toString() } });
store.init();

try {
  store.put('app_config', 'music_download_jobs', Array.from({ length:205 }, (_, index) => ({
    id:`old-${index}`, title:`old ${index}`, status:'running', createdAt:new Date(Date.now() - index).toISOString(), updatedAt:new Date().toISOString(), item:{ id:String(index), source:'netease', name:`old ${index}` },
  })));
  const service = require('../services/music-download');
  const restored = service.listJobs();
  assert.strictEqual(restored.length, 200);
  assert.ok(restored.every(job => job.status === 'interrupted'));
  assert.deepStrictEqual(service.deleteJob('old-0'), { id:'old-0', deleted:true });
  assert.throws(() => service.deleteJob('missing-job'), /任务不存在/);
  assert.strictEqual(service.clearFinishedJobs().deleted, 199);
  assert.strictEqual(service.listJobs().length, 0);
  const release = service.parseRelease({ tag_name:'v1.1.0', assets:[
    { name:service.ASSET_NAME, browser_download_url:'https://example.test/windows.zip' },
    { name:service.CHECKSUM_NAME, browser_download_url:'https://example.test/checksums.txt' },
  ] });
  assert.strictEqual(release.version, '1.1.0');
  assert.strictEqual(service.parseChecksum(`${'a'.repeat(64)}  ${service.ASSET_NAME}\n`), 'a'.repeat(64));
  assert.throws(() => service.parseRelease({ assets:[] }), /Release/);
  assert.strictEqual(service.PORT_ATTEMPTS, 100);
  assert.strictEqual(service.validateSource('netease'), 'netease');
  assert.throws(() => service.validateSource('netease&url=http://attacker.test'), /不支持/);
  for (let i = 0; i < 1000; i++) assert.ok(service.randomPort() >= 10000 && service.randomPort() <= 65535);

  const song = service.normalizeSong({ ID:'42', Source:'netease', Name:'A/B:*?', Artist:'歌手', Extra:{ token:'x', nested:{ id:1 } } });
  assert.deepStrictEqual({ id:song.id, source:song.source, artist:song.artist }, { id:'42', source:'netease', artist:'歌手' });
  assert.strictEqual(service.normalizeSong({ id:'vip', source:'qq', fee:1 }).extra.fee, '1');
  assert.strictEqual(service.normalizeSong({ id:'vip', source:'qq', is_vip:true }).isVip, true);
  assert.strictEqual(service.normalizeSong({ id:'free', source:'qq', extra:{ is_vip:'false', vip_known:'true' } }).isVip, false);
  assert.strictEqual(service.normalizeSong({ id:'unknown', source:'qq' }).isVip, null);
  assert.strictEqual(service.safePart(song.name), 'A_B___');
  assert.strictEqual(service.safePart('CON'), '_CON');
  assert.deepStrictEqual(service.normalizeCategory({ ID:'rock', Name:'摇滚', Group:'风格' }, 'netease'), { id:'rock', name:'摇滚', group:'风格', source:'netease', count:0, hot:false });
  const playback = service.createPlayback({ item:song });
  assert.strictEqual(playback.ticket.length, 64);
  assert.ok(playback.streamPath.endsWith(playback.ticket));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(playback, 'port'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(playback, 'token'), false);
  assert.strictEqual(service.revokePlayback(playback.ticket), true);
  assert.ok(Object.keys(service.normalizeExtra(Object.fromEntries(Array.from({length:40}, (_, i) => [`k${i}`, 'x'.repeat(500)])))).length <= 20);

  const flac = path.join(runtime, 'audio.part');
  fs.writeFileSync(flac, Buffer.from('fLaC payload'));
  assert.strictEqual(service.detectExtension(flac), 'flac');
  assert.strictEqual(service.detectExtension(path.join(runtime, 'missing'), 'audio/mp4'), 'm4a');
  assert.strictEqual(service.sniffAudioMime(Buffer.from('fLaC payload'), 'audio/x-ogg'), 'audio/flac');
  assert.strictEqual(service.sniffAudioMime(Buffer.from('OggS payload'), 'application/octet-stream'), 'audio/ogg');
  assert.strictEqual(service.qqPlaybackCookieReady('uin=123; pt_oauth_token=connect-only'), false);
  assert.strictEqual(service.qqPlaybackCookieReady('uin=123; qm_keyst=music-key'), true);
  assert.deepStrictEqual(service.normalizeQQDiagnostic({ configured:true, login_valid:true, vkey_valid:true }), { configured:true, loginValid:true, credentialReady:true, credentialVerified:true });
  assert.deepStrictEqual(service.normalizeQQDiagnostic({ credentialReady:false }, true), { configured:true, loginValid:null, credentialReady:false, credentialVerified:null });
  assert.deepStrictEqual(service.normalizeQQDiagnostic({ configured:true, missing:[] }), { configured:true, loginValid:null, credentialReady:true, credentialVerified:null });
  assert.deepStrictEqual(service.normalizeQQDiagnostic({ configured:true, missing:['qm_keyst'] }), { configured:true, loginValid:null, credentialReady:false, credentialVerified:null });
  console.log('music download tests passed');
} finally {
  store.close();
  fs.rmSync(runtime, { recursive:true, force:true });
}
