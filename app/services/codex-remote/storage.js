const fs = require('fs');
const path = require('path');

// Deliberately separate from syncable entities and cloud backup exports.
class PrivateStorage {
  constructor(root, safeStorage) { this.file = path.join(root, 'codex-remote.private'); this.safeStorage = safeStorage; }
  read() {
    if (!fs.existsSync(this.file)) return {};
    return JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
  }
  write(data) {
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存 Codex 设备凭证');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, this.safeStorage.encryptString(JSON.stringify(data)), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }
}
module.exports = { PrivateStorage };
