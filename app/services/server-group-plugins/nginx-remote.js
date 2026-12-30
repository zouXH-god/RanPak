const { absolute, normalize, digest, quote: q } = require('./nginx-config');
const { messageOf, safeText } = require('./nginx-diagnostics');
const { serviceFlags } = require('./nginx-detect');
const ROOT = `set -eu
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n -- "$@"; fi; }
`;

function execute(runtime, id, body, signal, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let channel, settled = false, size = 0; const stdout = [], stderr = [];
        const finish = (error, code) => {
            if (settled) return; settled = true; signal?.removeEventListener('abort', abort);
            try { channel?.close(); } catch {}
            if (error) reject(error); else resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
        };
        const abort = () => finish(new Error('Nginx 采集已中止或超时'));
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        try {
            runtime.getSession(id).client.exec('sh -s', (error, stream) => {
                if (settled) { try { stream?.close(); } catch {} return; }
                if (error) return finish(error);
                channel = stream;
                const append = (parts, value) => { size += value.length; if (size > limit) finish(new Error('Nginx 采集响应超过限制，未保存不完整数据')); else parts.push(Buffer.from(value)); };
                stream.on('data', data => append(stdout, data)); stream.stderr.on('data', data => append(stderr, data));
                stream.on('error', error => finish(error)); stream.on('close', code => Number.isInteger(code) ? finish(null, code) : finish(new Error('采集连接中断')));
                stream.end(ROOT + body + '\n');
            });
        } catch (error) { finish(error); }
    });
}
class RemoteReader {
    constructor(runtime, id, signal, guard = () => {}, log = () => {}) { Object.assign(this, { runtime, id, signal, guard, log }); }
    async command(body, label = '执行只读采集命令', path = '') {
        this.guard(); if (this.signal.aborted) throw new Error('采集已取消');
        const started = Date.now();
        this.log('info', label, { path });
        try {
            const result = await execute(this.runtime, this.id, body, this.signal);
            const details = { path, exitCode: result.code, durationMs: Date.now() - started, stderr: result.stderr.trim() };
            if (result.code !== 0) {
                this.log('error', label + '失败', details);
                throw new Error(`${label}${path ? '：' + path : ''}（退出码 ${result.code}）：${safeText(result.stderr.trim() || '远端未返回错误输出，请检查文件是否存在及当前用户的读取/sudo 权限')}`);
            }
            this.log(result.stderr.trim() ? 'warning' : 'info', label + '完成', details);
            this.guard(); return result.stdout;
        } catch (error) {
            if (!error?.message?.startsWith(label)) this.log('error', label + '失败：' + messageOf(error), { path, durationMs: Date.now() - started });
            throw error;
        }
    }
    async detect(input = {}) {
        const cfg = normalize(input);
        const raw = await this.command(`as_root true || { printf '%s\\n' '采集需要 root 或免密 sudo；无法确认 Nginx 是否安装，保留旧缓存' >&2; exit 1; }
binary=${q(cfg.binaryPath)}
if [ -z "$binary" ]; then
  binary=$(command -v nginx || true)
  if [ -z "$binary" ]; then for p in /usr/sbin/nginx /usr/local/sbin/nginx /usr/local/nginx/sbin/nginx /www/server/nginx/sbin/nginx; do if as_root test -x "$p"; then binary=$p; break; fi; done; fi
fi
if [ -z "$binary" ]; then printf 'missing\\0'; exit 0; fi
as_root test -x "$binary" || { printf 'Nginx 二进制不存在或不可执行：%s\\n' "$binary" >&2; exit 1; }
printf 'installed\\0%s\\0' "$binary"
version_output=$(as_root "$binary" -V 2>&1) || { printf '%s\\n' "$version_output" >&2; exit 1; }
printf '%s' "$version_output"
printf '\\0'
if command -v systemctl >/dev/null 2>&1; then as_root systemctl show ${q(cfg.serviceName)} -p LoadState -p ActiveState -p SubState -p UnitFileState -p ExecStart -p Environment --no-pager || true; else printf 'ActiveState=unknown\\n'; fi`, '探测 Nginx 版本与服务状态');
        const [state, binaryPath, versionOutput, properties = ''] = raw.toString('utf8').split('\0');
        if (state === 'missing') return { installed: false, version: '', state: 'not-installed', serviceName: cfg.serviceName };
        if (state !== 'installed' || !versionOutput) throw new Error('Nginx 系统检查返回无效');
        const fields = Object.fromEntries(properties.split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
        const flag = (text, name) => text.match(new RegExp(`(?:^|\\s)${name}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s;]+))`))?.slice(1).find(Boolean);
        const service = serviceFlags(fields.ExecStart, fields.Environment);
        if (!cfg.prefix && service.p?.error) throw new Error(service.p.error);
        if (!cfg.configPath && service.c?.error) throw new Error(service.c.error);
        const prefix = cfg.prefix || service.p?.value || flag(versionOutput, '--prefix') || '/usr/local/nginx';
        let configPath = cfg.configPath || service.c?.value || flag(versionOutput, '--conf-path') || prefix + '/conf/nginx.conf';
        if (!configPath.startsWith('/')) configPath = require('path').posix.join(prefix, configPath);
        this.log('info', '已定位 Nginx', { path: configPath });
        return { installed: true, binaryPath: absolute(binaryPath), configPath: absolute(configPath), prefix: absolute(prefix), serviceName: cfg.serviceName, version: versionOutput.match(/nginx version:\s*(\S+)/)?.[1] || versionOutput.split('\n')[0], state: fields.ActiveState || 'unknown', subState: fields.SubState || '', boot: fields.UnitFileState || '', checkedAt: new Date().toISOString() };
    }
    async list(dir, optional = false) {
        const output = await this.command(`dir=${q(absolute(dir))}
if ! as_root test -e "$dir"; then ${optional ? 'exit 0' : "printf 'include 目录不存在或不可访问：%s\\n' \"$dir\" >&2; exit 1"}; fi
as_root test -d "$dir" || { printf '%s\\n' '站点/include 路径不是目录' >&2; exit 1; }
as_root find "$dir" -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0'`, '列出配置目录', dir);
        const parts = output.toString('utf8').split('\0'); const result = [];
        for (let i = 0; i + 1 < parts.length; i += 2) result.push({ name: parts[i], type: ({ f: 'file', d: 'directory', l: 'link' })[parts[i + 1]] || 'other' });
        return result;
    }
    async read(filename) {
        const file = absolute(filename);
        const meta = (await this.command(`file=${q(file)}
as_root test -f "$file" || { printf '配置文件不存在、不是普通文件或不可访问：%s\\n' "$file" >&2; exit 1; }
as_root readlink -f -- "$file"
as_root stat -Lc '%s' -- "$file"
as_root sha256sum -- "$file"`, '读取配置元数据', file)).toString('utf8').split('\n');
        const real = absolute(meta[0]), size = Number(meta[1]), hash = meta[2]?.slice(0, 64);
        if (!Number.isSafeInteger(size) || size < 0 || size > 16 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`配置元数据无效或文件超过 16 MiB：${file}`);
        const chunks = [];
        for (let offset = 0; offset < size; offset += 262144) {
            const chunk = await this.command(`as_root dd if=${q(real)} bs=262144 skip=${offset / 262144} count=1 status=none`, `读取配置分块 ${offset / 262144 + 1}`, real);
            if (chunk.length !== Math.min(262144, size - offset)) throw new Error(`采集中配置文件发生变化：${file}`);
            chunks.push(chunk);
        }
        const data = Buffer.concat(chunks);
        if (digest(data) !== hash) throw new Error(`采集中配置文件发生变化：${file}`);
        let content;
        try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { throw new Error(`配置不是有效 UTF-8：${file}`); }
        return { path: real, content, sha256: hash, size };
    }
}
module.exports = { ROOT, execute, RemoteReader };
