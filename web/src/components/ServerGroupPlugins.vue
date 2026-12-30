<template>
  <div class="batch-plugins">
    <div class="plugin-toolbar"><el-select v-model="activeId" placeholder="选择批量管理插件" aria-label="批量管理插件" class="plugin-select" @change="loadActive"><el-option v-for="plugin in enabledPlugins" :key="plugin.id" :label="plugin.name" :value="plugin.id" /></el-select><div class="plugin-actions"><el-button :loading="loading" @click="refresh">刷新插件</el-button><el-button @click="managerVisible = true">管理批量插件</el-button></div></div>
    <el-form label-position="top"><el-form-item label="插件操作目标"><el-select v-model="targetIds" multiple filterable collapse-tags collapse-tags-tooltip placeholder="选择要管理的服务器" class="target-select"><el-option v-for="server in servers.filter(s => !s.missing)" :key="server.id" :value="server.id" :label="`${server.name} · ${server.host}`" /></el-select></el-form-item></el-form>
    <p class="plugin-note">当前选择 {{ targetIds.length }} 台服务器。插件的修改操作均需预览确认，执行结果记录在任务历史中。</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <component :is="activeComponent" v-if="activeComponent" :key="`${groupId}:${activeId}:${activeVersion}`" :api="pluginApi" :group-id="groupId" :servers="servers" :target-ids="targetIds" />
    <el-empty v-else-if="!loading" description="暂无启用的批量管理插件"><el-button @click="managerVisible = true">管理批量插件</el-button></el-empty>
    <el-dialog v-model="managerVisible" title="管理批量插件" width="min(880px, 94vw)" :close-on-click-modal="false">
      <p class="plugin-note">批量插件与单机 SSH 插件独立。仅安装可信来源的插件包，清单须声明 scope: server-group。</p>
      <div class="plugin-toolbar"><el-input v-model="installUrl" placeholder="HTTP(S) 插件 ZIP 地址" aria-label="插件 ZIP 地址" /><el-button :loading="installing" :disabled="!installUrl.trim()" @click="installFromUrl">从地址安装</el-button><el-button :loading="installing" @click="installFromFile">从文件安装</el-button></div>
      <el-table :data="plugins" empty-text="暂无批量插件"><el-table-column label="插件" min-width="160"><template #default="{ row }"><strong>{{ row.name }}</strong><p class="plugin-note">{{ row.description }}</p></template></el-table-column><el-table-column prop="version" label="版本" width="90" /><el-table-column label="状态" width="110"><template #default="{ row }"><el-switch :model-value="row.enabled" :aria-label="`${row.name}启用状态`" @change="setEnabled(row, $event)" /></template></el-table-column><el-table-column label="操作" width="100"><template #default="{ row }"><el-tag v-if="bundledIds.includes(row.id)" type="info">内置</el-tag><el-button v-else text type="danger" @click="uninstall(row)">卸载</el-button></template></el-table-column></el-table>
    </el-dialog>
  </div>
</template>

<script setup>
import { computed, markRaw, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import * as Vue from 'vue'
import * as Icons from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { toIpcPayload } from '../utils/ipcPayload'

const props = defineProps({ groupId: { type: String, required: true }, servers: { type: Array, default: () => [] } })
const emit = defineEmits(['task-submitted'])
const api = window.electronAPI?.serverGroups
const plugins = ref([]), bundledIds = ref([]), activeId = ref(''), activeVersion = ref(''), activeComponent = shallowRef(null)
const targetIds = ref([]), loading = ref(false), error = ref(''), managerVisible = ref(false), installUrl = ref(''), installing = ref(false)
const enabledPlugins = computed(() => plugins.value.filter(p => p.enabled))
const styleIds = new Set()
let loadSequence = 0, targetsInitialized = false
async function call(method, payload) { if (!api?.[method]) throw new Error('批量插件接口不可用，请重启桌面应用'); const result = await api[method](toIpcPayload(payload)); if (!result.ok) throw new Error(result.error); return result.data }
function scope() { if (!activeId.value || !targetIds.value.length) throw new Error('请选择插件和目标服务器'); return { pluginId: activeId.value, groupId: props.groupId, profileIds: [...targetIds.value] } }
async function submitted(promise) { const task = await promise; emit('task-submitted', task.id); return task }
const pluginApi = Object.freeze({
  inspect: (action, config = {}) => call('pluginInspect', { ...scope(), action, config }),
  submit: (action, config = {}, options = {}) => {
    const current = options.profileIds ? { pluginId: activeId.value, groupId: props.groupId, profileIds: options.profileIds } : scope()
    if (options.profileIds && (!Array.isArray(options.profileIds) || options.profileIds.some(id => !props.servers.some(server => server.id === id && !server.missing)))) throw new Error('目标服务器不属于当前组')
    return submitted(call('pluginSubmitTask', { ...options, ...current, profileIds: options.profileIds || current.profileIds, action, config }))
  },
  submitTask: input => submitted(call('pluginSubmitScript', { ...input, ...scope() })),
  getSettings: () => call('getPluginSettings', { pluginId: activeId.value, groupId: props.groupId }),
  saveSettings: config => call('savePluginSettings', { pluginId: activeId.value, groupId: props.groupId, config }),
  getCache: (query = {}) => call('getPluginCache', { pluginId: activeId.value, groupId: props.groupId, query }),
  getCachedFile: fileId => call('getPluginCachedFile', { pluginId: activeId.value, groupId: props.groupId, fileId }),
  clearCache: profileIds => call('clearPluginCache', { pluginId: activeId.value, groupId: props.groupId, profileIds }),
  onCacheChanged: callback => {
    const id = activeId.value, groupId = props.groupId
    return api?.onChanged?.(event => { if (event.groupId === groupId && event.pluginId === id && event.cacheChanged) callback(event) }) || (() => {})
  },
  listPackages: () => call('listPluginPackages', { pluginId: activeId.value, groupId: props.groupId }),
  listVersions: () => call('listPluginVersions', { pluginId: activeId.value, groupId: props.groupId }),
  refreshPackages: () => call('refreshPluginPackages', { pluginId: activeId.value, groupId: props.groupId }),
  downloadPackage: id => call('downloadPluginPackage', { pluginId: activeId.value, groupId: props.groupId, id }),
  downloadMatchedPackages: () => call('downloadMatchedPluginPackages', scope()),
  importPackage: input => call('importPluginPackage', { ...input, pluginId: activeId.value, groupId: props.groupId }),
})
watch(() => props.groupId, () => { targetIds.value = props.servers.filter(s => !s.missing).map(s => s.id); }, { immediate: true })
watch(() => props.servers, servers => { const valid = servers.filter(s => !s.missing).map(s => s.id); if (!targetsInitialized && valid.length) { targetIds.value = valid; targetsInitialized = true } else targetIds.value = targetIds.value.filter(id => valid.includes(id)); }, { immediate: true })
async function loadActive() {
  const sequence = ++loadSequence, id = activeId.value
  error.value = ''; activeComponent.value = null
  if (!id) return
  try {
    const { code, style, manifest } = await call('loadPlugin', id)
    if (sequence !== loadSequence) return
    const ctx = { exports: null }
    new Function('ctx', 'Vue', 'ElMessage', 'Icons', code)(ctx, Vue, ElMessage, Icons)
    if (!ctx.exports || typeof ctx.exports !== 'object' || (!ctx.exports.template && !ctx.exports.render && !ctx.exports.setup)) throw new Error('插件未导出有效的 Vue 组件')
    const styleId = `batch-plugin-style-${id}`
    document.getElementById(styleId)?.remove()
    if (style) { const el = document.createElement('style'); el.id = styleId; el.textContent = style; document.head.appendChild(el); styleIds.add(styleId) }
    activeVersion.value = manifest.version; activeComponent.value = markRaw(ctx.exports)
  } catch (e) { if (sequence === loadSequence) error.value = `插件加载失败：${e.message}` }
}
async function refresh() {
  loading.value = true
  try {
    const [list, bundled] = await Promise.all([call('listPlugins'), call('listBundledPlugins')]); plugins.value = list; bundledIds.value = bundled.map(p => p.id)
    if (!enabledPlugins.value.some(p => p.id === activeId.value)) activeId.value = enabledPlugins.value[0]?.id || ''
    for (const plugin of plugins.value.filter(p => !p.enabled)) document.getElementById(`batch-plugin-style-${plugin.id}`)?.remove()
    await loadActive()
  } catch (e) { error.value = e.message } finally { loading.value = false }
}
async function setEnabled(plugin, enabled) { try { await call('setPluginEnabled', { id: plugin.id, enabled }); await refresh() } catch (e) { ElMessage.error(e.message) } }
async function installFromFile() { installing.value = true; try { const r = await call('installPluginFile'); if (!r.cancelled) { await refresh(); ElMessage.success('批量插件已安装') } } catch (e) { ElMessage.error(e.message) } finally { installing.value = false } }
async function installFromUrl() { installing.value = true; try { await call('installPluginUrl', installUrl.value.trim()); installUrl.value = ''; await refresh(); ElMessage.success('批量插件已安装') } catch (e) { ElMessage.error(e.message) } finally { installing.value = false } }
async function uninstall(plugin) { try { await ElMessageBox.confirm(`卸载批量插件「${plugin.name}」？历史任务会保留。`, '卸载批量插件', { type: 'warning' }) } catch { return }; try { await call('uninstallPlugin', plugin.id); document.getElementById(`batch-plugin-style-${plugin.id}`)?.remove(); await refresh() } catch (e) { ElMessage.error(e.message) } }
onMounted(refresh)
onUnmounted(() => { loadSequence++; for (const id of styleIds) document.getElementById(id)?.remove() })
</script>

<style scoped>
.plugin-toolbar, .plugin-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }.plugin-toolbar { justify-content: space-between; margin: 16px 0 20px; }.plugin-toolbar > .el-input { flex: 1; min-width: 180px; }.plugin-select { width: 230px; }.target-select { width: 100%; }.plugin-note { color: #596574; font-size: 13px; line-height: 1.7; margin: 8px 0 16px; }.plugin-actions :deep(.el-button + .el-button) { margin-left: 0; }
</style>
