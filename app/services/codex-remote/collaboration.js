const { CodexError } = require('./runtime');

// Null developer instructions selects Codex's built-in mode instructions.
// Keep the session's model and effort; mode selection is not model selection.
function collaborationMode(params, current = {}) {
  if (params.planMode === undefined) return undefined;
  if (typeof params.planMode !== 'boolean') throw new CodexError('INVALID_ARGUMENT', '计划模式参数无效');
  const model = current.settings?.model || current.model;
  if (!model) throw new CodexError('MODE_UNAVAILABLE', '无法读取当前会话的模型设置，请同步会话后重试');
  return { mode: params.planMode ? 'plan' : 'default', settings: {
    model, reasoning_effort: current.settings?.reasoning_effort ?? current.reasoningEffort ?? null,
    developer_instructions: null,
  } };
}

function assertSteerMode(params, currentMode = 'default') {
  if (params.planMode === undefined) return;
  if (typeof params.planMode !== 'boolean') throw new CodexError('INVALID_ARGUMENT', '计划模式参数无效');
  if ((params.planMode ? 'plan' : 'default') !== currentMode) {
    throw new CodexError('MODE_CHANGE_REQUIRES_NEW_TURN', '执行中无法切换模式，请等待本轮完成，或停止后再切换并发送');
  }
}

module.exports = { collaborationMode, assertSteerMode };
