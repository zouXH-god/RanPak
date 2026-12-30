const assert = require('node:assert/strict');
const { SshRuntime } = require('../services/ssh');

const runtime = Object.create(SshRuntime.prototype);
runtime.sessions = new Map();
const source = {
    id: 'source', name: 'Bastion', host: '192.0.2.10', port: 2222, username: 'ops',
    privateKeyName: 'bastion-key', privateKeyPath: '/keys/bastion',
    secrets: { password: runtime.encrypt('source-password'), passphrase: runtime.encrypt('key-passphrase') },
    jumpHosts: [{ host: '192.0.2.11' }],
};
runtime.readStore = () => ({ profiles: [source] });
const base = { id: 'target', name: 'Target', host: '192.0.2.20', username: 'root' };
const selected = { sourceMode: 'existing', sourceProfileId: source.id, password: 'stale-input' };
const result = runtime.normalizeProfile({ ...base, jumpHosts: [selected] });
const hop = result.jumpHosts[0];
assert.equal(hop.sourceProfileId, source.id);
assert.equal(hop.host, undefined);
assert.equal(hop.secrets, undefined);
assert.equal(hop.privateKeyName, undefined);
let resolved = runtime.resolveJumpHosts(result)[0];
assert.equal(resolved.host, source.host);
assert.equal(resolved.port, 2222);
assert.equal(resolved.username, 'ops');
assert.equal(resolved.privateKeyName, 'bastion-key');
assert.equal(resolved.privateKeyPath, '/keys/bastion');
assert.equal(runtime.decrypt(resolved.secrets.password), 'source-password');
assert.equal(runtime.decrypt(resolved.secrets.passphrase), 'key-passphrase');
assert.equal(hop.jumpHosts, undefined);
assert.ok(hop.id);
assert.equal(JSON.stringify(runtime.publicProfile(result)).includes('source-password'), false);
assert.equal(runtime.publicJumpHost(hop).secrets, undefined);
assert.throws(() => runtime.normalizeProfile({ ...base, jumpHosts: [{ sourceMode: 'existing' }] }), /请选择/);
assert.throws(() => runtime.normalizeProfile({ ...base, jumpHosts: [{ ...selected, sourceProfileId: 'target' }] }), /当前连接/);
assert.throws(() => runtime.normalizeProfile({ ...base, jumpHosts: [{ ...selected, sourceProfileId: 'missing' }] }), /不存在/);
assert.throws(() => runtime.normalizeProfile({ ...base, jumpHosts: [{ host: '', username: '' }] }), /Host/);

const manual = { sourceMode: 'manual', sourceProfileId: 'missing', host: '192.0.2.30', username: 'user', password: 'manual-password' };
const mixed = runtime.normalizeProfile({ ...base, jumpHosts: [selected, manual] });
const publicHops = mixed.jumpHosts.map(h => ({ ...runtime.publicJumpHost(h), password: '', passphrase: '' }));
const reordered = runtime.normalizeProfile({ ...base, jumpHosts: publicHops.slice().reverse() }, mixed);
assert.equal(runtime.decrypt(reordered.jumpHosts[0].secrets.password), 'manual-password');
assert.equal(reordered.jumpHosts[1].sourceProfileId, source.id);
assert.equal(runtime.decrypt(runtime.resolveJumpHosts(reordered)[1].secrets.password), 'source-password');
const removed = runtime.normalizeProfile({ ...base, jumpHosts: [publicHops[1]] }, mixed);
assert.equal(runtime.decrypt(removed.jumpHosts[0].secrets.password), 'manual-password');
const legacy = { ...mixed, jumpHosts: mixed.jumpHosts.map(({ id, ...h }) => h) };
const migrated = runtime.normalizeProfile({ ...base, jumpHosts: legacy.jumpHosts.map(h => ({ ...runtime.publicJumpHost(h), password: '', passphrase: '' })).reverse() }, legacy);
assert.equal(runtime.decrypt(migrated.jumpHosts[0].secrets.password), 'manual-password');
assert.ok(migrated.jumpHosts[0].id);
// The stored target contains only a reference. Source edits apply on the next connection.
source.host = '192.0.2.99';
source.port = 2200;
source.username = 'new-user';
source.privateKeyName = 'new-key';
source.privateKeyPath = '/keys/new';
source.secrets = { password: runtime.encrypt('new-password'), passphrase: runtime.encrypt('new-passphrase') };
resolved = runtime.resolveJumpHosts(result)[0];
assert.equal(resolved.host, '192.0.2.99');
assert.equal(resolved.port, 2200);
assert.equal(resolved.username, 'new-user');
assert.equal(resolved.privateKeyName, 'new-key');
assert.equal(resolved.privateKeyPath, '/keys/new');
assert.equal(runtime.decrypt(resolved.secrets.password), 'new-password');
assert.equal(runtime.decrypt(resolved.secrets.passphrase), 'new-passphrase');
assert.equal(runtime.publicJumpHost(hop).host, '192.0.2.99');
assert.equal(hop.secrets, undefined);
source.jumpHosts = [{ sourceProfileId: base.id }];
assert.throws(() => runtime.resolveJumpHosts(result), /循环引用/);
assert.throws(() => runtime.normalizeProfile({ ...base, jumpHosts: [selected] }), /循环引用/);
source.jumpHosts = [];
runtime.readStore = () => ({ profiles: [] });
assert.throws(() => runtime.resolveJumpHosts(result), /不存在/);
assert.equal(runtime.publicJumpHost(hop).sourceMissing, true);
const manualSwitch = runtime.normalizeProfile({ ...base, jumpHosts: [{ ...manual, id: hop.id }] }, result);
assert.equal(manualSwitch.jumpHosts[0].sourceProfileId, undefined);
assert.equal(runtime.decrypt(manualSwitch.jumpHosts[0].secrets.password), 'manual-password');
let syncStore = { profiles: [result, source], folders: [], privates: [], remoteImportSources: [] };
runtime.readStore = () => syncStore;
runtime.writeStore = value => { syncStore = value; };
const exported = runtime.exportProfilesForSync();
assert.deepEqual(exported.find(p => p.id === base.id).jumpHosts[0], { id: hop.id, sourceProfileId: source.id });
syncStore = { profiles: [], folders: [], privates: [], remoteImportSources: [] };
runtime.importProfilesFromSync(exported);
const synced = runtime.getStoredProfile(base.id);
assert.deepEqual(synced.jumpHosts[0], { id: hop.id, sourceProfileId: source.id });
assert.equal(runtime.resolveJumpHosts(synced)[0].host, '192.0.2.99');
console.log('SSH jump host tests passed: live references, source edits, missing source, cycles, manual entry, reorder and legacy migration');
