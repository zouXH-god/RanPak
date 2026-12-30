// Patch only the Codex gateway modules in an existing RanPak archive.
// Every other packed byte and all unpacked metadata are preserved.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const asar = require('../app/node_modules/@electron/asar');
const { Pickle } = require('../app/node_modules/@electron/asar/lib/pickle');
const [input, output] = process.argv.slice(2);
if (!input || !output || path.resolve(input) === path.resolve(output)) throw Error('Usage: node patch-codex-app-tools.cjs INPUT.asar NEW_OUTPUT.asar');
if (fs.existsSync(output)) throw Error('Output must be a new file');
const raw = fs.readFileSync(input), original = asar.getRawHeader(input), header = structuredClone(original.header);
const replacements = ['app-tools.js', 'desktop.js', 'gateway.js', 'host-monitor.js', 'sent-inputs.js', 'media.js', 'uploads.js'];
const directory = header.files.services.files['codex-remote'];
for (const name of replacements) directory.files[name] ||= {};
const parts = []; let offset = 0;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function walk(node, relative = '') {
  if (node.files) { for (const [name, child] of Object.entries(node.files)) walk(child, relative ? `${relative}/${name}` : name); return; }
  if (node.unpacked || node.link) return;
  const name = path.posix.basename(relative);
  const replaced = path.posix.dirname(relative) === 'services/codex-remote' && replacements.includes(name);
  const bytes = replaced ? fs.readFileSync(path.join(__dirname, '../app', relative))
    : raw.subarray(8 + original.headerSize + Number(node.offset), 8 + original.headerSize + Number(node.offset) + node.size);
  node.size = bytes.length; node.offset = String(offset); offset += bytes.length; parts.push(bytes);
  if (replaced) {
    const blockSize = 4194304, blocks = [];
    for (let i = 0; i < bytes.length; i += blockSize) blocks.push(digest(bytes.subarray(i, i + blockSize)));
    node.integrity = { algorithm: 'SHA256', hash: digest(bytes), blockSize, blocks };
  }
}
walk(header);
const pickle = Pickle.createEmpty(); pickle.writeString(JSON.stringify(header));
const headerBytes = pickle.toBuffer(), size = Pickle.createEmpty(); size.writeUInt32(headerBytes.length);
fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
fs.writeFileSync(output, Buffer.concat([size.toBuffer(), headerBytes, ...parts]));
// Verify the whole rebuilt archive, including all unmodified entries.
function verify(node, relative = '') {
  if (node.files) { for (const [name, child] of Object.entries(node.files)) verify(child, relative ? `${relative}/${name}` : name); return; }
  if (node.unpacked || node.link) return;
  const actual = asar.extractFile(output, relative.replaceAll('/', path.sep));
  const replaced = path.posix.dirname(relative) === 'services/codex-remote' && replacements.includes(path.posix.basename(relative));
  const expected = replaced ? fs.readFileSync(path.join(__dirname, '../app', relative)) : asar.extractFile(input, relative.replaceAll('/', path.sep));
  assert.equal(digest(actual), digest(expected), `Archive verification failed: ${relative}`);
}
verify(header);
console.log(JSON.stringify({ output: path.resolve(output), sha256: digest(fs.readFileSync(output)), replaced: replacements, allPackedFilesVerified: true }));
