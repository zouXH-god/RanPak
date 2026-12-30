const assert = require('assert');
const reader = require('../services/music-download/qq-local-cookie');

const musicKey = 'm'.repeat(162);
const refreshToken = 'r'.repeat(32);
const raw = JSON.stringify({
  ok:true,
  pid:1234,
  fields:{
    qqmusic_uin:'1234567890',
    qqmusic_key:musicKey,
    qm_keyst:musicKey,
    refresh_token:refreshToken,
    psrf_qqrefresh_token:refreshToken,
    ignored_secret:'must-not-pass',
  },
});

const parsed = reader.parseReaderOutput(raw);
assert.strictEqual(parsed.uin, '1234567890');
assert.strictEqual(parsed.musicKey, musicKey);
assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed.fields, 'ignored_secret'), false);

const cookie = reader.buildCookie(parsed);
assert.ok(cookie.includes('uin=1234567890'));
assert.ok(cookie.includes(`qm_keyst=${musicKey}`));
assert.ok(cookie.includes(`refresh_token=${refreshToken}`));
assert.ok(cookie.includes('loginType=2'));

assert.throws(() => reader.parseReaderOutput('{broken'), error => error.code === 'invalid_response');
assert.throws(() => reader.parseReaderOutput(JSON.stringify({ ok:false, code:'not_running' })), error => error.code === 'not_running');
assert.throws(() => reader.parseReaderOutput(JSON.stringify({ ok:true, fields:{ qqmusic_uin:'bad', qqmusic_key:musicKey } })), error => error.code === 'credential_not_found');

(async () => {
  const result = await reader.runReader({
    platform:'win32',
    execFileImpl:(_file, _args, _options, callback) => callback(null, raw, ''),
  });
  assert.strictEqual(result.pid, 1234);
  assert.deepStrictEqual(result.fields, { musicKey:true, refreshKey:false, refreshToken:true });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(result, 'musicKey'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(result, 'refreshToken'), false);
  assert.strictEqual(result.fingerprint.length, 64);

  await assert.rejects(reader.runReader({ platform:'linux' }), error => error.code === 'unsupported');
  console.log('qq local cookie tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
