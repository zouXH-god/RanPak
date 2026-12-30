<template>
  <main class="transfer-window">
    <header class="window-header">
      <div><h1>服务器文件互传</h1><p>选择两台服务器，将文件或目录发送到另一侧的当前目录。</p></div>
      <div class="header-status">
        <span class="key-status"><el-icon><Key /></el-icon>{{ workspace.keyReady ? '临时密钥已就绪' : '正在准备密钥' }}</span>
        <el-popover placement="bottom-end" :width="320" trigger="click">
          <template #reference><el-button :icon="QuestionFilled" text aria-label="查看传输要求">传输要求</el-button></template>
          <p>两端需要 Linux 和 rsync，发送端需要 SSH 客户端及 setsid。发送端必须能直接连接接收端的 SSH 地址。</p>
          <p>接收端需要允许临时公钥登录（OpenSSH 7.7+），并能修改当前用户的 ~/.ssh/authorized_keys。任务结束后自动移除授权。</p>
          <p>保留源文件权限、修改时间和软链接；文件属主、属组由接收端用户决定。目录复制不会删除接收端额外文件。</p>
        </el-popover>
      </div>
    </header>

    <el-alert v-if="fatalError" :title="fatalError" type="error" show-icon :closable="false" />
    <div v-if="cleanupCount" class="cleanup-banner" role="status">
      <span>有 {{ cleanupCount }} 个任务的临时凭据尚未清理，服务器恢复连接后可重试。</span>
      <el-button size="small" :loading="cleaning" :disabled="busy" @click="retryCleanup">重试清理</el-button>
    </div>

    <div class="panes">
      <section v-for="(pane, index) in panes" :key="index" class="file-pane" :aria-label="index === 0 ? '左侧服务器' : '右侧服务器'">
        <div class="pane-header">
          <span class="side-label">{{ index === 0 ? '左侧' : '右侧' }}</span>
          <el-select v-model="pane.profileId" filterable placeholder="选择服务器" :aria-label="index === 0 ? '选择左侧服务器' : '选择右侧服务器'" @change="switchServer(pane)">
            <el-option v-for="profile in workspace.profiles" :key="profile.id" :value="profile.id" :label="profile.name || profile.host">
              <span>{{ profile.name || profile.host }}</span><small class="option-host">{{ profile.username }}@{{ profile.host }}</small>
            </el-option>
          </el-select>
          <el-button :icon="index === 0 ? Right : Back" type="primary" plain :disabled="!canSend(index)" @click="send(index)">{{ index === 0 ? '发送到右侧' : '发送到左侧' }}</el-button>
        </div>
        <div class="server-address">{{ serverAddress(pane.profileId) || '尚未选择服务器' }}</div>
        <form class="pathbar" @submit.prevent="browse(pane, pane.pathInput)">
          <el-button :icon="Top" :disabled="!pane.profileId || pane.loading || pane.path === '/'" title="上级目录" aria-label="上级目录" @click="browse(pane, parentPath(pane.path))" />
          <el-input v-model="pane.pathInput" :disabled="!pane.profileId" placeholder="输入目录路径，按 Enter 打开" :aria-label="index === 0 ? '左侧目录路径' : '右侧目录路径'" />
          <el-button :icon="Refresh" :loading="pane.loading" :disabled="!pane.profileId" title="刷新目录" aria-label="刷新目录" @click="browse(pane, pane.path || '.')" />
        </form>
        <div v-if="pane.error" class="pane-error" role="alert"><span>{{ pane.error }}</span><el-button size="small" @click="browse(pane, pane.pathInput || '.')">重试</el-button></div>
        <div v-if="!pane.profileId" class="empty-pane"><el-icon :size="36"><Monitor /></el-icon><strong>选择{{ index === 0 ? '左侧' : '右侧' }}服务器</strong><span>浏览目录后，勾选需要传输的文件。</span></div>
        <el-table v-else :ref="element => tables[index] = element" v-loading="pane.loading" :data="pane.items" row-key="name" height="100%" class="file-table" empty-text="目录为空" @selection-change="rows => pane.selection = rows.map(row => row.name)" @row-dblclick="row => openDirectory(pane, row)">
          <el-table-column type="selection" width="42" />
          <el-table-column label="名称" min-width="180" sortable sort-by="name">
            <template #default="{ row }"><span class="file-name"><el-icon :class="{ folder: row.isDirectory }"><Folder v-if="row.isDirectory" /><Document v-else /></el-icon><button v-if="row.isDirectory" type="button" @click="openDirectory(pane, row)">{{ row.name }}</button><span v-else :title="row.name">{{ row.name }}</span></span></template>
          </el-table-column>
          <el-table-column label="大小" width="88" align="right"><template #default="{ row }">{{ row.isDirectory ? '—' : formatBytes(row.size) }}</template></el-table-column>
          <el-table-column label="修改时间" width="140"><template #default="{ row }">{{ formatTime(row.mtime) }}</template></el-table-column>
        </el-table>
        <footer class="pane-footer"><span>{{ pane.items.length }} 项</span><span>{{ pane.selection.length ? `已选择 ${pane.selection.length} 项` : '勾选文件或目录以传输' }}</span></footer>
      </section>
    </div>

    <section class="tasks" aria-label="传输任务" aria-live="polite">
      <div class="tasks-heading"><h2>传输任务 <span v-if="workspace.tasks.length">{{ workspace.tasks.length }}</span></h2><span>文件数据直接在服务器之间传输</span></div>
      <p v-if="!workspace.tasks.length" class="no-tasks">还没有传输任务。选中文件后，点击“发送到另一侧”开始。</p>
      <div v-else class="task-list">
        <article v-for="task in workspace.tasks" :key="task.id" class="task">
          <div class="task-main"><div class="task-description"><strong>{{ task.source.name || task.source.host }} <el-icon><Right /></el-icon> {{ task.target.name || task.target.host }}</strong><span class="task-path" :title="task.destination">{{ task.paths.length }} 项 · {{ task.destination }}</span></div><span class="task-stage" :class="task.status">{{ task.stage }}</span><el-button v-if="isActive(task) && task.status !== 'cleaning'" size="small" :loading="task.status === 'cancelling'" @click="cancel(task)">取消</el-button></div>
          <div v-if="isActive(task) || task.status === 'done'" class="task-progress"><el-progress :percentage="task.percent" :show-text="false" :status="task.status === 'done' ? 'success' : undefined" /><span>{{ task.percent }}%<template v-if="task.transferred"> · {{ formatBytes(task.transferred) }}</template><template v-if="task.speed"> · {{ task.speed }}</template></span></div>
          <p v-if="task.error" class="task-error">{{ task.error }}</p><p v-if="task.cleanupWarning" class="cleanup-warning">{{ task.cleanupWarning }}</p>
        </article>
      </div>
    </section>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { Back, Document, Folder, Key, Monitor, QuestionFilled, Refresh, Right, Top } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { formatBytes } from '../utils/devTools'
import { toIpcPayload } from '../utils/ipcPayload'

const api = window.electronAPI?.ssh?.serverTransfer
const workspace = reactive({ keyReady: false, profiles: [], tasks: [], pendingCleanup: 0 })
const panes = reactive([0, 1].map(() => ({ profileId: '', path: '', pathInput: '', items: [], selection: [], loading: false, error: '', request: 0 })))
const tables = []
const fatalError = ref(''), cleaning = ref(false), submitting = ref(false)
const completed = new Set()
let unsubscribe
const isActive = task => ['preparing', 'running', 'cancelling', 'cleaning'].includes(task.status)
const busy = computed(() => submitting.value || workspace.tasks.some(isActive))
const cleanupCount = computed(() => workspace.pendingCleanup)
const joinPath = (base, name) => `${base === '/' ? '' : base}/${name}`
const parentPath = value => value?.replace(/\/[^/]+\/?$/, '') || '/'
const formatTime = seconds => seconds ? new Date(seconds * 1000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—'
function serverAddress(id) { const profile = workspace.profiles.find(item => item.id === id); return profile ? `${profile.username}@${profile.host}:${profile.port || 22}` : '' }
function canSend(index) { return !busy.value && !workspace.tasks.some(task => task.cleanupWarning) && panes.every(pane => pane.profileId && pane.path && !pane.loading && !pane.error) && panes[0].profileId !== panes[1].profileId && panes[index].selection.length > 0 }
async function invoke(method, payload) { const result = await api[method](toIpcPayload(payload)); if (!result?.ok) throw new Error(result?.error || '操作失败'); return result.data }

async function browse(pane, remotePath = '.') {
  if (!pane.profileId) return
  const request = ++pane.request, profileId = pane.profileId
  pane.loading = true; pane.error = ''
  try {
    const result = await invoke('browse', { profileId, remotePath })
    if (request !== pane.request || profileId !== pane.profileId) return
    pane.path = result.remotePath; pane.pathInput = result.remotePath
    pane.items = [...result.items].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
    pane.selection = []; tables[panes.indexOf(pane)]?.clearSelection()
  } catch (error) { if (request === pane.request) pane.error = error.message }
  finally { if (request === pane.request) pane.loading = false }
}
function switchServer(pane) { pane.request++; pane.path = ''; pane.pathInput = ''; pane.items = []; pane.selection = []; pane.error = ''; browse(pane) }
function openDirectory(pane, row) { if (row.isDirectory && !pane.loading) browse(pane, joinPath(pane.path, row.name)) }

async function send(index) {
  if (!canSend(index)) return
  submitting.value = true
  const source = panes[index], target = panes[1 - index]
  const input = { sourceProfileId: source.profileId, targetProfileId: target.profileId, paths: source.selection.map(name => joinPath(source.path, name)), destination: target.path }
  const selectedNames = [...source.selection]
  try {
    const current = await invoke('browse', { profileId: input.targetProfileId, remotePath: input.destination })
    const collisions = current.items.filter(item => selectedNames.includes(item.name)).map(item => item.name)
    if (collisions.length) {
      const confirmed = await ElMessageBox.confirm(`接收目录存在 ${collisions.length} 个同名项目：${collisions.slice(0, 5).join('、')}${collisions.length > 5 ? '等' : ''}。文件将按源端内容更新，目录将合并，是否继续？`, '确认覆盖', { type: 'warning', confirmButtonText: '继续传输', cancelButtonText: '取消' }).then(() => true).catch(() => false)
      if (!confirmed) return
    }
    await invoke('start', input)
    Object.assign(workspace, await invoke('state'))
  } catch (error) { ElMessage.error(error.message) }
  finally { submitting.value = false }
}
async function cancel(task) { try { await invoke('cancel', task.id) } catch (error) { ElMessage.error(error.message) } }
async function retryCleanup() {
  cleaning.value = true
  try { const result = await invoke('cleanup'); if (result.errors.length) ElMessage.warning(result.errors.join('；')); else if (!result.pending) ElMessage.success('临时凭据已清理') }
  catch (error) { ElMessage.error(error.message) } finally { cleaning.value = false }
}
function applyState(payload) {
  Object.assign(workspace, payload)
  for (const task of workspace.tasks) {
    if (isActive(task) || completed.has(task.id)) continue
    completed.add(task.id)
    for (const pane of panes) if (pane.profileId === task.target.id && pane.path === task.destination) browse(pane, pane.path)
  }
}
onMounted(async () => {
  if (!api) { fatalError.value = '请从桌面应用的服务器右键菜单打开文件传输窗口'; return }
  try {
    unsubscribe = api.onChanged(applyState)
    const payload = await invoke('state'); applyState(payload)
    if (payload.initialProfileId) { panes[0].profileId = payload.initialProfileId; await browse(panes[0]) }
  } catch (error) { fatalError.value = error.message }
})
onBeforeUnmount(() => unsubscribe?.())
</script>

<style scoped>
.transfer-window { box-sizing: border-box; height: 100vh; display: flex; flex-direction: column; gap: 16px; padding: 24px; overflow: auto; background: #f8fafc; color: #1e293b; font-size: 13px; }
.window-header { display: flex; align-items: center; justify-content: space-between; gap: 24px; flex-shrink: 0; }
h1 { margin: 0 0 6px; font-size: 22px; font-weight: 650; } .window-header p { margin: 0; color: #596579; line-height: 1.6; }
.header-status { display: flex; align-items: center; gap: 12px; flex-shrink: 0; } .key-status { display: flex; align-items: center; gap: 6px; color: #166534; font-size: 12px; }
.panes { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; flex: 1; min-height: 290px; }
.file-pane { display: flex; flex-direction: column; min-width: 0; overflow: hidden; border: 1px solid #dbe4f0; border-radius: 10px; background: #fff; }
.pane-header { display: flex; align-items: center; gap: 10px; padding: 16px 16px 6px; } .side-label { flex-shrink: 0; color: #596579; } .pane-header .el-select { flex: 1; min-width: 0; } .pane-header .el-button { flex-shrink: 0; }
.server-address { padding: 0 16px 12px 52px; min-height: 18px; color: #596579; font: 11px/1.6 Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.option-host { margin-left: 12px; color: #596579; font-size: 11px; }
.pathbar { display: flex; gap: 8px; padding: 0 16px 14px; } .pathbar .el-input { min-width: 0; } .pathbar :deep(input) { font-family: Consolas, monospace; font-size: 12px; } .pathbar .el-button + .el-button { margin-left: 0; }
.file-table { flex: 1; min-height: 0; } .file-table :deep(.el-table__header th) { background: #f8fafc; color: #596579; font-size: 12px; } .file-table :deep(.el-table__body .cell) { font-size: 12px; } .file-table :deep(.el-table__row:has(.el-checkbox.is-checked) td) { background: #eff6ff; }
.file-name { display: flex; align-items: center; gap: 8px; min-width: 0; } .file-name .el-icon { flex-shrink: 0; color: #64748b; } .file-name .folder { color: #b7791f; } .file-name button, .file-name > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-name button { padding: 2px 0; border: 0; background: transparent; color: #1d4ed8; font: inherit; cursor: pointer; text-align: left; } .file-name button:hover { text-decoration: underline; text-underline-offset: 3px; }
.pane-footer { display: flex; justify-content: space-between; gap: 12px; padding: 10px 16px; color: #596579; font-size: 11px; border-top: 1px solid #e5eaf2; }
.empty-pane { display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 12px; flex: 1; padding: 24px; color: #596579; } .empty-pane > .el-icon { color: #64748b; } .empty-pane strong { color: #334155; font-size: 15px; font-weight: 500; }
.pane-error { display: flex; gap: 12px; align-items: center; justify-content: space-between; margin: 0 16px 12px; color: #b42318; line-height: 1.6; overflow-wrap: anywhere; }
.cleanup-banner { display: flex; gap: 16px; justify-content: space-between; align-items: center; padding: 10px 14px; border: 1px solid #e9d4a7; border-radius: 8px; color: #854d0e; background: #fffbeb; }
.tasks { flex-shrink: 0; } .tasks-heading { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 12px; } h2 { margin: 0; font-size: 14px; font-weight: 600; } h2 span { margin-left: 6px; color: #596579; font-weight: 400; } .tasks-heading > span { color: #596579; font-size: 11px; }
.no-tasks { margin: 0; padding: 18px 0; color: #596579; font-size: 12px; border-top: 1px solid #dbe4f0; }
.task-list { max-height: 210px; overflow: auto; border-top: 1px solid #dbe4f0; } .task { padding: 12px 0; border-bottom: 1px solid #e5eaf2; } .task-main { display: flex; align-items: center; gap: 16px; } .task-description { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 14px; } .task-description strong { display: flex; align-items: center; gap: 8px; flex-shrink: 0; font-size: 12px; font-weight: 500; } .task-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #596579; font-size: 11px; } .task-stage { flex-shrink: 0; color: #1d4ed8; font-size: 12px; } .task-stage.done { color: #166534; } .task-stage.error { color: #b42318; } .task-stage.cancelled { color: #596579; }
.task-progress { display: flex; align-items: center; gap: 16px; margin-top: 10px; } .task-progress .el-progress { flex: 1; } .task-progress > span { color: #596579; font-size: 11px; font-variant-numeric: tabular-nums; }
.task-error, .cleanup-warning { margin: 8px 0 0; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; } .task-error { color: #b42318; } .cleanup-warning { color: #854d0e; }
.transfer-window ::selection { background: #bfdbfe; color: #172554; } .transfer-window :deep(:focus-visible) { outline: 2px solid #2563eb; outline-offset: 2px; } .transfer-window :deep(::-webkit-scrollbar) { width: 8px; height: 8px; } .transfer-window :deep(::-webkit-scrollbar-thumb) { background: #cbd5e1; border-radius: 8px; }
@media (max-width: 1050px) { .transfer-window { padding: 16px; } .pane-header { flex-wrap: wrap; } .pane-header .el-select { flex-basis: calc(100% - 40px); } .pane-header > .el-button { margin: 4px 0 0 36px; } .server-address { padding-left: 52px; } .task-description { align-items: flex-start; flex-direction: column; gap: 4px; } }
@media (max-width: 700px) { .window-header { align-items: flex-start; flex-direction: column; gap: 10px; } .panes { grid-template-columns: 1fr; min-height: 700px; } .tasks-heading > span { display: none; } }
</style>
