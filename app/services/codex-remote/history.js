const { CodexError } = require('./runtime');

// Leave room for thread metadata, pending requests and the transport envelope.
const PAGE_BYTES = 768 * 1024;
const ITEM_BYTES = 192 * 1024;
const OPERATION_BYTES = 32 * 1024;
const isReadableMessage = item => ['agentMessage', 'plan', 'userMessage', 'enteredReviewMode', 'exitedReviewMode', 'taskPlan', 'gatewayNotice', 'toolProgress'].includes(item?.type);
const PREFIX = 'history-v2:';
const size = value => Buffer.byteLength(JSON.stringify(value) ?? 'null');
const PRIORITY = ['id', 'type', 'status', 'phase', 'turnId', 'truncated', 'name', 'control', 'connected', 'desktop', 'collaborationMode',
  'cwd', 'projectId', 'images', 'path', 'kind', 'exitCode', 'command', 'text', 'content', 'summary', 'changes', 'aggregatedOutput'];

/** Bound encoded JSON bytes, including escaping; the original history is never changed. */
function boundedJson(value, budget, depth = 0) {
  if (size(value) <= budget) return { value, truncated: false };
  if (typeof value === 'string') {
    let low = 0, high = value.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (size(value.slice(-middle)) <= budget) low = middle; else high = middle - 1;
    }
    let tail = low ? value.slice(-low) : '';
    if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
    return { value: tail, truncated: true };
  }
  if (!value || typeof value !== 'object' || depth >= 12 || budget < 16) return { value: null, truncated: true };
  const array = Array.isArray(value), result = array ? [] : {};
  let used = 2, truncated = false;
  const keys = array ? Object.keys(value) : [...new Set([...PRIORITY.filter(key => Object.hasOwn(value, key)), ...Object.keys(value)])];
  for (const key of keys) {
    const overhead = (array ? 0 : size(key) + 1) + (used > 2 ? 1 : 0);
    const available = budget - used - overhead;
    if (available < 16) { truncated = true; break; }
    const child = boundedJson(value[key], available, depth + 1);
    if (array) result.push(child.value); else result[key] = child.value;
    used += overhead + size(child.value); truncated ||= child.truncated;
  }
  return { value: result, truncated: truncated || keys.length !== Object.keys(result).length };
}

function historyPaging(threadId, params) {
  const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
  if (!cursor?.startsWith(PREFIX)) return { enabled: params.historyFormat === 2, cursor, limit: Math.min(100, Math.max(1, Number(params.limit) || 30)) };
  try {
    if (cursor.length > 16384) throw new Error();
    const state = JSON.parse(Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString());
    if (state.threadId !== threadId || !Number.isInteger(state.limit) || state.limit < 1 || state.limit > 100 ||
        !(state.cursor == null || typeof state.cursor === 'string') || !(state.turnId == null || typeof state.turnId === 'string') ||
        !(state.beforeItemId == null || typeof state.beforeItemId === 'string')) throw new Error();
    return { ...state, enabled: true };
  } catch { throw new CodexError('INVALID_ARGUMENT', '历史分页游标无效，请重新同步会话'); }
}

/** Limit execution details only. Progress, answers, plans and user input stay whole. */
function mobileItem(item) {
  if (isReadableMessage(item)) return item;
  if (size(item) <= OPERATION_BYTES - 64) return item;
  const identity = ['id', 'type', 'status', 'phase', 'turnId', 'name', 'server', 'tool', 'namespace', 'images', 'path', 'cwd', 'exitCode',
    'durationMs', 'processId', 'source', 'senderThreadId', 'receiverThreadIds', 'agentThreadId', 'agentPath', 'kind', 'model', 'reasoningEffort'];
  const meta = Object.fromEntries(identity.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
  const result = boundedJson(meta, 8 * 1024).value;
  // Keep the action recognizable even when command embeds a large script.
  if (item.command !== undefined) result.command = boundedJson(item.command, 2048).value;
  const keys = [...new Set(['error', 'result', 'aggregatedOutput', 'changes', 'contentItems', 'summary', 'text', 'content', 'arguments', ...Object.keys(item)])]
    .filter(key => !identity.includes(key) && key !== 'command' && key !== 'truncated' && item[key] !== undefined);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    const available = OPERATION_BYTES - 128 - size(result) - size(key) - 2;
    if (available < 16) break;
    result[key] = boundedJson(item[key], Math.max(16, Math.floor(available / (keys.length - index)))).value;
  }
  return { ...result, truncated: true };
}

function historyPage(threadId, history, paging, present) {
  const encode = extra => PREFIX + Buffer.from(JSON.stringify({ threadId, cursor: paging.cursor ?? null, limit: paging.limit, ...extra })).toString('base64url');
  const turns = history.data || [], data = [];
  let used = 128, count = 0;
  let start = paging.turnId ? turns.findIndex(turn => turn.id === paging.turnId) : 0;
  if (start < 0) throw new CodexError('HISTORY_CURSOR_EXPIRED', '历史记录已变化，请重新同步会话后继续加载');
  for (let index = start; index < turns.length; index++) {
    const turn = turns[index], items = turn.items || [];
    let end = items.length;
    if (index === start && paging.beforeItemId) {
      end = items.findIndex(item => item.id === paging.beforeItemId);
      if (end < 0) throw new CodexError('HISTORY_CURSOR_EXPIRED', '历史步骤已变化，请重新同步会话后继续加载');
    }
    const meta = boundedJson({ ...turn, items: undefined }, 16 * 1024).value;
    const selected = [];
    let remaining = end;
    for (let itemIndex = end - 1; itemIndex >= 0; itemIndex--) {
      const projected = present(turn.id, items[itemIndex]);
      const item = mobileItem(projected);
      const bytes = size(item) + 2;
      if (count > 0 && (used + bytes + size(meta) > PAGE_BYTES || count >= 100)) break;
      selected.unshift(item); used += bytes; count++; remaining = itemIndex;
    }
    if (selected.length || items.length === 0) {
      const partial = remaining > 0 || end < items.length;
      data.push({ ...meta, items: selected, ...(partial ? { itemsPartial: true } : {}) }); used += size(meta) + 64;
    }
    if (remaining > 0) {
      // Resume before the oldest included item. Appends to a running turn cannot move this boundary.
      const beforeItemId = items[remaining]?.id || paging.beforeItemId;
      return { data, nextCursor: encode({ turnId: turn.id, beforeItemId }) };
    }
    if (index + 1 < turns.length && (used >= PAGE_BYTES - ITEM_BYTES || count >= 100)) {
      return { data, nextCursor: encode({ turnId: turns[index + 1].id }) };
    }
  }
  return { data, nextCursor: history.nextCursor ? encode({ cursor: history.nextCursor }) : null };
}

module.exports = { boundedJson, historyPaging, historyPage, mobileItem, isReadableMessage, PAGE_BYTES, ITEM_BYTES, OPERATION_BYTES };
