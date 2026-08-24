<template>
  <div class="h-full px-4 pb-4">
    <div class="mx-auto max-w-6xl rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <div class="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 class="text-xl font-semibold text-gray-900">隔离浏览器</h1>
          <p class="mt-1 text-sm text-gray-500">默认隔离区使用浏览器原有资料；新建隔离区使用独立的缓存、历史记录与 Cookie。</p>
        </div>
        <div class="flex gap-2">
          <el-button :icon="Refresh" :loading="loading" @click="loadData">重新检测</el-button>
          <el-button type="primary" :icon="Plus" :disabled="!browsers.length" @click="showCreate">新建隔离区</el-button>
        </div>
      </div>

      <el-alert v-if="!isAvailable" title="隔离浏览器仅在 Electron 桌面版中可用" type="warning" :closable="false" class="mb-4" />
      <el-alert v-else-if="!loading && !browsers.length" title="未检测到受支持的浏览器（Chrome、Edge、Firefox、Brave、Vivaldi、Opera）" type="warning" :closable="false" class="mb-4" />

      <div v-loading="loading" class="space-y-5">
        <section v-for="browser in browsers" :key="browser.id" class="overflow-hidden rounded-xl border border-gray-200">
          <header class="flex items-center justify-between bg-gray-50 px-5 py-4">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <img v-if="browser.iconDataUrl" :src="browser.iconDataUrl" :alt="`${browser.name} 图标`" class="h-7 w-7 shrink-0 object-contain" />
                <el-icon v-else class="text-lg text-brand-purple"><ChromeFilled /></el-icon>
                <h2 class="font-semibold text-gray-900">{{ browser.name }}</h2>
                <el-tag size="small" type="info">{{ browser.engine === 'firefox' ? 'Firefox' : 'Chromium' }}</el-tag>
              </div>
              <p class="mt-1 truncate text-xs text-gray-400" :title="browser.executablePath">{{ browser.executablePath }}</p>
            </div>
          </header>
          <div class="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <article v-for="profile in profilesFor(browser.id)" :key="profile.id" class="flex min-h-36 flex-col rounded-lg border border-gray-100 bg-white p-4 shadow-sm">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <h3 class="truncate font-medium text-gray-800">{{ profile.name }}</h3>
                    <el-tag v-if="profile.isDefault" size="small">默认</el-tag>
                  </div>
                  <p class="mt-2 line-clamp-2 text-xs text-gray-500">{{ profileSummary(profile) }}</p>
                </div>
                <el-dropdown v-if="!profile.isDefault" trigger="click">
                  <el-button link :icon="MoreFilled" />
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item @click="showEdit(profile)">编辑</el-dropdown-item>
                      <el-dropdown-item divided @click="removeProfile(profile)">删除配置</el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
              <div class="mt-auto flex gap-2 pt-4">
                <el-tooltip v-if="canCreateShortcut" content="创建或更新桌面快捷方式" placement="top">
                  <el-button :icon="Link" :loading="shortcutId === profile.id" aria-label="创建桌面快捷方式" @click="createDesktopShortcut(profile)" />
                </el-tooltip>
                <el-button type="primary" plain class="min-w-0 flex-1" :loading="openingId === profile.id" @click="openProfile(profile)">打开浏览器</el-button>
              </div>
            </article>
          </div>
        </section>
      </div>
    </div>

    <el-dialog v-model="dialogVisible" :title="editingId ? '编辑隔离区' : '新建隔离区'" width="min(620px, 92vw)" destroy-on-close>
      <el-form label-position="top">
        <div class="grid gap-x-4 sm:grid-cols-2">
          <el-form-item label="名称" required><el-input v-model="form.name" maxlength="60" show-word-limit placeholder="例如：工作账号" /></el-form-item>
          <el-form-item label="浏览器" required>
            <el-select v-model="form.browserId" class="w-full" placeholder="选择浏览器">
              <el-option v-for="browser in browsers" :key="browser.id" :label="browser.name" :value="browser.id" />
            </el-select>
          </el-form-item>
        </div>
        <el-form-item label="启动页"><el-input v-model="form.settings.startUrl" placeholder="https://example.com（可留空）" /></el-form-item>
        <el-collapse>
          <el-collapse-item title="高级配置" name="advanced">
            <el-form-item label="User-Agent">
              <el-select
                v-model="form.settings.userAgent"
                class="w-full"
                filterable
                allow-create
                default-first-option
                clearable
                :filter-method="filterUserAgents"
                placeholder="搜索预设或直接输入完整 User-Agent"
              >
                <el-option v-for="option in filteredUserAgentOptions" :key="option.value" :label="option.label" :value="option.value">
                  <div class="flex items-center justify-between gap-4">
                    <span>{{ option.label }}</span>
                    <span class="text-xs text-gray-400">{{ option.category }}</span>
                  </div>
                </el-option>
              </el-select>
              <p class="mt-1 text-xs text-gray-400">可按 Chrome、Edge、Firefox、Windows、Android、iPhone、爬虫等关键词筛选，也可以粘贴自定义 UA。</p>
            </el-form-item>
            <div class="grid gap-x-4 sm:grid-cols-2">
              <el-form-item label="代理服务器"><el-input v-model="form.settings.proxyServer" placeholder="http://127.0.0.1:7890" /></el-form-item>
              <el-form-item label="界面语言"><el-input v-model="form.settings.language" placeholder="zh-CN" /></el-form-item>
            </div>
            <el-form-item label="启动选项">
              <el-checkbox v-model="form.settings.disableExtensions">禁用扩展</el-checkbox>
              <el-checkbox v-model="form.settings.ignoreCertificateErrors">忽略证书错误</el-checkbox>
              <el-checkbox v-model="form.settings.privateMode">隐私窗口</el-checkbox>
            </el-form-item>
            <el-form-item label="额外启动参数">
              <el-input v-model="extraArgsText" type="textarea" :rows="3" placeholder="每行一个参数，例如：--window-size=1280,800" />
              <p class="mt-1 text-xs text-gray-400">仅接受以 - 开头的参数。隐私窗口中的 Cookie 通常不会持久保存。</p>
            </el-form-item>
          </el-collapse-item>
        </el-collapse>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveProfile">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="deleteDialogVisible" title="删除隔离区" width="min(500px, 92vw)" destroy-on-close>
      <p class="text-sm text-gray-600">确定删除“{{ pendingDeleteProfile?.name }}”的隔离区配置吗？</p>
      <div class="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4">
        <el-checkbox v-model="deleteData">同时清空当前隔离区缓存与数据</el-checkbox>
        <p class="mt-2 text-xs leading-5" :class="deleteData ? 'text-red-500' : 'text-gray-500'">
          {{ deleteData
            ? '将永久删除该隔离区的 Cookie、历史记录、缓存、登录状态和其他浏览器数据，请先关闭对应浏览器。'
            : '只删除 RanPak 中的隔离区配置，浏览器数据仍保留在磁盘。' }}
        </p>
      </div>
      <template #footer>
        <el-button :disabled="deleting" @click="deleteDialogVisible = false">取消</el-button>
        <el-button type="danger" :loading="deleting" @click="confirmRemoveProfile">确认删除</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { ChromeFilled, Link, MoreFilled, Plus, Refresh } from '@element-plus/icons-vue'

const api = window.electronAPI?.browserIsolation
const isAvailable = Boolean(api)
const canCreateShortcut = Boolean(api?.createDesktopShortcut) && window.electronAPI?.platform === 'win32'
const browsers = ref([])
const profiles = ref([])
const loading = ref(false)
const saving = ref(false)
const openingId = ref('')
const shortcutId = ref('')
const dialogVisible = ref(false)
const editingId = ref('')
const deleteDialogVisible = ref(false)
const pendingDeleteProfile = ref(null)
const deleteData = ref(false)
const deleting = ref(false)
const extraArgsText = ref('')
const userAgentQuery = ref('')
const userAgentOptions = [
  {
    label: 'Chrome 143 · Windows 10/11 桌面版',
    category: '桌面端',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  },
  {
    label: 'Microsoft Edge 143 · Windows 10/11 桌面版',
    category: '桌面端',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  },
  {
    label: 'Firefox 138 · Windows 10/11 桌面版',
    category: '桌面端',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:138.0) Gecko/20100101 Firefox/138.0',
  },
  {
    label: 'Safari 26 · macOS 桌面版',
    category: '桌面端',
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  },
  {
    label: 'Chrome 143 · Android 手机',
    category: '移动端',
    value: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  },
  {
    label: 'Microsoft Edge 141 · Android 手机',
    category: '移动端',
    value: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 EdgA/141.0.0.0',
  },
  {
    label: 'Safari 26 · iPhone iOS 18',
    category: '移动端',
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  },
  {
    label: 'Googlebot 2.1 · 搜索引擎爬虫',
    category: '爬虫',
    value: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  },
  { label: 'curl 8 · 命令行客户端', category: '工具', value: 'curl/8.0.0' },
  { label: 'Postman Runtime 7 · API 客户端', category: '工具', value: 'PostmanRuntime/7.43.0' },
]
const filteredUserAgentOptions = computed(() => {
  const query = userAgentQuery.value.trim().toLowerCase()
  if (!query) return userAgentOptions
  return userAgentOptions.filter((option) => `${option.label} ${option.category} ${option.value}`.toLowerCase().includes(query))
})
function filterUserAgents(query) { userAgentQuery.value = query || '' }
const emptySettings = () => ({ startUrl: '', userAgent: '', proxyServer: '', language: '', disableExtensions: false, ignoreCertificateErrors: false, privateMode: false, extraArgs: [] })
const form = reactive({ name: '', browserId: '', settings: emptySettings() })

function unwrap(result) {
  if (!result?.ok) throw new Error(result?.error || '操作失败')
  return result.data
}
async function loadData() {
  if (!api) return
  loading.value = true
  try {
    const data = unwrap(await api.list())
    browsers.value = data.browsers || []
    profiles.value = data.profiles || []
  } catch (error) { ElMessage.error(error.message) }
  finally { loading.value = false }
}
function profilesFor(browserId) { return profiles.value.filter((item) => item.browserId === browserId) }
function profileSummary(profile) {
  if (profile.isDefault) return '使用系统浏览器原有缓存、历史记录、登录状态与 Cookie'
  const settings = profile.settings || {}
  const parts = []
  if (settings.userAgent) parts.push('自定义 UA')
  if (settings.proxyServer) parts.push(`代理 ${settings.proxyServer}`)
  if (settings.startUrl) parts.push(settings.startUrl)
  return parts.join(' · ') || '独立缓存、历史记录与 Cookie'
}
function resetForm(profile) {
  userAgentQuery.value = ''
  form.name = profile?.name || ''
  form.browserId = profile?.browserId || browsers.value[0]?.id || ''
  form.settings = { ...emptySettings(), ...(profile?.settings || {}) }
  extraArgsText.value = (form.settings.extraArgs || []).join('\n')
}
function showCreate() { editingId.value = ''; resetForm(); dialogVisible.value = true }
function showEdit(profile) { editingId.value = profile.id; resetForm(profile); dialogVisible.value = true }
async function saveProfile() {
  if (!form.name.trim() || !form.browserId) return ElMessage.warning('请填写名称并选择浏览器')
  saving.value = true
  try {
    const payload = { name: form.name, browserId: form.browserId, settings: { ...form.settings, extraArgs: extraArgsText.value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) } }
    unwrap(editingId.value ? await api.update(editingId.value, payload) : await api.create(payload))
    dialogVisible.value = false
    ElMessage.success(editingId.value ? '隔离区已更新' : '隔离区已创建')
    await loadData()
  } catch (error) { ElMessage.error(error.message) }
  finally { saving.value = false }
}
async function openProfile(profile) {
  openingId.value = profile.id
  try { unwrap(await api.open(profile.id)); ElMessage.success(`已打开 ${profile.name}`) }
  catch (error) { ElMessage.error(error.message) }
  finally { openingId.value = '' }
}
async function createDesktopShortcut(profile) {
  shortcutId.value = profile.id
  try {
    const result = unwrap(await api.createDesktopShortcut(profile.id))
    ElMessage.success(result.updated ? '桌面快捷方式已更新' : '桌面快捷方式已创建')
  } catch (error) { ElMessage.error(error.message) }
  finally { shortcutId.value = '' }
}
function removeProfile(profile) {
  pendingDeleteProfile.value = profile
  deleteData.value = false
  deleteDialogVisible.value = true
}
async function confirmRemoveProfile() {
  if (!pendingDeleteProfile.value) return
  deleting.value = true
  try {
    unwrap(await api.delete(pendingDeleteProfile.value.id, { deleteData: deleteData.value }))
    ElMessage.success(deleteData.value ? '隔离区及其浏览器数据已删除' : '隔离区配置已删除')
    deleteDialogVisible.value = false
    pendingDeleteProfile.value = null
    await loadData()
  } catch (error) { ElMessage.error(error.message || String(error)) }
  finally { deleting.value = false }
}
onMounted(loadData)
</script>
