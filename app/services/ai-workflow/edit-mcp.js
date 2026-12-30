const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpExpressApp } = require('../mcp-http');
const { z } = require('zod');
const { catalog, rules, safeSnapshot, applyOperations } = require('./editor');
const { WorkflowError, generateText } = require('./index');

function result(value) { return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }; }
function parseProposal(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed; try { parsed = JSON.parse(cleaned); } catch { throw new WorkflowError('EDIT_MODEL_RESPONSE', 'AI 未返回有效的 JSON 修改方案'); }
  if (!Array.isArray(parsed.operations)) throw new WorkflowError('EDIT_MODEL_RESPONSE', 'AI 修改方案缺少 operations 数组');
  return parsed;
}

class WorkflowEditMcpManager {
  constructor() { this.sessions = new Map(); }
  async create(workflow) {
    const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
    const session = { id, token, workflow: safeSnapshot(workflow), proposal: null, createdAt: Date.now() };
    const makeServer = () => {
        const mcp = new McpServer({ name: 'ranpak-ai-workflow-editor', version: '1.0.0' });
        mcp.registerTool('list_nodes', { description: '列出 RanPak AI 工作流可用节点、输入输出端口及默认配置。', annotations: { readOnlyHint: true } }, async () => result(catalog()));
        mcp.registerTool('editing_rules', { description: '读取画布编辑操作协议、端口兼容规则及限制。', annotations: { readOnlyHint: true } }, async () => result(rules()));
        mcp.registerTool('canvas_state', { description: '读取本次会话绑定的当前画布快照，包括节点、连线、配置和位置。', annotations: { readOnlyHint: true } }, async () => result(session.workflow));
        mcp.registerTool('propose_changes', { description: '提交对当前画布的修改操作，仅生成待确认的预览，不直接写入或执行工作流。', inputSchema: { operations: z.array(z.record(z.any())).max(100), summary: z.string().optional() } }, async ({ operations, summary }) => {
          try { session.proposal = { ...applyOperations(session.workflow, operations), summary: summary || '' }; return result({ accepted: true, summary: session.proposal.summary, changes: session.proposal.changes }); }
          catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
        });
        return mcp;
    };
    const mcp = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
    await mcp.connect(transport);
    const app = createMcpExpressApp({ host: '127.0.0.1' });
    const authorize = (req, res, next) => req.headers.authorization === `Bearer ${token}` ? next() : res.status(401).json({ error: 'Unauthorized' });
    app.all('/mcp', authorize, async (req, res) => { const requestServer = makeServer(); const requestTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }); res.on('close', () => requestServer.close().catch(() => {})); try { await requestServer.connect(requestTransport); await requestTransport.handleRequest(req, res, req.body); } catch (error) { if (!res.headersSent) res.status(500).json({ error: error.message }); } });
    const server = await new Promise((resolve, reject) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); instance.once('error', reject); });
    Object.assign(session, { mcp, transport, server }); this.sessions.set(id, session);
    return { id, url: `http://127.0.0.1:${server.address().port}/mcp`, token };
  }
  get(id) { const session = this.sessions.get(id); if (!session) throw new WorkflowError('EDIT_SESSION', 'AI 编辑会话不存在或已关闭'); return session; }
  update(id, workflow) { const session = this.get(id); session.workflow = safeSnapshot(workflow); session.proposal = null; return session.workflow; }
  proposal(id) { return this.get(id).proposal; }
  close(id) { const session = this.sessions.get(id); if (!session) return false; this.sessions.delete(id); session.server.close(); session.transport.close?.(); session.mcp.close?.(); return true; }
  closeAll() { for (const id of this.sessions.keys()) this.close(id); }
  async plan(id, request, provider, history = []) {
    const session = this.get(id);
    if (!String(request || '').trim()) throw new WorkflowError('EDIT_REQUEST', '请输入要修改画布的要求');
    const turns = Array.isArray(history) ? history.slice(-20).map(message => `${message.role === 'assistant' ? '助手' : '用户'}：${String(message.content || '').slice(0, 3000)}`).join('\n') : '';
    const prompt = ['你是 RanPak AI 工作流画布编辑器。你只能提出画布结构与节点配置修改，不执行工作流，不调用 HTTP、Python 或媒体生成。', '下面是 MCP 工具 list_nodes、editing_rules、canvas_state 所提供的真实数据。必须按这些信息编辑。', `节点目录：${JSON.stringify(catalog())}`, `规则：${JSON.stringify(rules())}`, `画布状态：${JSON.stringify(session.workflow)}`, `当前会话之前的对话（仅用来理解上下文，画布状态以上面的最新快照为准）：\n${turns}`, `用户本轮要求：${request}`, '只返回 JSON 对象，格式为 {"summary":"简短说明","operations":[{"op":"add_node",...}]}。不要 Markdown。新增节点请指定唯一 id，以便后续 connect 引用。保留用户未要求改动的节点。'].join('\n\n');
    const response = await generateText(provider, { model: provider.model, maxTokens: 8192, temperature: 0.1 }, prompt, [], new AbortController().signal);
    const parsed = parseProposal(response.output);
    session.proposal = { ...applyOperations(session.workflow, parsed.operations), summary: String(parsed.summary || ''), operations: parsed.operations };
    return session.proposal;
  }
}

module.exports = { WorkflowEditMcpManager, parseProposal };
