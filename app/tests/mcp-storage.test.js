const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-mcp-storage-'));
process.env.RAN_PAK_RUNTIME_DIR = root;
const store = require('../services/local-store');
const key = crypto.randomBytes(32);
const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) { const iv = crypto.randomBytes(16); const cipher = crypto.createCipheriv('aes-256-cbc', key, iv); return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final()]); },
    decryptString(value) { const cipher = crypto.createDecipheriv('aes-256-cbc', key, value.subarray(0, 16)); return Buffer.concat([cipher.update(value.subarray(16)), cipher.final()]).toString('utf8'); },
};
try {
    store.configure({ safeStorage });
    const { PersistentMcpServices } = require('../services/mcp-persistence');
    const service = new PersistentMcpServices('ssh', { store });
    const record = { id: 'test', token: 'SECRET-MCP-TOKEN-TEST', port: 31001, expiresAt: null };
    service.save(record);
    assert.equal(store.isSyncable('mcp_service', 'ssh:test'), false);
    const file = store.dbPath();
    store.close();
    assert(!fs.readFileSync(file).includes(Buffer.from(record.token)));
    assert.equal(store.get('mcp_service', 'ssh:test').token, record.token);
    store.configure({ safeStorage: { isEncryptionAvailable: () => false } });
    assert.throws(() => store.put('mcp_service', 'ssh:unsafe', record), /安全存储/);
    store.configure({ safeStorage });
    service.forget(record.id);
    store.close();
    assert.equal(store.list('mcp_service').length, 0);
    console.log('MCP encrypted local storage tests passed');
} finally {
    store.close();
    // Only remove the explicitly created test directory under the system temp root.
    const resolved = path.resolve(root), temp = path.resolve(os.tmpdir()) + path.sep;
    if (resolved.startsWith(temp) && path.basename(resolved).startsWith('ranpak-mcp-storage-')) fs.rmSync(resolved, { recursive: true, force: true });
}
