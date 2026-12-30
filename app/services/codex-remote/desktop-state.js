const { CodexError } = require('./runtime');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => (typeof value === 'string' && value.length > 0) || Number.isSafeInteger(value);
const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
function requireShape(valid, location, expected, value) {
  if (!valid) throw new CodexError('DESKTOP_STATE_INVALID', '电脑实时会话数据结构异常，已记录诊断，等待适配修复', {
    location, expected, actualType: kind(value),
  });
}
function desktopTurns(state) {
  requireShape(object(state), 'state', 'object', state);
  for (const field of ['title', 'cwd']) requireShape(state[field] == null || typeof state[field] === 'string', `state.${field}`, 'string', state[field]);
  let entities;
  if (state.turnHistory?.kind === 'canonical') {
    const history = state.turnHistory.history;
    requireShape(object(history), 'state.turnHistory.history', 'object', history);
    requireShape(object(history.entitiesByKey), 'state.turnHistory.history.entitiesByKey', 'object', history.entitiesByKey);
    entities = Object.values(history.entitiesByKey);
  } else if (state.turns != null) {
    requireShape(Array.isArray(state.turns), 'state.turns', 'array', state.turns);
    entities = state.turns;
  } else {
    // A newly opened state may have no history yet. An unfamiliar populated
    // history container must not silently turn into an empty conversation.
    requireShape(state.turnHistory == null, 'state.turnHistory', 'canonical history or turns array', state.turnHistory);
    entities = [];
  }
  if (state.requests != null) {
    requireShape(Array.isArray(state.requests), 'state.requests', 'array', state.requests);
    for (const request of state.requests) {
      requireShape(object(request), 'state.requests[*]', 'object', request);
      requireShape(identifier(request.id), 'state.requests[*].id', 'identifier', request.id);
      requireShape(typeof request.method === 'string', 'state.requests[*].method', 'string', request.method);
      requireShape(request.params == null || object(request.params), 'state.requests[*].params', 'object', request.params);
    }
  }
  const turns = entities.map(turn => {
    requireShape(object(turn), 'state.history[*]', 'object', turn);
    requireShape(identifier(turn.turnId || turn.id), 'state.history[*].id', 'identifier', turn.turnId || turn.id);
    requireShape(turn.items == null || Array.isArray(turn.items), 'state.history[*].items', 'array', turn.items);
    const items = [], seen = new Set();
    for (const item of turn.items || []) {
      requireShape(object(item), 'state.history[*].items[*]', 'object', item);
      if (item.type === 'steered') continue;
      requireShape(typeof item.type === 'string', 'state.history[*].items[*].type', 'string', item.type);
      requireShape(identifier(item.id), 'state.history[*].items[*].id', 'identifier', item.id);
      const normalized = { ...item,
        ...(item.type === 'steeringUserMessage' ? { type: 'userMessage', id: item.serverUserMessageId || item.id, content: item.input || [] } : {}),
        ...(item.type === 'commandExecution' ? { aggregatedOutput: typeof item.output === 'object' ? item.output?.text || '' : item.aggregatedOutput ?? item.output ?? '' } : {}),
      };
      // Preserve unknown item types and fields for the existing generic renderer.
      if (!seen.has(normalized.id)) { seen.add(normalized.id); items.push(normalized); }
    }
    return { id: turn.turnId || turn.id, status: turn.status, error: turn.error, items, startedAt: turn.turnStartedAtMs || 0 };
  });
  return turns.sort((a, b) => a.startedAt - b.startedAt);
}

function applyPatches(state, patches) {
  requireShape(Array.isArray(patches), 'change.patches', 'array', patches);
  for (const patch of patches) {
    requireShape(object(patch), 'change.patches[*]', 'object', patch);
    const keys = patch.path;
    requireShape(Array.isArray(keys) && keys.every(key =>
      (typeof key === 'string' || Number.isSafeInteger(key)) && !['__proto__', 'prototype', 'constructor'].includes(String(key))),
    'change.patches[*].path', 'safe path array', keys);
    requireShape(['replace', 'add', 'remove'].includes(patch.op), 'change.patches[*].op', 'replace, add or remove', patch.op);
    if (patch.op !== 'remove') requireShape(Object.hasOwn(patch, 'value'), 'change.patches[*].value', 'present value', undefined);
    if (!keys.length) {
      requireShape(patch.op === 'replace', 'change.patches[*].op', 'replace at root', patch.op);
      state = patch.value; continue;
    }
    // Copy only the modified ancestors. A rejected patch batch must never leave
    // half-applied edits in the last verified snapshot, even for large histories.
    const copy = value => {
      requireShape(object(value) || Array.isArray(value), 'change.patches[*].path', 'object or array parent', value);
      return Array.isArray(value) ? value.slice() : { ...value };
    };
    const index = (target, key, allowEnd = false) => {
      if (!Array.isArray(target)) return;
      const valid = /^(0|[1-9]\d*)$/.test(String(key)) && Number.isSafeInteger(Number(key)) &&
        Number(key) < target.length + Number(allowEnd);
      requireShape(valid, 'change.patches[*].path', 'existing array index or insertion boundary', key);
    };
    let original = state, target = copy(state);
    const next = target;
    for (const key of keys.slice(0, -1)) {
      index(original, key);
      requireShape(Object.hasOwn(original, key), 'change.patches[*].path', 'existing parent', undefined);
      original = original[key]; target[key] = copy(original); target = target[key];
    }
    const key = keys.at(-1);
    index(target, key, patch.op === 'add');
    if (patch.op !== 'add') requireShape(Object.hasOwn(target, key), 'change.patches[*].path', 'existing member', undefined);
    if (patch.op === 'remove') Array.isArray(target) ? target.splice(Number(key), 1) : delete target[key];
    else if (patch.op === 'add' && Array.isArray(target)) target.splice(Number(key), 0, patch.value);
    else target[key] = patch.value;
    state = next;
  }
  return state;
}

module.exports = { desktopTurns, applyPatches, requireShape, object };
