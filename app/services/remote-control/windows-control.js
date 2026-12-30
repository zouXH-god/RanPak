const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { clipboard, desktopCapturer, screen, nativeImage } = require('electron');

const execFileAsync = promisify(execFile);
const mediaStateScript = path.join(__dirname, 'scripts', 'media-state.ps1');
const systemStateScript = path.join(__dirname, 'scripts', 'system-state.ps1');
let mediaStateEncodedCommand = '';
let systemStateEncodedCommand = '';

function encodedPowerShellArgs(script) {
  const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

const VK = {
  backspace: 0x08, tab: 0x09, enter: 0x0D, shift: 0x10, ctrl: 0x11, alt: 0x12,
  escape: 0x1B, space: 0x20, pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2E, win: 0x5B,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7A, f12: 0x7B,
};
for (let code = 65; code <= 90; code += 1) VK[String.fromCharCode(code).toLowerCase()] = code;
for (let code = 48; code <= 57; code += 1) VK[String.fromCharCode(code)] = code;

async function powershell(script, timeout = 10000) {
  const result = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { windowsHide: true, timeout, maxBuffer: 1024 * 1024 });
  return String(result.stdout || '').trim();
}

async function getMediaState() {
  if (process.platform !== 'win32') return { available: false, unsupported: true };
  try {
    // Electron 可以通过 fs 读取 asar 内文件，但外部 PowerShell 进程不能把
    // app.asar 中的虚拟路径作为 -File 参数打开，因此读取后以内联编码命令执行。
    if (!mediaStateEncodedCommand) {
      mediaStateEncodedCommand = encodedPowerShellArgs(fs.readFileSync(mediaStateScript, 'utf8'));
    }
    const { stdout } = await execFileAsync('powershell.exe', mediaStateEncodedCommand, {
      windowsHide: true, timeout: 10000, maxBuffer: 6 * 1024 * 1024,
    });
    const state = JSON.parse(String(stdout || '{}').trim() || '{}');
    if (state.coverData) {
      state.cover = { mimeType: state.coverMimeType || 'image/jpeg', data: state.coverData };
      try {
        const source = nativeImage.createFromBuffer(Buffer.from(state.coverData, 'base64'));
        if (!source.isEmpty()) {
          const sourceSize = source.getSize();
          const width = Math.min(320, sourceSize.width);
          const image = sourceSize.width > width ? source.resize({ width, quality: 'good' }) : source;
          state.cover = {
            mimeType: 'image/jpeg', data: image.toJPEG(76).toString('base64'),
            width: image.getSize().width, height: image.getSize().height,
          };
        }
      } catch {}
    }
    delete state.coverData;
    delete state.coverMimeType;
    return state;
  } catch (error) {
    return { available: false, error: error.message };
  }
}

async function getSystemState(setVolume = null) {
  if (process.platform !== 'win32') return { volumePercent: null, muted: false, locked: false, unsupported: true };
  try {
    if (!systemStateEncodedCommand) {
      systemStateEncodedCommand = encodedPowerShellArgs(fs.readFileSync(systemStateScript, 'utf8'));
    }
    const env = { ...process.env };
    if (setVolume !== null) env.RANPAK_SET_VOLUME = String(Math.round(setVolume));
    const { stdout } = await execFileAsync('powershell.exe', systemStateEncodedCommand, {
      windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, env,
    });
    return JSON.parse(String(stdout || '{}').trim() || '{}');
  } catch (error) {
    return { volumePercent: null, muted: false, locked: false, error: error.message };
  }
}

async function captureScreen() {
  const display = screen.getPrimaryDisplay();
  const physicalWidth = Math.round(display.size.width * display.scaleFactor);
  const physicalHeight = Math.round(display.size.height * display.scaleFactor);
  const maxWidth = 1440;
  const ratio = Math.min(1, maxWidth / physicalWidth);
  const thumbnailSize = { width: Math.max(1, Math.round(physicalWidth * ratio)), height: Math.max(1, Math.round(physicalHeight * ratio)) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
  const source = sources.find((item) => item.display_id === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('无法截取目标电脑屏幕');
  const image = source.thumbnail.resize({ width: thumbnailSize.width, quality: 'good' });
  return {
    screenshot: {
      mimeType: 'image/jpeg', data: image.toJPEG(68).toString('base64'),
      width: image.getSize().width, height: image.getSize().height, capturedAt: Date.now(),
    },
  };
}

async function pressVirtualKeys(keys) {
  const values = keys.map((key) => typeof key === 'number' ? key : VK[String(key).toLowerCase()]).filter(Boolean);
  if (!values.length) throw new Error('没有可执行的按键');
  const down = values.map((value) => `[NativeKey]::keybd_event(${value},0,0,0)`).join(';');
  const up = [...values].reverse().map((value) => `[NativeKey]::keybd_event(${value},0,2,0)`).join(';');
  await powershell(`Add-Type 'using System.Runtime.InteropServices; public static class NativeKey { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint flags, uint extra); }';${down};Start-Sleep -Milliseconds 35;${up}`);
}

async function pasteText(text) {
  const previous = clipboard.readText();
  clipboard.writeText(String(text || ''));
  try {
    await pressVirtualKeys(['ctrl', 'v']);
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    clipboard.writeText(previous);
  }
}

async function executePowerCommand(mode, runner = execFileAsync) {
  if (!['/s', '/r'].includes(mode)) throw new Error(`不支持的 Windows 电源参数: ${mode}`);
  const action = mode === '/r' ? '重启' : '关机';
  try {
    await runner('shutdown.exe', [mode, '/f', '/t', '0'], { windowsHide: true });
  } catch (error) {
    const rawCode = error?.code ?? error?.exitCode;
    const code = /^\d+$/.test(String(rawCode ?? '')) ? `（错误代码 ${rawCode}）` : '';
    throw new Error(`Windows ${action}命令执行失败${code}，请检查当前用户是否具有系统电源操作权限`);
  }
  return { accepted: true, forced: true };
}

async function execute(command, args = {}) {
  if (process.platform !== 'win32') throw new Error('当前控制适配器仅支持 Windows');
  const mediaKeys = {
    'media.playPause': 0xB3, 'media.next': 0xB0, 'media.previous': 0xB1,
    'volume.up': 0xAF, 'volume.down': 0xAE, 'volume.mute': 0xAD,
  };
  if (mediaKeys[command]) {
    await pressVirtualKeys([mediaKeys[command]]);
    return { accepted: true };
  }
  if (command === 'volume.set') {
    const value = Number(args.value);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('音量必须是 0 到 100 之间的数字');
    const state = await getSystemState(value);
    if (state.error || state.audioError) throw new Error(state.error || state.audioError);
    return { accepted: true, system: state };
  }
  if (command === 'screen.capture') return captureScreen();
  if (command === 'input.text') {
    await pasteText(String(args.text || '').slice(0, 4096));
    return { accepted: true };
  }
  if (command === 'input.key') {
    await pressVirtualKeys([String(args.key || '')]);
    return { accepted: true };
  }
  if (command === 'input.chord') {
    const keys = Array.isArray(args.keys) ? args.keys.slice(0, 5) : [];
    await pressVirtualKeys(keys);
    return { accepted: true };
  }
  if (command === 'power.lock') {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true });
    return { accepted: true };
  }
  if (command === 'power.sleep') {
    await powershell('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState("Suspend", $false, $false)');
    return { accepted: true };
  }
  if (command === 'power.shutdown') {
    return executePowerCommand('/s');
  }
  if (command === 'power.restart') {
    return executePowerCommand('/r');
  }
  throw new Error(`不支持的控制命令: ${command}`);
}

module.exports = { getMediaState, getSystemState, captureScreen, execute, executePowerCommand, encodedPowerShellArgs };
