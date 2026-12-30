// Never record scripts, stdout or configuration bodies. Diagnostics share the
// encrypted, local-only status record and retain a bounded tail per attempt.
function messageOf(error, fallback = '未知错误（未返回错误信息）') {
    if (typeof error === 'string' && error.trim()) return error;
    if (typeof error?.message === 'string' && error.message.trim()) return error.message;
    if (error?.code) return `错误代码：${error.code}`;
    return fallback;
}
function safeText(value, limit = 4000) {
    return String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[已隐藏凭据]@')
        .replace(/\b(password|passwd|token|secret|authorization)\s*[:=]\s*[^\s;,]+/gi, '$1=[已隐藏]')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, limit);
}
function createDiagnostics(action) {
    const diagnostics = { action, startedAt: new Date().toISOString(), finishedAt: '', entries: [], omitted: 0 };
    const log = (level, message, details = {}) => {
        const entry = { at: new Date().toISOString(), level, message: safeText(message) };
        for (const key of ['path', 'stderr']) if (details[key]) entry[key] = safeText(details[key]);
        for (const key of ['exitCode', 'durationMs']) if (Number.isFinite(details[key])) entry[key] = details[key];
        diagnostics.entries.push(entry);
        if (diagnostics.entries.length > 200) { diagnostics.entries.shift(); diagnostics.omitted++; }
    };
    return { diagnostics, log };
}
module.exports = { messageOf, safeText, createDiagnostics };
