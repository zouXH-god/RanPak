const crypto = require('crypto');
const { validateGraph, WorkflowError } = require('./index');

const PORT_TYPES = ['text', 'json', 'image', 'video', 'file', 'any'];
const NODE_CATALOG = [
  ['input-text', '文本输入', [], [['output', 'text']], { value: '' }],
  ['input-json', 'JSON 输入', [], [['output', 'json']], { value: '{}' }],
  ['input-image', '图片输入', [], [['output', 'image']], { path: '' }],
  ['input-video', '视频输入', [], [['output', 'video']], { path: '' }],
  ['input-file', '文件输入', [], [['output', 'file']], { path: '' }],
  ['ai-text', 'AI 文本', [['prompt', 'text'], ['images', 'image']], [['output', 'text']], { providerId: '', model: '' }],
  ['ai-image', 'AI 图片', [['prompt', 'text'], ['images', 'image']], [['output', 'image']], { providerId: '', model: '' }],
  ['ai-video', 'AI 视频', [['prompt', 'text'], ['images', 'image']], [['output', 'video']], { providerId: '', model: '' }],
  ['validate', '格式校验', [['input', 'any']], [['output', 'any']], { mode: 'regex', pattern: '' }],
  ['python', 'Python 代码', [['input', 'any']], [['output', 'any']], { code: "result = inputs.get('input')" }],
  ['http-request', 'HTTP 请求', [['input', 'any']], [['output', 'text']], { method: 'GET', url: '', headers: '{}', bodyType: 'none', body: '', responseType: 'text' }],
  ['output-text', '文本输出', [['input', 'text']], [['output', 'text']], {}],
  ['output-json', 'JSON 输出', [['input', 'json']], [['output', 'json']], {}],
  ['output-image', '图片输出', [['input', 'image']], [['output', 'image']], {}],
  ['output-video', '视频输出', [['input', 'video']], [['output', 'video']], {}],
  ['output-file', '文件输出', [['input', 'file']], [['output', 'file']], {}],
].map(([type, label, inputs, outputs, config]) => ({ type, label, inputs: inputs.map(([id, type]) => ({ id, type })), outputs: outputs.map(([id, type]) => ({ id, type })), defaultConfig: config }));

function plain(value) { return JSON.parse(JSON.stringify(value)); }
function catalog() { return plain(NODE_CATALOG); }
function rules() { return { schemaVersion: 1, portTypes: PORT_TYPES, operations: ['add_node', 'update_node', 'remove_node', 'connect', 'disconnect', 'move_node', 'rename_workflow'], notes: ['引用已有节点时使用其 id；新增节点使用唯一的自定义 id。', 'connect 的 sourceHandle / targetHandle 必须对应目录中的端口；HTTP 节点可通过 update_node.inputs 添加自定义输入端口。', '连接类型必须兼容，不可自连、重复或成环。', 'update_node.config 合并到现有配置，不会清除未指定字段。', '只编辑画布，不执行工作流、HTTP、Python 或媒体生成。'] }; }
function safeSnapshot(workflow) {
  const value = plain(workflow);
  for (const node of value.nodes || []) { delete node.data?.lastOutput; delete node.data?.error; delete node.data?.status; }
  return value;
}
function portList(list) {
  if (!Array.isArray(list) || list.length > 32) throw new WorkflowError('EDIT_INVALID', '端口列表无效或超过 32 个');
  const ids = new Set();
  return list.map(port => { const id = String(port.id || '').trim(); if (!id || ids.has(id) || !PORT_TYPES.includes(port.type)) throw new WorkflowError('EDIT_INVALID', '端口名称重复、缺失或类型无效'); ids.add(id); return { id, label: String(port.label || id), type: port.type }; });
}
function applyOperations(source, operations) {
  if (!Array.isArray(operations) || operations.length > 100) throw new WorkflowError('EDIT_INVALID', '提案必须包含不超过 100 项操作');
  const workflow = safeSnapshot(source), changes = [];
  const byId = id => workflow.nodes.find(node => node.id === id);
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') throw new WorkflowError('EDIT_INVALID', '操作格式无效');
    const type = operation.op;
    if (type === 'add_node') {
      const definition = NODE_CATALOG.find(item => item.type === operation.type);
      if (!definition) throw new WorkflowError('EDIT_INVALID', `未知节点类型：${operation.type}`);
      const id = String(operation.id || `node-${crypto.randomUUID()}`);
      if (byId(id)) throw new WorkflowError('EDIT_INVALID', `节点 ID 重复：${id}`);
      workflow.nodes.push({ id, type: definition.type, position: { x: Number(operation.x ?? 80 + workflow.nodes.length * 250), y: Number(operation.y ?? 80) }, inputs: plain(definition.inputs), outputs: plain(definition.outputs), data: { label: String(operation.label || definition.label), config: { ...plain(definition.defaultConfig), ...(operation.config || {}) } } });
      changes.push(`新增「${operation.label || definition.label}」(${id})`);
    } else if (type === 'update_node') {
      const node = byId(operation.id); if (!node) throw new WorkflowError('EDIT_INVALID', `节点不存在：${operation.id}`);
      if (operation.label !== undefined) node.data.label = String(operation.label);
      if (operation.config !== undefined) { if (!operation.config || typeof operation.config !== 'object' || Array.isArray(operation.config)) throw new WorkflowError('EDIT_INVALID', 'config 必须是对象'); node.data.config = { ...node.data.config, ...plain(operation.config) }; }
      if (operation.inputs !== undefined) { node.inputs = portList(operation.inputs); workflow.edges = workflow.edges.filter(edge => edge.target !== node.id || node.inputs.some(port => port.id === edge.targetHandle)); }
      if (operation.outputs !== undefined) { node.outputs = portList(operation.outputs); workflow.edges = workflow.edges.filter(edge => edge.source !== node.id || node.outputs.some(port => port.id === edge.sourceHandle)); }
      changes.push(`修改节点 ${node.data.label} (${node.id})`);
    } else if (type === 'remove_node') {
      if (!byId(operation.id)) throw new WorkflowError('EDIT_INVALID', `节点不存在：${operation.id}`);
      workflow.nodes = workflow.nodes.filter(node => node.id !== operation.id); workflow.edges = workflow.edges.filter(edge => edge.source !== operation.id && edge.target !== operation.id); changes.push(`删除节点 ${operation.id}`);
    } else if (type === 'connect') {
      const a = byId(operation.source), b = byId(operation.target);
      if (!a || !b || !a.outputs.some(port => port.id === operation.sourceHandle) || !b.inputs.some(port => port.id === operation.targetHandle)) throw new WorkflowError('EDIT_INVALID', '连接节点或端口不存在');
      workflow.edges.push({ id: `edge-${crypto.randomUUID()}`, source: a.id, sourceHandle: operation.sourceHandle, target: b.id, targetHandle: operation.targetHandle }); changes.push(`连接 ${a.data.label}.${operation.sourceHandle} → ${b.data.label}.${operation.targetHandle}`);
    } else if (type === 'disconnect') {
      const length = workflow.edges.length; workflow.edges = workflow.edges.filter(edge => edge.id !== operation.edgeId); if (length === workflow.edges.length) throw new WorkflowError('EDIT_INVALID', `连接不存在：${operation.edgeId}`); changes.push(`删除连接 ${operation.edgeId}`);
    } else if (type === 'move_node') {
      const node = byId(operation.id); if (!node) throw new WorkflowError('EDIT_INVALID', `节点不存在：${operation.id}`); node.position = { x: Number(operation.x), y: Number(operation.y) }; changes.push(`移动节点 ${node.data.label}`);
    } else if (type === 'rename_workflow') { workflow.name = String(operation.name || '').trim(); changes.push(`工作流重命名为「${workflow.name}」`); }
    else throw new WorkflowError('EDIT_INVALID', `未知编辑操作：${type}`);
  }
  validateGraph(workflow);
  return { workflow, changes };
}

module.exports = { catalog, rules, safeSnapshot, applyOperations };
