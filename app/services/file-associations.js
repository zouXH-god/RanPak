const path = require('path');
const { execFile } = require('child_process');

function registryQuery(args) {
    return new Promise((resolve) => {
        execFile('reg.exe', ['query', ...args], { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
            resolve(error ? '' : String(stdout || ''));
        });
    });
}

function parseRegistryString(output) {
    for (const line of String(output || '').split(/\r?\n/)) {
        const match = line.match(/\sREG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i);
        if (match) return match[1].trim();
    }
    return '';
}

async function queryRegistryValue(key, valueName = '') {
    const args = valueName ? [key, '/v', valueName] : [key, '/ve'];
    return parseRegistryString(await registryQuery(args));
}

async function registryKeyExists(key) {
    return Boolean(await registryQuery([key]));
}

async function findFileAssociation(filename, options = {}) {
    const platform = options.platform || process.platform;
    const extension = path.extname(String(filename || '')).toLowerCase();
    if (!/^\.[a-z0-9]{1,16}$/i.test(extension)) return { supported: false, extension: '' };
    if (platform !== 'win32') return { supported: false, extension };

    const readValue = options.queryValue || queryRegistryValue;
    const keyExists = options.keyExists || registryKeyExists;
    let progId = await readValue(
        `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${extension}\\UserChoice`,
        'ProgId'
    );
    // A UserChoice ProgId is the Windows default association. Modern packaged
    // applications often have no classic HKCR shell command but openPath can
    // still launch them through the shell.
    if (progId) return { supported: true, extension, progId };
    if (!progId) progId = await readValue(`HKCR\\${extension}`);

    if (progId && await keyExists(`HKCR\\${progId}\\shell\\open\\command`)) {
        return { supported: true, extension, progId };
    }
    if (await keyExists(`HKCR\\${extension}\\shell\\open\\command`)) {
        return { supported: true, extension, progId: extension };
    }
    return { supported: false, extension, progId: progId || '' };
}

module.exports = { findFileAssociation, parseRegistryString };
