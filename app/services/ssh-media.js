const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { pipeline } = require("stream/promises");
const { execFileSync, spawn } = require("child_process");
const { resolveFfmpegBins } = require("./tools-config");

const TOKEN_TTL = 6 * 60 * 60 * 1000;
const MEDIA_MIME = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime",
    ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
    ".wav": "audio/wav", ".flac": "audio/flac", ".opus": "audio/ogg",
    ".wma": "audio/x-ms-wma", ".ape": "audio/ape", ".oga": "audio/ogg",
    ".aif": "audio/aiff", ".aiff": "audio/aiff", ".amr": "audio/amr",
    ".ac3": "audio/ac3", ".dts": "audio/vnd.dts", ".mka": "audio/x-matroska",
    ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv", ".ts": "video/mp2t", ".m2ts": "video/mp2t",
    ".mpeg": "video/mpeg", ".mpg": "video/mpeg", ".vob": "video/mpeg",
    ".3gp": "video/3gpp", ".asf": "video/x-ms-asf", ".rm": "application/vnd.rn-realmedia", ".rmvb": "application/vnd.rn-realmedia-vbr",
};
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".flac", ".opus", ".ogg", ".wma", ".ape", ".oga", ".aif", ".aiff", ".amr", ".ac3", ".dts", ".mka"]);
const PLAYER_EXTENSIONS = new Set(Object.keys(MEDIA_MIME));
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".avif", ".heic"]);
const IMAGE_MIME = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff",
    ".avif": "image/avif", ".heic": "image/heic",
};
const VIDEO_EXTENSIONS = new Set([...PLAYER_EXTENSIONS].filter((extension) => !AUDIO_EXTENSIONS.has(extension)));
const THUMBNAIL_CACHE_LIMIT = 300;

function existingFile(candidates) {
    return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || "";
}

function executableOnPath(names) {
    if (process.platform !== "win32") return "";
    for (const name of names) {
        try {
            const found = execFileSync("where.exe", [name], { encoding: "utf8", timeout: 1500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
                .split(/\r?\n/).map((item) => item.trim()).find((item) => item && fs.existsSync(item));
            if (found) return found;
        } catch {}
    }
    return "";
}

function executableFromRegistry(names) {
    if (process.platform !== "win32") return "";
    const roots = [
        "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    ];
    for (const name of names) {
        for (const root of roots) {
            try {
                const output = execFileSync("reg.exe", ["query", root, "/s", "/f", name, "/d"], {
                    encoding: "utf8", timeout: 2500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
                });
                const values = output.split(/\r?\n/)
                    .map((line) => line.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i)?.[1]?.trim())
                    .filter(Boolean)
                    .map((value) => value.replace(/^"|"$/g, "").replace(/,\s*-?\d+$/, ""));
                const found = values.find((value) => path.basename(value).toLowerCase() === name.toLowerCase() && fs.existsSync(value));
                if (found) return found;
            } catch {}
        }
    }
    return "";
}

let cachedPlayers = null;
let cachedPlayersAt = 0;

function playerCandidates() {
    if (cachedPlayers && Date.now() - cachedPlayersAt < 30 * 1000) return cachedPlayers;
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || "";
    const players = [
        {
            id: "potplayer", name: "PotPlayer",
            path: existingFile([
                path.join(programFiles, "DAUM", "PotPlayer", "PotPlayerMini64.exe"),
                path.join(programFilesX86, "DAUM", "PotPlayer", "PotPlayerMini.exe"),
                path.join(localAppData, "Programs", "DAUM", "PotPlayer", "PotPlayerMini64.exe"),
            ]) || executableOnPath(["PotPlayerMini64.exe", "PotPlayerMini.exe"]) || executableFromRegistry(["PotPlayerMini64.exe", "PotPlayerMini.exe"]),
        },
        {
            id: "vlc", name: "VLC",
            path: existingFile([path.join(programFiles, "VideoLAN", "VLC", "vlc.exe"), path.join(programFilesX86, "VideoLAN", "VLC", "vlc.exe")]) || executableOnPath(["vlc.exe"]) || executableFromRegistry(["vlc.exe"]),
        },
        {
            id: "mpv", name: "mpv",
            path: executableOnPath(["mpv.exe"]) || executableFromRegistry(["mpv.exe"]),
        },
        {
            id: "mpc-be", name: "MPC-BE",
            path: existingFile([path.join(programFiles, "MPC-BE x64", "mpc-be64.exe"), path.join(programFilesX86, "MPC-BE", "mpc-be.exe")]) || executableOnPath(["mpc-be64.exe", "mpc-be.exe"]) || executableFromRegistry(["mpc-be64.exe", "mpc-be.exe"]),
        },
        {
            id: "mpc-hc", name: "MPC-HC",
            path: existingFile([path.join(programFiles, "MPC-HC", "mpc-hc64.exe"), path.join(programFilesX86, "MPC-HC", "mpc-hc.exe")]) || executableOnPath(["mpc-hc64.exe", "mpc-hc.exe"]) || executableFromRegistry(["mpc-hc64.exe", "mpc-hc.exe"]),
        },
    ].filter((player) => player.path);
    cachedPlayersAt = Date.now();
    cachedPlayers = players;
    return players;
}

function parseRange(value, size) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(String(value || ""));
    if (!match) return null;
    let start;
    let end;
    if (!match[1] && match[2]) {
        const suffixLength = Math.min(Number(match[2]), size);
        start = size - suffixLength;
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
    return { start, end: Math.min(end, size - 1) };
}

function inspectFfmpeg(binary, audioOnly = false) {
    return new Promise((resolve) => {
        let settled = false;
        let output = "";
        const child = spawn(binary, ["-hide_banner", "-encoders"], { windowsHide: true });
        const finish = (available) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(available);
        };
        child.stdout.on("data", (chunk) => { output = (output + chunk.toString()).slice(-1024 * 1024); });
        child.stderr.on("data", (chunk) => { output = (output + chunk.toString()).slice(-1024 * 1024); });
        child.once("error", () => finish(false));
        child.once("close", (code) => finish(code === 0 && /\blibopus\b/.test(output) && (audioOnly || /\blibvpx\b/.test(output))));
        const timer = setTimeout(() => { child.kill(); finish(false); }, 5000);
        timer.unref();
    });
}

function previewKind(filename) {
    const extension = path.extname(String(filename || "")).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) return "image";
    if (VIDEO_EXTENSIONS.has(extension)) return "video";
    return "";
}

class SshMediaService {
    constructor(options = {}) {
        this.getSshRuntime = options.getSshRuntime;
        this.entries = new Map();
        this.sessions = new Map();
        this.imageSessions = new Map();
        this.server = null;
        this.origin = "";
        this.ffmpegChecks = new Map();
        this.thumbnailCache = new Map();
        this.imageCache = new Map();
        this.imageCacheLoads = new Map();
        this.imageCacheStreams = new Map();
        this.activeThumbnailJobs = new Map();
        this.cancelledThumbnailRequests = new Set();
        this.imageCacheRoot = options.imageCacheRoot || path.join(os.tmpdir(), "ran-pak-sftp-image-cache", `${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
    }

    async ensureServer() {
        if (this.server) return;
        this.server = http.createServer((req, res) => this.handleRequest(req, res));
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", resolve);
        });
        const address = this.server.address();
        this.origin = `http://127.0.0.1:${address.port}`;
    }

    async prepare(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const allRequestedItems = Array.isArray(payload.items) ? payload.items : [];
        const selectedPath = String(payload.remotePath || "").trim();
        const limitedItems = allRequestedItems.slice(0, 500);
        if (allRequestedItems.length > 500 && !limitedItems.some((item) => String(item?.remotePath || "").trim() === selectedPath)) {
            const selectedItem = allRequestedItems.find((item) => String(item?.remotePath || "").trim() === selectedPath);
            if (selectedItem) limitedItems[limitedItems.length - 1] = selectedItem;
        }
        const requestedItems = limitedItems.length
            ? limitedItems
            : [{ remotePath: payload.remotePath, filename: path.posix.basename(String(payload.remotePath || "")), size: payload.size }];
        if (!profileId || !requestedItems.length) throw new Error("媒体文件路径不能为空");
        const sftp = await this.getSshRuntime().getSftp(profileId);
        await this.ensureServer();
        this.removeExpiredEntries();
        const expiresAt = Date.now() + TOKEN_TTL;
        const sessionToken = crypto.randomBytes(24).toString("hex");
        const preparedItems = [];
        try {
            for (const item of requestedItems) {
                const remotePath = String(item?.remotePath || "").trim();
                const extension = path.extname(remotePath).toLowerCase();
                if (!remotePath || !PLAYER_EXTENSIONS.has(extension)) continue;
                let size = Number(item?.size);
                if (!Number.isFinite(size) || size <= 0) {
                    const attrs = await new Promise((resolve, reject) => {
                        sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat));
                    });
                    if (!attrs?.isFile?.()) continue;
                    size = Number(attrs.size) || 0;
                }
                if (size <= 0) continue;
                const token = crypto.randomBytes(24).toString("hex");
                const entry = {
                    token, sessionToken, profileId, remotePath, extension,
                    filename: String(item?.filename || path.posix.basename(remotePath)),
                    mime: MEDIA_MIME[extension] || "application/octet-stream",
                    size,
                    audioOnly: AUDIO_EXTENSIONS.has(extension),
                    expiresAt,
                };
                this.entries.set(token, entry);
                preparedItems.push({
                    token, remotePath, filename: entry.filename, mime: entry.mime, size: entry.size, audioOnly: entry.audioOnly,
                    streamUrl: `${this.origin}/media/${token}`,
                    transcodeUrl: `${this.origin}/transcode/${token}`,
                });
            }
        } catch (error) {
            for (const item of preparedItems) this.entries.delete(item.token);
            throw error;
        }
        if (!preparedItems.length) throw new Error("当前目录没有可播放的音视频文件");
        const selectedRemotePath = String(payload.remotePath || "").trim();
        const matchedIndex = preparedItems.findIndex((item) => item.remotePath === selectedRemotePath);
        const requestedIndex = matchedIndex >= 0
            ? matchedIndex
            : Math.max(0, Math.min(Number(payload.startIndex) || 0, preparedItems.length - 1));
        this.sessions.set(sessionToken, { token: sessionToken, profileId, itemTokens: preparedItems.map((item) => item.token), startIndex: requestedIndex, expiresAt });
        const selected = preparedItems[requestedIndex];
        const playlistUrl = `${this.origin}/playlist/${sessionToken}.m3u`;
        const players = process.platform === "win32" ? playerCandidates() : [];
        if (players.length && payload.preferExternal !== false) {
            const player = players[0];
            try {
                const child = spawn(player.path, [playlistUrl], { detached: true, windowsHide: true, stdio: "ignore" });
                await new Promise((resolve, reject) => {
                    child.once("spawn", resolve);
                    child.once("error", reject);
                });
                child.unref();
                return { mode: "external", player: { id: player.id, name: player.name }, token: sessionToken, count: preparedItems.length };
            } catch {}
        }
        const ffmpegPath = resolveFfmpegBins().ffmpeg;
        const needsAudio = preparedItems.some((item) => item.audioOnly);
        const needsVideo = preparedItems.some((item) => !item.audioOnly);
        const [audioTranscode, videoTranscode] = await Promise.all([
            needsAudio ? this.canTranscode(ffmpegPath, true) : Promise.resolve(false),
            needsVideo ? this.canTranscode(ffmpegPath, false) : Promise.resolve(false),
        ]);
        return {
            mode: "chromium", token: sessionToken, items: preparedItems, startIndex: requestedIndex,
            streamUrl: selected.streamUrl, transcodeUrl: selected.transcodeUrl, mime: selected.mime,
            audioOnly: selected.audioOnly, ffmpegAvailable: selected.audioOnly ? audioTranscode : videoTranscode,
            transcodeCapabilities: { audio: audioTranscode, video: videoTranscode },
        };
    }

    async canTranscode(ffmpegPath, audioOnly) {
        const key = `${ffmpegPath}:${audioOnly ? "audio" : "video"}`;
        const cached = this.ffmpegChecks.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.available;
        const available = await inspectFfmpeg(ffmpegPath, audioOnly);
        this.ffmpegChecks.set(key, { available, expiresAt: Date.now() + 60 * 1000 });
        return available;
    }

    rememberThumbnail(key, result) {
        this.thumbnailCache.delete(key);
        this.thumbnailCache.set(key, result);
        while (this.thumbnailCache.size > THUMBNAIL_CACHE_LIMIT) {
            this.thumbnailCache.delete(this.thumbnailCache.keys().next().value);
        }
        return result;
    }

    async thumbnail(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const remotePath = String(payload.remotePath || "").trim();
        const kind = previewKind(remotePath);
        if (!profileId || !remotePath || !kind) return { kind: "", dataUrl: "" };
        if (kind === "image") return this.imageResource({ ...payload, variant: "thumbnail" });
        const requestId = String(payload.requestId || "").trim();
        if (requestId && this.cancelledThumbnailRequests.delete(requestId)) throw new Error("缩略图任务已取消");
        const cacheKey = `${profileId}\0${remotePath}\0${Number(payload.size) || 0}\0${Number(payload.mtime) || 0}`;
        const cached = this.thumbnailCache.get(cacheKey);
        if (cached) return cached;
        const sftp = await this.getSshRuntime().getSftp(profileId);
        if (requestId && this.cancelledThumbnailRequests.delete(requestId)) throw new Error("缩略图任务已取消");
        const result = await this.createVideoThumbnail(sftp, remotePath, requestId, profileId);
        return this.rememberThumbnail(cacheKey, { kind, dataUrl: `data:image/jpeg;base64,${result.toString("base64")}` });
    }

    imageCacheKey(profileId, remotePath, size = 0, mtime = 0) {
        return `${profileId}\0${remotePath}\0${Number(size) || 0}\0${Number(mtime) || 0}`;
    }

    profileImageCache(profileId) {
        const cleanId = String(profileId || "").trim();
        if (!this.imageCache.has(cleanId)) this.imageCache.set(cleanId, new Map());
        return this.imageCache.get(cleanId);
    }

    profileImageCacheDir(profileId) {
        const name = crypto.createHash("sha256").update(String(profileId || "")).digest("hex").slice(0, 24);
        return path.join(this.imageCacheRoot, name);
    }

    async ensureOriginalImage(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const remotePath = String(payload.remotePath || "").trim();
        const extension = path.extname(remotePath).toLowerCase();
        if (!profileId || !remotePath || !IMAGE_EXTENSIONS.has(extension)) throw new Error("图片文件路径无效");
        const cacheKey = this.imageCacheKey(profileId, remotePath, payload.size, payload.mtime);
        const profileCache = this.profileImageCache(profileId);
        const cached = profileCache.get(cacheKey);
        if (cached && fs.existsSync(cached.originalPath)) return cached;
        if (cached) profileCache.delete(cacheKey);
        if (this.imageCacheLoads.has(cacheKey)) return this.imageCacheLoads.get(cacheKey);
        const loading = (async () => {
            const cacheDir = this.profileImageCacheDir(profileId);
            await fs.promises.mkdir(cacheDir, { recursive: true });
            const filename = `${crypto.createHash("sha256").update(cacheKey).digest("hex")}${extension}`;
            const originalPath = path.join(cacheDir, filename);
            const temporaryPath = `${originalPath}.part`;
            if (!fs.existsSync(originalPath)) {
                const sftp = await this.getSshRuntime().getSftp(profileId);
                const source = sftp.createReadStream(remotePath);
                if (!this.imageCacheStreams.has(profileId)) this.imageCacheStreams.set(profileId, new Set());
                this.imageCacheStreams.get(profileId).add(source);
                try {
                    await pipeline(source, fs.createWriteStream(temporaryPath));
                    await fs.promises.rename(temporaryPath, originalPath);
                } catch (error) {
                    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
                    throw error;
                } finally {
                    this.imageCacheStreams.get(profileId)?.delete(source);
                }
            }
            const stat = await fs.promises.stat(originalPath);
            const record = { cacheKey, profileId, remotePath, originalPath, ownedOriginal: true, size: stat.size, mtime: Number(payload.mtime) || 0 };
            profileCache.set(cacheKey, record);
            return record;
        })();
        this.imageCacheLoads.set(cacheKey, loading);
        try {
            return await loading;
        } finally {
            this.imageCacheLoads.delete(cacheKey);
        }
    }

    async registerDownloadedImage(payload = {}, localPath = "") {
        const profileId = String(payload.profileId || "").trim();
        const remotePath = String(payload.remotePath || "").trim();
        const extension = path.extname(remotePath).toLowerCase();
        if (!profileId || !remotePath || !IMAGE_EXTENSIONS.has(extension) || !localPath || !fs.existsSync(localPath)) return false;
        const cacheKey = this.imageCacheKey(profileId, remotePath, payload.size, payload.mtime);
        const profileCache = this.profileImageCache(profileId);
        const previous = profileCache.get(cacheKey);
        if (previous?.ownedOriginal && previous.originalPath !== localPath) await fs.promises.rm(previous.originalPath, { force: true }).catch(() => {});
        const stat = await fs.promises.stat(localPath);
        profileCache.set(cacheKey, { cacheKey, profileId, remotePath, originalPath: localPath, ownedOriginal: false, size: stat.size, mtime: Number(payload.mtime) || 0 });
        return true;
    }

    async imageResource(payload = {}) {
        const record = await this.ensureOriginalImage(payload);
        if (payload.variant !== "thumbnail") {
            return { kind: "image", variant: "original", localPath: record.originalPath, size: record.size, cached: true };
        }
        const thumbnail = await this.ensureImageThumbnail(record);
        return { kind: "image", variant: "thumbnail", dataUrl: `data:image/jpeg;base64,${thumbnail.toString("base64")}`, cached: true };
    }

    async ensureImageThumbnail(record) {
        if (!record.thumbnail) record.thumbnail = await this.createImageThumbnail(record.originalPath);
        return record.thumbnail;
    }

    async prepareImages(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const selectedPath = String(payload.remotePath || "").trim();
        const requestedItems = (Array.isArray(payload.items) ? payload.items : []).slice(0, 1000);
        if (!profileId || !selectedPath) throw new Error("图片文件路径不能为空");
        const items = requestedItems.map((item) => {
            const remotePath = String(item?.remotePath || "").trim();
            const extension = path.extname(remotePath).toLowerCase();
            if (!remotePath || !IMAGE_EXTENSIONS.has(extension)) return null;
            return {
                remotePath,
                filename: String(item?.filename || path.posix.basename(remotePath)),
                extension,
                mime: [".tif", ".tiff", ".heic"].includes(extension) ? "image/jpeg" : (IMAGE_MIME[extension] || "application/octet-stream"),
                size: Number(item?.size) || 0,
                mtime: Number(item?.mtime) || 0,
            };
        }).filter(Boolean);
        if (!items.length) throw new Error("当前文件夹没有可预览的图片");
        const startIndex = Math.max(0, items.findIndex((item) => item.remotePath === selectedPath));
        const profileCache = this.profileImageCache(profileId);
        const cachedIndices = items.reduce((indices, item, index) => {
            const key = this.imageCacheKey(profileId, item.remotePath, item.size, item.mtime);
            const record = profileCache.get(key);
            if (record && fs.existsSync(record.originalPath)) indices.push(index);
            return indices;
        }, []);
        for (let index = Math.max(0, startIndex - 5); index <= Math.min(items.length - 1, startIndex + 5); index += 1) {
            if (!cachedIndices.includes(index)) cachedIndices.push(index);
        }
        cachedIndices.sort((left, right) => left - right);
        await this.ensureServer();
        this.removeExpiredEntries();
        const token = crypto.randomBytes(24).toString("hex");
        const session = { token, profileId, items, center: startIndex, cache: new Map(), inflight: new Map(), streams: new Map(), expiresAt: Date.now() + TOKEN_TTL };
        this.imageSessions.set(token, session);
        await this.focusImage(token, startIndex);
        return {
            token,
            startIndex,
            cachedIndices,
            items: items.map((item, index) => ({
                ...item,
                url: `${this.origin}/image/${token}/${index}`,
                thumbnailUrl: `${this.origin}/image/${token}/${index}?variant=thumbnail`,
            })),
        };
    }

    async loadImage(session, index) {
        if (!session || index < 0 || index >= session.items.length) throw new Error("图片索引无效");
        if (session.cache.has(index)) return session.cache.get(index);
        if (session.inflight.has(index)) return session.inflight.get(index);
        const item = session.items[index];
        if (item.size > 64 * 1024 * 1024) throw new Error("图片超过 64MB，无法加入预览缓存");
        const loading = (async () => {
            const resource = await this.imageResource({ profileId: session.profileId, remotePath: item.remotePath, size: item.size, mtime: item.mtime, variant: "original" });
            const source = await fs.promises.readFile(resource.localPath);
            const buffer = [".tif", ".tiff", ".heic"].includes(item.extension)
                ? await require("sharp")(source).rotate().jpeg({ quality: 90 }).toBuffer()
                : source;
            if (this.imageSessions.get(session.token) === session && Math.abs(index - session.center) <= 5) session.cache.set(index, buffer);
            return buffer;
        })();
        session.inflight.set(index, loading);
        try {
            return await loading;
        } finally {
            session.inflight.delete(index);
        }
    }

    async preloadImageWindow(session) {
        const indices = [];
        for (let index = Math.max(0, session.center - 5); index <= Math.min(session.items.length - 1, session.center + 5); index += 1) indices.push(index);
        let cursor = 0;
        const worker = async () => {
            while (cursor < indices.length && this.imageSessions.get(session.token) === session) {
                const index = indices[cursor++];
                await this.loadImage(session, index).catch(() => {});
            }
        };
        await Promise.all([worker(), worker(), worker()]);
    }

    async focusImage(token, index) {
        const session = this.imageSessions.get(String(token || ""));
        const nextIndex = Number(index);
        if (!session || !Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= session.items.length) throw new Error("图片预览会话不存在");
        session.center = nextIndex;
        session.expiresAt = Date.now() + TOKEN_TTL;
        for (const cachedIndex of session.cache.keys()) if (Math.abs(cachedIndex - nextIndex) > 5) session.cache.delete(cachedIndex);
        await this.loadImage(session, nextIndex);
        this.preloadImageWindow(session).catch(() => {});
        return true;
    }

    closeImages(token) {
        const session = this.imageSessions.get(String(token || ""));
        if (!session) return false;
        for (const stream of session.streams.values()) stream.destroy(new Error("图片预览已关闭"));
        session.streams.clear();
        session.cache.clear();
        session.inflight.clear();
        this.imageSessions.delete(session.token);
        return true;
    }

    async clearProfile(profileId) {
        const cleanId = String(profileId || "").trim();
        if (!cleanId) return false;
        for (const [token, session] of [...this.sessions]) {
            if (session.profileId === cleanId) this.close(token);
        }
        for (const [token, entry] of [...this.entries]) {
            if (entry.profileId === cleanId) this.entries.delete(token);
        }
        for (const [requestId, job] of [...this.activeThumbnailJobs]) {
            if (job.profileId === cleanId) this.cancelThumbnail(requestId);
        }
        await this.clearProfileImageCache(cleanId);
        return true;
    }

    async clearProfileImageCache(profileId) {
        const cleanId = String(profileId || "").trim();
        if (!cleanId) return false;
        for (const [token, session] of this.imageSessions) {
            if (session.profileId === cleanId) this.closeImages(token);
        }
        for (const stream of this.imageCacheStreams.get(cleanId) || []) stream.destroy(new Error("SSH 会话已关闭"));
        this.imageCacheStreams.delete(cleanId);
        const pending = [...this.imageCacheLoads.entries()]
            .filter(([key]) => key.startsWith(`${cleanId}\0`))
            .map(([, promise]) => promise);
        await Promise.allSettled(pending);
        this.imageCache.delete(cleanId);
        for (const key of this.thumbnailCache.keys()) {
            if (key.startsWith(`${cleanId}\0`)) this.thumbnailCache.delete(key);
        }
        await fs.promises.rm(this.profileImageCacheDir(cleanId), { recursive: true, force: true }).catch(() => {});
        return true;
    }

    async createImageThumbnail(originalPath) {
        const sharp = require("sharp");
        const source = fs.createReadStream(originalPath);
        const transform = sharp({ limitInputPixels: 40_000_000 })
            .rotate()
            .resize({ width: 320, height: 180, fit: "inside", withoutEnlargement: true })
            .flatten({ background: "#f4f6f8" })
            .jpeg({ quality: 78, mozjpeg: true });
        const chunks = [];
        let size = 0;
        await new Promise((resolve, reject) => {
            const fail = (error) => reject(error);
            source.once("error", fail);
            transform.once("error", fail);
            transform.on("data", (chunk) => {
                size += chunk.length;
                if (size > 2 * 1024 * 1024) {
                    source.destroy();
                    transform.destroy(new Error("缩略图数据过大"));
                    return;
                }
                chunks.push(chunk);
            });
            transform.once("end", resolve);
            source.pipe(transform);
        });
        return Buffer.concat(chunks);
    }

    async createVideoThumbnail(sftp, remotePath, requestId = "", profileId = "") {
        const ffmpeg = resolveFfmpegBins().ffmpeg;
        const source = sftp.createReadStream(remotePath);
        const args = [
            "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-an", "-sn", "-dn",
            "-vf", "thumbnail=30,scale=320:180:force_original_aspect_ratio=decrease",
            "-frames:v", "1", "-q:v", "5", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
        ];
        const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        const cleanRequestId = String(requestId || "").trim();
        const job = { child, source, profileId };
        if (cleanRequestId) this.activeThumbnailJobs.set(cleanRequestId, job);
        const chunks = [];
        let size = 0;
        let stderr = "";
        return await new Promise((resolve, reject) => {
            let settled = false;
            let timer = null;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (cleanRequestId && this.activeThumbnailJobs.get(cleanRequestId) === job) this.activeThumbnailJobs.delete(cleanRequestId);
                if (!source.destroyed) source.destroy();
                if (error) reject(error); else resolve(value);
            };
            child.once("error", (error) => finish(new Error(`FFmpeg 不可用：${error.message}`)));
            source.once("error", (error) => finish(error));
            child.stdin.on("error", () => {});
            child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4096); });
            child.stdout.on("data", (chunk) => {
                size += chunk.length;
                if (size > 2 * 1024 * 1024) {
                    child.kill();
                    finish(new Error("视频缩略图数据过大"));
                    return;
                }
                chunks.push(chunk);
            });
            child.once("close", (code) => {
                const output = Buffer.concat(chunks);
                if (code === 0 && output.length) finish(null, output);
                else finish(new Error(stderr.trim() || "无法从视频中提取画面"));
            });
            timer = setTimeout(() => {
                child.kill();
                finish(new Error("视频抽帧超时"));
            }, 20_000);
            timer.unref();
            source.pipe(child.stdin);
        });
    }

    cancelThumbnail(requestId) {
        const cleanRequestId = String(requestId || "").trim();
        if (!cleanRequestId) return false;
        this.cancelledThumbnailRequests.add(cleanRequestId);
        const expiryTimer = setTimeout(() => this.cancelledThumbnailRequests.delete(cleanRequestId), 30_000);
        expiryTimer.unref();
        const job = this.activeThumbnailJobs.get(cleanRequestId);
        if (!job) return true;
        this.activeThumbnailJobs.delete(cleanRequestId);
        if (!job.source.destroyed) job.source.destroy(new Error("缩略图任务已取消"));
        if (!job.child.killed) job.child.kill();
        return true;
    }

    close(token) {
        const cleanToken = String(token || "");
        const session = this.sessions.get(cleanToken);
        if (session) {
            for (const itemToken of session.itemTokens) this.entries.delete(itemToken);
            this.sessions.delete(cleanToken);
            return true;
        }
        return this.entries.delete(cleanToken);
    }

    removeExpiredEntries() {
        const now = Date.now();
        for (const [token, entry] of this.entries) if (entry.expiresAt < now) this.entries.delete(token);
        for (const [token, session] of this.sessions) if (session.expiresAt < now) this.sessions.delete(token);
        for (const [token, session] of this.imageSessions) if (session.expiresAt < now) this.closeImages(token);
    }

    getEntry(req) {
        const match = /^\/(?:media|transcode)\/([a-f0-9]{48})$/.exec(new URL(req.url, this.origin).pathname);
        const entry = match ? this.entries.get(match[1]) : null;
        if (!entry || entry.expiresAt < Date.now()) return null;
        entry.expiresAt = Date.now() + TOKEN_TTL;
        const session = this.sessions.get(entry.sessionToken);
        if (session) session.expiresAt = entry.expiresAt;
        return entry;
    }

    getSession(pathname) {
        const match = /^\/playlist\/([a-f0-9]{48})\.m3u$/.exec(pathname);
        const session = match ? this.sessions.get(match[1]) : null;
        if (!session || session.expiresAt < Date.now()) return null;
        session.expiresAt = Date.now() + TOKEN_TTL;
        return session;
    }

    async handleRequest(req, res) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (!["GET", "HEAD"].includes(req.method)) { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
        const requestUrl = new URL(req.url, this.origin);
        const pathname = requestUrl.pathname;
        if (pathname.startsWith("/image/")) {
            const match = /^\/image\/([a-f0-9]{48})\/(\d+)$/.exec(pathname);
            const session = match ? this.imageSessions.get(match[1]) : null;
            const index = match ? Number(match[2]) : -1;
            if (!session || !Number.isInteger(index) || !session.items[index]) { res.writeHead(404).end("Image session not found"); return; }
            try {
                session.expiresAt = Date.now() + TOKEN_TTL;
                const item = session.items[index];
                const thumbnailRequested = requestUrl.searchParams.get("variant") === "thumbnail";
                const buffer = thumbnailRequested
                    ? await this.ensureImageThumbnail(await this.ensureOriginalImage({ profileId: session.profileId, remotePath: item.remotePath, size: item.size, mtime: item.mtime }))
                    : await this.loadImage(session, index);
                res.writeHead(200, { "Content-Type": thumbnailRequested ? "image/jpeg" : item.mime, "Content-Length": buffer.length, "Cache-Control": "no-store" });
                if (req.method === "HEAD") res.end(); else res.end(buffer);
            } catch (error) {
                res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end(error?.message || "Image preview failed");
            }
            return;
        }
        if (pathname.startsWith("/playlist/")) {
            const session = this.getSession(pathname);
            if (!session) { res.writeHead(404).end("Playlist session not found"); return; }
            this.servePlaylist(req, res, session);
            return;
        }
        const entry = this.getEntry(req);
        if (!entry) { res.writeHead(404).end("Media session not found"); return; }
        try {
            if (new URL(req.url, this.origin).pathname.startsWith("/transcode/")) await this.serveTranscoded(req, res, entry);
            else await this.serveRange(req, res, entry);
        } catch (error) {
            if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            if (!res.writableEnded) res.end(error?.message || "Media stream failed");
        }
    }

    servePlaylist(req, res, session) {
        const orderedTokens = [
            ...session.itemTokens.slice(session.startIndex),
            ...session.itemTokens.slice(0, session.startIndex),
        ];
        const lines = ["#EXTM3U"];
        for (const token of orderedTokens) {
            const entry = this.entries.get(token);
            if (!entry) continue;
            lines.push(`#EXTINF:-1,${entry.filename.replace(/[\r\n,]/g, " ")}`);
            lines.push(`${this.origin}/media/${token}`);
        }
        const body = Buffer.from(lines.join("\n") + "\n", "utf8");
        res.writeHead(200, {
            "Content-Type": "audio/x-mpegurl; charset=utf-8", "Content-Length": body.length,
            "Content-Disposition": "inline; filename=ranpak-sftp.m3u", "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") res.end(); else res.end(body);
    }

    async serveRange(req, res, entry) {
        const rangeHeader = req.headers.range;
        const range = rangeHeader ? parseRange(rangeHeader, entry.size) : { start: 0, end: Math.max(0, entry.size - 1) };
        if (!range || entry.size <= 0) {
            res.writeHead(416, { "Content-Range": `bytes */${entry.size}` }).end();
            return;
        }
        const status = rangeHeader ? 206 : 200;
        const headers = {
            "Accept-Ranges": "bytes", "Cache-Control": "no-store", "Content-Type": entry.mime,
            "Content-Length": range.end - range.start + 1,
        };
        if (rangeHeader) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${entry.size}`;
        res.writeHead(status, headers);
        if (req.method === "HEAD") { res.end(); return; }
        const sftp = await this.getSshRuntime().getSftp(entry.profileId);
        const stream = sftp.createReadStream(entry.remotePath, range);
        const stop = () => { if (!stream.destroyed) stream.destroy(); };
        res.once("close", stop);
        stream.once("error", (error) => { if (!res.writableEnded) res.destroy(error); });
        stream.pipe(res);
    }

    async serveTranscoded(req, res, entry) {
        if (req.method === "HEAD") {
            res.writeHead(200, { "Content-Type": entry.audioOnly ? "audio/webm" : "video/webm", "Cache-Control": "no-store" }).end();
            return;
        }
        const ffmpeg = resolveFfmpegBins().ffmpeg;
        if (!await this.canTranscode(ffmpeg, entry.audioOnly)) throw new Error("FFmpeg 缺少 WebM 转码所需的 libvpx/libopus 编码器");
        const sourceUrl = `${this.origin}/media/${entry.token}`;
        const args = ["-hide_banner", "-loglevel", "error", "-i", sourceUrl, "-map", "0:v:0?", "-map", "0:a:0?"];
        if (entry.audioOnly) args.push("-vn", "-c:a", "libopus", "-b:a", "160k");
        else args.push("-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5", "-b:v", "2500k", "-c:a", "libopus", "-b:a", "160k");
        args.push("-f", "webm", "pipe:1");
        const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        res.writeHead(200, { "Content-Type": entry.audioOnly ? "audio/webm" : "video/webm", "Cache-Control": "no-store" });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4096); });
        const stop = () => {
            if (!child.killed) child.kill();
        };
        res.once("close", stop);
        child.once("error", (error) => { if (!res.writableEnded) res.destroy(error); });
        child.once("close", (code) => {
            if (code && !res.writableEnded) res.destroy(new Error(stderr || `FFmpeg exited with ${code}`));
        });
        child.stdout.pipe(res);
    }

    dispose() {
        this.entries.clear();
        this.sessions.clear();
        for (const token of this.imageSessions.keys()) this.closeImages(token);
        this.ffmpegChecks.clear();
        this.thumbnailCache.clear();
        this.cancelledThumbnailRequests.clear();
        for (const requestId of [...this.activeThumbnailJobs.keys()]) this.cancelThumbnail(requestId);
        for (const streams of this.imageCacheStreams.values()) {
            for (const stream of streams) stream.destroy(new Error("应用正在关闭"));
        }
        this.imageCacheStreams.clear();
        this.imageCache.clear();
        fs.promises.rm(this.imageCacheRoot, { recursive: true, force: true }).catch(() => {});
        this.server?.close();
        this.server = null;
        this.origin = "";
    }
}

module.exports = { SshMediaService, MEDIA_MIME, parseRange, playerCandidates, previewKind };
