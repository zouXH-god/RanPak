<template>
  <main class="codex-page">
    <header class="page-header">
      <div><h1>Codex 远程管理</h1><p>在手机上查看这台电脑的项目、继续会话和处理执行请求。</p></div>
      <div class="header-actions"><el-tag :type="state.ready ? 'success' : 'info'">{{ state.ready ? 'Codex 已连接' : state.enabled ? '等待 Codex' : '未开启' }}</el-tag><el-switch :model-value="state.enabled" :loading="saving" :disabled="!api" aria-label="开启 Codex 远程管理" @change="enable" /></div>
    </header>
    <el-alert v-if="error || state.lastError" :title="error || state.lastError" type="error" show-icon :closable="false" />
    <section v-if="!state.enabled" class="empty-state">
      <el-icon :size="40"><Monitor /></el-icon><h2>从手机继续电脑上的工作</h2><p>开启后，同一云端账号的设备可以访问 Codex。局域网设备也可以扫码配对，无需登录云端。</p><el-button type="primary" :loading="saving" :disabled="!api" @click="enable(true)">开启远程管理</el-button>
    </section>
    <div v-else class="workspace">
      <div class="main-column">
        <section class="panel">
          <div class="section-title"><div><h2>可访问的项目</h2><p>默认开放所有 Codex 项目；排除后，手机无法读取或执行该项目的会话。</p></div><el-button :loading="loading" @click="loadProjects">刷新</el-button></div>
          <el-table v-loading="loading" :data="projects" empty-text="没有找到项目。请先在电脑上的 Codex 中创建项目或会话。" @row-click="selectProject">
            <el-table-column label="项目" min-width="180"><template #default="{ row }"><strong>{{ row.name }}</strong><div class="path">{{ row.roots?.map(root => root.path).join(' · ') }}</div></template></el-table-column>
            <el-table-column label="手机访问" width="110"><template #default="{ row }"><el-switch :model-value="!row.excluded" :aria-label="`允许手机访问 ${row.name}`" @click.stop @change="value => exclude(row.id, !value)" /></template></el-table-column>
          </el-table>
          <el-button v-if="projectCursor" class="more" @click="loadProjects(true)">加载更多项目</el-button>
        </section>
        <section v-if="selectedProject" class="panel">
          <div class="section-title"><div><h2>{{ selectedProject.name }} · 会话</h2><p>独立运行的旧会话需在原实例结束后，才能安全继续。</p></div><el-button @click="loadThreads(false)">刷新会话</el-button></div>
          <el-table :data="threads" empty-text="此项目暂无会话">
            <el-table-column label="会话" min-width="160"><template #default="{ row }">{{ row.name || row.preview || '未命名会话' }}<div class="path">{{ row.id }}</div></template></el-table-column>
            <el-table-column label="状态" width="130"><template #default="{ row }">{{ statusLabel(row) }}</template></el-table-column>
            <el-table-column width="150"><template #default="{ row }"><el-button v-if="row.control === 'confirmationRequired'" size="small" @click="confirmEnded(row)">确认原实例已结束</el-button></template></el-table-column>
          </el-table>
          <el-button v-if="threadCursor" class="more" @click="loadThreads(true)">加载更多会话</el-button>
        </section>
      </div>
      <aside class="side-column">
        <section class="panel">
          <h2>局域网配对</h2><p>手机打开「Codex」扫描二维码，或导入完整配对内容。配对后可在云端不可用时连接。</p>
          <p v-if="state.lan?.discoveryError" class="warning">自动发现暂不可用，仍可通过配对内容连接：{{ state.lan.discoveryError }}</p>
          <el-button :disabled="!state.lan?.available" @click="createPairing">{{ pairing ? '生成新的配对码' : '生成配对码' }}</el-button>
          <template v-if="pairing"><img v-if="qr" class="pairing-qr" :src="qr" alt="手机配对二维码" /><p class="expiry">{{ expiryText }}</p><el-input :model-value="pairing.uri" type="textarea" :rows="3" readonly aria-label="完整配对内容" /><el-button class="more" @click="copyPairing">复制配对内容</el-button></template>
          <div class="connection-info"><span>Codex 版本</span><strong>{{ state.version || '尚未检测' }}</strong><span>直连端口</span><strong>{{ state.lan?.port || '未启动' }}</strong></div>
        </section>
        <section class="panel">
          <h2>已配对设备</h2><p v-if="!state.pairedDevices?.length">暂无局域网配对设备。</p>
          <div v-for="device in state.pairedDevices" :key="device.deviceId" class="device-row"><div><strong>{{ device.name }}</strong><div class="path">{{ device.deviceId }}</div></div><el-button type="danger" link @click="revoke(device)">撤销配对</el-button></div>
        </section>
        <section class="panel">
          <h2>账号设备权限</h2><p>同账号设备自动授权。阻止设备后，其云端和直连访问都会被拒绝。</p>
          <div v-for="device in accountDevices" :key="device.deviceId" class="device-row"><strong>{{ device.name || device.deviceId }}</strong><el-button link :type="isBlocked(device.deviceId) ? 'primary' : 'danger'" @click="block(device.deviceId)">{{ isBlocked(device.deviceId) ? '解除阻止' : '阻止' }}</el-button></div>
          <p v-if="!accountDevices.length">登录云端后显示账号设备。</p>
        </section>
      </aside>
    </div>
  </main>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Monitor } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import QRCode from 'qrcode'
const api = window.electronAPI?.codexRemote
const state = ref({ enabled: false, excludedProjects: [], blockedDevices: [], pairedDevices: [] })
const projects = ref([]), threads = ref([]), selectedProject = ref(null), accountDevices = ref([])
const loading = ref(false), saving = ref(false), error = ref(''), pairing = ref(null), qr = ref(''), now = ref(Date.now())
const projectCursor = ref(null), threadCursor = ref(null)
let unsubscribe, unsubscribeDevices, timer
const expiryText = computed(() => pairing.value ? `配对码将在 ${Math.max(0, Math.ceil((pairing.value.expiresAt - now.value) / 1000))} 秒后失效，仅可使用一次。` : '')
async function unwrap(promise) { const result = await promise; if (!result?.ok) throw new Error(result?.error?.message || result?.error || '操作失败'); return result.data }
async function action(operation) { error.value = ''; try { return await operation() } catch (e) { error.value = e.message } }
async function enable(value) { saving.value = true; await action(async () => { state.value = await unwrap(api.enable(value)); pairing.value = null; qr.value = ''; if (value) await loadProjects() }); saving.value = false }
async function loadProjects(append = false) {
  if (!state.value.ready) return
  loading.value = true
  await action(async () => { const page = await unwrap(api.request('projects.list', { cursor: append ? projectCursor.value : null })); projects.value = append ? [...projects.value, ...page.data] : page.data; projectCursor.value = page.nextCursor })
  loading.value = false
}
async function exclude(id, excluded) { await action(async () => { const ids = new Set(state.value.excludedProjects); excluded ? ids.add(id) : ids.delete(id); state.value = await unwrap(api.configure({ excludedProjects: [...ids] })); await loadProjects() }) }
function selectProject(project) { selectedProject.value = project; threads.value = []; loadThreads(false) }
async function loadThreads(append) { await action(async () => { const page = await unwrap(api.request('threads.list', { projectId: selectedProject.value.id, cursor: append ? threadCursor.value : null })); threads.value = append ? [...threads.value, ...page.data] : page.data; threadCursor.value = page.nextCursor }) }
function statusLabel(thread) { return thread.control === 'confirmationRequired' ? '待电脑确认' : thread.control === 'readOnly' ? '只读' : thread.status?.type === 'active' ? '正在执行' : '可以继续' }
async function confirmEnded(thread) {
  try { await ElMessageBox.confirm('请确认此会话的原 Codex 独立实例已经退出。仍在运行时继续会话可能造成并行修改。', '确认原实例已结束', { confirmButtonText: '我确认已结束', cancelButtonText: '取消', type: 'warning' }) } catch { return }
  await action(async () => { state.value = await unwrap(api.confirmThread(thread.id)); await loadThreads(false) })
}
async function createPairing() { await action(async () => { pairing.value = await unwrap(api.pair()); qr.value = await QRCode.toDataURL(pairing.value.uri, { width: 280, margin: 2, errorCorrectionLevel: 'M' }) }) }
async function copyPairing() { await action(async () => { await navigator.clipboard.writeText(pairing.value.uri); ElMessage.success('配对内容已复制') }) }
async function revoke(device) { await action(async () => { state.value = await unwrap(api.revoke(device.deviceId)) }) }
const isBlocked = id => state.value.blockedDevices?.includes(id)
async function block(id) { const ids = new Set(state.value.blockedDevices); ids.has(id) ? ids.delete(id) : ids.add(id); await action(async () => { state.value = await unwrap(api.configure({ blockedDevices: [...ids] })) }) }
onMounted(async () => {
  if (!api) { error.value = '请在 RanPak 桌面应用中打开此页面。'; return }
  await action(async () => { state.value = await unwrap(api.state()); await loadProjects(); const devices = await window.electronAPI.remoteControl?.getState(); accountDevices.value = devices?.data?.devices?.filter(device => !device.isSelf) || [] })
  unsubscribe = api.onState(value => { const wasReady = state.value.ready; state.value = value; if (!value.enabled) { pairing.value = null; qr.value = '' }; if (!wasReady && value.ready) loadProjects() })
  unsubscribeDevices = window.electronAPI.remoteControl?.onState(value => { accountDevices.value = value.devices?.filter(device => !device.isSelf) || [] })
  timer = setInterval(() => { now.value = Date.now(); if (pairing.value?.expiresAt < now.value) { pairing.value = null; qr.value = '' } }, 1000)
})
onUnmounted(() => { unsubscribe?.(); unsubscribeDevices?.(); clearInterval(timer) })
</script>

<style scoped>
.codex-page{height:100%;overflow:auto;padding:24px;color:#1f2937;--codex-muted:#596575;--codex-border:#e5e7eb}.page-header{display:flex;align-items:center;justify-content:space-between;gap:24px;margin:0 auto 24px;max-width:1240px}h1{font-size:24px;font-weight:650;margin:0 0 8px}h2{font-size:16px;font-weight:650;margin:0 0 8px}p{color:var(--codex-muted);font-size:14px;line-height:1.65;margin:0 0 16px;max-width:70ch}.page-header p{margin:0}.header-actions{display:flex;gap:16px;align-items:center;flex-shrink:0}.workspace{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:24px;max-width:1240px;margin:20px auto}.main-column,.side-column{display:flex;flex-direction:column;gap:24px;min-width:0}.panel{background:#fff;border:1px solid var(--codex-border);border-radius:12px;padding:20px;min-width:0}.section-title{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}.path{font-size:12px;color:var(--codex-muted);overflow-wrap:anywhere;line-height:1.6}.device-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 0;border-bottom:1px solid var(--codex-border);font-size:14px}.device-row:last-child{border:0}.device-row>div{min-width:0}.pairing-qr{display:block;width:100%;max-width:280px;height:auto;margin:16px auto}.expiry{font-size:12px;font-variant-numeric:tabular-nums}.more{margin-top:12px}.connection-info{display:grid;grid-template-columns:auto 1fr;gap:10px;font-size:12px;padding-top:20px;margin-top:20px;border-top:1px solid var(--codex-border)}.connection-info span{color:var(--codex-muted)}.connection-info strong{text-align:right}.warning{color:#92400e}.empty-state{display:flex;align-items:center;flex-direction:column;text-align:center;margin:60px auto;max-width:520px;gap:12px}.empty-state h2{font-size:20px}.empty-state p{max-width:440px}.codex-page :deep(button:focus-visible){outline:2px solid #2563eb;outline-offset:3px}.codex-page ::selection{background:#dbeafe;color:#172554}.codex-page::-webkit-scrollbar{width:8px}.codex-page::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:8px}@media(max-width:900px){.workspace{grid-template-columns:1fr}.side-column{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}}@media(max-width:560px){.codex-page{padding:16px}.page-header{align-items:flex-start;flex-direction:column;gap:16px}.panel{padding:16px}.header-actions{width:100%;justify-content:space-between}}
</style>
