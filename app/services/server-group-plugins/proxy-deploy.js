const crypto = require('crypto');
const proxy = require('./proxy');
const { targetInfo } = require('./proxy-packages');
const q = proxy.quote;
const ROOT = '/opt/ranpak/3proxy';
const PLATFORM_CHECK = `printf 'RANPAK_OS=%s\n' "$(uname -s)"
printf 'RANPAK_ARCH=%s\n' "$(uname -m)"
if ldd --version 2>&1 | grep -qi musl; then printf 'RANPAK_LIBC=musl\n'; elif getconf GNU_LIBC_VERSION >/dev/null 2>&1; then printf 'RANPAK_LIBC=glibc\n'; else printf 'RANPAK_LIBC=unknown\n'; fi
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then printf 'RANPAK_SYSTEMD=yes\n'; else printf 'RANPAK_SYSTEMD=no\n'; fi
printf '=== distribution ===\n'; cat /etc/os-release 2>/dev/null || true
printf '=== runtime tools ===\n'; for tool in sha256sum ldd; do command -v "$tool" || true; done
`;
function compatible(item, info) {
    if (item.kind !== 'binary' || info.os !== 'Linux' || !info.systemd || item.arch !== info.arch || (item.libc !== 'static' && item.libc !== info.libc)) return false;
    if (!item.platform || !info.distribution) return true;
    if (item.platform === 'deb') return ['debian', 'ubuntu'].includes(info.distribution) || /(?:^|\s)(?:debian|ubuntu)(?:\s|$)/.test(info.idLike || '');
    const el = /^el([0-9]+)$/.exec(item.platform);
    return Boolean(el && String(info.versionId).split('.')[0] === el[1] && (['rhel', 'centos', 'rocky', 'almalinux', 'ol'].includes(info.distribution) || /(?:^|\s)(?:rhel|centos)(?:\s|$)/.test(info.idLike || '')));
}
function buildDeployment(item, info, input = {}, options = {}) {
    if (!compatible(item, info)) throw new Error('应用包与服务器的 Linux / CPU 架构 / libc / systemd 不匹配，请重新检查并选择对应包');
    const cfg = proxy.config(input);
    if (cfg.serviceName.endsWith('.service')) cfg.serviceName = cfg.serviceName.slice(0, -8);
    const directory = `/tmp/ranpak-3proxy-${crypto.randomUUID()}`;
    const release = `${ROOT}/releases/${options.releaseKey || item.sha256.slice(0, 20)}`;
    const binary = `${ROOT}/current/bin/3proxy`;
    const unit = `/etc/systemd/system/${cfg.serviceName}.service`;
    const delimiter = `RANPAK_${crypto.randomBytes(10).toString('hex')}`;
    const configScript = proxy.buildTask('configure', { ...input, serviceName: cfg.serviceName, reloadAfterApply: false }).body;
    const body = `# 3proxy package: ${item.name.replace(/[\r\n]/g, ' ')}; version: ${item.version.replace(/[\r\n]/g, ' ')}
# SHA-256: ${item.sha256}; precompiled ELF executable
# Release asset: ${(item.sourceName || item.name).replace(/[\r\n]/g, ' ')}; SHA-256: ${item.sourceSha256 || item.sha256}
# Linux ${info.arch} ${info.libc}; configuration: ${cfg.configPath}; systemd: ${unit}
set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n -- "$@"; fi; }
fail() { printf '%s\\n' "$*" >&2; exit 1; }
stage=${q(directory)}
package=${q(directory + '/package')}
release=${q(release)}
completed=no
cleanup_deployment() { rm -rf -- "$stage"; if [ "$completed" = no ]; then printf '%s\\n' '部署未完成，服务和远端状态需检查；不自动回滚。' >&2; fi; }
trap cleanup_deployment EXIT
trap 'exit 130' HUP INT TERM
[ "$(uname -s)" = Linux ] || fail '仅支持 Linux'
[ "$(uname -m)" = ${q(info.arch)} ] || fail 'CPU 架构已变化，请重新检查'
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || fail '需要 systemd'
command -v sha256sum >/dev/null 2>&1 || fail '缺少 sha256sum'
printf '%s  %s\\n' ${q(item.sha256)} "$package" | sha256sum -c -
if [ "$(id -u)" -ne 0 ]; then sudo -n true || fail '需要 root 或免密 sudo'; fi
${item.kind === 'binary' && item.libc !== 'static' ? `if [ ${q(item.libc)} = musl ]; then ldd --version 2>&1 | grep -qi musl || fail 'libc 已变化'; else getconf GNU_LIBC_VERSION >/dev/null 2>&1 || fail 'libc 已变化'; fi` : ''}
if ! id ranpak-3proxy >/dev/null 2>&1; then
  command -v useradd >/dev/null 2>&1 || fail '缺少 useradd，请先创建 ranpak-3proxy 系统用户'
  as_root useradd --system --user-group --no-create-home --shell /sbin/nologin ranpak-3proxy
fi
[ ! -L ${q(ROOT)} ] || fail '安装根目录不能为符号链接'
as_root mkdir -p -- ${q(ROOT + '/releases')} ${q(cfg.configPath.slice(0, cfg.configPath.lastIndexOf('/')) || '/')} /var/log/ranpak-3proxy
as_root chown ranpak-3proxy -- /var/log/ranpak-3proxy
[ ! -e "$release" ] || [ -f "$release/.ranpak-complete" ] || fail '版本目录存在但未完成，请先检查清理'
if [ ! -f "$release/.ranpak-complete" ]; then
${item.format === 'elf' ? `  as_root mkdir -p "$release/bin"
  as_root install -m 755 -- "$package" "$release/bin/3proxy"
` : `  mkdir "$stage/binary"
  tar -xzf "$package" -C "$stage/binary" --no-same-owner
  as_root mkdir -p "$release"
  as_root cp -R -- "$stage/binary/." "$release/"
  as_root mkdir -p "$release/bin"
  as_root install -m 755 -- "$release/${item.entryPath}" "$release/bin/3proxy.new"
  as_root mv -f -- "$release/bin/3proxy.new" "$release/bin/3proxy"
`}
  as_root chown -R root:root -- "$release"
  as_root chmod -R go-w -- "$release"
  printf '%s\\n' ${q(item.version)} | as_root tee "$release/.ranpak-version" >/dev/null
  as_root touch "$release/.ranpak-complete"
fi
[ -x "$release/bin/3proxy" ] || fail '应用包未提供可执行的 3proxy'
if command -v ldd >/dev/null 2>&1; then if ldd "$release/bin/3proxy" 2>&1 | grep -q 'not found'; then fail '应用包缺少运行依赖，请使用匹配包'; fi; fi
config=${q(cfg.configPath)}
if [ ! -e "$config" ]; then as_root touch "$config"; as_root chmod 600 "$config"; fi
sh <<'${delimiter}_CONFIG'
${configScript}
${delimiter}_CONFIG
unit_candidate=$(mktemp "$stage/unit.XXXXXX")
cat > "$unit_candidate" <<'${delimiter}'
[Unit]
Description=RanPak managed 3proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ranpak-3proxy
RuntimeDirectory=ranpak-3proxy
RuntimeDirectoryMode=0700
ExecStart=${binary} ${cfg.configPath}
ExecReload=/bin/kill -USR1 $MAINPID
Restart=on-failure
RestartSec=5
TimeoutStopSec=60
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
${delimiter}
stamp=$(date +%Y%m%dT%H%M%S)-$$
if [ -f ${q(unit)} ]; then as_root cp -p -- ${q(unit)} ${q(unit)}.ranpak-backup-"$stamp"; fi
if [ -e ${q(ROOT + '/current')} ] && [ ! -L ${q(ROOT + '/current')} ]; then fail 'current 路径必须为空或符号链接'; fi
as_root ln -s -- "$release" ${q(ROOT + '/current-new-')}"$$"
as_root mv -Tf -- ${q(ROOT + '/current-new-')}"$$" ${q(ROOT + '/current')}
as_root install -m 644 -- "$unit_candidate" ${q(unit)}
as_root systemctl daemon-reload
${input.enableOnBoot === false ? '' : `as_root systemctl enable -- ${q(cfg.serviceName)}`}
${input.startAfterDeploy === false ? '' : `as_root systemctl restart -- ${q(cfg.serviceName)}\nsleep 2\nas_root systemctl is-active --quiet -- ${q(cfg.serviceName)}`}
completed=yes
printf '%s\\n' '3proxy 应用文件、systemd 服务和配置部署完成'
`;
    return { body, file: { packageId: item.id, name: item.name, version: item.version, sourceName: item.sourceName, sourceSha256: item.sourceSha256, kind: item.kind, arch: info.arch, libc: info.libc, size: item.size, sha256: item.sha256, remotePath: directory + '/package' }, shell: 'sh' };
}
const BINDINGS = Object.freeze({
    sha256: '{{RANPAK_ELF_SHA256}}', releaseKey: '{{RANPAK_RELEASE_KEY}}',
    arch: '{{RANPAK_TARGET_ARCH}}', libc: '{{RANPAK_TARGET_LIBC}}',
    name: '{{RANPAK_ELF_NAME}}', sourceName: '{{RANPAK_ASSET_NAME}}', sourceSha256: '{{RANPAK_ASSET_SHA256}}',
});
function buildDeploymentTemplate(versionTag, input) {
    const draft = buildDeployment({ id: '', version: versionTag, kind: 'binary', format: 'elf',
        name: BINDINGS.name, sha256: BINDINGS.sha256, sourceName: BINDINGS.sourceName, sourceSha256: BINDINGS.sourceSha256,
        arch: BINDINGS.arch, libc: BINDINGS.libc },
    { os: 'Linux', systemd: true, arch: BINDINGS.arch, libc: BINDINGS.libc }, input, { releaseKey: BINDINGS.releaseKey });
    draft.body = `# 版本已固定：${versionTag}。确认后检查系统，自动选择该版本的官方包。\n# {{RANPAK_*}} 仅在执行时绑定包名、哈希、架构与 libc；配置和安装步骤使用本次预览正文。\n` + draft.body;
    return draft;
}
function bindDeployment(body, item, info) {
    const values = { sha256: item.sha256, releaseKey: item.sha256.slice(0, 20), arch: info.arch, libc: info.libc,
        name: item.name, sourceName: item.sourceName || item.name, sourceSha256: item.sourceSha256 || item.sha256 };
    // Bind only documented runtime values. They occur in quoted shell arguments
    // and comments, so reject anything that could introduce shell syntax.
    for (const value of Object.values(values)) if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(value)) throw new Error('安装任务的运行参数无效');
    let script = body;
    for (const [key, token] of Object.entries(BINDINGS)) script = script.split(token).join(values[key]);
    return script;
}
module.exports = { buildDeployment, buildDeploymentTemplate, bindDeployment, compatible, PLATFORM_CHECK, targetInfo, ROOT };
