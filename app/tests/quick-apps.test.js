const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../services/remote-control/quick-apps.js'), 'utf8');

function fixture(initial = []) {
  let saved = JSON.stringify(initial);
  const calls = [];
  let discovered = [];
  const module = { exports: {} };
  const requireMock = (name) => {
    if (name === '../local-store') return { getMeta: () => saved, setMeta: (_key, value) => { saved = value; } };
    if (name === 'fs') return { readFileSync: () => 'script', promises: { stat: async () => ({ isFile: () => true }), access: async () => {} } };
    if (name === 'child_process') return { execFile: (...args) => {
      const callback = args.pop(); calls.push(args);
      callback(null, { stdout: JSON.stringify(discovered) });
    } };
    if (name === 'electron') return { shell: { openPath: async (file) => { calls.push(file); return ''; } } };
    return require(name);
  };
  vm.runInNewContext('(function(require,module,__dirname,process,Buffer){' + source + '\n})')(requireMock, module, __dirname, { platform: 'win32', env: {} }, Buffer);
  return { api: module.exports, calls, discover: (value) => { discovered = value; }, saved: () => JSON.parse(saved) };
}
const manual = { id: 'manual', name: '手动应用', kind: 'shortcut', launch: 'C:\\Apps\\手动.lnk', icon: 'data:image/png;base64,aA==' };

test('分页返回名称图标和稳定 ID，不暴露路径；正确处理空列表', () => {
  const { api } = fixture(Array.from({ length: 105 }, (_, index) => ({ ...manual, id: String(index) })));
  assert.equal(api.page().apps.length, 48);
  assert.equal(api.page(96).apps.length, 9);
  assert.equal(api.page(96).total, 105);
  assert.equal(api.page().apps[0].launch, undefined);
  assert.equal(api.page().apps[0].icon, manual.icon);
  assert.equal(fixture().api.page().total, 0);
  assert.throws(() => api.page(-1), /分页/);
});
test('同步更新开始菜单、移除过期条目并保留手动添加的应用', async () => {
  const f = fixture([manual, { id: 'stale', kind: 'startMenu', launch: 'old' }]);
  f.discover([{ kind: 'startMenu', launch: 'App.ID', name: '新应用', icon: 'icon' }]);
  await f.api.sync();
  const first = f.saved();
  assert.equal(first.length, 2);
  assert.equal(first[0].id, 'manual');
  assert.equal(first[1].name, '新应用');
  await f.api.sync();
  assert.deepEqual(f.saved(), first);
  f.api.remove(first[1].id);
  assert.equal(f.saved().length, 1);
});
test('添加中文快捷方式去重，拒绝非快捷方式与远端任意路径启动', async () => {
  const f = fixture();
  f.discover([{ ...manual, id: undefined }]);
  await f.api.add([manual.launch]);
  await f.api.add([manual.launch]);
  assert.equal(f.saved().length, 1);
  assert.equal(f.saved()[0].name, manual.name);
  await assert.rejects(f.api.add(['C:\\evil.exe']), /快捷方式/);
  await assert.rejects(f.api.launch('C:\\evil.exe'), /不存在/);
  const result = await f.api.launch(f.saved()[0].id);
  assert.equal(result.accepted, true);
  assert.equal(f.calls.at(-1), manual.launch);
});
test('开始菜单启动只使用本地保存的 AppID，参数不经过 shell 拼接', async () => {
  const f = fixture([{ ...manual, kind: 'startMenu', launch: 'Some.Package!App' }]);
  await f.api.launch('manual');
  assert.equal(f.calls[0][0], 'explorer.exe');
  assert.equal(f.calls[0][1].length, 1);
  assert.equal(f.calls[0][1][0], 'shell:AppsFolder\\Some.Package!App');
});

test('固定的快捷方式可以启动，取消固定后同步移除，手动快捷方式保留', async () => {
  const pinned = { ...manual, id: 'pinned', kind: 'pinnedShortcut' };
  const f = fixture([manual, pinned]);
  await f.api.launch(pinned.id);
  assert.equal(f.calls.at(-1), manual.launch);
  await f.api.sync();
  assert.deepEqual(f.saved(), [manual]);
});

test('读取右侧固定磁贴，排除所有应用和任务栏；空布局保持空列表', { skip: process.platform !== 'win32' }, () => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-pins-test-'));
  const link = path.join(dir, '固定应用.lnk');
  fs.writeFileSync(link, '');
  const script = fs.readFileSync(path.join(__dirname, '../services/remote-control/scripts/quick-apps.ps1'), 'utf8');
  function readLayout(body) {
    const xml = `<LayoutModificationTemplate xmlns:start="http://schemas.microsoft.com/Start/2014/StartLayout">${body}</LayoutModificationTemplate>`;
    const mock = `function Export-StartLayout { param($Path) [IO.File]::WriteAllText($Path, $env:RANPAK_TEST_LAYOUT) }\n`;
    const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(mock + script, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 30000, encoding: 'utf8',
      env: { ...process.env, RANPAK_QUICK_APP_PATHS: '[]', RANPAK_TEST_LAYOUT: xml },
    });
    return JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
  }
  try {
    const tile = `<start:DesktopApplicationTile DesktopApplicationLinkPath="${link}" />`;
    const apps = readLayout(`<AllApps>${tile}</AllApps><Taskbar>${tile}</Taskbar><start:Group><start:Folder>${tile}</start:Folder></start:Group>`);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, '固定应用');
    assert.equal(apps[0].kind, 'pinnedShortcut');
    assert.equal(apps[0].launch, link);
    assert.deepEqual(readLayout('<start:Group />'), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
