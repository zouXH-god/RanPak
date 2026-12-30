const assert = require('assert');
const { AiWorkflowService, validateGraph, validateText, renderTemplate } = require('../services/ai-workflow');
const { catalog, applyOperations } = require('../services/ai-workflow/editor');
const { WorkflowEditMcpManager } = require('../services/ai-workflow/edit-mcp');

class MemoryStore {
  constructor() { this.values = new Map(); }
  key(type, id) { return `${type}:${id}`; }
  put(type, id, value) { this.values.set(this.key(type, id), JSON.parse(JSON.stringify(value))); }
  get(type, id) { return this.values.get(this.key(type, id)) || null; }
  remove(type, id) { this.values.delete(this.key(type, id)); }
  list(type) { return [...this.values].filter(([key]) => key.startsWith(`${type}:`)).map(([key, value]) => ({ entity_id: key.slice(type.length + 1), value })); }
}

function node(id, type, config, inputs = [], outputs = [{ id: 'output', type: 'any' }]) {
  return { id, type, position: { x: 0, y: 0 }, inputs, outputs, data: { label: id, config } };
}

(async () => {
  const valid = { schemaVersion: 1, id: 'wf-test', name: 'test', nodes: [node('a', 'input-text', { value: '{"ok":true}' }), node('b', 'validate', { mode: 'json', schema: { type: 'object', required: ['ok'] } }, [{ id: 'input', type: 'any' }])], edges: [{ id: 'e', source: 'a', sourceHandle: 'output', target: 'b', targetHandle: 'input' }] };
  assert.equal(validateGraph(valid).id, 'wf-test');
  assert.throws(() => validateGraph({ ...valid, edges: [...valid.edges, { id: 'cycle', source: 'b', target: 'a' }] }), /环路/);
  assert.deepEqual(validateText({ mode: 'regex', pattern: 'id=(?<id>\\d+)' }, 'id=42').output, { id: '42' });
  assert.deepEqual(validateText({ mode: 'json', schema: { type: 'object', required: ['ok'] } }, '{"ok":true}').output, { ok: true });
  assert.throws(() => validateText({ mode: 'json', schema: { type: 'number' } }, '"bad"'), /must be number/);
  assert.equal(renderTemplate('/users/{{payload.user.id}}', { payload: { user: { id: 42 } } }), '/users/42');
  assert.deepEqual(renderTemplate({ enabled: '{{payload.enabled}}', first: '{{payload.items[0]}}' }, { payload: { enabled: true, items: [{ id: 1 }] } }), { enabled: true, first: { id: 1 } });
  assert(catalog().some(item => item.type === 'http-request'));
  const edited = applyOperations(valid, [{ op: 'add_node', type: 'output-text', id: 'out' }, { op: 'connect', source: 'a', sourceHandle: 'output', target: 'out', targetHandle: 'input' }]);
  assert.equal(edited.workflow.nodes.length, 3);
  assert.throws(() => applyOperations(valid, [{ op: 'connect', source: 'b', sourceHandle: 'output', target: 'a', targetHandle: 'output' }]), /连接节点或端口不存在/);
  const manager = new WorkflowEditMcpManager();
  const bridge = await manager.create(valid);
  assert(bridge.url.startsWith('http://127.0.0.1:'));
  assert.equal(manager.get(bridge.id).workflow.id, valid.id);
  manager.close(bridge.id);

  const events = [], store = new MemoryStore();
  const service = new AiWorkflowService({ store, runtimeRoot: process.env.TEMP || process.cwd(), emit: (name, payload) => events.push({ name, payload }) });
  service.saveWorkflow(valid);
  const chat = service.saveEditChat({ workflowId: valid.id, title: '测试会话', messages: [{ role: 'user', content: '新增文本节点' }, { role: 'assistant', content: '已生成提案', changes: ['新增文本节点'] }] });
  assert.equal(service.listEditChats(valid.id)[0].messages.length, 2);
  service.deleteEditChat(chat.id);
  assert.equal(service.listEditChats(valid.id).length, 0);
  const run = await service.run('wf-test');
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.nodes.b.output.output, { ok: true });
  assert(events.some(event => event.name === 'node-status' && event.payload.status === 'succeeded'));
  console.log('ai-workflow tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
