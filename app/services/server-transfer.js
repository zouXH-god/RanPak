const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { utils } = require('ssh2');

const ACTIVE = new Set(['preparing', 'running', 'cancelling', 'cleaning']);
const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;
const remotePath = value => {
    if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value)) throw new Error('请选择有效的绝对路径');
    return path.posix.normalize(value);
};
const safeProfile = profile => ({ id: profile.id, name: profile.name, host: profile.host, port: profile.port, username: profile.username });
const authLock = `lock="$HOME/.ssh/.ranpak-transfer-lock"
i=0
until mkdir "$lock" 2>/dev/null; do
  i=$((i+1)); [ "$i" -lt 100 ] || { echo '授权文件正在使用，请稍后重试' >&2; exit 1; }; sleep 0.1
done
trap 'rmdir "$lock" 2>/dev/null || true' EXIT
trap 'exit 1' HUP INT TERM`;

function authorizationScript(line) {
    return `set -eu
umask 077
[ -d "$HOME/.ssh" ] || mkdir -m 700 "$HOME/.ssh"
${authLock}
auth="$HOME/.ssh/authorized_keys"
[ ! -L "$auth" ] || { echo 'authorized_keys 为符号链接，请先配置常规授权文件' >&2; exit 1; }
[ -e "$auth" ] || : > "$auth"
printf '\\n%s\\n' ${quote(line)} >> "$auth"`;
}

function revokeScript(marker) {
    if (!/^ranpak-transfer-[a-f0-9-]{36}$/.test(marker)) throw new Error('无效的临时授权标记');
    return `set -eu
[ -d "$HOME/.ssh" ] || exit 0
${authLock}
auth="$HOME/.ssh/authorized_keys"
[ -e "$auth" ] || exit 0
[ ! -L "$auth" ] || { echo 'authorized_keys 已变为符号链接，无法清理' >&2; exit 1; }
tmp=$(mktemp "$HOME/.ssh/.ranpak-revoke.XXXXXXXX")
trap 'rm -f "$tmp"; rmdir "$lock" 2>/dev/null || true' EXIT
awk -v marker=${quote(marker)} '$NF != marker' "$auth" > "$tmp"
cat "$tmp" > "$auth"`;
}

function sourceDirectory(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效的传输任务');
    return `/tmp/ranpak-transfer-${id}`;
}

function stopScript(directory) {
    return `set -eu
if [ -f ${quote(`${directory}/pid`)} ]; then
  pid=$(cat ${quote(`${directory}/pid`)})
  case "$pid" in ''|*[!0-9]*) exit 1;; esac
  if [ -r "/proc/$pid/cmdline" ] && tr '\\000' ' ' < "/proc/$pid/cmdline" | grep -F -- ${quote(directory)} >/dev/null; then
    /bin/kill -TERM -- "-$pid" 2>/dev/null || true
    i=0
    while /bin/kill -0 -- "-$pid" 2>/dev/null && [ "$i" -lt 30 ]; do sleep 0.1; i=$((i+1)); done
    /bin/kill -KILL -- "-$pid" 2>/dev/null || true
  fi
fi`;
}

function sshWrapper(directory, profile) {
    if (!profile.host || /[\s\x00-\x1f]/.test(profile.host) || profile.host.startsWith('-')) throw new Error('目标服务器地址无效');
    const port = Number(profile.port || 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标 SSH 端口无效');
    if (!profile.username || /[\x00-\x1f]/.test(profile.username)) throw new Error('目标 SSH 用户名无效');
    const args = ['-T', '-F', '/dev/null', '-i', `${directory}/identity`, '-p', port, '-l', profile.username,
        '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
        '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
        '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlias=ranpak-target',
        '-o', `UserKnownHostsFile=${directory}/known_hosts`, '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
    // rsync passes its placeholder hostname first; use the selected real host.
    return `#!/bin/sh\nshift\nexec ssh ${args.map(quote).join(' ')} -- ${quote(profile.host)} "$@"\n`;
}

function rsyncCommand(directory, paths, destination) {
    return `LC_ALL=C setsid -w sh -c ${quote(`echo $$ > ${quote(`${directory}/pid`)}
printf 'RANPAK_TRANSFER_STARTED\\n'
exec rsync -a --no-owner --no-group -s --info=progress2 --outbuf=L --partial-dir=.ranpak-partial -e ${quote(`${directory}/ssh`)} -- ${paths.map(quote).join(' ')} ${quote(`ranpak-target:${destination.replace(/\/$/, '')}/`)}`)}`;
}

class ServerTransferService extends EventEmitter {
    constructor({ runtime, journalPath }) {
        super();
        this.runtime = runtime;
        this.journalPath = journalPath;
        this.sessions = new Map();
        this.connecting = new Map();
        this.pending = new Map();
        this.disposing = false;
        if (journalPath && fs.existsSync(journalPath)) {
            // Never silently discard the only record of an outstanding authorization.
            const records = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
            for (const record of records) {
                if (record.directory !== sourceDirectory(record.id) || record.marker !== `ranpak-transfer-${record.id}`) throw new Error('临时授权清理记录损坏');
                this.pending.set(record.id, record);
            }
        }
    }

    saveJournal() {
        if (!this.journalPath) return;
        try {
            fs.mkdirSync(path.dirname(this.journalPath), { recursive: true });
            const temp = `${this.journalPath}.tmp`;
            fs.writeFileSync(temp, JSON.stringify([...this.pending.values()]), { mode: 0o600 });
            fs.renameSync(temp, this.journalPath);
        } catch (error) {
            throw new Error(`无法保存本地临时凭据清理记录（${this.journalPath}）：${error.message}`, { cause: error });
        }
    }

    createSession(initialProfileId = '') {
        if (this.disposing) throw new Error('应用正在退出');
        if (initialProfileId) this.runtime.getStoredProfile(initialProfileId);
        const id = randomUUID();
        const keys = utils.generateKeyPairSync('ed25519', { comment: `ranpak-window-${id}` });
        const session = { id, initialProfileId, keys, tasks: [], closing: false };
        this.sessions.set(id, session);
        return this.snapshot(id);
    }

    session(id) {
        const session = this.sessions.get(id);
        if (!session || session.closing) throw new Error('传输窗口已关闭');
        return session;
    }

    snapshot(id) {
        const session = this.sessions.get(id);
        if (!session) throw new Error('传输窗口不存在');
        return {
            id, initialProfileId: session.initialProfileId, keyReady: Boolean(session.keys),
            profiles: this.runtime.listProfiles().map(safeProfile), pendingCleanup: this.pendingCleanupCount(),
            tasks: session.tasks.map(({ stream, promise, stopPromise, cancelled, ...task }) => ({ ...task })),
        };
    }

    notify(session) { this.emit('changed', session.id, this.snapshot(session.id)); }

    activeTaskIds() {
        return new Set([...this.sessions.values()].flatMap(session => session.tasks.filter(task => ACTIVE.has(task.status)).map(task => task.id)));
    }

    pendingCleanupCount() {
        const active = this.activeTaskIds();
        return [...this.pending.keys()].filter(id => !active.has(id)).length;
    }

    async connect(profileId) {
        if (!this.connecting.has(profileId)) {
            const promise = this.runtime.connect(profileId).finally(() => this.connecting.delete(profileId));
            this.connecting.set(profileId, promise);
        }
        await this.connecting.get(profileId);
    }

    async browse(sessionId, payload = {}) {
        this.session(sessionId);
        this.runtime.getStoredProfile(payload.profileId);
        await this.connect(payload.profileId);
        return this.runtime.listDir({ profileId: payload.profileId, remotePath: payload.remotePath || '.' });
    }

    async command(profileId, command, input, timeout = 20000) {
        const stream = await this.runtime.openExecStream(profileId, command);
        return new Promise((resolve, reject) => {
            let stdout = '', stderr = '';
            const timer = setTimeout(() => { stream.close(); reject(new Error('远端操作超时')); }, timeout);
            stream.on('data', data => { stdout = (stdout + data).slice(-32768); });
            stream.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
            stream.on('error', error => { clearTimeout(timer); reject(error); });
            stream.on('close', (code) => {
                clearTimeout(timer);
                if (code !== 0) reject(new Error(stderr.trim() || stdout.trim() || `远端操作失败 (${code})`));
                else resolve(stdout.trim());
            });
            stream.end(input);
        });
    }

    start(sessionId, payload = {}) {
        const session = this.session(sessionId);
        if (session.tasks.some(task => ACTIVE.has(task.status))) throw new Error('请等待当前传输完成，或先取消任务');
        if (session.tasks.some(task => this.pending.has(task.id))) throw new Error('请先重试清理上一任务的临时凭据，再开始新的传输');
        const source = this.runtime.getStoredProfile(payload.sourceProfileId);
        const target = this.runtime.getStoredProfile(payload.targetProfileId);
        if (source.id === target.id || (source.host === target.host && Number(source.port || 22) === Number(target.port || 22))) throw new Error('请选择两台不同的服务器');
        const paths = [...new Set((Array.isArray(payload.paths) ? payload.paths : []).map(remotePath))];
        if (!paths.length || paths.length > 500 || paths.some(item => item === '/')) throw new Error('请选择 1–500 个文件或目录，不能传输根目录');
        const destination = remotePath(payload.destination);
        const id = randomUUID();
        const task = { id, source: safeProfile(source), target: safeProfile(target), paths, destination, status: 'preparing',
            stage: '检查服务器环境', percent: 0, transferred: 0, speed: '', error: '', cleanupWarning: '', createdAt: Date.now(), cancelled: false };
        session.tasks.unshift(task);
        // Keep task snapshots small; active tasks and cleanup records are retained.
        session.tasks.splice(100);
        task.promise = this.run(session, task).catch(error => {
            task.status = 'error'; task.error = error.message; this.notify(session);
        });
        this.notify(session);
        return { id };
    }

    checkCancelled(task) { if (task.cancelled) throw new Error('传输已取消'); }

    async run(session, task) {
        const directory = sourceDirectory(task.id);
        const record = { id: task.id, sourceProfileId: task.source.id, targetProfileId: task.target.id,
            directory, marker: `ranpak-transfer-${task.id}`, sourcePending: true, targetPending: true };
        let finalStatus = 'done';
        try {
            await Promise.all([this.connect(task.source.id), this.connect(task.target.id)]);
            this.checkCancelled(task);
            const preflight = `set -eu
[ "$(uname -s)" = Linux ] || { echo '服务器直传目前支持 Linux 服务器' >&2; exit 1; }
command -v rsync >/dev/null || { echo '请先在服务器安装 rsync' >&2; exit 1; }`;
            await Promise.all([
                this.command(task.source.id, `${preflight}\ncommand -v ssh >/dev/null\ncommand -v setsid >/dev/null\n[ -x /bin/kill ]`),
                this.command(task.target.id, preflight),
            ]);
            const sftp = await this.runtime.getSftp(task.target.id);
            const targetAttrs = await new Promise((resolve, reject) => sftp.stat(task.destination, (error, attrs) => error ? reject(error) : resolve(attrs)));
            if (!targetAttrs.isDirectory()) throw new Error('接收路径必须是已存在的目录');
            const hostKey = this.runtime.getSession(task.target.id).hostKey;
            if (!Buffer.isBuffer(hostKey) || hostKey.length < 8) throw new Error('无法读取接收端主机密钥，请重新连接');
            const keyType = hostKey.subarray(4, 4 + hostKey.readUInt32BE(0)).toString('ascii');
            if (!/^[a-zA-Z0-9@._+-]+$/.test(keyType)) throw new Error('接收端主机密钥格式无效');
            const knownHosts = `ranpak-target ${keyType} ${hostKey.toString('base64')}\n`;
            const wrapper = sshWrapper(directory, task.target);
            this.checkCancelled(task);
            // Persist only cleanup metadata before any remote mutation; never persist keys.
            this.pending.set(record.id, record);
            try { this.saveJournal(); }
            catch (error) {
                // Nothing has been injected yet. Do not report a fictitious cleanup failure.
                this.pending.delete(record.id);
                throw error;
            }
            task.stage = '配置临时密钥'; this.notify(session);
            await this.command(task.source.id, `umask 077; mkdir -m 700 -- ${quote(directory)}`);
            for (const [name, content] of [['identity', session.keys.private], ['known_hosts', knownHosts], ['ssh', wrapper]]) {
                this.checkCancelled(task);
                await this.command(task.source.id, `set -eu; umask 077; cat > ${quote(`${directory}/${name}`)}; chmod ${name === 'ssh' ? '700' : '600'} ${quote(`${directory}/${name}`)}`, content);
            }
            this.checkCancelled(task);
            // OpenSSH 8.0 requires YYYYMMDDHHMMSS in the target's local timezone (no Z).
            const expiry = await this.command(task.target.id, "unset TZ; LC_ALL=C date -d '+24 hours' '+%Y%m%d%H%M%S'");
            if (!/^\d{14}$/.test(expiry)) throw new Error('无法读取接收端临时授权过期时间');
            this.checkCancelled(task);
            const publicKey = session.keys.public.trim().split(/\s+/).slice(0, 2).join(' ');
            const line = `restrict,expiry-time="${expiry}" ${publicKey} ${record.marker}`;
            await this.command(task.target.id, authorizationScript(line));
            this.checkCancelled(task);
            task.stage = '服务器直传'; task.status = 'running'; this.notify(session);
            await this.transfer(session, task, rsyncCommand(directory, task.paths, task.destination));
            this.checkCancelled(task);
            task.percent = 100;
        } catch (error) {
            finalStatus = task.cancelled ? 'cancelled' : 'error';
            task.error = task.cancelled ? '' : error.message;
        } finally {
            task.status = 'cleaning'; task.stage = '清理临时密钥'; this.notify(session);
            if (this.pending.has(record.id)) {
                try { await this.cleanup(record); }
                catch (error) { task.cleanupWarning = `临时密钥清理未完成：${error.message}`; }
            }
            task.status = finalStatus; task.stage = finalStatus === 'done' ? '传输完成' : finalStatus === 'cancelled' ? '已取消' : '传输失败';
            task.finishedAt = Date.now(); this.notify(session);
        }
    }

    async transfer(session, task, command) {
        const stream = await this.runtime.openExecStream(task.source.id, command);
        task.stream = stream;
        await new Promise((resolve, reject) => {
            let tail = '', stderr = '';
            let lastNotify = 0;
            stream.on('data', data => {
                tail = (tail + data).slice(-8192);
                const lines = tail.split(/[\r\n]/); tail = lines.pop();
                for (const line of lines) {
                    if (line === 'RANPAK_TRANSFER_STARTED' && task.cancelled) this.stop(task).catch(reject);
                    const match = line.match(/^\s*([\d,]+)\s+(\d+)%\s+(\S+\/s)/);
                    if (match) { task.transferred = Number(match[1].replace(/,/g, '')); task.percent = Math.min(99, Number(match[2])); task.speed = match[3]; }
                }
                if (Date.now() - lastNotify > 150) { this.notify(session); lastNotify = Date.now(); }
            });
            stream.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
            stream.on('error', reject);
            stream.on('close', code => {
                task.stream = null;
                if (code === 0) resolve();
                else reject(new Error(stderr.trim() || `服务器直传失败 (${code})，请检查服务器间 SSH 连通性和公钥登录配置`));
            });
            if (task.cancelled) this.stop(task).catch(reject);
        });
    }

    async stop(task) {
        if (!task.stream) return;
        if (!task.stopPromise) task.stopPromise = this.command(task.source.id, stopScript(sourceDirectory(task.id))).finally(() => { task.stopPromise = null; });
        await task.stopPromise;
    }

    async cancel(sessionId, taskId) {
        const session = this.session(sessionId);
        const task = session.tasks.find(item => item.id === taskId);
        if (!task || !ACTIVE.has(task.status)) return false;
        task.cancelled = true;
        if (task.status !== 'cleaning') { task.status = 'cancelling'; task.stage = '正在取消'; this.notify(session); await this.stop(task); }
        return true;
    }

    async cleanup(record) {
        const errors = [];
        if (record.sourcePending) {
            try {
                await this.connect(record.sourceProfileId);
                await this.command(record.sourceProfileId, `${stopScript(record.directory)}\nrm -rf -- ${quote(record.directory)}`);
                record.sourcePending = false; this.saveJournal();
            } catch (error) { errors.push(`发送端：${error.message}`); }
        }
        if (record.targetPending) {
            try {
                await this.connect(record.targetProfileId);
                await this.command(record.targetProfileId, revokeScript(record.marker));
                record.targetPending = false; this.saveJournal();
            } catch (error) { errors.push(`接收端：${error.message}`); }
        }
        if (!record.sourcePending && !record.targetPending) { this.pending.delete(record.id); this.saveJournal(); }
        if (errors.length) throw new Error(errors.join('；'));
    }

    async retryCleanup() {
        const active = this.activeTaskIds();
        const errors = [];
        for (const record of this.pending.values()) {
            if (active.has(record.id)) continue;
            try { await this.cleanup(record); }
            catch (error) { errors.push(error.message); }
        }
        for (const session of this.sessions.values()) {
            for (const task of session.tasks) if (!this.pending.has(task.id)) task.cleanupWarning = '';
            this.notify(session);
        }
        return { pending: this.pendingCleanupCount(), errors };
    }

    async closeSession(id) {
        const session = this.sessions.get(id);
        if (!session) return;
        session.closing = true;
        for (const task of session.tasks.filter(task => ACTIVE.has(task.status))) {
            task.cancelled = true;
            try { await this.stop(task); } catch { /* run() also attempts cleanup and journals failures. */ }
            await task.promise;
        }
        session.keys = null;
        this.sessions.delete(id);
    }

    async dispose() {
        this.disposing = true;
        await Promise.allSettled([...this.sessions.keys()].map(id => this.closeSession(id)));
        await this.runtime.dispose();
    }
}

module.exports = { ServerTransferService, quote, authorizationScript, revokeScript, sshWrapper, rsyncCommand, sourceDirectory, stopScript };
