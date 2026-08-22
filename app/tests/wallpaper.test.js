const assert = require('assert');
const path = require('path');
const { isWallpaperImage, sanitizeWallpaperName, setWindowsWallpaper } = require('../services/wallpaper');

assert.strictEqual(isWallpaperImage('/images/photo.JPG'), true);
assert.strictEqual(isWallpaperImage('/images/archive.zip'), false);
assert.strictEqual(sanitizeWallpaperName('/images/a:b?.PNG'), 'a_b_.png');

(async () => {
    const target = path.resolve('C:\\Pictures\\ranTerminal\\wallpaper.jpg');
    let invocation = null;
    await setWindowsWallpaper(target, {
        platform: 'win32',
        execFile(file, args, options, callback) {
            invocation = { file, args, options };
            callback(null, '', '');
        },
    });
    assert.strictEqual(invocation.file, 'powershell.exe');
    assert(invocation.args.includes('-NonInteractive'));
    assert.strictEqual(invocation.options.env.RAN_TERMINAL_WALLPAPER, target);
    await assert.rejects(() => setWindowsWallpaper(target, { platform: 'linux' }), /不支持/);
    console.log('wallpaper tests passed');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
