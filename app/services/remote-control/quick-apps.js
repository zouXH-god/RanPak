const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const store = require('../local-store');
const run = promisify(execFile);
const KEY = 'control_quick_apps';
const LIMIT = 1000;

async function pickShortcuts() {
  if (process.platform !== 'win32') throw new Error('快捷应用仅支持 Windows PC');
  // Windows 文件对话框默认会把 .lnk 解析为目标文件；必须显式关闭解析，保留参数、工作目录和自定义图标。
  const script = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$picker = New-Object System.Windows.Forms.OpenFileDialog
$picker.Title = '选择应用快捷方式'
$picker.Filter = 'Windows 应用快捷方式 (*.lnk)|*.lnk'
$picker.Multiselect = $true
$picker.DereferenceLinks = $false
try {
  if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { ConvertTo-Json -InputObject @($picker.FileNames) -Compress }
  else { '[]' }
} finally { $picker.Dispose() }`;
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 600000 });
  return JSON.parse(String(stdout).trim() || '[]');
}

function rows() {
  try { const value = JSON.parse(store.getMeta(KEY) || '[]'); return Array.isArray(value) ? value : []; }
  catch { return []; }
}
function publicApps() { return rows().map(({ id, name, icon }) => ({ id, name, icon })); }
function page(offset = 0) {
  if (!Number.isInteger(offset) || offset < 0) throw new Error('应用列表分页参数无效');
  const apps = publicApps();
  return { apps: apps.slice(offset, offset + 48), total: apps.length, offset };
}
async function discover(paths) {
  if (process.platform !== 'win32') throw new Error('快捷应用仅支持 Windows PC');
  const script = fs.readFileSync(path.join(__dirname, 'scripts', 'quick-apps.ps1'), 'utf8');
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 120000, maxBuffer: 24 * 1024 * 1024,
    env: { ...process.env, RANPAK_QUICK_APP_PATHS: JSON.stringify(paths || []) },
  });
  const result = JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim());
  return (Array.isArray(result) ? result : [result]).filter((item) => item && item.launch && item.name).map((item) => ({
    ...item, id: crypto.createHash('sha256').update(`${item.kind}:${item.launch.toLowerCase()}`).digest('hex').slice(0, 32),
  }));
}
function save(apps) {
  const unique = [...new Map(apps.map((item) => [item.id, item])).values()];
  if (unique.length > LIMIT) throw new Error(`快捷应用最多支持 ${LIMIT} 个，请分批选择需要的应用`);
  store.setMeta(KEY, JSON.stringify(unique));
  return publicApps();
}
async function add(paths) {
  if (!Array.isArray(paths) || !paths.length) return publicApps();
  for (const file of paths) {
    if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.lnk' || !(await fs.promises.stat(file)).isFile()) {
      throw new Error('请选择有效的 Windows 应用快捷方式（.lnk）');
    }
  }
  const discovered = await discover(paths);
  return save([...rows(), ...discovered]);
}
async function sync() {
  const discovered = await discover();
  // 手动添加的快捷方式保留；固定应用按当前布局更新，移除已取消固定的应用。
  return save([...rows().filter((item) => item.kind === 'shortcut'), ...discovered]);
}
function remove(id) { return save(rows().filter((item) => item.id !== id)); }
async function launch(id) {
  const item = rows().find((entry) => entry.id === id);
  if (!item) throw new Error('快捷应用不存在，请刷新应用列表');
  if (process.platform !== 'win32') throw new Error('快捷应用仅支持 Windows PC');
  if (item.kind === 'shortcut' || item.kind === 'pinnedShortcut') {
    await fs.promises.access(item.launch);
    const error = await require('electron').shell.openPath(item.launch);
    if (error) throw new Error(`启动失败：${error}`);
  } else if (item.kind === 'startMenu') {
    await run('explorer.exe', [`shell:AppsFolder\\${item.launch}`], { windowsHide: true });
  } else throw new Error('无效的快捷应用');
  return { accepted: true, appId: id, name: item.name };
}
module.exports = { publicApps, page, pickShortcuts, add, sync, remove, launch };
