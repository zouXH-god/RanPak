const fs = require('fs');
const path = require('path');

// Only protocol metadata leaves the desktop adapter. Never persist frames,
// conversationState, patch values or native exception text in this log.
function desktopDiagnostics(root) {
  const directory = path.join(root, 'logs');
  const filename = path.join(directory, 'codex-desktop-state.jsonl');
  const fields = ['timestamp', 'code', 'threadId', 'owner', 'sourceClientId', 'version', 'changeType',
    'revision', 'baseRevision', 'location', 'expected', 'actualType'];
  return diagnostic => {
    const row = Object.fromEntries(fields.filter(key => ['string', 'number'].includes(typeof diagnostic?.[key]))
      .map(key => [key, typeof diagnostic[key] === 'string' ? diagnostic[key].slice(0, 200) : diagnostic[key]]));
    try {
      fs.mkdirSync(directory, { recursive: true });
      if (fs.existsSync(filename) && fs.statSync(filename).size >= 1024 * 1024) {
        const previous = `${filename}.previous`;
        if (fs.existsSync(previous)) fs.unlinkSync(previous);
        fs.renameSync(filename, previous);
      }
      fs.appendFileSync(filename, `${JSON.stringify(row)}\n`, 'utf8');
    } catch { console.warn('[codex-remote] 无法写入桌面状态诊断日志'); }
  };
}

module.exports = { desktopDiagnostics };
