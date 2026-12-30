const net = require('net');
const crypto = require('crypto');
const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
const ACTIONS = { start: '启动 3proxy', stop: '停止 3proxy', restart: '重启 3proxy', reload: '重载 3proxy', enable: '启用开机启动', disable: '禁用开机启动', configure: '下发 3proxy 配置', rawConfig: '下发完整配置' };
const INSPECTIONS = ['status', 'config', 'logs'];
function linuxPath(value) {
    if (typeof value !== 'string' || !/^\/[a-zA-Z0-9_./-]+$/.test(value) || value.split('/').includes('..') || value.length > 512 || value.endsWith('/')) throw new Error('路径必须为不含空格或 .. 的 Linux 绝对文件路径');
    return value;
}
function integer(value, fallback, min, max, label) {
    const number = value ?? fallback;
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label}必须为 ${min}–${max} 的整数`);
    return number;
}
function normalize(input = {}) {
    const serviceName = input.serviceName || 'ranpak-3proxy';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,99}$/.test(serviceName)) throw new Error('服务名无效');
    return { configPath: linuxPath(input.configPath || '/etc/3proxy/3proxy.cfg'), serviceName, binaryPath: linuxPath(input.binaryPath || '/opt/ranpak/3proxy/current/bin/3proxy') };
}
const cfgQuote = value => `"${String(value).replace(/"/g, '""')}"`;
function config(input = {}) {
    const base = normalize(input);
    const listen = input.listen || '0.0.0.0';
    if (!net.isIP(listen)) throw new Error('监听地址必须为 IPv4 或 IPv6');
    const port = integer(input.port, 3128, 1, 65535, 'HTTP 端口');
    const socksPort = integer(input.socksPort, 1080, 1, 65535, 'SOCKS 端口');
    if (input.socksEnabled && port === socksPort) throw new Error('HTTP 与 SOCKS 端口不能相同');
    const maxconn = integer(input.maxconn, 256, 1, 100000, '最大连接数');
    const clients = [...new Set((Array.isArray(input.allowedClients) ? input.allowedClients : String(input.allowedClients ?? '127.0.0.1/32\n::1/128').split(/[\s,]+/)).filter(Boolean))];
    if (!clients.length || clients.length > 200) throw new Error('请填写 1–200 个客户端 IP 或 CIDR');
    for (const client of clients) {
        if (typeof client !== 'string') throw new Error('白名单格式无效');
        const parts = client.split('/'), family = net.isIP(parts[0]);
        if (!family || parts.length > 2 || (parts[1] !== undefined && (!/^\d{1,3}$/.test(parts[1]) || Number(parts[1]) > (family === 4 ? 32 : 128)))) throw new Error(`IP 或 CIDR 无效：${client}`);
    }
    const authEnabled = input.authEnabled === true;
    const users = authEnabled ? input.users : [];
    if (authEnabled && (!Array.isArray(users) || !users.length || users.length > 100)) throw new Error('密码认证需要 1–100 个用户');
    const names = new Set();
    for (const user of users) {
        if (!user || !/^[a-zA-Z0-9_.@-]{1,64}$/.test(user.username || '') || names.has(user.username)) throw new Error('认证用户名无效或重复');
        if (typeof user.password !== 'string' || !user.password || user.password.length > 1024 || /[\r\n\0]/.test(user.password)) throw new Error('认证密码不能为空，不能包含换行或超过 1024 字符');
        names.add(user.username);
    }
    const acl = [
        'deny * * 127.0.0.0/8,::1/128,::ffff:127.0.0.0/104,169.254.0.0/16,fe80::/10',
        `allow ${authEnabled ? [...names].join(',') : '*'} ${clients.join(',')} * 80,443,1025-65535`,
        'deny *',
    ];
    const text = [
        '# Managed by RanPak. Foreground mode for systemd; no daemon directive.',
        'pidfile /run/ranpak-3proxy/3proxy.pid', 'log /var/log/ranpak-3proxy/3proxy.log D', 'rotate 7',
        'logformat "L%t %N %E %U %C:%c %R:%r %O %I %T"', 'nscache 65536', `maxconn ${maxconn}`,
        'timeouts 1 5 30 60 180 1800 15 60',
        ...(authEnabled ? [`users ${users.map(user => cfgQuote(`${user.username}:CL:${user.password}`)).join(' ')}`, 'auth strong'] : ['auth iponly']),
        ...acl, `proxy -p${port} -i${listen} -a`, 'flush',
        ...(input.socksEnabled ? [...acl, `socks -p${socksPort} -i${listen}`, 'flush'] : []),
    ].join('\n') + '\n';
    return { ...base, text, authEnabled };
}
const PREAMBLE = `set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n -- "$@"; fi; }
fail() { printf '%s\\n' "$*" >&2; exit 1; }
`;
function deploy(input = {}, raw = false) {
    const prepared = raw ? { ...normalize(input), text: input.rawConfig } : config(input);
    if (typeof prepared.text !== 'string' || !prepared.text.trim() || Buffer.byteLength(prepared.text) > 512 * 1024 || prepared.text.includes('\0')) throw new Error('配置不能为空，不能超过 512 KiB 或含空字符');
    const delimiter = `RANPAK_PROXY_${crypto.randomBytes(12).toString('hex')}`;
    return PREAMBLE + `config=${quote(prepared.configPath)}
[ -f "$config" ] && [ ! -L "$config" ] || fail '配置文件不存在或为符号链接，请先部署应用包'
candidate=$(as_root mktemp "\${config}.ranpak.XXXXXX")
trap '[ -z "$candidate" ] || as_root rm -f -- "$candidate"' EXIT
trap 'exit 130' HUP INT TERM
as_root tee "$candidate" >/dev/null <<'${delimiter}'
${prepared.text.trimEnd()}
${delimiter}
# 3proxy has no dry-run parser: never start a temporary proxy to pretend to validate it.
as_root chmod 600 "$candidate"
as_root chown ranpak-3proxy "$candidate"
stamp=$(date +%Y%m%dT%H%M%S)-$$
as_root cp -p -- "$config" "\${config}.ranpak-backup-\${stamp}"
as_root mv -f -- "$candidate" "$config"
candidate=''
printf '%s\\n' '3proxy 配置已保存；运行配置是否有效将在服务启动/重载结果中体现'
${input.reloadAfterApply === false ? '' : `as_root systemctl reload -- ${quote(prepared.serviceName)}`}
`;
}
function buildTask(action, input = {}) {
    if (['install', 'upgrade'].includes(action)) throw new Error('请使用应用包部署');
    if (!Object.hasOwn(ACTIONS, action)) throw new Error('不支持的 3proxy 操作');
    const base = normalize(input);
    const body = ['configure', 'rawConfig'].includes(action) ? deploy(input, action === 'rawConfig') : PREAMBLE + `as_root systemctl ${action} -- ${quote(base.serviceName)}\n`;
    return { name: ACTIONS[action], body, shell: 'sh' };
}
function inspection(action, input = {}) {
    if (!INSPECTIONS.includes(action)) throw new Error('不支持的只读检查');
    const { configPath, serviceName, binaryPath } = normalize(input);
    const root = 'as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n -- "$@"; fi; }\n';
    if (action === 'config') return root + `as_root cat -- ${quote(configPath)}\n`;
    if (action === 'logs') return root + `as_root journalctl --no-pager -n ${integer(input.lines, 100, 1, 1000, '日志行数')} -u ${quote(serviceName)}\nas_root tail -n ${integer(input.lines, 100, 1, 1000, '日志行数')} -- /var/log/ranpak-3proxy/3proxy.log* 2>/dev/null || true\n`;
    return `printf '=== summary ===\\n'
if [ -x ${quote(binaryPath)} ]; then printf 'RANPAK_INSTALLED=yes\\n'; else printf 'RANPAK_INSTALLED=no\\n'; fi
resolved_binary=$(readlink -f -- ${quote(binaryPath)} 2>/dev/null || printf '%s' ${quote(binaryPath)})
version_file="$(dirname -- "$(dirname -- "$resolved_binary")")/.ranpak-version"
printf 'RANPAK_VERSION=%s\\n' "$(head -n 1 "$version_file" 2>/dev/null || true)"
printf 'RANPAK_BINARY=%s\\n' ${quote(binaryPath)}
printf 'RANPAK_CONFIG=%s\\n' ${quote(configPath)}
printf 'RANPAK_CHECKED_AT=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf 'RANPAK_ARCH=%s\\n' "$(uname -m)"
printf '=== properties ===\\n'
systemctl show --no-pager -p LoadState -p ActiveState -p SubState -p UnitFileState -p MainPID -p ActiveEnterTimestamp -p MemoryCurrent -p ExecMainStatus -p Result -- ${quote(serviceName)} 2>&1 || true
printf '=== version ===\\n'; cat /opt/ranpak/3proxy/current/.ranpak-version 2>/dev/null || true
printf '=== application ===\\n'; ls -l -- ${quote(binaryPath)} 2>&1 || true
printf '=== service ===\\n'; systemctl --no-pager status -- ${quote(serviceName)} 2>&1 || true
printf '=== listeners ===\\n'; if command -v ss >/dev/null 2>&1; then ss -lnt; fi
printf '=== config ===\\n'; ls -l -- ${quote(configPath)} 2>&1 || true
`;
}
module.exports = { ACTIONS, INSPECTIONS, buildTask, inspection, config, normalize, quote };
