const assert = require('assert');
const { Readable } = require('stream');
const { SshMediaService, parseRange, previewKind, shellQuote, normalizeMediaPreferences, remoteCacheKey } = require('../services/ssh-media');

assert.deepStrictEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
assert.deepStrictEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
assert.deepStrictEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
assert.strictEqual(parseRange('bytes=100-120', 100), null);
assert.strictEqual(parseRange('invalid', 100), null);
assert.strictEqual(previewKind('photo.JPG'), 'image');
assert.strictEqual(previewKind('movie.mkv'), 'video');
assert.strictEqual(previewKind('song.mp3'), '');
assert.strictEqual(shellQuote("/tmp/a'b;rm -rf /"), "'/tmp/a'\\''b;rm -rf /'");
assert.deepStrictEqual(normalizeMediaPreferences({ resolution: 'bad', customHeight: 99999, bitrateMode: 'custom', customBitrateKbps: 1 }), {
    resolution: 'source', customHeight: 4320, bitrateMode: 'custom', customBitrateKbps: 128, hlsPlayer: 'internal',
});
assert.strictEqual(normalizeMediaPreferences({ hlsPlayer: 'potplayer' }).hlsPlayer, 'potplayer');
assert.strictEqual(normalizeMediaPreferences({ hlsPlayer: 'powershell.exe' }).hlsPlayer, 'internal');
assert.notStrictEqual(
    remoteCacheKey({ remotePath: '/movie.mp4', size: 10, mtime: 1 }, 'hls-480'),
    remoteCacheKey({ remotePath: '/movie.mp4', size: 10, mtime: 2 }, 'hls-480'),
);

const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
const sftp = {
    stat(_remotePath, callback) { callback(null, { size: content.length }); },
    createReadStream(_remotePath, options = {}) {
        const start = options.start || 0;
        const end = Number.isInteger(options.end) ? options.end : content.length - 1;
        return Readable.from(content.subarray(start, end + 1));
    },
};
const service = new SshMediaService({ getSshRuntime: () => ({ getSftp: async () => sftp }) });

let cancelledSource = false;
let cancelledChild = false;
service.activeThumbnailJobs.set('preview-cancel-test', {
    source: { destroyed: false, destroy() { this.destroyed = true; cancelledSource = true; } },
    child: { killed: false, kill() { this.killed = true; cancelledChild = true; } },
});
assert.strictEqual(service.cancelThumbnail('preview-cancel-test'), true);
assert.strictEqual(cancelledSource, true);
assert.strictEqual(cancelledChild, true);
assert.strictEqual(service.activeThumbnailJobs.has('preview-cancel-test'), false);

(async () => {
    await service.ensureServer();
    const token = 'a'.repeat(48);
    service.entries.set(token, {
        token,
        profileId: 'profile',
        remotePath: '/movie.mp4',
        extension: '.mp4',
        mime: 'video/mp4',
        size: content.length,
        audioOnly: false,
        expiresAt: Date.now() + 60_000,
    });

    const ranged = await fetch(`${service.origin}/media/${token}`, { headers: { Range: 'bytes=5-9' } });
    assert.strictEqual(ranged.status, 206);
    assert.strictEqual(ranged.headers.get('accept-ranges'), 'bytes');
    assert.strictEqual(ranged.headers.get('content-range'), `bytes 5-9/${content.length}`);
    assert.strictEqual(await ranged.text(), '56789');

    const head = await fetch(`${service.origin}/media/${token}`, { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers.get('content-length'), String(content.length));

    const missing = await fetch(`${service.origin}/media/${'b'.repeat(48)}`);
    assert.strictEqual(missing.status, 404);

    const hlsToken = 'c'.repeat(48);
    service.hlsSessions.set(hlsToken, { token: hlsToken, key: 'safe-key', profileId: 'profile', cacheDir: '/home/test/.ranpak/cache/media/v1/hls/safe-key', expiresAt: Date.now() + 10000 });
    const traversal = await fetch(`${service.origin}/hls/${hlsToken}/..%2Fsecret`);
    assert.strictEqual(traversal.status, 404);
    const hlsPlaylist = await fetch(`${service.origin}/hls/${hlsToken}/index.m3u8`);
    assert.strictEqual(hlsPlaylist.status, 200);
    assert.strictEqual(hlsPlaylist.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    assert.deepStrictEqual(Buffer.from(await hlsPlaylist.arrayBuffer()), content);
    assert.deepStrictEqual(service.hlsStatus({ token: hlsToken }), { status: 'cached', error: '', background: false });
    service.hlsSessions.delete(hlsToken);

    const rejectedMethod = await fetch(`${service.origin}/media/${token}`, { method: 'POST' });
    assert.strictEqual(rejectedMethod.status, 405);

    const secondToken = 'c'.repeat(48);
    const sessionToken = 'd'.repeat(48);
    service.entries.get(token).filename = 'first.mp4';
    service.entries.set(secondToken, {
        ...service.entries.get(token),
        token: secondToken,
        filename: 'second.mp3',
        audioOnly: true,
    });
    service.sessions.set(sessionToken, {
        token: sessionToken,
        itemTokens: [token, secondToken],
        startIndex: 1,
        expiresAt: Date.now() + 60_000,
    });
    const playlist = await fetch(`${service.origin}/playlist/${sessionToken}.m3u`);
    assert.strictEqual(playlist.status, 200);
    const playlistText = await playlist.text();
    assert(playlistText.startsWith('#EXTM3U\n#EXTINF:-1,second.mp3'));
    assert(playlistText.indexOf(`/media/${secondToken}`) < playlistText.indexOf(`/media/${token}`));
    assert.strictEqual(service.close(sessionToken), true);
    assert.strictEqual(service.entries.has(token), false);
    assert.strictEqual(service.entries.has(secondToken), false);

    service.canTranscode = async () => true;
    const prepared = await service.prepare({
        profileId: 'profile',
        remotePath: '/music/song.ape',
        preferExternal: false,
        items: [
            { filename: 'movie.mkv', remotePath: '/music/movie.mkv', size: 100 },
            { filename: 'song.ape', remotePath: '/music/song.ape', size: 80 },
            { filename: 'next.mp3', remotePath: '/music/next.mp3', size: 60 },
        ],
    });
    assert.strictEqual(prepared.mode, 'chromium');
    assert.strictEqual(prepared.items.length, 3);
    assert.strictEqual(prepared.startIndex, 1);
    assert.strictEqual(prepared.items[1].audioOnly, true);
    assert.deepStrictEqual(prepared.transcodeCapabilities, { audio: true, video: true });
    assert.strictEqual(service.close(prepared.token), true);

    const cleanupItemToken = 'e'.repeat(48);
    const cleanupSessionToken = 'f'.repeat(48);
    service.entries.set(cleanupItemToken, {
        token: cleanupItemToken,
        sessionToken: cleanupSessionToken,
        profileId: 'cleanup-profile',
        remotePath: '/cleanup/movie.mp4',
        expiresAt: Date.now() + 60_000,
    });
    service.sessions.set(cleanupSessionToken, {
        token: cleanupSessionToken,
        profileId: 'cleanup-profile',
        itemTokens: [cleanupItemToken],
        expiresAt: Date.now() + 60_000,
    });
    await service.clearProfile('cleanup-profile');
    assert.strictEqual(service.sessions.has(cleanupSessionToken), false);
    assert.strictEqual(service.entries.has(cleanupItemToken), false);

    const png = await require('sharp')({ create: { width: 2, height: 2, channels: 3, background: '#2563eb' } }).png().toBuffer();
    let imageReadCount = 0;
    const imageService = new SshMediaService({
        getSshRuntime: () => ({ getSftp: async () => ({ createReadStream: () => {
            imageReadCount += 1;
            return Readable.from(png);
        } }) }),
    });
    const thumbnail = await imageService.thumbnail({ profileId: 'profile', remotePath: '/photo.png', size: png.length, mtime: 1 });
    assert.strictEqual(thumbnail.kind, 'image');
    assert(thumbnail.dataUrl.startsWith('data:image/jpeg;base64,'));
    const original = await imageService.imageResource({ profileId: 'profile', remotePath: '/photo.png', size: png.length, mtime: 1, variant: 'original' });
    assert.strictEqual(original.variant, 'original');
    assert.strictEqual(imageReadCount, 1, '缩略图和原图应复用同一次 SFTP 下载');
    assert.strictEqual(require('fs').existsSync(original.localPath), true);

    const imageItems = Array.from({ length: 13 }, (_, index) => ({
        filename: `${index}.png`,
        remotePath: `/photos/${index}.png`,
        size: png.length,
        mtime: index,
    }));
    const imagePreview = await imageService.prepareImages({
        profileId: 'profile',
        remotePath: '/photos/6.png',
        items: imageItems,
    });
    assert.strictEqual(imagePreview.startIndex, 6);
    assert.strictEqual(imagePreview.items.length, 13);
    assert.deepStrictEqual(imagePreview.cachedIndices, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const imageSession = imageService.imageSessions.get(imagePreview.token);
    await imageService.preloadImageWindow(imageSession);
    assert.deepStrictEqual([...imageSession.cache.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const imageResponse = await fetch(imagePreview.items[6].url);
    assert.strictEqual(imageResponse.status, 200);
    assert.strictEqual(imageResponse.headers.get('content-type'), 'image/png');
    assert.deepStrictEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
    const imageThumbnailResponse = await fetch(imagePreview.items[6].thumbnailUrl);
    assert.strictEqual(imageThumbnailResponse.status, 200);
    assert.strictEqual(imageThumbnailResponse.headers.get('content-type'), 'image/jpeg');
    assert((await imageThumbnailResponse.arrayBuffer()).byteLength > 0);
    assert.strictEqual(imageService.closeImages(imagePreview.token), true);
    assert.strictEqual(imageSession.cache.size, 0);
    assert.strictEqual(imageService.imageSessions.has(imagePreview.token), false);
    assert.strictEqual(require('fs').existsSync(original.localPath), true, '关闭预览后应保留连接级原图缓存');
    const reopenedPreview = await imageService.prepareImages({
        profileId: 'profile',
        remotePath: '/photos/12.png',
        items: imageItems,
    });
    assert.deepStrictEqual(reopenedPreview.cachedIndices, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    imageService.closeImages(reopenedPreview.token);
    await imageService.clearProfileImageCache('profile');
    assert.strictEqual(require('fs').existsSync(original.localPath), false, '关闭 SSH 会话时应删除缓存原图');
    imageService.dispose();

    const capabilityService = new SshMediaService({
        getSshRuntime: () => ({
            execCommand: async (_profileId, command) => {
                if (command.includes('-encoders')) return { code: 0, stdout: 'ffmpeg version test\n V..... libx264 H.264\n A..... aac AAC\n', stderr: '' };
                if (command.includes('du -sk')) return { code: 0, stdout: 'thumbnails=2\nimages=3\nhls=5\n', stderr: '' };
                return { code: 0, stdout: 'home=/home/test\nos=Linux\narch=x86_64\ndistro=ubuntu\nffmpeg=/usr/bin/ffmpeg\nffprobe=/usr/bin/ffprobe\nmanager=apt-get\nprivileged=yes\n', stderr: '' };
            },
        }),
    });
    const capabilities = await capabilityService.remoteMediaStatus({ profileId: 'profile' }, true);
    assert.strictEqual(capabilities.available, true);
    assert.strictEqual(capabilities.h264, true);
    assert.strictEqual(capabilities.aac, true);
    assert.deepStrictEqual(capabilities.cache, { thumbnails: 2048, images: 3072, hls: 5120, total: 10240 });
    capabilityService.dispose();
    console.log('ssh media tests passed');
})().finally(() => service.dispose());
