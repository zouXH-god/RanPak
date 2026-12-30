const crypto = require('crypto');
const { CodexError } = require('./runtime');

// App-tools follow-ups execute as delegated input and may have no userMessage
// in Codex history. Keep the confirmed input in RanPak's encrypted store.
function prepareInput(data, { deviceId, requestId, threadId, text, files, afterTurnId }) {
  data.sentInputs ||= {};
  const id = `ranpak-input-${crypto.createHash('sha256').update(`${deviceId}:${requestId}`).digest('hex').slice(0, 32)}`;
  const row = { id, threadId, text, files, afterTurnId: afterTurnId || null, submittedAt: Date.now(), state: 'pending' };
  if (Object.keys(data.sentInputs).length >= 10000 || Buffer.byteLength(JSON.stringify(data.sentInputs)) + Buffer.byteLength(JSON.stringify(row)) > 32 * 1024 * 1024)
    throw new CodexError('BUSY', '手机消息回显存储已满，请在电脑检查后再发送');
  data.sentInputs[id] = row;
  return row;
}
function inputTurn(row) {
  return { id: row.id, status: 'completed', startedAt: row.submittedAt / 1000, completedAt: row.submittedAt / 1000,
    ranpakSentInput: true, items: [{ id: row.id, type: 'userMessage', status: 'completed',
      content: [{ type: 'text', text: row.text }, ...(row.files || []).filter(file => /\.(png|jpe?g|webp|gif)$/i.test(file)).map(path => ({ type: 'localImage', path }))], ranpakSentInput: true }] };
}
function confirmedInputs(data, threadId) {
  return Object.values(data.sentInputs || {}).filter(row => row.threadId === threadId && row.state === 'accepted')
    .sort((a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id));
}
function associateInputs(data, threadId, turns) {
  let changed = false;
  for (const row of confirmedInputs(data, threadId)) {
    if (row.beforeTurnId) continue;
    const next = turns.filter(turn => turn.id !== row.afterTurnId && !turn.ranpakSentInput &&
      Number.isFinite(turn.startedAtMs ?? turn.startedAt * 1000) && (turn.startedAtMs ?? turn.startedAt * 1000) >= row.submittedAt - 1500)
      .sort((a, b) => (a.startedAtMs ?? a.startedAt * 1000) - (b.startedAtMs ?? b.startedAt * 1000))[0];
    if (next) { row.beforeTurnId = next.id; changed = true; }
  }
  return changed;
}
function overlayInputs(data, threadId, history) {
  const receipts = confirmedInputs(data, threadId);
  if (!receipts.length) return history;
  const rows = [];
  const existingIds = new Set(history.data.map(turn => turn.id));
  // History is newest first. A receipt follows its baseline turn in display
  // order, and precedes any subsequent model turn. Its stable ID survives polls.
  for (const turn of history.data) {
    const before = receipts.filter(row => !row.beforeTurnId && row.afterTurnId === turn.id && !existingIds.has(row.id));
    const after = receipts.filter(row => row.beforeTurnId === turn.id && !existingIds.has(row.id));
    rows.push(...before.reverse().map(inputTurn), turn, ...after.reverse().map(inputTurn));
  }
  // An empty desktop conversation has no baseline. Keep its first input at
  // the beginning of history, including when the daemon materializes later.
  if (!history.nextCursor) rows.push(...receipts.filter(row => !row.beforeTurnId && !row.afterTurnId && !existingIds.has(row.id)).reverse().map(inputTurn));
  return { ...history, data: rows };
}
module.exports = { prepareInput, inputTurn, confirmedInputs, associateInputs, overlayInputs };
