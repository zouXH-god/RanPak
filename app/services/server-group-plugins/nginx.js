const { absolute, normalize, digest, quote: q } = require('./nginx-config');
const { ROOT } = require('./nginx-remote');
const ACTIONS = { install: '安装 / 升级 Nginx', upgrade: '升级 Nginx', start: '启动 Nginx', stop: '停止 Nginx', restart: '重启 Nginx', reload: '重载 Nginx', enable: '启用开机启动', disable: '禁用开机启动', configure: '下发站点配置' };
const SIGNING_FINGERPRINT = '573BFD6B3D8FBC641079A6ABABF5BD827BD9BF62';
function testCommand(cfg) { return `${q(cfg.binaryPath || '/usr/sbin/nginx')} -t -c ${q(absolute(cfg.configPath || '/etc/nginx/nginx.conf'))}${cfg.prefix ? ' -p ' + q(cfg.prefix) : ''}`; }
function proxyUrl(value) {
    if (!value) return '';
    let url; try { url = new URL(value); } catch { throw new Error('HTTP 代理地址无效'); }
    if (url.protocol !== 'http:' || !url.hostname || url.hash || url.search || !['', '/'].includes(url.pathname) || /[\x00-\x20\x7f]/.test(value)) throw new Error('代理须为 http://[用户名:密码@]主机:端口，不含路径');
    return url.href;
}
function configuration(input) {
    const cfg = normalize(input), file = input.file;
    if (!file || file.loaded !== true || file.stale || file.error) throw new Error('仅可编辑当前目标已加载且解析正常的缓存站点，请先刷新');
    const filename = absolute(file.path);
    if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('原配置哈希无效');
    if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content) > 512 * 1024 || input.content.includes('\0')) throw new Error('配置不能为空、不能包含 NUL，编辑上限为 512 KiB');
    const verifyAliases = (file.aliases || [filename]).map(alias => `resolved=$(as_root readlink -f -- ${q(absolute(alias))}); [ "$resolved" = "$file" ] || { printf '%s\\n' '站点链接目标已变化，请重新采集' >&2; exit 1; }`).join('\n');
    return ROOT + `file=${q(filename)}
expected=${q(file.sha256)}
lock=${q(require('path').posix.dirname(filename) + '/.ranpak-nginx-' + digest(filename).slice(0, 20) + '.lock')}
as_root mkdir -- "$lock" || { printf '%s\\n' "配置正在被其他任务修改；中断后请先确认远端状态，再清理锁目录：$lock" >&2; exit 1; }
candidate=''
cleanup() { if [ -n "$candidate" ]; then as_root rm -f -- "$candidate"; fi; as_root rmdir -- "$lock"; }
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
as_root test -f "$file"
${verifyAliases}
actual=$(as_root sha256sum -- "$file"); actual=\${actual%% *}
[ "$actual" = "$expected" ] || { printf '%s\\n' '远端配置已变化，请刷新缓存后重新编辑' >&2; exit 1; }
stamp=$(date +%Y%m%d%H%M%S)-$$
backup_dir="$(dirname -- "$file")/.ranpak-backups"
as_root mkdir -p -- "$backup_dir"
as_root chmod 700 -- "$backup_dir"
backup="$backup_dir/$(basename -- "$file").$stamp"
candidate=$(as_root mktemp "$(dirname -- "$file")/.ranpak-nginx.XXXXXXXX")
as_root cp --preserve=all -- "$file" "$backup"
as_root cp --preserve=all -- "$file" "$candidate"
printf '%s' ${q(input.content)} | as_root tee "$candidate" >/dev/null
# Check again immediately before replacing the canonical file; preserve symlinks.
actual=$(as_root sha256sum -- "$file"); actual=\${actual%% *}
[ "$actual" = "$expected" ] || { printf '%s\\n' '远端配置已变化，未覆盖；备份已保留' >&2; exit 1; }
${verifyAliases}
as_root mv -f -- "$candidate" "$file"
if ! as_root ${testCommand(cfg)}; then
  as_root cp --preserve=all -- "$backup" "$file"
  printf '%s\\n' 'nginx -t 失败，已恢复原配置，未重载' >&2
  exit 1
fi
if ! as_root systemctl reload ${q(cfg.serviceName)}; then
  printf '%s\\n' "配置校验通过但重载失败，已保留新配置与备份：$backup；请检查服务状态" >&2
  exit 1
fi
printf '%s\\n' "配置已校验并重载；备份：$backup。请刷新本地站点缓存。"
`;
}
function installation(input = {}) {
    const cfg = normalize(input), proxy = proxyUrl(input.proxyUrl || ''), channel = input.channel || 'stable';
    if (!['stable', 'mainline'].includes(channel)) throw new Error('Nginx 渠道必须为 stable 或 mainline');
    const body = `set -eu
umask 077
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || { printf '%s\\n' '安装要求 systemd Linux' >&2; exit 1; }
. /etc/os-release
case "$ID" in debian|ubuntu) family=apt;; rhel|centos|rocky|almalinux|ol) family=rpm;; *) printf '%s\\n' '此发行版不支持官方源安装' >&2; exit 1;; esac
# nginx.org supported platforms, reviewed 2026-11-20. Repository metadata is
# checked again below; old archived repositories do not imply current support.
major=\${VERSION_ID%%.*}
if [ "$family" = apt ]; then
  case "$ID:$VERSION_ID" in debian:12|debian:12.*|debian:13|debian:13.*|ubuntu:22.04|ubuntu:24.04|ubuntu:26.04) ;; *) printf '%s\\n' '此发行版版本不在当前 Nginx 官方支持范围' >&2; exit 1;; esac
else
  case "$major" in 8|9|10) ;; *) printf '%s\\n' '此 RHEL 主版本不在当前 Nginx 官方支持范围' >&2; exit 1;; esac
fi
case "$(uname -m)" in x86_64|aarch64) ;; *) printf '%s\\n' '官方软件源安装仅支持 x86_64/aarch64' >&2; exit 1;; esac
command -v flock >/dev/null 2>&1 || { printf '%s\\n' '缺少 flock，请先安装 util-linux' >&2; exit 1; }
mkdir -p /run/lock
exec 9>/run/lock/ranpak-nginx-install.lock
flock -n 9 || { printf '%s\\n' '本服务器已有 Nginx 安装任务，请等待完成' >&2; exit 1; }
printf '%s\\n' '正在准备官方源安装依赖'
channel=${q(channel)}
proxy=${q(proxy)}
if [ -n "$proxy" ]; then export http_proxy="$proxy" https_proxy="$proxy" HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy"; else unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY; fi
unset ALL_PROXY all_proxy NO_PROXY no_proxy
work=$(mktemp -d /tmp/ranpak-nginx-install.XXXXXXXX)
cleanup() { case "$work" in /tmp/ranpak-nginx-install.*) rm -rf -- "$work";; esac; }
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
# Package managers may print proxy authentication details in errors. Suppress
# their raw output when a proxy is configured; never enable shell tracing.
run() {
  if [ -n "$proxy" ]; then
    if "$@" >"$work/output" 2>&1; then return 0; else printf '%s\\n' '安装命令失败（代理模式隐藏原始输出，避免泄露凭据）' >&2; return 1; fi
  else "$@"; fi
}
backup() { if [ -e "$1" ]; then cp -p -- "$1" "$1.ranpak-backup-$(date +%Y%m%d%H%M%S)-$$"; fi; }
if [ "$family" = apt ]; then
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
  # Inhibit maintainer-triggered starts/restarts, then restore the exact
  # previous policy before applying the user's explicit service choices.
  policy=/usr/sbin/policy-rc.d
  had_policy=no
  if [ -e "$policy" ] || [ -L "$policy" ]; then cp -a -- "$policy" "$work/policy-rc.d"; had_policy=yes; fi
  restore_policy() { rm -f -- "$policy"; if [ "$had_policy" = yes ]; then cp -a -- "$work/policy-rc.d" "$policy"; fi; }
  cleanup() { restore_policy; case "$work" in /tmp/ranpak-nginx-install.*) rm -rf -- "$work";; esac; }
  rm -f -- "$policy"
  printf '#!/bin/sh\\nexit 101\\n' > "$policy"; chmod 755 "$policy"
  apt() { if [ -n "$proxy" ]; then run apt-get -o "Acquire::http::Proxy=$proxy" -o "Acquire::https::Proxy=$proxy" "$@"; else run apt-get -o Acquire::http::Proxy=DIRECT -o Acquire::https::Proxy=DIRECT "$@"; fi; }
  apt update
  apt install -y --no-install-recommends curl gnupg ca-certificates
else
  export SYSTEMD_OFFLINE=1
  if command -v dnf >/dev/null 2>&1; then manager=dnf; elif command -v yum >/dev/null 2>&1; then manager=yum; else exit 1; fi
  pkg() { if [ -n "$proxy" ]; then run "$manager" "--setopt=proxy=$proxy" "$@"; else run "$manager" --setopt=proxy=_none_ "$@"; fi; }
  pkg install -y curl gnupg2 ca-certificates
fi
base=https://nginx.org/packages
[ "$channel" = stable ] || base="$base/mainline"
if [ "$family" = apt ]; then
  codename=\${VERSION_CODENAME:-}
  case "$codename" in ''|*[!a-z0-9-]*) printf '%s\\n' '无法识别官方源发行版代号' >&2; exit 1;; esac
  run curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$base/$ID/dists/$codename/Release" -o "$work/release"
  arch=$(dpkg --print-architecture)
  grep '^Architectures:' "$work/release" | tr ' ' '\\n' | grep -Fx "$arch" >/dev/null || { printf '%s\\n' '官方源不支持此发行版/架构' >&2; exit 1; }
else
  major=\${VERSION_ID%%.*}
  case "$major" in ''|*[!0-9]*) exit 1;; esac
  arch=$(uname -m)
  case "$arch" in x86_64|aarch64) ;; *) printf '%s\\n' '官方 RPM 源不支持此架构' >&2; exit 1;; esac
  run curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$base/centos/$major/$arch/repodata/repomd.xml" -o "$work/release"
fi
printf '%s\\n' '官方软件源已确认可用，正在校验签名密钥'
run curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' https://nginx.org/keys/nginx_signing.key -o "$work/key.asc"
mkdir "$work/gnupg"
run gpg --homedir "$work/gnupg" --batch --import "$work/key.asc"
fingerprint=${q(SIGNING_FINGERPRINT)}
gpg --homedir "$work/gnupg" --batch --with-colons --fingerprint "$fingerprint" 2>/dev/null | grep -F "fpr:::::::::$fingerprint:" >/dev/null || { printf '%s\\n' 'Nginx 官方密钥指纹不匹配' >&2; exit 1; }
gpg --homedir "$work/gnupg" --batch --export "$fingerprint" > "$work/key.gpg"
gpg --homedir "$work/gnupg" --batch --armor --export "$fingerprint" > "$work/verified.asc"
printf '%s\\n' '密钥校验通过，正在安装所选官方渠道版本'
if [ "$family" = apt ]; then
  mkdir -p /usr/share/keyrings /etc/apt/sources.list.d /etc/apt/preferences.d
  backup /usr/share/keyrings/nginx-archive-keyring.gpg; install -m 644 "$work/key.gpg" /usr/share/keyrings/nginx-archive-keyring.gpg
  backup /etc/apt/sources.list.d/nginx.list
  printf '%s\\n' "deb [signed-by=/usr/share/keyrings/nginx-archive-keyring.gpg] $base/$ID $codename nginx" > /etc/apt/sources.list.d/nginx.list
  backup /etc/apt/preferences.d/ranpak-nginx
  printf '%s\\n' 'Package: nginx nginx-*' 'Pin: origin nginx.org' 'Pin-Priority: 900' > /etc/apt/preferences.d/ranpak-nginx
  apt update
  version=$(apt-cache madison nginx | awk -F '|' -v origin="$base/$ID" 'index($3, origin) { gsub(/ /,"",$2); print $2; exit }')
  [ -n "$version" ] || { printf '%s\\n' '所选官方源没有可安装版本' >&2; exit 1; }
  apt install -y -o Dpkg::Options::=--force-confold "nginx=$version"
  restore_policy
  cleanup() { case "$work" in /tmp/ranpak-nginx-install.*) rm -rf -- "$work";; esac; }
else
  mkdir -p /etc/pki/rpm-gpg /etc/yum.repos.d
  backup /etc/pki/rpm-gpg/RANPAK-NGINX; install -m 644 "$work/verified.asc" /etc/pki/rpm-gpg/RANPAK-NGINX
  rpm --import /etc/pki/rpm-gpg/RANPAK-NGINX
  backup /etc/yum.repos.d/ranpak-nginx.repo
  printf '%s\\n' '[ranpak-nginx]' 'name=RanPak nginx official repository' "baseurl=$base/centos/$major/$arch/" 'gpgcheck=1' 'enabled=0' 'gpgkey=file:///etc/pki/rpm-gpg/RANPAK-NGINX' 'module_hotfixes=true' > /etc/yum.repos.d/ranpak-nginx.repo
  # Resolve only from the selected official repository, then permit system
  # repositories to satisfy dependencies. Keep package maintainer scripts.
  if [ -n "$proxy" ]; then
    "$manager" "--setopt=proxy=$proxy" --disablerepo='*' --enablerepo=ranpak-nginx list --showduplicates nginx >"$work/packages" 2>"$work/error" || { printf '%s\\n' '官方源版本查询失败' >&2; exit 1; }
  else
    "$manager" --setopt=proxy=_none_ --disablerepo='*' --enablerepo=ranpak-nginx list --showduplicates nginx >"$work/packages" 2>"$work/error" || { printf '%s\\n' '官方源版本查询失败' >&2; exit 1; }
  fi
  version=$(awk '$1 ~ /^nginx\\./ && $3 ~ /ranpak-nginx/ { version=$2 } END { print version }' "$work/packages")
  [ -n "$version" ] || { printf '%s\\n' '所选官方源没有可安装版本' >&2; exit 1; }
  pkg --enablerepo=ranpak-nginx install -y "nginx-$version"
fi
unset SYSTEMD_OFFLINE
${input.enableOnBoot === false ? ':' : `systemctl enable ${q(cfg.serviceName)}`}
${input.startAfterInstall === false ? ':' : `${testCommand({ ...cfg, binaryPath: cfg.binaryPath || '/usr/sbin/nginx', configPath: cfg.configPath || '/etc/nginx/nginx.conf' })}\nsystemctl restart ${q(cfg.serviceName)}`}
printf '%s\\n' 'Nginx 官方源安装/升级完成，请手动刷新状态与站点缓存'
`;
    // Root owns the whole script, including task-local proxy environment.
    return ROOT + "as_root sh -s <<'RANPAK_NGINX_INSTALL'\n" + body + '\nRANPAK_NGINX_INSTALL\n';
}
function buildTask(action, input = {}) {
    if (!Object.hasOwn(ACTIONS, action)) throw new Error('不支持的 Nginx 操作');
    const cfg = normalize(input);
    const body = action === 'configure' ? configuration(input) : ['install', 'upgrade'].includes(action) ? installation(input) : ROOT + (['restart', 'reload'].includes(action) ? `as_root ${testCommand(cfg)}\n` : '') + `as_root systemctl ${action} ${q(cfg.serviceName)}\n`;
    return { name: ACTIONS[action], body, shell: 'sh' };
}
module.exports = { ACTIONS, SIGNING_FINGERPRINT, buildTask, installation, configuration, proxyUrl, testCommand };
