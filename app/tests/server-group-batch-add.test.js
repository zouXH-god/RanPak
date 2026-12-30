const assert = require('assert/strict');
const { parseHostList, canonicalIp, canonicalHost } = require('../services/server-group-batch-add');

assert.deepEqual(parseHostList('192.0.2.1\n192.0.2.2，192.0.2.1; 2001:0db8::1 [2001:db8::1]'), { hosts: ['192.0.2.1', '192.0.2.2', '2001:db8::1'], duplicateCount: 2 });
assert.equal(canonicalIp('2001:0DB8:0:0:0:0:0:1'), '2001:db8::1');
assert.equal(canonicalIp('::ffff:192.0.2.1'), '::ffff:c000:201');
for (const text of ['', '999.0.0.1', '192.0.2.1:22', 'https://192.0.2.1', '192.0.2.0/24', '192.0.2.1-192.0.2.20', '127.000.0.1', '192.0.2.1\ninvalid..host', 'fe80::1%eth0']) assert.throws(() => parseHostList(text));
assert.throws(() => parseHostList(Array.from({ length: 1001 }, (_, i) => `10.0.${Math.floor(i / 256)}.${i % 256}`).join('\n')), /1000/);
assert.throws(() => parseHostList(' '.repeat(256 * 1024 + 1)), /256 KiB/);
console.log('batch server IP validation and deduplication tests passed');

assert.deepEqual(parseHostList('Server.Example.COM server.example.com. 192.0.2.1 服务器.example'), { hosts: ['server.example.com', '192.0.2.1', 'xn--zfru1ggxt.example'], duplicateCount: 1 });
assert.equal(canonicalHost('localhost'), 'localhost');
assert.equal(canonicalHost('服务器.example'), canonicalHost('xn--zfru1ggxt.example'));
for (const host of ['-bad.example', 'bad-.example', 'bad..example', 'user@host.example', 'host.example:22', 'https://host.example', 'host.example/path', '*.example', 'bad%2eexample', 'a'.repeat(64) + '.example', 'a.'.repeat(127) + 'example', 'server_a.hostidc.net:22', 'server_a.hostidc.net/path', 'server_a;$(id).net']) assert.throws(() => parseHostList(host));
const providerHosts = [2, 3, 6, 7, 8, 10, 11, 12].map(n => `server_a_${String(n).padStart(5, '0')}.hostidc.net`);
assert.deepEqual(parseHostList([...providerHosts, providerHosts[0].toUpperCase() + '.'].join('\n')), { hosts: providerHosts, duplicateCount: 1 });
assert.equal(canonicalHost('_node_.example'), '_node_.example');
assert.throws(() => parseHostList('_'.repeat(64) + '.example'));
console.log('batch domain validation, IDN normalization and mixed-address deduplication tests passed');
