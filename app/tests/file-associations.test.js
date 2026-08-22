const assert = require('assert');
const { findFileAssociation, parseRegistryString } = require('../services/file-associations');

assert.strictEqual(
    parseRegistryString('    ProgId    REG_SZ    PotPlayer64.mp4\r\n'),
    'PotPlayer64.mp4'
);
assert.strictEqual(parseRegistryString('ERROR: missing'), '');

(async () => {
    const userChoice = await findFileAssociation('movie.mp4', {
        platform: 'win32',
        queryValue: async (key) => key.includes('UserChoice') ? 'PotPlayer64.mp4' : '',
        keyExists: async () => false,
    });
    assert.deepStrictEqual(userChoice, { supported: true, extension: '.mp4', progId: 'PotPlayer64.mp4' });

    const fallback = await findFileAssociation('archive.zip', {
        platform: 'win32',
        queryValue: async (key) => key === 'HKCR\\.zip' ? 'CompressedFolder' : '',
        keyExists: async (key) => key === 'HKCR\\CompressedFolder\\shell\\open\\command',
    });
    assert.strictEqual(fallback.supported, true);

    const missing = await findFileAssociation('blob.unknown', {
        platform: 'win32',
        queryValue: async () => '',
        keyExists: async () => false,
    });
    assert.deepStrictEqual(missing, { supported: false, extension: '.unknown', progId: '' });
    assert.strictEqual((await findFileAssociation('README', { platform: 'win32' })).supported, false);

    console.log('file association tests passed');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
