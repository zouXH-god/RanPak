const path = require("path");
const { execFile } = require("child_process");

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".avif", ".heic"]);

function isWallpaperImage(filePath) {
    return IMAGE_EXTENSIONS.has(path.extname(String(filePath || "")).toLowerCase());
}

function sanitizeWallpaperName(remotePath) {
    const parsed = path.posix.parse(String(remotePath || ""));
    const safeStem = (parsed.name || "wallpaper")
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
        .replace(/[. ]+$/g, "")
        .slice(0, 160) || "wallpaper";
    const extension = isWallpaperImage(parsed.base) ? parsed.ext.toLowerCase() : ".jpg";
    return `${safeStem}${extension}`;
}

function setWindowsWallpaper(filePath, options = {}) {
    const platform = options.platform || process.platform;
    const run = options.execFile || execFile;
    if (platform !== "win32") return Promise.reject(new Error("当前系统不支持自动设置桌面壁纸"));
    if (!filePath || !isWallpaperImage(filePath)) return Promise.reject(new Error("请选择支持的图片文件"));
    const script = [
        'Add-Type @"',
        'using System.Runtime.InteropServices;',
        'public static class RanTerminalWallpaper {',
        '  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
        '  public static extern bool SystemParametersInfo(int action, int param, string path, int flags);',
        '}',
        '"@',
        '$ok = [RanTerminalWallpaper]::SystemParametersInfo(20, 0, $env:RAN_TERMINAL_WALLPAPER, 3)',
        'if (-not $ok) { throw "Windows 拒绝设置桌面壁纸" }',
    ].join("\n");
    return new Promise((resolve, reject) => {
        run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
            windowsHide: true,
            timeout: 30_000,
            env: { ...process.env, RAN_TERMINAL_WALLPAPER: path.resolve(filePath) },
        }, (error) => error ? reject(error) : resolve(true));
    });
}

async function prepareWindowsWallpaper(filePath) {
    const extension = path.extname(String(filePath || "")).toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".bmp"].includes(extension)) return filePath;
    const outputPath = path.join(path.dirname(filePath), `${path.parse(filePath).name}-wallpaper.jpg`);
    await require("sharp")(filePath).rotate().flatten({ background: "#000000" }).jpeg({ quality: 92 }).toFile(outputPath);
    return outputPath;
}

module.exports = { isWallpaperImage, prepareWindowsWallpaper, sanitizeWallpaperName, setWindowsWallpaper };
