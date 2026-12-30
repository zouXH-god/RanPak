const path = require('path').posix;
const crypto = require('crypto');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const quote = value => `'${String(value).replace(/'/g, `'"'"'`)}'`;

function absolute(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value) || value.length > 4096 || value.split('/').includes('..')) throw new Error('请使用不含控制字符或 .. 的 Linux 绝对路径');
    return path.normalize(value);
}
function normalize(input = {}) {
    const serviceName = input.serviceName || 'nginx';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,99}$/.test(serviceName)) throw new Error('Nginx 服务名无效');
    const extraDirs = Array.isArray(input.extraDirs) ? input.extraDirs : String(input.extraDirs || '').split(/\r?\n/).filter(Boolean);
    if (extraDirs.length > 30) throw new Error('附加站点目录不能超过 30 个');
    return { serviceName, binaryPath: input.binaryPath ? absolute(input.binaryPath) : '', configPath: input.configPath ? absolute(input.configPath) : '', prefix: input.prefix ? absolute(input.prefix) : '', extraDirs: extraDirs.map(absolute) };
}

// Tokens retain locations so includes inside http/server blocks can be traversed
// without treating stream server blocks or comments as HTTP sites.
function parse(source) {
    const tokens = []; let word = '', start = 0, line = 1, wordLine = 1, quoted = '', escaped = false, comment = false;
    const push = () => { if (word) { tokens.push({ value: word, line: wordLine, offset: start }); word = ''; } };
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (comment) { if (ch === '\n') { comment = false; line++; } continue; }
        if (escaped) { if (ch === '\n') line++; else word += /[\s#;{}\\'"]/.test(ch) ? ch : '\\' + ch; escaped = false; continue; }
        if (ch === '\\') { if (!word) { start = i; wordLine = line; } escaped = true; continue; }
        if (quoted) { if (ch === quoted) quoted = ''; else word += ch; if (ch === '\n') line++; continue; }
        if (ch === '"' || ch === "'") { if (!word) { start = i; wordLine = line; } quoted = ch; continue; }
        if (ch === '#') { push(); comment = true; continue; }
        // ${variable} braces belong to an argument, not a configuration block.
        if (ch === '{' && word.endsWith('$')) {
            const end = source.indexOf('}', i + 1);
            if (end < 0) throw new Error(`第 ${line} 行变量未闭合`);
            word += source.slice(i, end + 1); i = end; continue;
        }
        if (/\s/.test(ch)) { push(); if (ch === '\n') line++; continue; }
        if ('{};'.includes(ch)) { push(); tokens.push({ value: ch, line, offset: i }); continue; }
        if (!word) { start = i; wordLine = line; } word += ch;
    }
    if (quoted || escaped) throw new Error(`第 ${line} 行引号或转义未闭合`);
    push(); let cursor = 0;
    function block(nested = false) {
        const nodes = [];
        while (cursor < tokens.length) {
            const token = tokens[cursor++];
            if (token.value === '}') { if (!nested) throw new Error(`第 ${token.line} 行多余右括号`); return nodes; }
            if ('{;'.includes(token.value)) throw new Error(`第 ${token.line} 行缺少指令`);
            const node = { name: token.value, args: [], line: token.line, children: null };
            while (cursor < tokens.length && !'{};'.includes(tokens[cursor].value)) node.args.push(tokens[cursor++].value);
            const delimiter = tokens[cursor++]?.value;
            if (delimiter === '{') node.children = block(true);
            else if (delimiter !== ';') throw new Error(`第 ${token.line} 行指令缺少分号或配置块`);
            nodes.push(node);
        }
        if (nested) throw new Error('配置块缺少右括号');
        return nodes;
    }
    return block();
}
function patternRegex(pattern) {
    // Nginx uses glob(3). Support the common *, ?, [] forms, without shell eval.
    let out = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*') out += '.*';
        else if (c === '?') out += '.';
        else if (c === '[') {
            const end = pattern.indexOf(']', i + 1);
            if (end < 0) out += '\\[';
            else { let body = pattern.slice(i + 1, end); if (body.startsWith('!')) body = '^' + body.slice(1); out += '[' + body.replace(/\\/g, '\\\\') + ']'; i = end; }
        } else out += c.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&');
    }
    return new RegExp(out + '$');
}

async function inventory(reader, detected, input = {}, progress = () => {}) {
    if (!detected.installed) return { ...detected, files: [], sites: [], warnings: [] };
    const options = normalize(input), files = new Map(), aliases = new Map(), sites = new Map(), warnings = [], visited = new Set(), stack = new Set();
    let totalBytes = 0;
    const root = absolute(detected.configPath), confPrefix = path.dirname(root);
    const directories = new Map();
    async function list(dir, optional = false) {
        if (!directories.has(dir)) directories.set(dir, await reader.list(dir, optional));
        return directories.get(dir);
    }
    async function expand(pattern) {
        const full = absolute(path.isAbsolute(pattern) ? pattern : path.join(confPrefix, pattern));
        let candidates = ['/'];
        for (const segment of full.split('/').filter(Boolean)) {
            const next = [];
            if (/[*?[]/.test(segment)) {
                const re = patternRegex(segment);
                for (const base of candidates) for (const entry of await list(base, true)) if (re.test(entry.name) && (!entry.name.startsWith('.') || segment.startsWith('.'))) next.push(path.join(base, entry.name));
            } else for (const base of candidates) next.push(path.join(base, segment));
            candidates = next;
        }
        return candidates;
    }
    async function load(filename) {
        if (aliases.has(filename)) return files.get(aliases.get(filename));
        const item = await reader.read(absolute(filename));
        if (!files.has(item.path)) {
            if (files.size >= 10000) throw new Error('配置文件超过 10000 个，采集未提交');
            totalBytes += item.size;
            if (totalBytes > 256 * 1024 * 1024) throw new Error('单台服务器配置总量超过 256 MiB，采集未提交');
            const file = { ...item, aliases: [filename], nodes: null, parseError: '' };
            try { file.nodes = parse(file.content); } catch (error) { file.parseError = error.message; warnings.push(`${filename}：${error.message}`); }
            files.set(item.path, file); progress(files.size);
        } else if (!files.get(item.path).aliases.includes(filename)) files.get(item.path).aliases.push(filename);
        aliases.set(filename, item.path);
        return files.get(item.path);
    }
    function site(file, loaded) {
        if (!sites.has(file.path)) sites.set(file.path, { path: file.path, filename: path.basename(file.path), domains: [], listens: [], loaded: false, error: file.parseError });
        const item = sites.get(file.path); if (loaded) item.loaded = true; return item;
    }
    async function visit(filename, context, loaded, owner, depth = 0) {
        if (depth > 32) throw new Error('include 深度超过 32 层，采集未提交');
        const file = await load(filename), key = `${file.path}:${context}:${loaded}:${owner?.path || ''}`;
        if (stack.has(file.path)) throw new Error(`include 循环：${filename}`);
        if (visited.has(key)) return;
        visited.add(key); stack.add(file.path);
        if (file.parseError) { const item = site(file, loaded); item.loaded = null; stack.delete(file.path); return; }
        async function walk(nodes, ctx, parentSite) {
            for (const node of nodes) {
                if (node.name === 'include' && !node.children) {
                    if (node.args.length !== 1 || node.args[0].includes('$')) throw new Error(`${filename}:${node.line} 无法解析 include`);
                    for (const included of await expand(node.args[0])) await visit(included, ctx, loaded, parentSite, depth + 1);
                } else if (node.name === 'server' && node.children && ctx === 'http') {
                    const current = site(file, loaded); await walk(node.children, 'server', current);
                } else if (node.children) await walk(node.children, ['http', 'stream', 'mail'].includes(node.name) && ctx === 'main' ? node.name : ctx === 'server' ? 'nested' : 'other', parentSite);
                else if (parentSite && ctx === 'server' && node.name === 'server_name') parentSite.domains.push(...node.args);
                else if (parentSite && ctx === 'server' && node.name === 'listen') parentSite.listens.push(node.args.join(' '));
            }
        }
        await walk(file.nodes, context, owner); stack.delete(file.path);
    }
    await visit(root, 'main', true);
    const scanDirs = [...new Set([path.join(confPrefix, 'sites-available'), ...options.extraDirs])];
    for (const dir of scanDirs) for (const entry of await list(dir, true)) {
        if (!['file', 'link'].includes(entry.type)) continue;
        if (entry.name.startsWith('.ranpak-') || entry.name.includes('.ranpak-backup-')) continue;
        const file = await load(path.join(dir, entry.name));
        if (!sites.get(file.path)?.loaded) await visit(path.join(dir, entry.name), 'http', false);
    }
    return { ...detected, warnings, files: [...files.values()].map(({ nodes, ...file }) => file), sites: [...sites.values()].map(item => ({ ...item, filenames: [...new Set(files.get(item.path).aliases.map(alias => path.basename(alias)))], domains: [...new Set(item.domains)], listens: [...new Set(item.listens)] })) };
}
module.exports = { parse, inventory, patternRegex, absolute, normalize, digest, quote };
