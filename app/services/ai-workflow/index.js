const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Ajv = require('ajv');

const PORT_TYPES = new Set(['text', 'json', 'image', 'video', 'file', 'any']);
const NODE_STATES = new Set(['pending', 'running', 'succeeded', 'failed', 'cancelled', 'skipped']);
const activeRuns = new Map();

class WorkflowError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function id(prefix = '') { return `${prefix}${crypto.randomUUID()}`; }
function ok(data) { return { ok: true, data }; }
function fail(error) { return { ok: false, error: error?.message || String(error), code: error?.code || 'INTERNAL_ERROR', details: error?.details }; }
function safeName(value) { return String(value || 'artifact').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100); }

function normalizeWorkflow(input = {}) {
  const workflow = clone(input);
  workflow.schemaVersion = 1;
  workflow.id = String(workflow.id || id('wf-'));
  workflow.name = String(workflow.name || '未命名工作流').slice(0, 120);
  workflow.version = Number(workflow.version || 1);
  workflow.nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  workflow.edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  workflow.settings = { concurrency: 3, retentionDays: 30, maxStorageGB: 10, ...(workflow.settings || {}) };
  workflow.pythonDependencies = Array.isArray(workflow.pythonDependencies) ? workflow.pythonDependencies.map(String) : [];
  return workflow;
}

function validateGraph(input) {
  const workflow = normalizeWorkflow(input);
  const nodes = new Map();
  for (const node of workflow.nodes) {
    if (!node?.id || nodes.has(node.id)) throw new WorkflowError('GRAPH_INVALID', '节点 ID 缺失或重复');
    nodes.set(node.id, node);
    for (const port of [...(node.inputs || []), ...(node.outputs || [])]) {
      if (!PORT_TYPES.has(port.type || 'any')) throw new WorkflowError('GRAPH_INVALID', `节点「${node.data?.label || node.id}」包含未知端口类型`);
    }
  }
  const pairs = new Set();
  const adjacency = new Map([...nodes.keys()].map(key => [key, []]));
  for (const edge of workflow.edges) {
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) throw new WorkflowError('GRAPH_INVALID', '连线指向不存在的节点');
    if (edge.source === edge.target) throw new WorkflowError('GRAPH_CYCLE', '不允许节点连接自身');
    const pair = `${edge.source}|${edge.sourceHandle || ''}|${edge.target}|${edge.targetHandle || ''}`;
    if (pairs.has(pair)) throw new WorkflowError('GRAPH_DUPLICATE_EDGE', '不允许重复连线');
    pairs.add(pair); adjacency.get(edge.source).push(edge.target);
    const sourcePort = (nodes.get(edge.source).outputs || []).find(p => p.id === edge.sourceHandle);
    const targetPort = (nodes.get(edge.target).inputs || []).find(p => p.id === edge.targetHandle);
    if (sourcePort && targetPort && sourcePort.type !== 'any' && targetPort.type !== 'any' && sourcePort.type !== targetPort.type) {
      throw new WorkflowError('PORT_TYPE_MISMATCH', `${sourcePort.type} 不能连接到 ${targetPort.type}`);
    }
  }
  const visiting = new Set(), visited = new Set();
  function visit(nodeId) {
    if (visiting.has(nodeId)) throw new WorkflowError('GRAPH_CYCLE', '工作流中存在环路');
    if (visited.has(nodeId)) return;
    visiting.add(nodeId); for (const next of adjacency.get(nodeId)) visit(next); visiting.delete(nodeId); visited.add(nodeId);
  }
  for (const nodeId of nodes.keys()) visit(nodeId);
  return workflow;
}

function collectInputs(node, workflow, results) {
  const inputs = {};
  for (const edge of workflow.edges.filter(item => item.target === node.id)) {
    const value = results.get(edge.source)?.output?.[edge.sourceHandle || 'output'];
    const key = edge.targetHandle || 'input';
    if (inputs[key] === undefined) inputs[key] = value;
    else inputs[key] = Array.isArray(inputs[key]) ? [...inputs[key], value] : [inputs[key], value];
  }
  return inputs;
}

function firstInput(inputs) { return inputs.input ?? inputs.prompt ?? inputs.text ?? Object.values(inputs)[0]; }
function asList(value) { return value == null ? [] : Array.isArray(value) ? value.flat(Infinity).filter(item => item != null) : [value]; }
function textPrompt(inputs) { return asList(inputs.prompt ?? inputs.text ?? inputs.input).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n\n'); }
function templatePath(source, expression) {
  const parts = String(expression).trim().replace(/\[(?:"([^"]+)"|'([^']+)'|(\d+))\]/g, (_match, quoted, single, index) => `.${quoted ?? single ?? index}`).split('.').filter(Boolean);
  let value = source;
  for (const part of parts) { if (value == null || !Object.prototype.hasOwnProperty.call(Object(value), part)) return undefined; value = value[part]; }
  return value;
}
function renderTemplate(value, inputs) {
  if (Array.isArray(value)) return value.map(item => renderTemplate(item, inputs));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTemplate(item, inputs)]));
  if (typeof value !== 'string') return value;
  const exact = value.match(/^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/);
  if (exact) { const resolved = templatePath(inputs, exact[1]); return resolved === undefined ? '' : resolved; }
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, expression) => { const resolved = templatePath(inputs, expression); return resolved == null ? '' : typeof resolved === 'string' ? resolved : JSON.stringify(resolved); });
}
function imageMime(filePath) { const ext = path.extname(filePath).toLowerCase(); return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'; }
async function imageData(value) {
  const source = String(value || '');
  if (/^data:image\//i.test(source)) { const [head, data] = source.split(',', 2); return { dataUrl: source, mimeType: head.match(/^data:([^;]+)/i)?.[1] || 'image/png', base64: data || '' }; }
  if (/^https?:/i.test(source)) return { dataUrl: source, url: source };
  const buffer = await fsp.readFile(source); const mimeType = imageMime(source), base64 = buffer.toString('base64');
  return { dataUrl: `data:${mimeType};base64,${base64}`, mimeType, base64 };
}

async function requestJson(url, options, signal) {
  const response = await fetch(url, { ...options, signal });
  const raw = await response.text();
  let data; try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403 ? 'PROVIDER_AUTH' : response.status === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR';
    throw new WorkflowError(code, data?.error?.message || data?.message || `接口请求失败 (${response.status})`, { status: response.status });
  }
  return { data, headers: response.headers, status: response.status };
}

function providerHeaders(provider) {
  const custom = provider.headers && typeof provider.headers === 'object' ? provider.headers : {};
  if (provider.protocol === 'anthropic') return { 'content-type': 'application/json', 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01', ...custom };
  if (provider.protocol === 'gemini') return { 'content-type': 'application/json', ...custom };
  return { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}`, ...custom };
}

async function generateText(provider, config, prompt, images, signal) {
  const base = String(provider.baseUrl || '').replace(/\/$/, '');
  const model = config.model || provider.model;
  if (!base || !model) throw new WorkflowError('PROVIDER_CONFIG', 'Provider 地址或模型未配置');
  const imageParts = await Promise.all(asList(images).map(imageData));
  if (provider.protocol === 'anthropic') {
    const content = [...imageParts.map(image => image.url ? { type: 'image', source: { type: 'url', url: image.url } } : { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } }), { type: 'text', text: String(prompt || '') }];
    const { data } = await requestJson(`${base}/v1/messages`, { method: 'POST', headers: providerHeaders(provider), body: JSON.stringify({ model, max_tokens: config.maxTokens || 2048, messages: [{ role: 'user', content }], ...(config.advanced || {}) }) }, signal);
    return { output: data.content?.map(item => item.text || '').join('') || '', usage: data.usage, raw: data };
  }
  if (provider.protocol === 'gemini') {
    const key = encodeURIComponent(provider.apiKey || '');
    const parts = [{ text: String(prompt || '') }, ...imageParts.map(image => image.url ? { file_data: { mime_type: 'image/*', file_uri: image.url } } : { inline_data: { mime_type: image.mimeType, data: image.base64 } })];
    const { data } = await requestJson(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${key}`, { method: 'POST', headers: providerHeaders(provider), body: JSON.stringify({ contents: [{ parts }], generationConfig: config.advanced || {} }) }, signal);
    return { output: data.candidates?.[0]?.content?.parts?.map(item => item.text || '').join('') || '', usage: data.usageMetadata, raw: data };
  }
  if (config.apiStyle === 'responses') {
    const content = [{ type: 'input_text', text: String(prompt || '') }, ...imageParts.map(image => ({ type: 'input_image', image_url: image.dataUrl }))];
    const { data } = await requestJson(`${base}/v1/responses`, { method: 'POST', headers: providerHeaders(provider), body: JSON.stringify({ model, input: [{ role: 'user', content }], max_output_tokens: config.maxTokens, ...(config.advanced || {}) }) }, signal);
    const text = data.output_text || data.output?.flatMap(item => item.content || []).map(item => item.text || '').join('') || '';
    return { output: text, usage: data.usage, raw: data };
  }
  const content = imageParts.length ? [{ type: 'text', text: String(prompt || '') }, ...imageParts.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } }))] : String(prompt || '');
  const { data } = await requestJson(`${base}/v1/chat/completions`, { method: 'POST', headers: providerHeaders(provider), body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: config.temperature, max_tokens: config.maxTokens, ...(config.advanced || {}) }) }, signal);
  return { output: data.choices?.[0]?.message?.content ?? data.output_text ?? '', usage: data.usage, raw: data };
}

async function materializeMedia(value, destination, signal) {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  if (Buffer.isBuffer(value)) await fsp.writeFile(destination, value);
  else if (/^data:/i.test(String(value))) await fsp.writeFile(destination, Buffer.from(String(value).split(',')[1] || '', 'base64'));
  else if (/^https?:/i.test(String(value))) {
    const response = await fetch(value, { signal }); if (!response.ok) throw new WorkflowError('PROVIDER_ERROR', `媒体下载失败 (${response.status})`);
    await fsp.writeFile(destination, Buffer.from(await response.arrayBuffer()));
  } else throw new WorkflowError('PROVIDER_ERROR', '接口响应中没有可识别的媒体内容');
  return destination;
}

function findMedia(data) {
  const inline = data?.candidates?.[0]?.content?.parts?.find(part => part.inlineData || part.inline_data);
  const inlineData = inline?.inlineData || inline?.inline_data;
  return data?.data?.[0]?.url || data?.data?.[0]?.b64_json && `data:application/octet-stream;base64,${data.data[0].b64_json}` || data?.url || data?.output?.[0]?.url || data?.artifacts?.[0]?.url || inlineData?.data && `data:${inlineData.mimeType || inlineData.mime_type || 'application/octet-stream'};base64,${inlineData.data}`;
}

async function generateMedia(kind, provider, config, prompt, images, artifactDir, signal, emit) {
  const base = String(provider.baseUrl || '').replace(/\/$/, '');
  if (provider.protocol === 'anthropic') throw new WorkflowError('PROVIDER_CONFIG', 'Anthropic Messages 协议不支持图片或视频生成');
  const endpoint = config.endpoint || (kind === 'image' ? '/v1/images/generations' : '/v1/videos/generations');
  const geminiKey = provider.protocol === 'gemini' ? `${endpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(provider.apiKey || '')}` : '';
  const imageParts = await Promise.all(asList(images).map(imageData));
  const { data } = await requestJson(`${base}${endpoint}${geminiKey}`, { method: 'POST', headers: providerHeaders(provider), body: JSON.stringify({ model: config.model || provider.model, prompt: String(prompt || ''), images: imageParts.map(image => image.dataUrl), ...(config.advanced || {}) }) }, signal);
  let response = data;
  if (!findMedia(response) && (data.id || data.task_id)) {
    const taskId = data.id || data.task_id; const poll = config.pollEndpoint || `${endpoint}/${taskId}`;
    for (let attempt = 0; attempt < (config.maxPolls || 120); attempt++) {
      await new Promise((resolve, reject) => { const timer = setTimeout(resolve, config.pollIntervalMs || 3000); signal.addEventListener('abort', () => { clearTimeout(timer); reject(new WorkflowError('CANCELLED', '运行已取消')); }, { once: true }); });
      emit('provider-progress', { progress: Math.min(95, attempt + 1), taskId });
      response = (await requestJson(`${base}${poll.startsWith('/') ? poll : `/${poll}`}`, { headers: providerHeaders(provider) }, signal)).data;
      if (findMedia(response)) break;
      if (['failed', 'error', 'cancelled'].includes(String(response.status).toLowerCase())) throw new WorkflowError('PROVIDER_ERROR', response.error || '媒体生成失败');
    }
  }
  const media = findMedia(response); if (!media) throw new WorkflowError('PROVIDER_TIMEOUT', '等待媒体生成结果超时');
  const ext = kind === 'image' ? (config.format || 'png') : (config.format || 'mp4');
  const filePath = await materializeMedia(media, path.join(artifactDir, `${safeName(config.fileName || kind)}.${ext}`), signal);
  return { output: filePath, raw: response };
}

async function executeHttp(config, inputs, context) {
  const url = String(renderTemplate(config.url || '', inputs)).trim();
  if (!/^https?:\/\//i.test(url)) throw new WorkflowError('HTTP_CONFIG', 'HTTP 请求地址必须以 http:// 或 https:// 开头');
  let headerTemplate = config.headers || {};
  if (typeof headerTemplate === 'string') { try { headerTemplate = JSON.parse(headerTemplate || '{}'); } catch (error) { throw new WorkflowError('HTTP_CONFIG', `请求头 JSON 无效：${error.message}`); } }
  const headers = renderTemplate(headerTemplate, inputs); const bodyType = config.bodyType || 'none'; let body;
  if (!['GET', 'HEAD'].includes(String(config.method || 'GET').toUpperCase()) && bodyType !== 'none') {
    if (bodyType === 'json') {
      let template = config.body || {};
      if (typeof template === 'string') { try { template = JSON.parse(template || '{}'); } catch (error) { throw new WorkflowError('HTTP_CONFIG', `请求体 JSON 无效：${error.message}`); } }
      body = JSON.stringify(renderTemplate(template, inputs)); if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    } else if (bodyType === 'form') {
      let template; try { template = typeof config.body === 'string' ? JSON.parse(config.body || '{}') : config.body; } catch (error) { throw new WorkflowError('HTTP_CONFIG', `表单 JSON 无效：${error.message}`); }
      body = new URLSearchParams(Object.entries(renderTemplate(template || {}, inputs)).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])).toString(); if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
    } else body = String(renderTemplate(config.body || '', inputs));
  }
  let response;
  try { response = await fetch(url, { method: String(config.method || 'GET').toUpperCase(), headers, body, signal: context.signal }); }
  catch (error) { if (error.name === 'AbortError') throw new WorkflowError('CANCELLED', 'HTTP 请求已取消'); throw new WorkflowError('HTTP_ERROR', error.message); }
  if (!response.ok && config.allowHttpErrors !== true) throw new WorkflowError('HTTP_ERROR', `HTTP ${response.status} ${response.statusText}`, { status: response.status });
  const responseType = config.responseType || 'text'; let output;
  if (responseType === 'json') { try { output = await response.json(); } catch (error) { throw new WorkflowError('HTTP_RESPONSE', `响应不是有效 JSON：${error.message}`); } }
  else if (responseType === 'text') output = await response.text();
  else {
    const contentDisposition = response.headers.get('content-disposition') || '', encodedName = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1], plainName = contentDisposition.match(/filename="?([^";]+)"?/i)?.[1];
    const fallbackExt = responseType === 'image' ? 'png' : responseType === 'video' ? 'mp4' : 'bin';
    const fileName = safeName(encodedName ? decodeURIComponent(encodedName) : plainName || config.fileName || `response.${fallbackExt}`);
    const destination = path.join(context.artifactDir, fileName); await fsp.mkdir(context.artifactDir, { recursive: true }); await fsp.writeFile(destination, Buffer.from(await response.arrayBuffer())); output = destination;
  }
  return { output, status: response.status, headers: Object.fromEntries(response.headers.entries()) };
}

function validateText(config, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (config.mode === 'json') {
    let parsed; try { parsed = JSON.parse(text); } catch (error) { throw new WorkflowError('VALIDATION_ERROR', `JSON 解析失败：${error.message}`); }
    if (config.schema) {
      let schema; try { schema = typeof config.schema === 'string' ? JSON.parse(config.schema) : config.schema; } catch (error) { throw new WorkflowError('VALIDATION_ERROR', `JSON Schema 无效：${error.message}`); }
      const ajv = new Ajv({ allErrors: true, strict: false }); const check = ajv.compile(schema);
      if (!check(parsed)) throw new WorkflowError('VALIDATION_ERROR', ajv.errorsText(check.errors, { separator: '; ' }), check.errors);
    }
    return { output: parsed };
  }
  let regex; try { regex = new RegExp(config.pattern || '', config.flags || ''); } catch (error) { throw new WorkflowError('VALIDATION_ERROR', `正则表达式无效：${error.message}`); }
  const match = regex.exec(text); if (!match || (config.fullMatch && match[0] !== text)) throw new WorkflowError('VALIDATION_ERROR', '文本未通过正则校验');
  return { output: config.extract === false ? text : (match.groups || (match.length > 1 ? match.slice(1) : match[0])) };
}

function pythonExecutable(config, workflowId) {
  const root = path.join(process.env.RAN_PAK_RUNTIME_DIR, 'ai-workflow', 'venvs', safeName(workflowId));
  return config.useVenv === false ? config.pythonPath : path.join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

async function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true });
    let stdout = '', stderr = '', settled = false; const limit = options.limit || 1024 * 1024;
    const stop = () => { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); else child.kill('SIGKILL'); };
    const timer = setTimeout(() => { stop(); reject(new WorkflowError('PYTHON_TIMEOUT', 'Python 节点执行超时')); }, options.timeout || 60000);
    options.signal?.addEventListener('abort', () => { stop(); reject(new WorkflowError('CANCELLED', '运行已取消')); }, { once: true });
    const append = (target, chunk) => { const next = target + chunk.toString(); if (next.length > limit) { stop(); throw new WorkflowError('PYTHON_OUTPUT_LIMIT', 'Python 输出超过限制'); } return next; };
    child.stdout.on('data', chunk => { try { stdout = append(stdout, chunk); options.onLog?.('stdout', chunk.toString()); } catch (e) { reject(e); } });
    child.stderr.on('data', chunk => { try { stderr = append(stderr, chunk); options.onLog?.('stderr', chunk.toString()); } catch (e) { reject(e); } });
    child.on('error', error => { clearTimeout(timer); if (!settled) { settled = true; reject(new WorkflowError('PYTHON_ERROR', error.message)); } });
    child.on('close', code => { clearTimeout(timer); if (settled) return; settled = true; code === 0 ? resolve({ stdout, stderr }) : reject(new WorkflowError('PYTHON_ERROR', stderr || `Python 退出码 ${code}`)); });
  });
}

async function runPython(node, inputs, context) {
  const cwd = path.join(context.artifactDir, 'python'); await fsp.mkdir(cwd, { recursive: true });
  await fsp.writeFile(path.join(cwd, 'input.json'), JSON.stringify(inputs, null, 2));
  const wrapper = `import json, pathlib\ninputs=json.loads(pathlib.Path('input.json').read_text(encoding='utf-8'))\nresult=None\n${String(node.data?.config?.code || '').split('\n').map(line => line ? line : '').join('\n')}\nif result is not None: print(json.dumps(result, ensure_ascii=False))\n`;
  await fsp.writeFile(path.join(cwd, 'node.py'), wrapper);
  const executable = pythonExecutable({ pythonPath: context.pythonPath, useVenv: node.data?.config?.useVenv }, context.workflow.id);
  if (!executable || !fs.existsSync(executable)) throw new WorkflowError('PYTHON_NOT_FOUND', '未找到 Python 或工作流虚拟环境，请先在设置中检测并准备环境');
  const result = await runCommand(executable, ['-I', 'node.py'], { cwd, timeout: Number(node.data?.config?.timeoutMs || 60000), signal: context.signal, env: { PATH: path.dirname(executable), SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PYTHONIOENCODING: 'utf-8', TEMP: cwd, TMP: cwd }, onLog: (stream, message) => context.emit('node-log', { stream, message }) });
  const lines = result.stdout.trim().split(/\r?\n/); let output = lines.at(-1) || '';
  try { output = JSON.parse(output); } catch {}
  return { output };
}

async function executeNode(node, inputs, context) {
  const config = node.data?.config || {}; const value = firstInput(inputs);
  if (node.type?.startsWith('input-')) return { output: node.type === 'input-text' ? (config.value ?? '') : (config.path || config.value || '') };
  if (node.type === 'validate') return validateText(config, value);
  if (node.type === 'python') return runPython(node, inputs, context);
  if (node.type === 'http-request') return executeHttp(config, inputs, context);
  if (node.type?.startsWith('output-')) return { output: value };
  if (node.type?.startsWith('ai-')) {
    const provider = context.store.get('ai_provider', config.providerId); if (!provider) throw new WorkflowError('PROVIDER_CONFIG', '请选择有效的 Provider');
    if (node.type === 'ai-text') {
      const prompt = textPrompt(inputs), images = asList(inputs.images);
      let generated = await generateText(provider, config, prompt, images, context.signal);
      for (let attempt = 0; config.validation && attempt <= Math.min(3, Number(config.repairAttempts || 0)); attempt++) {
        try { validateText(config.validation, generated.output); break; } catch (error) { if (attempt >= Number(config.repairAttempts || 0)) throw error; generated = await generateText(provider, config, `${prompt}\n\n上次输出未通过校验：${error.message}\n请只返回修复后的结果。`, images, context.signal); }
      }
      return generated;
    }
    return generateMedia(node.type === 'ai-image' ? 'image' : 'video', provider, config, textPrompt(inputs), asList(inputs.images), context.artifactDir, context.signal, context.emit);
  }
  throw new WorkflowError('NODE_UNSUPPORTED', `不支持的节点类型：${node.type}`);
}

class AiWorkflowService {
  constructor({ store, runtimeRoot, emit = () => {} }) { this.store = store; this.root = path.join(runtimeRoot, 'ai-workflow'); this.emitGlobal = emit; fs.mkdirSync(this.root, { recursive: true }); }
  listWorkflows() { return this.store.list('ai_workflow').map(row => row.value); }
  getWorkflow(workflowId) { return this.store.get('ai_workflow', workflowId); }
  saveWorkflow(value) { const workflow = validateGraph(value); workflow.updatedAt = new Date().toISOString(); this.store.put('ai_workflow', workflow.id, workflow); return workflow; }
  deleteWorkflow(workflowId) { this.store.remove('ai_workflow', workflowId); }
  listProviders() { return this.store.list('ai_provider').map(row => ({ ...row.value, apiKey: row.value.apiKey ? '••••••••' : '' })); }
  getProvider(providerId) { return this.store.get('ai_provider', providerId); }
  saveProvider(input) { const current = input.id ? this.store.get('ai_provider', input.id) : null; const provider = { ...current, ...clone(input), id: input.id || id('provider-') }; if (provider.apiKey === '••••••••') provider.apiKey = current?.apiKey || ''; this.store.put('ai_provider', provider.id, provider); return { ...provider, apiKey: provider.apiKey ? '••••••••' : '' }; }
  deleteProvider(providerId) { this.store.remove('ai_provider', providerId); }
  async testProvider(providerId) { const provider = this.getProvider(providerId); if (!provider) throw new WorkflowError('PROVIDER_CONFIG', 'Provider 不存在'); return generateText(provider, { model: provider.model, maxTokens: 8 }, '只回复 OK', [], new AbortController().signal); }
  settings() { return this.store.get('app_config', 'ai_workflow') || { pythonPath: '', retentionDays: 30, maxStorageGB: 10 }; }
  saveSettings(input) { const value = { ...this.settings(), ...clone(input) }; this.store.put('app_config', 'ai_workflow', value); return value; }
  async detectPython(pythonPath) { const result = await runCommand(pythonPath, ['--version'], { timeout: 10000, env: process.env }); return { path: pythonPath, version: (result.stdout || result.stderr).trim() }; }
  async prepareEnvironment(workflowId) { const workflow = this.getWorkflow(workflowId); if (!workflow) throw new WorkflowError('NOT_FOUND', '工作流不存在'); const settings = this.settings(); await this.detectPython(settings.pythonPath); const venvRoot = path.join(this.root, 'venvs', safeName(workflowId)); await fsp.rm(venvRoot, { recursive: true, force: true }); await runCommand(settings.pythonPath, ['-m', 'venv', venvRoot], { timeout: 120000, env: process.env }); const executable = pythonExecutable({ pythonPath: settings.pythonPath }, workflowId); if (workflow.pythonDependencies.length) await runCommand(executable, ['-m', 'pip', 'install', ...workflow.pythonDependencies], { timeout: 600000, env: process.env, limit: 4 * 1024 * 1024 }); return { executable, dependencies: workflow.pythonDependencies }; }
  listRuns(workflowId) { return this.store.list('ai_workflow_run').map(row => row.value).filter(run => !workflowId || run.workflowId === workflowId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  listEditChats(workflowId) { return this.store.list('ai_workflow_edit_chat').map(row => row.value).filter(chat => chat.workflowId === workflowId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  saveEditChat(input) {
    if (!input?.workflowId || !this.getWorkflow(input.workflowId)) throw new WorkflowError('EDIT_CHAT', '编辑会话对应的工作流不存在');
    const chat = { id: String(input.id || id('chat-')), workflowId: String(input.workflowId), title: String(input.title || '新会话').slice(0, 80), messages: Array.isArray(input.messages) ? input.messages.slice(-100).map(message => ({ id: String(message.id || id('msg-')), role: message.role === 'assistant' ? 'assistant' : 'user', content: String(message.content || '').slice(0, 20000), createdAt: String(message.createdAt || new Date().toISOString()), changes: Array.isArray(message.changes) ? message.changes.map(String).slice(0, 100) : [], applied: Boolean(message.applied) })) : [], updatedAt: new Date().toISOString() };
    this.store.put('ai_workflow_edit_chat', chat.id, chat); return chat;
  }
  deleteEditChat(chatId) { this.store.remove('ai_workflow_edit_chat', String(chatId)); }
  getRun(runId) { return this.store.get('ai_workflow_run', runId); }
  async run(workflowId, options = {}) {
    const source = this.getWorkflow(workflowId); if (!source) throw new WorkflowError('NOT_FOUND', '工作流不存在'); const workflow = validateGraph(source);
    const runId = id('run-'), controller = new AbortController(), startedAt = new Date().toISOString(); const run = { id: runId, workflowId, workflowName: workflow.name, snapshot: workflow, status: 'running', startedAt, nodes: {} };
    const emit = (event, payload) => this.emitGlobal(event, { runId, workflowId, ...payload }); activeRuns.set(runId, controller); this.store.put('ai_workflow_run', runId, run); emit('run-status', { status: 'running' });
    const results = new Map(), nodeMap = new Map(workflow.nodes.map(node => [node.id, node])); const selected = new Set(workflow.nodes.map(node => node.id));
    if (options.fromNodeId) { selected.clear(); const visit = current => { if (selected.has(current)) return; selected.add(current); workflow.edges.filter(edge => edge.source === current).forEach(edge => visit(edge.target)); }; visit(options.fromNodeId); }
    const artifactRoot = path.join(this.root, 'artifacts', safeName(workflowId), safeName(runId));
    try {
      const remaining = new Set([...selected]); const limit = Math.max(1, Math.min(16, Number(workflow.settings.concurrency || 3)));
      while (remaining.size) {
        if (controller.signal.aborted) throw new WorkflowError('CANCELLED', '运行已取消');
        const ready = [...remaining].filter(nodeId => workflow.edges.filter(e => e.target === nodeId && selected.has(e.source)).every(e => results.has(e.source)));
        if (!ready.length) throw new WorkflowError('GRAPH_INVALID', '工作流无法继续调度');
        for (let offset = 0; offset < ready.length; offset += limit) await Promise.all(ready.slice(offset, offset + limit).map(async nodeId => {
          remaining.delete(nodeId); const node = nodeMap.get(nodeId); const upstream = workflow.edges.filter(e => e.target === nodeId && selected.has(e.source)).map(e => results.get(e.source));
          if (upstream.some(item => item.status !== 'succeeded')) { const state = { status: 'skipped', error: '上游节点未成功' }; results.set(nodeId, state); run.nodes[nodeId] = state; emit('node-status', { nodeId, ...state }); return; }
          const started = Date.now(); emit('node-status', { nodeId, status: 'running' });
          try { const context = { store: this.store, workflow, signal: controller.signal, pythonPath: this.settings().pythonPath, artifactDir: path.join(artifactRoot, safeName(nodeId)), emit: (event, payload) => emit(event, { nodeId, ...payload }) }; const value = await executeNode(node, collectInputs(node, workflow, results), context); const state = { status: 'succeeded', output: { output: value.output }, usage: value.usage, durationMs: Date.now() - started }; results.set(nodeId, state); run.nodes[nodeId] = state; emit('node-output', { nodeId, output: state.output }); emit('node-status', { nodeId, ...state }); }
          catch (error) { const state = { status: error.code === 'CANCELLED' ? 'cancelled' : 'failed', error: error.message, code: error.code, durationMs: Date.now() - started }; results.set(nodeId, state); run.nodes[nodeId] = state; emit('node-status', { nodeId, ...state }); }
        }));
      }
      run.status = [...results.values()].some(item => item.status === 'failed') ? 'failed' : [...results.values()].some(item => item.status === 'cancelled') ? 'cancelled' : 'succeeded';
    } catch (error) { run.status = error.code === 'CANCELLED' ? 'cancelled' : 'failed'; run.error = error.message; }
    finally { run.finishedAt = new Date().toISOString(); this.store.put('ai_workflow_run', runId, run); activeRuns.delete(runId); emit('run-status', { status: run.status, error: run.error }); }
    return run;
  }
  async retry(runId, nodeId) { const previous = this.getRun(runId); if (!previous) throw new WorkflowError('NOT_FOUND', '运行记录不存在'); return this.run(previous.workflowId, { fromNodeId: nodeId }); }
  cancel(runId) { const controller = activeRuns.get(runId); if (!controller) return false; controller.abort(); return true; }
  async deleteRun(runId) { const run = this.getRun(runId); if (run) { const target = path.resolve(this.root, 'artifacts', safeName(run.workflowId), safeName(runId)); const allowed = path.resolve(this.root, 'artifacts') + path.sep; if (target.startsWith(allowed)) await fsp.rm(target, { recursive: true, force: true }); } this.store.remove('ai_workflow_run', runId); }
  async cleanup() {
    const settings = this.settings(), cutoff = Date.now() - Number(settings.retentionDays || 30) * 86400000, maxBytes = Number(settings.maxStorageGB || 10) * 1024 ** 3;
    let removed = 0, total = 0; const retained = [];
    for (const run of this.listRuns()) {
      if (Date.parse(run.finishedAt || run.startedAt) < cutoff) { await this.deleteRun(run.id); removed++; continue; }
      let bytes = 0;
      for (const state of Object.values(run.nodes || {})) for (const value of Object.values(state.output || {})) if (typeof value === 'string') { try { bytes += (await fsp.stat(value)).size; } catch {} }
      total += bytes; retained.push({ run, bytes });
    }
    for (const item of retained.reverse()) { if (total <= maxBytes) break; await this.deleteRun(item.run.id); total -= item.bytes; removed++; }
    return { removed, bytesRemaining: total };
  }
}

module.exports = { AiWorkflowService, WorkflowError, validateGraph, validateText, renderTemplate, executeNode, generateText, ok, fail, NODE_STATES, PORT_TYPES };
