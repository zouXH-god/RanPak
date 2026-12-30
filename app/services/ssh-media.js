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
const REMOTE_CACHE_VERSION = "v1";
const REMOTE_STATUS_TTL = 30 * 1000;
const AUTO_BITRATES = { "360": 600, "480": 1000, "720": 2500, "1080": 5000 };
const REMOTE_STATIC_BUILDS = {
    x86_64: {
        url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-08-13-11/ffmpeg-N-126475-g35b7df64a0-linux64-gpl.tar.xz",
        sha256: "d15139bc3451d42ee022d4bc017307cbabd16957461dec43d8da900ff5687cf5",
    },
    aarch64: {
        url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-08-13-11/ffmpeg-N-126475-g35b7df64a0-linuxarm64-gpl.tar.xz",
        sha256: "0a8cf8010ad76baca8b79a6f59f5ca2b97316d4d43b584ba488d9ecc41da398f",
    },
};

function shellQuote(value) {
    return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

function normalizeMediaPreferences(value = {}) {
    const resolutions = new Set(["source", "1080", "720", "480", "360", "custom"]);
    const bitrateModes = new Set(["source", "auto", "custom"]);
    const hlsPlayers = new Set(["internal", "auto", "potplayer", "vlc", "mpv", "mpc-be", "mpc-hc"]);
    return {
        resolution: resolutions.has(String(value.resolution)) ? String(value.resolution) : "source",
        customHeight: Math.max(144, Math.min(4320, Math.round(Number(value.customHeight) || 480))),
        bitrateMode: bitrateModes.has(String(value.bitrateMode)) ? String(value.bitrateMode) : "source",
        customBitrateKbps: Math.max(128, Math.min(50000, Math.round(Number(value.customBitrateKbps) || 1000))),
        hlsPlayer: hlsPlayers.has(String(value.hlsPlayer)) ? String(value.hlsPlayer) : "internal",
    };
}

function remoteCacheKey(payload = {}, variant = "") {
    return crypto.createHash("sha256").update(JSON.stringify({
        path: String(payload.remotePath || ""), size: Number(payload.size) || 0,
        mtime: Number(payload.mtime) || 0, variant, pipeline: REMOTE_CACHE_VERSION,
    })).digest("hex");
}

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

async function launchExternalPlayer(url, requestedPlayer = "auto") {
    if (process.platform !== "win32") return null;
    const players = playerCandidates();
    const player = requestedPlayer === "auto"
        ? players[0]
        : players.find((candidate) => candidate.id === requestedPlayer);
    if (!player) return null;
    const child = spawn(player.path, [url], { detached: true, windowsHide: true, stdio: "ignore" });
    await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
    });
    child.unref();
    return { id: player.id, name: player.name };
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
        this.remoteStatusCache = new Map();
        this.hlsSessions = new Map();
        this.hlsJobs = new Map();
        this.hlsResults = new Map();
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

    async remoteExec(profileId, command) {
        return await this.getSshRuntime().execCommand(profileId, command);
    }

    async remoteExecStreamed(profileId, command, requestId = "", meta = {}) {
        const stream = await this.getSshRuntime().openExecStream(profileId, command);
        const cleanRequestId = String(requestId || "").trim();
        const job = { stream, profileId, remote: true, ...meta };
        if (cleanRequestId) this.activeThumbnailJobs.set(cleanRequestId, job);
        return await new Promise((resolve, reject) => {
            let stdout = "", stderr = "", settled = false;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                if (cleanRequestId && this.activeThumbnailJobs.get(cleanRequestId) === job) this.activeThumbnailJobs.delete(cleanRequestId);
                if (error) reject(error); else resolve(value);
            };
            stream.on("data", (chunk) => { stdout = (stdout + chunk.toString()).slice(-8192); });
            stream.stderr?.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-8192); });
            stream.once("error", (error) => finish(error));
            stream.once("close", (code) => finish(null, { code: Number(code) || 0, stdout, stderr }));
        });
    }

    async remoteMediaStatus(payload = {}, force = false) {
        const profileId = String(payload.profileId || "").trim();
        if (!profileId) throw new Error("SSH 连接不能为空");
        const cached = this.remoteStatusCache.get(profileId);
        if (!force && cached && cached.expiresAt > Date.now()) return cached.value;
        const probe = await this.remoteExec(profileId, [
            `printf 'home=%s\\n' "$HOME"`, `printf 'os=%s\\n' "$(uname -s 2>/dev/null)"`,
            `printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"`,
            `printf 'distro=%s\\n' "$(. /etc/os-release 2>/dev/null; printf %s "$ID")"`,
            `FF="$HOME/.ranpak/bin/ffmpeg"; [ -x "$FF" ] || FF="$(command -v ffmpeg 2>/dev/null)"; printf 'ffmpeg=%s\\n' "$FF"`,
            `FP="$HOME/.ranpak/bin/ffprobe"; [ -x "$FP" ] || FP="$(command -v ffprobe 2>/dev/null)"; printf 'ffprobe=%s\\n' "$FP"`,
            `printf 'manager=%s\\n' "$(for p in apt-get dnf yum apk pacman; do command -v "$p" >/dev/null 2>&1 && { printf %s "$p"; break; }; done)"`,
            `printf 'privileged=%s\\n' "$(if [ "$(id -u)" = 0 ] || sudo -n true >/dev/null 2>&1; then printf yes; else printf no; fi)"`,
        ].join("; "));
        if (probe.code !== 0 && !probe.stdout) throw new Error(probe.stderr || "无法检测远端媒体能力");
        const fields = Object.fromEntries(String(probe.stdout || "").split(/\r?\n/).map((line) => {
            const index = line.indexOf("=");
            return index > 0 ? [line.slice(0, index), line.slice(index + 1)] : null;
        }).filter(Boolean));
        const cacheRoot = path.posix.join(fields.home || "/tmp", ".ranpak/cache/media", REMOTE_CACHE_VERSION);
        let version = "", encoders = "", ffmpegRunnable = false;
        if (fields.ffmpeg) {
            const details = await this.remoteExec(profileId, `${shellQuote(fields.ffmpeg)} -hide_banner -version 2>/dev/null | head -1; ${shellQuote(fields.ffmpeg)} -hide_banner -encoders 2>/dev/null`);
            const lines = String(details.stdout || "").split(/\r?\n/);
            version = lines.shift() || "";
            encoders = lines.join("\n");
            ffmpegRunnable = details.code === 0 && /^ffmpeg version\b/i.test(version);
        }
        const cache = await this.remoteCacheStats(profileId, cacheRoot).catch(() => ({ thumbnails: 0, images: 0, hls: 0, total: 0 }));
        const value = {
            profileId, os: fields.os || "unknown", distro: fields.distro || "", arch: fields.arch || "",
            home: fields.home || "", cacheRoot, ffmpegPath: fields.ffmpeg || "", ffprobePath: fields.ffprobe || "",
            available: ffmpegRunnable, version, h264: /\b(?:libx264|h264_[a-z0-9_]+)\b/i.test(encoders),
            aac: /\baac\b/i.test(encoders), manager: fields.manager || "", privileged: fields.privileged === "yes",
            installSupported: String(fields.os).toLowerCase() === "linux" && (Boolean(fields.manager) || Boolean(REMOTE_STATIC_BUILDS[fields.arch])), cache,
            localPlayers: process.platform === "win32" ? playerCandidates().map(({ id, name }) => ({ id, name })) : [],
        };
        this.remoteStatusCache.set(profileId, { value, expiresAt: Date.now() + REMOTE_STATUS_TTL });
        return value;
    }

    async remoteCacheStats(profileId, cacheRoot = "") {
        if (!cacheRoot) cacheRoot = (await this.remoteMediaStatus({ profileId })).cacheRoot;
        const command = ["thumbnails", "images", "hls"].map((name) =>
            `n=$(du -sk ${shellQuote(path.posix.join(cacheRoot, name))} 2>/dev/null | awk '{print $1}'); printf '${name}=%s\\n' "${'$'}{n:-0}"`
        ).join("; ");
        const result = await this.remoteExec(profileId, command);
        const values = Object.fromEntries(String(result.stdout || "").split(/\r?\n/).map((line) => line.split("=")).filter((pair) => pair.length === 2));
        const stats = Object.fromEntries(["thumbnails", "images", "hls"].map((name) => [name, (Number(values[name]) || 0) * 1024]));
        stats.total = stats.thumbnails + stats.images + stats.hls;
        return stats;
    }

    async installRemoteFfmpeg(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const status = await this.remoteMediaStatus({ profileId }, true);
        if (status.available) return { ...status, installed: false, logs: ["远端 FFmpeg 已可用"] };
        if (String(status.os).toLowerCase() !== "linux") throw new Error("自动安装目前仅支持 Linux");
        const prefix = status.privileged ? (await this.remoteExec(profileId, "[ \"$(id -u)\" = 0 ] && printf root || printf sudo")).stdout.trim() === "root" ? "" : "sudo -n " : "";
        let command = "", method = "";
        if (status.manager && status.privileged) {
            method = status.manager;
            const commands = {
                "apt-get": `${prefix}apt-get update && ${prefix}apt-get install -y ffmpeg`,
                dnf: `${prefix}dnf install -y ffmpeg`, yum: `${prefix}yum install -y ffmpeg`,
                apk: `${prefix}apk add --no-cache ffmpeg`, pacman: `${prefix}pacman -Sy --noconfirm ffmpeg`,
            };
            command = commands[status.manager];
        } else {
            const build = REMOTE_STATIC_BUILDS[status.arch];
            if (!build) throw new Error(`不支持为 ${status.arch || "未知架构"} 安装用户目录版本`);
            method = "user-static";
            const archive = `$HOME/.ranpak/ffmpeg-${Date.now()}.tar.xz`;
            command = `set -eu; mkdir -p "$HOME/.ranpak/bin"; chmod 700 "$HOME/.ranpak" "$HOME/.ranpak/bin"; ` +
                `(command -v curl >/dev/null && curl -fL ${shellQuote(build.url)} -o "${archive}" || command -v wget >/dev/null && wget -O "${archive}" ${shellQuote(build.url)}); ` +
                `printf '%s  %s\\n' ${shellQuote(build.sha256)} "${archive}" | sha256sum -c -; ` +
                `tmp="$HOME/.ranpak/ffmpeg-unpack-$$"; mkdir -p "$tmp"; tar -xJf "${archive}" -C "$tmp"; ` +
                `cp "$(find "$tmp" -type f -name ffmpeg | head -1)" "$HOME/.ranpak/bin/ffmpeg"; cp "$(find "$tmp" -type f -name ffprobe | head -1)" "$HOME/.ranpak/bin/ffprobe"; ` +
                `chmod 700 "$HOME/.ranpak/bin/ffmpeg" "$HOME/.ranpak/bin/ffprobe"; rm -rf "$tmp" "${archive}"`;
        }
        const result = await this.remoteExecStreamed(profileId, command);
        const logs = [result.stdout, result.stderr].filter(Boolean).join("\n").trim().split(/\r?\n/).slice(-120);
        if (result.code !== 0) throw new Error(logs.join("\n") || `FFmpeg 安装失败（${result.code}）`);
        this.remoteStatusCache.delete(profileId);
        const installed = await this.remoteMediaStatus({ profileId }, true);
        if (!installed.available) throw new Error("安装命令已完成，但仍未检测到 FFmpeg");
        return { ...installed, installed: true, method, logs };
    }

    async clearRemoteMediaCache(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const scope = ["thumbnails", "images", "hls", "all"].includes(payload.scope) ? payload.scope : "all";
        const status = await this.remoteMediaStatus({ profileId });
        for (const [key, job] of this.hlsJobs) {
            if (job.profileId === profileId && (scope === "all" || scope === "hls")) this.stopHlsJob(key, "缓存已清理");
        }
        for (const [requestId, job] of this.activeThumbnailJobs) {
            if (job.profileId === profileId && job.remote && (scope === "all" || scope === job.category)) this.cancelThumbnail(requestId);
        }
        if (scope === "all" || scope === "hls") {
            for (const [token, session] of this.hlsSessions) if (session.profileId === profileId) this.hlsSessions.delete(token);
        }
        const targets = scope === "all" ? ["thumbnails", "images", "hls"] : [scope];
        const quoted = targets.map((name) => shellQuote(path.posix.join(status.cacheRoot, name))).join(" ");
        const result = await this.remoteExec(profileId, `rm -rf -- ${quoted}; mkdir -p ${targets.map((name) => shellQuote(path.posix.join(status.cacheRoot, name))).join(" ")}; chmod 700 ${shellQuote(status.cacheRoot)}`);
        if (result.code !== 0) throw new Error(result.stderr || "清理远端媒体缓存失败");
        this.remoteStatusCache.delete(profileId);
        return { scope, cache: (await this.remoteMediaStatus({ profileId }, true)).cache };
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
                    size, mtime: Number(item?.mtime) || 0,
                    audioOnly: AUDIO_EXTENSIONS.has(extension),
                    expiresAt,
                };
                this.entries.set(token, entry);
                preparedItems.push({
                    token, remotePath, filename: entry.filename, mime: entry.mime, size: entry.size, mtime: entry.mtime, audioOnly: entry.audioOnly,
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

    preemptBackgroundHls(profileId) {
        for (const [key, job] of this.hlsJobs) {
            if (job.profileId === profileId && job.background) this.stopHlsJob(key, "已被前台媒体任务抢占");
        }
    }

    async readRemoteBuffer(sftp, remotePath, maxSize = 2 * 1024 * 1024) {
        const chunks = [];
        let total = 0;
        const stream = sftp.createReadStream(remotePath);
        return await new Promise((resolve, reject) => {
            stream.on("data", (chunk) => {
                total += chunk.length;
                if (total > maxSize) stream.destroy(new Error("远端缓存文件过大"));
                else chunks.push(chunk);
            });
            stream.once("error", reject);
            stream.once("end", () => resolve(Buffer.concat(chunks)));
        });
    }

    async createRemoteThumbnail(payload, kind) {
        const profileId = String(payload.profileId || "").trim();
        const status = await this.remoteMediaStatus({ profileId });
        if (!status.available) throw new Error("远端 FFmpeg 不可用");
        this.preemptBackgroundHls(profileId);
        const key = remoteCacheKey(payload, `${kind}-thumbnail-320x180-jpeg`);
        const category = kind === "image" ? "images" : "thumbnails";
        const targetDir = path.posix.join(status.cacheRoot, category);
        const target = path.posix.join(targetDir, `${key}.jpg`);
        const temporary = `${target}.tmp-${crypto.randomBytes(4).toString("hex")}`;
        const sftp = await this.getSshRuntime().getSftp(profileId);
        const cached = await this.remoteFileExists(sftp, target);
        const videoFilter = kind === "video" ? "thumbnail=60," : "";
        const command = `mkdir -p ${shellQuote(targetDir)}; chmod 700 ${shellQuote(status.cacheRoot)} ${shellQuote(targetDir)} 2>/dev/null || true; ` +
            `if [ ! -s ${shellQuote(target)} ]; then ${shellQuote(status.ffmpegPath)} -hide_banner -loglevel error -nostdin -i ${shellQuote(payload.remotePath)} ` +
            `-an -sn -dn -vf ${shellQuote(`${videoFilter}scale=320:180:force_original_aspect_ratio=decrease:force_divisible_by=2`)} ` +
            `-frames:v 1 -q:v 5 -c:v mjpeg -f image2 ${shellQuote(temporary)} && mv -f ${shellQuote(temporary)} ${shellQuote(target)}; fi`;
        const result = await this.remoteExecStreamed(profileId, command, payload.requestId, { category });
        if (result.code !== 0) {
            await this.remoteExec(profileId, `rm -f -- ${shellQuote(temporary)}`).catch(() => {});
            throw new Error(result.stderr || "远端 FFmpeg 缩略图生成失败");
        }
        const buffer = await this.readRemoteBuffer(sftp, target);
        this.remoteStatusCache.delete(profileId);
        return { kind, dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`, source: "remote-cache", cached };
    }

    async thumbnail(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const remotePath = String(payload.remotePath || "").trim();
        const kind = previewKind(remotePath);
        const requestId = String(payload.requestId || "").trim();
        if (!profileId || !remotePath || !kind) return { kind: "", dataUrl: "" };
        try {
            return await this.createRemoteThumbnail(payload, kind);
        } catch (error) {
            if (requestId && this.cancelledThumbnailRequests.delete(requestId)) throw new Error("缩略图任务已取消");
        }
        if (kind === "image") {
            const result = await this.imageResource({ ...payload, variant: "thumbnail" });
            return { ...result, source: "local-fallback" };
        }
        if (requestId && this.cancelledThumbnailRequests.delete(requestId)) throw new Error("缩略图任务已取消");
        const cacheKey = `${profileId}\0${remotePath}\0${Number(payload.size) || 0}\0${Number(payload.mtime) || 0}`;
        const cached = this.thumbnailCache.get(cacheKey);
        if (cached) return cached;
        const sftp = await this.getSshRuntime().getSftp(profileId);
        if (requestId && this.cancelledThumbnailRequests.delete(requestId)) throw new Error("缩略图任务已取消");
        const result = await this.createVideoThumbnail(sftp, remotePath, requestId, profileId);
        return this.rememberThumbnail(cacheKey, { kind, dataUrl: `data:image/jpeg;base64,${result.toString("base64")}`, source: "local-fallback", cached: false });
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
        for (const [token, session] of [...this.hlsSessions]) {
            if (session.profileId === cleanId) this.hlsSessions.delete(token);
        }
        for (const [key, job] of [...this.hlsJobs]) {
            if (job.profileId === cleanId) this.stopHlsJob(key, "SSH 会话已关闭");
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
        if (job.stream) {
            try { job.stream.signal?.("TERM"); } catch {}
            try { job.stream.end?.(); } catch {}
            return true;
        }
        if (!job.source.destroyed) job.source.destroy(new Error("缩略图任务已取消"));
        if (!job.child.killed) job.child.kill();
        return true;
    }

    stopHlsJob(key, reason = "HLS 任务已停止") {
        const job = this.hlsJobs.get(String(key || ""));
        if (!job) return false;
        job.status = "stopped";
        job.error = reason;
        this.hlsResults.set(job.key, { status: "stopped", error: reason });
        if (job.pidPath) this.remoteExec(job.profileId, `if [ -f ${shellQuote(job.pidPath)} ]; then kill -TERM "$(cat ${shellQuote(job.pidPath)})" 2>/dev/null || true; fi`).catch(() => {});
        try { job.stream.signal?.("TERM"); } catch {}
        try { job.stream.end?.(); } catch {}
        this.hlsJobs.delete(job.key);
        return true;
    }

    async remoteFileExists(sftp, remotePath) {
        return await new Promise((resolve) => sftp.stat(remotePath, (error, attrs) => resolve(!error && Boolean(attrs))));
    }

    async startHls(payload = {}) {
        const profileId = String(payload.profileId || "").trim();
        const remotePath = String(payload.remotePath || "").trim();
        if (!profileId || !remotePath) throw new Error("HLS 媒体路径不能为空");
        const preferences = normalizeMediaPreferences(payload.preferences);
        const status = await this.remoteMediaStatus({ profileId });
        if (!status.available || !status.h264 || !status.aac) throw new Error("远端 FFmpeg 缺少 H.264/AAC 编码器");
        await this.ensureServer();
        this.preemptBackgroundHls(profileId);
        const variant = `hls-${preferences.resolution}-${preferences.customHeight}-${preferences.bitrateMode}-${preferences.customBitrateKbps}`;
        const key = remoteCacheKey(payload, variant);
        this.hlsResults.delete(key);
        const cacheDir = path.posix.join(status.cacheRoot, "hls", key);
        const playlistPath = path.posix.join(cacheDir, "index.m3u8");
        const completePath = path.posix.join(cacheDir, ".complete");
        const sftp = await this.getSshRuntime().getSftp(profileId);
        const cached = await this.remoteFileExists(sftp, completePath) && await this.remoteFileExists(sftp, playlistPath);
        let job = this.hlsJobs.get(key);
        if (job) job.background = false;
        if (!cached && !job) {
            const height = preferences.resolution === "custom" ? preferences.customHeight : Number(preferences.resolution);
            let bitrate = preferences.customBitrateKbps;
            if (preferences.bitrateMode === "auto") bitrate = AUTO_BITRATES[String(height || "")] || Math.max(400, Math.min(12000, Math.round((height || 720) * 3.5)));
            if (preferences.bitrateMode === "source") {
                bitrate = 0;
                if (status.ffprobePath) {
                    const probed = await this.remoteExec(profileId, `${shellQuote(status.ffprobePath)} -v error -select_streams v:0 -show_entries stream=bit_rate -of default=nw=1:nk=1 ${shellQuote(remotePath)}`);
                    bitrate = Math.round((Number(String(probed.stdout || "").trim()) || 0) / 1000);
                }
                if (!bitrate) bitrate = AUTO_BITRATES[String(height || "1080")] || 5000;
            }
            const scaleFilter = height
                ? `scale=-2:trunc(min(${height}\\,ih)/2)*2`
                : "scale=trunc(iw/2)*2:trunc(ih/2)*2";
            const filter = ` -vf ${shellQuote(scaleFilter)}`;
            const segmentPattern = "segment-%06d.m4s";
            const pidPath = path.posix.join(cacheDir, ".pid");
            const ffmpegCommand = `${shellQuote(status.ffmpegPath)} -hide_banner -loglevel error -nostdin -y -i ${shellQuote(remotePath)} ` +
                `-map 0:v:0 -map 0:a:0?${filter} -c:v libx264 -preset veryfast -pix_fmt yuv420p -b:v ${bitrate}k -maxrate ${Math.round(bitrate * 1.12)}k -bufsize ${Math.round(bitrate * 2)}k ` +
                `-force_key_frames ${shellQuote("expr:gte(t,n_forced*4)")} -c:a aac -b:a 96k -sn -f hls -hls_time 4 -hls_playlist_type event ` +
                `-hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 -hls_flags independent_segments+temp_file ` +
                `-hls_segment_filename ${shellQuote(segmentPattern)} index.m3u8`;
            const command = `rm -rf -- ${shellQuote(cacheDir)}; mkdir -p ${shellQuote(cacheDir)}; chmod 700 ${shellQuote(cacheDir)}; cd ${shellQuote(cacheDir)} || exit 1; ` +
                `(${ffmpegCommand}) & ranpak_pid=$!; printf '%s\\n' "$ranpak_pid" > ${shellQuote(pidPath)}; wait "$ranpak_pid"; ranpak_code=$?; ` +
                `rm -f ${shellQuote(pidPath)}; [ "$ranpak_code" -eq 0 ] && touch ${shellQuote(completePath)}; exit "$ranpak_code"`;
            const stream = await this.getSshRuntime().openExecStream(profileId, command);
            job = { key, profileId, cacheDir, pidPath, stream, status: "generating", error: "", background: false, stderr: "" };
            this.hlsJobs.set(key, job);
            stream.stderr?.on("data", (chunk) => { job.stderr = (job.stderr + chunk.toString()).slice(-8192); });
            stream.once("close", (code) => {
                if (this.hlsJobs.get(key) !== job) return;
                job.status = code === 0 ? "cached" : "failed";
                job.error = code === 0 ? "" : (job.stderr.trim() || `FFmpeg exited with ${code}`);
                this.hlsResults.set(key, { status: job.status, error: job.error });
                this.hlsJobs.delete(key);
                this.remoteStatusCache.delete(profileId);
            });
            stream.once("error", (error) => { job.status = "failed"; job.error = error.message; this.hlsResults.set(key, { status: "failed", error: job.error }); });
        }
        const deadline = Date.now() + 20_000;
        while (!await this.remoteFileExists(sftp, playlistPath)) {
            if (job?.status === "failed" || job?.status === "stopped") throw new Error(job.error || "HLS 生成失败");
            if (Date.now() >= deadline) {
                if (job) job.background = true;
                throw new Error("等待首个 HLS 分片超时");
            }
            await new Promise((resolve) => setTimeout(resolve, 300));
        }
        const token = crypto.randomBytes(24).toString("hex");
        this.hlsSessions.set(token, { token, key, profileId, cacheDir, expiresAt: Date.now() + TOKEN_TTL });
        const url = `${this.origin}/hls/${token}/index.m3u8`;
        const requestedPlayer = preferences.hlsPlayer;
        if (requestedPlayer !== "internal") {
            try {
                const player = await launchExternalPlayer(url, requestedPlayer);
                if (player) return { mode: "external", player, token, key, url, cached, status: cached ? "cached" : "generating", source: "remote-cache" };
                return { mode: "internal", externalError: requestedPlayer === "auto" ? "未检测到可用的外部播放器" : "未检测到指定的外部播放器", token, key, url, cached, status: cached ? "cached" : "generating", source: "remote-cache" };
            } catch (error) {
                return { mode: "internal", externalError: error?.message || "外部播放器启动失败", token, key, url, cached, status: cached ? "cached" : "generating", source: "remote-cache" };
            }
        }
        return { mode: "internal", token, key, url, cached, status: cached ? "cached" : "generating", source: "remote-cache" };
    }

    hlsStatus(payload = {}) {
        const session = this.hlsSessions.get(String(payload.token || ""));
        if (!session) return { status: "closed" };
        const job = this.hlsJobs.get(session.key);
        const result = this.hlsResults.get(session.key);
        return { status: job?.status || result?.status || "cached", error: job?.error || result?.error || "", background: Boolean(job?.background) };
    }

    async serveHlsAsset(req, res, session, asset) {
        if (!/^(?:index\.m3u8|init\.mp4|segment-\d{6}\.m4s)$/.test(asset)) { res.writeHead(404).end(); return; }
        const remotePath = path.posix.join(session.cacheDir, asset);
        if (!remotePath.startsWith(`${session.cacheDir}/`)) { res.writeHead(403).end(); return; }
        const sftp = await this.getSshRuntime().getSftp(session.profileId);
        const attrs = await new Promise((resolve, reject) => sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat)));
        const type = asset.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : asset.endsWith(".mp4") ? "video/mp4" : "video/iso.segment";
        res.writeHead(200, { "Content-Type": type, "Content-Length": attrs.size, "Cache-Control": asset === "index.m3u8" ? "no-store" : "public, max-age=31536000, immutable" });
        if (req.method === "HEAD") { res.end(); return; }
        const stream = sftp.createReadStream(remotePath);
        stream.once("error", (error) => res.destroy(error));
        stream.pipe(res);
    }

    close(token) {
        const cleanToken = String(token || "");
        const hlsSession = this.hlsSessions.get(cleanToken);
        if (hlsSession) {
            this.hlsSessions.delete(cleanToken);
            const job = this.hlsJobs.get(hlsSession.key);
            if (job && ![...this.hlsSessions.values()].some((session) => session.key === hlsSession.key)) job.background = true;
            return true;
        }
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
        for (const [token, session] of this.hlsSessions) if (session.expiresAt < now) this.close(token);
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
        if (pathname.startsWith("/hls/")) {
            const match = /^\/hls\/([a-f0-9]{48})\/([^/]+)$/.exec(pathname);
            const session = match ? this.hlsSessions.get(match[1]) : null;
            if (!session || session.expiresAt < Date.now()) { res.writeHead(404).end("HLS session not found"); return; }
            session.expiresAt = Date.now() + TOKEN_TTL;
            try { await this.serveHlsAsset(req, res, session, match[2]); }
            catch (error) { if (!res.headersSent) res.writeHead(404); if (!res.writableEnded) res.end(error?.message || "HLS asset not found"); }
            return;
        }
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
        this.remoteStatusCache.clear();
        this.thumbnailCache.clear();
        this.cancelledThumbnailRequests.clear();
        for (const requestId of [...this.activeThumbnailJobs.keys()]) this.cancelThumbnail(requestId);
        for (const streams of this.imageCacheStreams.values()) {
            for (const stream of streams) stream.destroy(new Error("应用正在关闭"));
        }
        this.imageCacheStreams.clear();
        this.imageCache.clear();
        for (const key of [...this.hlsJobs.keys()]) this.stopHlsJob(key, "应用正在关闭");
        this.hlsSessions.clear();
        this.hlsResults.clear();
        fs.promises.rm(this.imageCacheRoot, { recursive: true, force: true }).catch(() => {});
        this.server?.close();
        this.server = null;
        this.origin = "";
    }
}

module.exports = { SshMediaService, MEDIA_MIME, parseRange, playerCandidates, launchExternalPlayer, previewKind, shellQuote, normalizeMediaPreferences, remoteCacheKey };
