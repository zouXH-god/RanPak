<template>
  <div class="mx-auto max-w-[1450px] space-y-6 p-6">
    <header><h1 class="text-2xl font-semibold text-gray-900">MCP 通道</h1><p class="mt-2 text-sm text-gray-600">统一管理 SSH、DNS、服务器组与工作流工具。把所需范围组合成一个通道，向其他 AI 会话分享一个信息链接。</p></header>
    <section class="rounded-xl border border-gray-200 bg-white p-5">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 class="text-lg font-semibold">创建通道</h2><el-button :disabled="sources.length >= 20" @click="addSource">添加工具范围</el-button></div>
      <el-form label-position="top">
        <el-form-item label="通道名称"><el-input v-model="name" maxlength="100" placeholder="例如：站点运维" /></el-form-item>
        <div v-for="(source,index) in sources" :key="source.key" class="mb-5 border-b border-gray-100 pb-5">
          <div class="mb-2 flex items-center justify-between"><span class="text-sm font-medium">工具范围 {{ index + 1 }}</span><el-button v-if="sources.length > 1" text type="danger" @click="sources.splice(index,1)">移除</el-button></div>
          <McpSourceFields v-model="sources[index]" :options="options" />
        </div>
        <el-form-item label="有效期">
          <el-radio-group v-model="lifetime"><el-radio-button value="hours">自定义时长</el-radio-button><el-radio-button value="date">指定时间</el-radio-button><el-radio-button value="forever">永久有效</el-radio-button></el-radio-group>
          <div v-if="lifetime === 'hours'" class="mt-3 w-full"><el-input-number v-model="hours" :min="1" :max="876000" :precision="0" /> 小时</div>
          <div v-if="lifetime === 'date'" class="mt-3 w-full"><el-date-picker v-model="until" type="datetime" placeholder="选择未来的到期时间" /></div>
        </el-form-item>
      </el-form>
      <el-button type="primary" :loading="creating" :disabled="!canCreate || loading" @click="create">创建并复制信息链接</el-button>
      <p class="mt-3 text-sm text-gray-600">链接内含通道访问权限。外部工具先读取链接，获得功能、参数和调用示例；仅限本机访问，授权加密保存，重启自动恢复。</p>
      <div v-if="infoUrl" class="mt-4 flex flex-wrap gap-2"><el-input v-model="infoUrl" readonly class="!w-full" aria-label="MCP 信息链接" /><el-button @click="copyLink">复制信息链接</el-button></div>
    </section>
    <section class="rounded-xl border border-gray-200 bg-white p-5">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 class="text-lg font-semibold">所有通道</h2><div><el-button :loading="loading" @click="refresh">刷新</el-button><el-button :loading="retrying" @click="retry">重试恢复</el-button></div></div>
      <el-table :data="channels" empty-text="暂无 MCP 通道，选择工具范围后创建">
        <el-table-column prop="name" label="名称" min-width="150"><template #default="{row}">{{ row.name }}<small v-if="row.temporary" class="block text-gray-500">应用会话临时通道</small></template></el-table-column>
        <el-table-column label="工具范围" min-width="230"><template #default="{row}"><div v-for="s in row.sources" :key="s.key">{{ sourceLabel(s) }}</div></template></el-table-column>
        <el-table-column label="有效期" min-width="165"><template #default="{row}">{{ expiryLabel(row.expiresAt) }}</template></el-table-column>
        <el-table-column label="状态" min-width="130"><template #default="{row}"><el-tag :type="row.status === 'running' ? 'success' : 'danger'">{{ row.status === 'running' ? '运行中' : '不可用' }}</el-tag><small v-if="row.error" class="block break-all text-red-600">{{ row.error }}</small></template></el-table-column>
        <el-table-column label="操作" width="300"><template #default="{row}"><div class="flex flex-wrap gap-2"><el-button size="small" @click="showInfo(row.id)">复制链接</el-button><el-button size="small" @click="inspect(row.id)">工具</el-button><el-button size="small" @click="editExpiry(row)">有效期</el-button><el-button v-if="row.sources.some(s => s.kind === 'workflow')" size="small" @click="showProposals(row.id)">修改提案</el-button><el-button size="small" type="danger" plain @click="revoke(row.id)">撤销</el-button></div></template></el-table-column>
      </el-table>
    </section>
    <el-dialog v-model="toolsVisible" title="通道工具" width="min(850px, 94vw)"><p v-if="!tools.length">暂无工具</p><div v-for="tool in tools" :key="tool.name" class="mb-4 border-b border-gray-100 pb-4"><strong class="break-all">{{ tool.name }}</strong><p class="my-2 text-sm text-gray-600">{{ tool.description }}</p><pre class="overflow-auto rounded-lg bg-gray-50 p-3 text-xs">{{ JSON.stringify(tool.inputSchema, null, 2) }}</pre></div></el-dialog>
    <el-dialog v-model="expiryVisible" title="修改通道有效期" width="min(520px, 94vw)"><el-switch v-model="editPermanent" active-text="永久有效" /><div v-if="!editPermanent" class="mt-4"><el-date-picker v-model="editUntil" type="datetime" placeholder="选择到期时间" /></div><template #footer><el-button @click="expiryVisible=false">取消</el-button><el-button type="primary" @click="saveExpiry">保存</el-button></template></el-dialog>
    <el-dialog v-model="proposalsVisible" title="工作流修改提案" width="min(820px, 94vw)"><div v-for="p in proposals" :key="p.key" class="mb-4"><strong>{{ p.name }}</strong><p v-if="!p.proposal" class="my-3 text-gray-600">暂无待确认提案</p><template v-else><p class="my-3">{{ p.proposal.summary }}</p><ul class="mb-3 list-disc pl-5"><li v-for="(change,index) in p.proposal.changes" :key="index">{{ change }}</li></ul><el-collapse><el-collapse-item title="查看完整修改后画布"><pre class="max-h-80 overflow-auto text-xs">{{ JSON.stringify(p.proposal.workflow, null, 2) }}</pre></el-collapse-item></el-collapse><el-button class="mt-3" type="primary" @click="applyProposal(p)">确认保存修改</el-button></template></div><p class="text-sm text-gray-600">只保存画布修改，不运行工作流。若工作流已被其他页面修改，需要重新创建通道。</p></el-dialog>
  </div>
</template>
<script setup>
import { computed, onActivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import McpSourceFields from '../components/McpSourceFields.vue'
const route = useRoute(), router = useRouter()
const options = ref({ profiles: [], folders: [], accounts: [], groups: [], workflows: [] })
const name = ref(''), sources = ref([]), channels = ref([]), infoUrl = ref('')
const loading = ref(false), retrying = ref(false), creating = ref(false), lifetime = ref('hours'), hours = ref(24), until = ref(null)
const toolsVisible = ref(false), tools = ref([]), expiryVisible = ref(false), editPermanent = ref(false), editUntil = ref(null), editingId = ref('')
const proposalsVisible = ref(false), proposals = ref([]), proposalChannelId = ref('')
const kinds = { ssh: 'SSH', dns: 'DNS', group: '服务器组', workflow: '工作流编辑' }
function addSource() { sources.value.push({ key: crypto.randomUUID(), kind: 'ssh', mode: 'profile', args: {} }) }
const canCreate = computed(() => sources.value.length && sources.value.every(s => s.kind === 'ssh' ? !!(s.mode === 'folder' ? s.args.folderId : s.args.profileId) : s.kind === 'dns' ? s.args.scope === 'all' || !!(s.args.account && (s.args.scope !== 'domain' || s.args.domain)) : s.kind === 'group' ? !!s.args.groupId : !!s.args.workflowId))
async function api(method, args) {
  const fn = window.electronAPI?.mcp?.[method]
  if (!fn) throw new Error('请在桌面应用中使用 MCP 模块')
  const res = await fn(args); if (!res?.ok) throw new Error(res?.error || 'MCP 操作失败'); return res.data
}
function expiryLabel(value) { return value === null ? '永久有效' : new Date(value).toLocaleString() }
function sourceLabel(source) { const s = source.scope || {}; return `${kinds[source.kind]} · ${s.name || s.domain?.domain || s.accounts?.map(a => a.name).join('、') || s.profileId || s.folderId || s.groupId || s.workflowId || '授权范围'}` }
function expiresAt() { const value = lifetime.value === 'forever' ? null : lifetime.value === 'date' ? (until.value ? new Date(until.value).getTime() : 0) : Date.now() + Number(hours.value) * 3600000; if (value !== null && (!Number.isSafeInteger(value) || value <= Date.now())) throw new Error('请选择未来的到期时间，或永久有效'); return value }
async function refresh() { loading.value = true; try { channels.value = await api('list') } catch (e) { ElMessage.error(e.message) } finally { loading.value = false } }
async function retry() { retrying.value = true; try { channels.value = await api('restore') } catch (e) { ElMessage.error(e.message) } finally { retrying.value = false } }
async function copyLink() { try { await navigator.clipboard.writeText(infoUrl.value); ElMessage.success('信息链接已复制') } catch { ElMessage.warning('请从文本框手动复制信息链接') } }
async function showInfo(id) { try { infoUrl.value = (await api('info', id)).infoUrl; await copyLink() } catch (e) { ElMessage.error(e.message) } }
async function create() {
  if (creating.value || !canCreate.value) return
  creating.value = true
  try {
    const selected = sources.value.map(s => ({ kind: s.kind, args: s.kind === 'ssh' ? (s.mode === 'folder' ? { folderId: s.args.folderId } : { profileId: s.args.profileId }) : s.kind === 'dns' ? { scope: s.args.scope, ...(s.args.scope === 'all' ? {} : { account: s.args.account }), ...(s.args.scope === 'domain' ? { domain: s.args.domain, domainId: s.args.domainId } : {}) } : { ...s.args } }))
    const created = await api('create', { name: name.value || selected.map(s => kinds[s.kind]).join(' + '), sources: selected, expiresAt: expiresAt() })
    infoUrl.value = created.infoUrl; await refresh(); await copyLink()
  } catch (e) { ElMessage.error(e.message) } finally { creating.value = false }
}
async function inspect(id) { try { tools.value = await api('tools', id); toolsVisible.value = true } catch (e) { ElMessage.error(e.message) } }
async function showProposals(id) { try { proposals.value = await api('workflowProposals', id); proposalChannelId.value = id; proposalsVisible.value = true } catch (e) { ElMessage.error(e.message) } }
async function applyProposal(proposal) { try { await api('workflowApply', { id: proposalChannelId.value, key: proposal.key, revision: proposal.revision }); await showProposals(proposalChannelId.value); ElMessage.success('工作流修改已保存') } catch (e) { ElMessage.error(e.message) } }
async function revoke(id) { try { await api('revoke', id); infoUrl.value = ''; await refresh(); ElMessage.success('通道已撤销') } catch (e) { ElMessage.error(e.message) } }
function editExpiry(row) { editingId.value = row.id; editPermanent.value = row.expiresAt === null; editUntil.value = row.expiresAt === null ? null : new Date(row.expiresAt); expiryVisible.value = true }
async function saveExpiry() { try { const value = editPermanent.value ? null : editUntil.value ? new Date(editUntil.value).getTime() : 0; channels.value = await api('setExpiry', { id: editingId.value, expiresAt: value }); expiryVisible.value = false; ElMessage.success('有效期已更新，信息链接保持不变') } catch (e) { ElMessage.error(e.message) } }
let ready = false
let requestVersion = 0
async function applyLaunchRequest() {
  if (!ready || route.name !== 'mcpHub' || !Object.keys(route.query).length) return
  const version = ++requestVersion
  const q = { ...route.query }, kind = typeof q.kind === 'string' && kinds[q.kind] ? q.kind : 'ssh'
  // Launch parameters are one-use instructions, not another opened page.
  await router.replace({ path: '/mcp', query: {} })
  if (version !== requestVersion || route.name !== 'mcpHub') return
  const args = kind === 'ssh' ? { profileId: String(q.profileId || ''), folderId: String(q.folderId || '') } : kind === 'dns' ? { scope: q.domain ? 'domain' : 'account', account: String(q.account || ''), domain: String(q.domain || ''), domainId: String(q.domainId || '') } : kind === 'group' ? { groupId: String(q.groupId || '') } : { workflowId: String(q.workflowId || '') }
  sources.value = [{ key: crypto.randomUUID(), kind, mode: q.folderId ? 'folder' : 'profile', args }]
  if (q.quick === '1') { lifetime.value = 'hours'; hours.value = 24; await create() }
}
watch(() => route.fullPath, () => { if (ready) applyLaunchRequest() })
onActivated(async () => {
  if (!ready) return
  try { options.value = await api('options') } catch (e) { ElMessage.error(e.message) }
  await refresh()
})
onMounted(async () => {
  try { options.value = await api('options') } catch (e) { ElMessage.error(e.message) }
  if (!sources.value.length) addSource()
  await refresh()
  ready = true
  await applyLaunchRequest()
})
</script>
