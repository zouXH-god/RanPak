const MAX_TIMER_MS = 2147483647;
function isExpired(expiresAt) { return expiresAt !== null && expiresAt <= Date.now(); }
function expiry(input, fallbackMs) {
    if (input === null) return null;
    const value = input === undefined ? Date.now() + fallbackMs : input;
    if (!Number.isSafeInteger(value) || value <= Date.now()) throw new Error('请选择未来的到期时间，或永久有效');
    return value;
}
function armExpiry(service, revoke) {
    clearTimeout(service.timer);
    if (service.expiresAt === null) return;
    const tick = () => {
        if (isExpired(service.expiresAt)) { Promise.resolve(revoke()).catch(console.error); return; }
        service.timer = setTimeout(tick, Math.min(MAX_TIMER_MS, service.expiresAt - Date.now()));
        service.timer.unref?.();
    };
    tick();
}
class PersistentMcpServices {
    constructor(kind, options) {
        this.kind = kind;
        this.store = options.store;
        this.saved = new Map();
        this.failures = new Map();
    }
    save(record) {
        if (this.store) this.store.put('mcp_service', `${this.kind}:${record.id}`, { ...record, kind: this.kind });
        this.saved.set(record.id, record);
        this.failures.delete(record.id);
    }
    forget(id) {
        if (this.store && this.saved.has(id)) this.store.remove('mcp_service', `${this.kind}:${id}`);
        this.saved.delete(id); this.failures.delete(id);
    }
    async restore() {
        if (this.store) for (const { value } of this.store.list('mcp_service')) if (value.kind === this.kind) this.saved.set(value.id, value);
        for (const record of [...this.saved.values()]) {
            if (this.bridges.has(record.id)) continue;
            if (isExpired(record.expiresAt)) { this.forget(record.id); continue; }
            try { await this.restoreRecord(record); }
            catch (e) { this.failures.set(record.id, { ...record, status: 'error', error: e.message }); }
        }
        return this.list();
    }
    failedEntries() {
        return [...this.failures.values()].map(({ token, ...record }) => record);
    }
    setExpiry(id, expiresAt) {
        const value = expiry(expiresAt, 0);
        const record = this.saved.get(id);
        if (!record) throw new Error('MCP 服务不存在');
        const failure = this.failures.get(id);
        this.save({ ...record, expiresAt: value });
        if (failure) this.failures.set(id, { ...failure, expiresAt: value });
        const b = this.bridges.get(id);
        if (b) { b.expiresAt = value; armExpiry(b, () => this.revoke(id)); }
        return this.list();
    }
}
module.exports = { PersistentMcpServices, isExpired, expiry, armExpiry };
