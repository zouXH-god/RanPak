<template>
  <main class="workspace" @dragover.prevent @drop.prevent="acceptTabDrop">
    <nav class="tabbar">
      <div
        v-for="file in files" :key="fileKey(file)" class="tab" :class="{ active: fileKey(file) === activeKey }"
        draggable="true" @click="activateTab(fileKey(file))" @dragstart="startTabDrag($event, fileKey(file))" @dragend="endTabDrag"
      >
        <span class="tab-name">{{ basename(file.remotePath) }}</span><i v-if="models[fileKey(file)]?.dirty"></i>
        <button title="关闭" @click.stop="closeTab(fileKey(file))">×</button>
      </div>
      <span class="drag-tip">拖出窗口可拆分，拖入其他编辑窗口可合并</span>
    </nav>

    <template v-if="activeModel">
      <header class="header">
        <div><strong>{{ basename(activeModel.remotePath) }}</strong><small>{{ activeModel.remotePath }}</small></div>
        <div class="actions">
          <span :class="activeModel.dirty ? 'dirty' : 'saved'">{{ activeModel.dirty ? '未保存' : '已保存' }}</span>
          <el-button :icon="Refresh" :disabled="activeModel.loading || activeModel.saving" @click="reload(activeModel)">重新加载</el-button>
          <el-button type="primary" :icon="Check" :loading="activeModel.saving" :disabled="activeModel.loading || !activeModel.dirty" @click="save(activeModel)">保存</el-button>
        </div>
      </header>
      <section class="meta"><span>{{ formatBytes(activeModel.size) }}</span><span>UTF-8 文本模式</span><span>Ctrl+S 保存</span></section>
      <div v-if="activeModel.loading" class="message">正在读取远程文件…</div>
      <div v-else-if="activeModel.error" class="message error"><p>{{ activeModel.error }}</p><el-button @click="reload(activeModel)">重试</el-button></div>
      <CodeTextEditor v-else v-model="activeModel.content" class="body" :filename="activeModel.remotePath" :readonly="activeModel.saving" @save="save(activeModel)" />
    </template>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { Check, Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import CodeTextEditor from '../components/CodeTextEditor.vue'
import { formatBytes } from '../utils/devTools'

const files = ref([]), activeKey = ref(''), models = reactive({})
let unsubscribe, dragToken = ''
const fileKey = (file) => `${file.profileId}\u0000${file.remotePath}`
const basename = (value) => String(value || '').split('/').pop() || value
const activeModel = computed(() => models[activeKey.value] || null)
const api = window.electronAPI?.ssh

function makeModel(file, draft) {
  const model = reactive({ ...file, content: draft?.content || '', saved: draft?.saved || '', size: draft?.size || 0, loading: !draft?.loaded, saving: false, loaded: Boolean(draft?.loaded), error: '' })
  Object.defineProperty(model, 'dirty', { enumerable: true, get: () => model.loaded && model.content !== model.saved })
  return model
}
async function applyWorkspace(workspace) {
  if (!workspace) return
  files.value = workspace.files || []; activeKey.value = workspace.activeKey || fileKey(files.value[0] || {})
  for (const file of files.value) {
    const key = fileKey(file)
    if (!models[key]) { models[key] = makeModel(file, workspace.drafts?.[key]); if (!models[key].loaded) reload(models[key], false) }
  }
  for (const key of Object.keys(models)) if (!files.value.some((file) => fileKey(file) === key)) delete models[key]
}
async function reload(model, confirm = true) {
  if (confirm && model.dirty && !await ElMessageBox.confirm('重新加载会丢弃未保存修改，是否继续？', '放弃修改', { type: 'warning' }).catch(() => false)) return
  model.loading = true; model.error = ''
  try { const r = await api.readRemoteFile({ profileId: model.profileId, remotePath: model.remotePath }); if (!r?.ok) throw new Error(r?.error); model.content = r.data.content || ''; model.saved = model.content; model.size = r.data.size || 0; model.loaded = true }
  catch (e) { model.error = e?.message || '读取失败' } finally { model.loading = false }
}
async function save(model) {
  if (!model?.dirty || model.saving) return
  model.saving = true
  try { const r = await api.writeRemoteFile({ profileId: model.profileId, remotePath: model.remotePath, content: model.content }); if (!r?.ok) throw new Error(r?.error); model.saved = model.content; model.size = r.data?.size || model.size; ElMessage.success('远程文件已保存') }
  catch (e) { ElMessage.error(e?.message || '保存失败') } finally { model.saving = false }
}
function activateTab(key) { activeKey.value = key; api.activateFileEditorTab(key) }
async function closeTab(key) { const m = models[key]; if (m?.dirty && !await ElMessageBox.confirm('该文件有未保存修改，确定关闭？', '关闭文件', { type: 'warning' }).catch(() => false)) return; api.closeFileEditorTab(key) }
function draftOf(model) { return model ? { content: model.content, saved: model.saved, size: model.size, loaded: model.loaded } : null }
function startTabDrag(event, key) { dragToken = crypto.randomUUID(); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('application/x-ranpak-sftp-tab', dragToken); api.beginFileEditorDrag({ token: dragToken, key, draft: draftOf(models[key]) }) }
function endTabDrag() { const token = dragToken; dragToken = ''; setTimeout(() => api.endFileEditorDrag(token), 120) }
async function acceptTabDrop(event) { const token = event.dataTransfer?.getData('application/x-ranpak-sftp-tab'); if (token) await api.acceptFileEditorDrag(token) }
function beforeUnload(event) { if (!Object.values(models).some((m) => m.dirty)) return; event.preventDefault(); event.returnValue = '' }
onMounted(async () => { window.addEventListener('beforeunload', beforeUnload); unsubscribe = api?.onFileEditorWorkspace?.(applyWorkspace); await applyWorkspace(await api?.getFileEditorPayload?.()) })
onBeforeUnmount(() => { unsubscribe?.(); window.removeEventListener('beforeunload', beforeUnload) })
</script>

<style scoped>
.workspace{box-sizing:border-box;height:100vh;padding:0 16px 16px;background:#f8fafc;color:#1e293b;overflow:hidden}.tabbar{display:flex;align-items:end;height:44px;gap:3px;overflow-x:auto;border-bottom:1px solid #dbe4f0}.tab{display:flex;align-items:center;gap:7px;max-width:220px;height:32px;padding:0 8px 0 11px;border:1px solid transparent;border-radius:8px 8px 0 0;color:#64748b;cursor:pointer}.tab.active{border-color:#dbe4f0;border-bottom-color:#fff;background:#fff;color:#2563eb}.tab-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.tab i{width:7px;height:7px;border-radius:50%;background:#f59e0b}.tab button{border:0;background:none;color:inherit;font-size:17px;cursor:pointer}.drag-tip{margin-left:auto;padding:0 8px 9px;color:#94a3b8;font-size:10px;white-space:nowrap}.header{display:flex;align-items:center;justify-content:space-between;gap:20px;height:58px}.header>div:first-child{display:flex;min-width:0;flex-direction:column;gap:3px}.header strong,.header small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.header small{color:#64748b;font:11px Consolas,monospace}.actions{display:flex;align-items:center;gap:8px}.dirty{color:#f59e0b;font-size:12px}.saved{color:#16a34a;font-size:12px}.meta{display:flex;gap:14px;height:22px;color:#94a3b8;font-size:11px}.body :deep(.code-text-editor){height:calc(100vh - 140px);min-height:280px}.message{display:grid;height:calc(100vh - 140px);place-content:center;justify-items:center;color:#64748b}.error{color:#ef4444}
</style>
