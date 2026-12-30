// systemctl prints Environment/argv using systemd escaping, not shell syntax.
// Parse only; never evaluate service-provided text as a shell command.
function words(text = '') {
    const result = []; let word = '', quoted = '', started = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') {
            started = true;
            const next = text[++i];
            if (next === undefined) throw new Error('systemd 参数转义不完整');
            const digits = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
            const hex = text.slice(i + 1, i + 1 + digits);
            if (digits && new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(hex)) {
                const code = parseInt(hex, 16);
                if (code > 0x10ffff) throw new Error('systemd 参数字符编码无效');
                word += String.fromCodePoint(code); i += digits;
            } else word += ({ s: ' ', n: '\n', t: '\t', r: '\r' })[next] ?? next;
        } else if (quoted) {
            if (ch === quoted) quoted = ''; else word += ch;
        } else if (ch === '"' || ch === "'") { quoted = ch; started = true; }
        else if (/\s/.test(ch)) { if (started) result.push(word); word = ''; started = false; }
        else { word += ch; started = true; }
    }
    if (quoted) throw new Error('systemd 参数引号未闭合');
    if (started) result.push(word);
    return result;
}
function environment(text) {
    const env = Object.create(null);
    for (const word of words(text)) {
        const match = /^([a-zA-Z_][a-zA-Z0-9_]*)=([\s\S]*)$/.exec(word);
        if (match) env[match[1]] = match[2];
    }
    return env;
}
function resolve(value, env) {
    let unresolved = false;
    const text = value.replace(/\$\$|\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}|\$([a-zA-Z_][a-zA-Z0-9_]*)/g, (original, braced, bare) => {
        if (original === '$$') return '$';
        const name = braced || bare;
        if (!Object.hasOwn(env, name)) { unresolved = true; return original; }
        return env[name];
    });
    return { value: text, unresolved };
}
function serviceFlags(execStart, envText) {
    const match = /(?:^|[;{]\s*)argv\[\]=([\s\S]*?)(?:\s+;\s*(?:ignore_errors|start_time|stop_time|pid|code|status)=|\s*}\s*$)/.exec(execStart || '');
    const env = environment(envText || ''), args = words(match ? match[1] : execStart || '');
    const expanded = [];
    for (const arg of args) {
        const item = resolve(arg, env);
        // A standalone $VAR is word-split by systemd; ${VAR} stays one argument.
        if (/^\$[a-zA-Z_][a-zA-Z0-9_]*$/.test(arg) && !item.unresolved) expanded.push(...words(item.value).map(value => ({ value, unresolved: false })));
        else expanded.push(item);
    }
    const flags = {};
    for (let i = 1; i < expanded.length; i++) {
        const arg = expanded[i];
        // These flags consume a value; a quoted -g value is not another option.
        if (/^-[egs]/.test(arg.value)) { if (arg.value.length === 2) i++; continue; }
        if (!/^-([cp])/.test(arg.value)) continue;
        const key = arg.value[1], candidate = arg.value.length === 2 ? expanded[++i] : { value: arg.value.slice(2), unresolved: arg.unresolved };
        if (!candidate?.value || candidate.unresolved || /[\x00-\x1f\x7f]/.test(candidate.value)) {
            flags[key] = { error: `systemd 启动参数 -${key} 无法解析，请在逐机设置中指定${key === 'c' ? '主配置' : 'Nginx 前缀'}路径` };
        } else flags[key] = { value: candidate.value };
    }
    return flags;
}
module.exports = { words, environment, serviceFlags };
