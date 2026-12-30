const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SFTP } = require('ssh2/lib/protocol/SFTP');
const { SshRuntime } = require('../services/ssh');

// Exercise the installed ssh2 WriteStream, including its implicit fchmod.
function fixture(mode, options = {}) {
    const state = { mode, content: Buffer.from('old content'), opened: 0, restored: 0 };
    const later = (callback, ...args) => process.nextTick(callback, ...args);
    const sftp = {
        stat(path, callback) {
            if (options.statError) return later(callback, options.statError);
            if (state.mode === null) return later(callback, Object.assign(new Error('Missing'), { code: 2 }));
            later(callback, null, { mode: state.mode, isDirectory: () => Boolean(options.directory) });
        },
        createWriteStream: SFTP.prototype.createWriteStream,
        open(path, flags, requestedMode, callback) {
            state.opened++;
            state.content = Buffer.alloc(0);
            later(callback, null, Buffer.from('handle'));
        },
        fchmod(handle, requestedMode, callback) {
            state.mode = requestedMode;
            later(callback, null);
        },
        write(handle, data, offset, length, position, callback) {
            if (options.writeError) return later(callback, options.writeError);
            state.content = Buffer.from(data.subarray(offset, offset + length));
            if (options.clearSpecialBits) state.mode &= ~0o6000;
            later(callback, null, length);
        },
        close(handle, callback) { later(callback, null); },
        chmod(path, requestedMode, callback) {
            state.restored++;
            if (options.chmodError) return later(callback, options.chmodError);
            state.mode = requestedMode;
            later(callback, null);
        },
    };
    const runtime = Object.create(SshRuntime.prototype);
    runtime.getSftp = async () => sftp;
    return { state, save: (content = '修改后') => runtime.writeRemoteFile({ remotePath: '/etc/example', content }) };
}

for (const mode of [0o600, 0o640, 0o644, 0o755, 0o775, 0o000, 0o1755]) {
    test(`preserves original mode ${mode.toString(8)} and UTF-8 content`, async () => {
        const { state, save } = fixture(0o100000 | mode);
        const result = await save();
        assert.equal(state.mode, mode);
        assert.equal(state.content.toString(), '修改后');
        assert.equal(result.size, Buffer.byteLength('修改后'));
        assert.equal(state.restored, 0);
    });
}

test('restores setuid/setgid cleared during writing', async () => {
    const { state, save } = fixture(0o106755, { clearSpecialBits: true });
    await save();
    assert.equal(state.mode, 0o6755);
    assert.equal(state.restored, 1);
});

test('truncates a file when saving empty content', async () => {
    const { state, save } = fixture(0o100640);
    assert.equal((await save('')).size, 0);
    assert.equal(state.content.length, 0);
    assert.equal(state.mode, 0o640);
});

test('allows creation of a missing file', async () => {
    const { state, save } = fixture(null);
    await save();
    assert.equal(state.content.toString(), '修改后');
});

test('does not write when stat fails or permissions are unavailable', async () => {
    for (const [mode, options] of [[0o644, { statError: new Error('Permission denied') }], [undefined, {}], [0o40755, { directory: true }]]) {
        const { state, save } = fixture(mode, options);
        await assert.rejects(save());
        assert.equal(state.opened, 0);
    }
});

test('propagates write failures', async () => {
    const { save } = fixture(0o100600, { writeError: new Error('Disk full') });
    await assert.rejects(save(), /Disk full/);
});

test('does not report success when permission restoration fails', async () => {
    const { save } = fixture(0o106755, { clearSpecialBits: true, chmodError: new Error('chmod denied') });
    await assert.rejects(save(), /chmod denied/);
});
