<template>
  <div class="h-full min-h-0 overflow-auto px-4 pb-6">
    <div class="mx-auto flex max-w-[1100px] flex-col gap-4">
      <header class="flex items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div>
          <h1 class="text-xl font-semibold text-gray-900">云端管理</h1>
          <p class="mt-1 text-sm text-gray-500">管理云端同步数据与账号。</p>
        </div>
        <el-button :loading="refreshing" @click="refreshAll(true)">刷新</el-button>
      </header>

      <div v-if="!status.loggedIn" class="rounded-lg border border-gray-200 bg-white p-8 text-center shadow-sm">
        <el-icon class="text-4xl text-gray-300"><Connection /></el-icon>
        <p class="mt-3 text-sm text-gray-500">请先在设置中配置并登录云端服务</p>
        <el-button class="mt-4" type="primary" @click="goToSettings">前往设置</el-button>
      </div>

      <template v-else>
        <section class="cloud-overview rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
          <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold text-gray-900">数据概览</h2>
              <p class="mt-1 text-sm text-gray-500">当前同步空间中的完整数据类目与状态</p>
            </div>
            <div class="flex gap-2">
              <el-tag effect="plain">加密同步</el-tag>
              <el-tag :type="status.locked ? 'warning' : 'success'" effect="plain">{{ status.locked ? '同步空间未解锁' : '端到端加密' }}</el-tag>
            </div>
          </div>

          <div class="cloud-kpis">
            <div><span class="kpi-icon blue"><el-icon><DataAnalysis /></el-icon></span><span><small>数据总量</small><strong>{{ overview.total }}</strong></span></div>
            <div><span class="kpi-icon amber"><el-icon><Upload /></el-icon></span><span><small>待上传变更</small><strong>{{ overview.pending }}</strong></span></div>
            <div><span class="kpi-icon violet"><el-icon><Warning /></el-icon></span><span><small>待解决冲突</small><strong>{{ status.conflictCount || 0 }}</strong></span></div>
            <div><span class="kpi-icon green"><el-icon><Clock /></el-icon></span><span><small>上次同步</small><strong class="time">{{ formatTime(status.lastSyncAt) }}</strong></span></div>
          </div>

          <div class="data-category-grid">
            <div v-for="item in dataSummary" :key="item.type" class="data-category-card">
              <div class="category-top"><span>{{ item.label }}</span><strong>{{ item.count }}</strong></div>
              <div class="category-meta">
                <span>{{ item.updatedAt ? `更新于 ${formatRelativeTime(item.updatedAt)}` : '暂无数据' }}</span>
                <el-tag v-if="item.pending" size="small" type="warning" effect="light">待同步 {{ item.pending }}</el-tag>
              </div>
            </div>
          </div>

          <div class="mt-5 flex items-center justify-between border-t border-gray-100 pt-4">
            <span class="text-xs text-gray-400">设备 {{ shortId(status.deviceId) }} · 游标 {{ status.cursor || 0 }}</span>
            <div class="flex gap-2">
              <el-button :loading="syncing" size="small" @click="syncNow">立即同步</el-button>
              <el-button :loading="forcing" size="small" type="danger" plain @click="forceSync">强制同步</el-button>
            </div>
          </div>
        </section>

        <section class="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
          <div class="mb-4 flex items-center justify-between">
            <div>
              <h2 class="text-base font-semibold text-gray-900">同步差异记录</h2>
              <p class="mt-1 text-sm text-gray-500">保留最近 100 次同步，展示每次各类数据的上传、应用、删除与冲突</p>
            </div>
            <el-tag effect="plain">{{ syncHistory.length }} 条</el-tag>
          </div>
          <div v-if="syncHistory.length" class="sync-history-list">
            <article v-for="record in syncHistory" :key="record.id" class="sync-history-item">
              <div class="sync-history-line">
                <span class="sync-status-dot" :class="record.status"></span>
                <div class="sync-history-title">
                  <strong>{{ record.mode === 'force-pull' ? '强制拉取' : '数据同步' }}</strong>
                  <small>{{ formatTime(record.finishedAt || record.createdAt) }} · {{ formatDuration(record) }}</small>
                </div>
                <el-tag :type="record.status === 'success' ? 'success' : 'danger'" size="small">{{ record.status === 'success' ? '成功' : '失败' }}</el-tag>
                <strong class="sync-change-total">{{ auditChangeTotal(record) }} 项差异</strong>
              </div>
              <div v-if="Object.keys(record.changes || {}).length" class="sync-difference-grid">
                <div v-for="(change, type) in record.changes" :key="type" class="sync-difference-row">
                  <span>{{ categoryLabel(type) }}</span>
                  <div>
                    <em v-if="change.uploaded">上传 +{{ change.uploaded }}</em>
                    <em v-if="change.applied" class="applied">应用 +{{ change.applied }}</em>
                    <em v-if="change.deleted" class="deleted">删除 {{ change.deleted }}</em>
                    <em v-if="change.conflicts" class="conflict">冲突 {{ change.conflicts }}</em>
                    <small v-if="!change.uploaded && !change.applied && !change.deleted && !change.conflicts">无内容变化</small>
                  </div>
                </div>
              </div>
              <div v-else-if="record.status === 'success'" class="sync-no-change">本次同步没有产生数据差异</div>
              <div v-if="record.error" class="sync-error">{{ record.error }}</div>
            </article>
          </div>
          <el-empty v-else :image-size="70" description="暂无同步记录，完成一次同步后将在这里展示差异" />
        </section>

        <section v-if="status.role === 'admin'" class="rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
          <div class="mb-4">
            <h2 class="text-base font-semibold text-gray-900">服务设置</h2>
            <p class="mt-1 text-sm text-gray-500">控制云端服务的注册与审核策略</p>
          </div>

          <div class="flex flex-col gap-4">
            <div class="flex items-center justify-between">
              <div>
                <div class="text-sm font-medium text-gray-700">允许新用户注册</div>
                <div class="text-xs text-gray-400">关闭后，新用户无法自行注册，只能由管理员创建</div>
              </div>
              <el-switch v-model="serverSettings.allowRegistration" :loading="settingsSaving" @change="saveServerSettings" />
            </div>
            <div class="flex items-center justify-between">
              <div>
                <div class="text-sm font-medium text-gray-700">新用户需要审核</div>
                <div class="text-xs text-gray-400">开启后，新注册用户需管理员审核通过才能使用</div>
              </div>
              <el-switch v-model="serverSettings.requireApproval" :loading="settingsSaving" @change="saveServerSettings" />
            </div>
          </div>
        </section>

        <section v-if="status.role === 'admin'" class="rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
          <div class="mb-4 flex items-center justify-between">
            <div>
              <h2 class="text-base font-semibold text-gray-900">用户管理</h2>
              <p class="mt-1 text-sm text-gray-500">管理云端服务的注册用户</p>
            </div>
            <el-button type="primary" size="small" @click="showCreateDialog">新增用户</el-button>
          </div>

          <el-table :data="users" stripe>
            <el-table-column prop="id" label="ID" width="60" />
            <el-table-column prop="username" label="用户名" />
            <el-table-column prop="role" label="角色" width="100">
              <template #default="{ row }">
                <el-tag :type="row.role === 'admin' ? 'danger' : 'info'" size="small">
                  {{ row.role === 'admin' ? '管理员' : '普通用户' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="140">
              <template #default="{ row }">
                <el-tag v-if="row.status === 'pending'" type="warning" size="small">待审核</el-tag>
                <el-tag v-else type="success" size="small">活跃</el-tag>
                <el-tag v-if="row.totpEnabled" type="info" size="small" class="ml-1">2FA</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="createdAt" label="创建时间" width="180">
              <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
            </el-table-column>
            <el-table-column label="操作" width="200" fixed="right">
              <template #default="{ row }">
                <el-button v-if="row.status === 'pending'" size="small" link type="success" @click="handleApprove(row)">通过</el-button>
                <el-button size="small" link type="primary" @click="showEditDialog(row)">编辑</el-button>
                <el-button size="small" link type="danger" :disabled="row.username === status.username" @click="handleDelete(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </section>
      </template>
    </div>

    <el-dialog v-model="userDialogVisible" :title="editingUser ? '编辑用户' : '新增用户'" width="400px">
      <el-form label-position="top">
        <el-form-item label="用户名">
          <el-input v-model="userForm.username" :disabled="!!editingUser" placeholder="3-32 个字符" />
        </el-form-item>
        <el-form-item :label="editingUser ? '新密码（留空不修改）' : '密码'">
          <el-input v-model="userForm.password" type="password" show-password placeholder="至少 6 个字符" />
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="userForm.role" class="w-full">
            <el-option label="普通用户" value="user" />
            <el-option label="管理员" value="admin" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="userDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="userSaving" @click="saveUser">确定</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Clock, Connection, DataAnalysis, Upload, Warning } from '@element-plus/icons-vue'

const router = useRouter()
const status = reactive({ loggedIn: false, username: '', role: '', lastSyncAt: 0 })
const syncing = ref(false)
const forcing = ref(false)
const refreshing = ref(false)
const users = ref([])
const cloudData = ref({})
const overview = reactive({ total: 0, pending: 0 })
const syncHistory = ref([])

const dataSummary = computed(() => {
  return Object.values(cloudData.value)
})

const userDialogVisible = ref(false)
const editingUser = ref(null)
const userSaving = ref(false)
const userForm = reactive({ username: '', password: '', role: 'user' })

const serverSettings = reactive({ allowRegistration: true, requireApproval: false })
const settingsSaving = ref(false)

onMounted(async () => {
  await refreshAll(false)
})

async function loadStatus() {
  const res = await window.electronAPI?.cloudSync?.getStatus?.()
  if (res?.ok && res.data) {
    Object.assign(status, res.data)
  }
}

async function refreshAll(showMessage = false) {
  refreshing.value = true
  const res = await window.electronAPI?.cloudSync?.refreshStatus?.()
  refreshing.value = false
  if (res?.ok && res.data) {
    Object.assign(status, res.data)
    const detail = res.data.overview || { items: [], total: 0, pending: 0 }
    cloudData.value = Object.fromEntries((detail.items || []).map((item) => [item.type, item]))
    Object.assign(overview, { total: detail.total || 0, pending: detail.pending || 0 })
    syncHistory.value = res.data.syncAudits || []
    if (status.role === 'admin') await Promise.all([loadUsers(), loadServerSettings()])
    if (showMessage) ElMessage.success('云端状态已刷新')
  } else {
    await loadStatus()
    if (showMessage) ElMessage.error(res?.error || '刷新失败')
  }
}

async function loadUsers() {
  const res = await window.electronAPI?.cloudSync?.getUsers?.()
  if (res?.ok && res.data) {
    users.value = res.data
  }
}

async function syncNow() {
  syncing.value = true
  const res = await window.electronAPI?.cloudSync?.syncNow?.()
  syncing.value = false
  if (res?.ok) {
    const summary = res.data?.summary || {}
    ElMessage.success(`同步完成：上传 ${summary.pushed || 0} 项，应用 ${summary.applied || 0} 项`)
    await refreshAll(false)
  } else {
    ElMessage.error(res?.error || '同步失败')
  }
}

async function forceSync() {
  try {
    await ElMessageBox.confirm('将完整拉取云端数据，并删除或覆盖本机全部可同步数据。本机未上传的修改会永久丢失；仅本机图片资产不受影响。', '确认强制同步', { type: 'error', confirmButtonText: '强制覆盖本机', cancelButtonText: '取消' })
    forcing.value = true
    const res = await window.electronAPI?.cloudSync?.forcePull?.()
    if (!res?.ok) throw new Error(res?.error || '强制同步失败')
    ElMessage.success(`强制同步完成：已读取 ${res.data?.operations || 0} 个操作，恢复 ${res.data?.entities || 0} 条数据`)
    await refreshAll(false)
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error?.message || '强制同步失败')
  } finally { forcing.value = false }
}

function goToSettings() {
  router.push({ path: '/settings', query: { section: 'cloud' } })
}

function showCreateDialog() {
  editingUser.value = null
  Object.assign(userForm, { username: '', password: '', role: 'user' })
  userDialogVisible.value = true
}

function showEditDialog(user) {
  editingUser.value = user
  Object.assign(userForm, { username: user.username, password: '', role: user.role })
  userDialogVisible.value = true
}

async function saveUser() {
  if (!editingUser.value && (!userForm.username || !userForm.password)) {
    ElMessage.warning('请填写用户名和密码')
    return
  }
  userSaving.value = true

  let res
  if (editingUser.value) {
    const data = { id: editingUser.value.id, role: userForm.role }
    if (userForm.password) data.password = userForm.password
    res = await window.electronAPI?.cloudSync?.updateUser?.(data)
  } else {
    res = await window.electronAPI?.cloudSync?.createUser?.(userForm)
  }

  userSaving.value = false
  if (res?.ok) {
    ElMessage.success(editingUser.value ? '更新成功' : '创建成功')
    userDialogVisible.value = false
    await loadUsers()
  } else {
    ElMessage.error(res?.error || '操作失败')
  }
}

async function loadServerSettings() {
  const res = await window.electronAPI?.cloudSync?.getServerSettings?.()
  if (res?.ok && res.data) {
    serverSettings.allowRegistration = res.data.allowRegistration
    serverSettings.requireApproval = res.data.requireApproval
  }
}

async function saveServerSettings() {
  settingsSaving.value = true
  const res = await window.electronAPI?.cloudSync?.updateServerSettings?.({
    allowRegistration: serverSettings.allowRegistration,
    requireApproval: serverSettings.requireApproval,
  })
  settingsSaving.value = false
  if (res?.ok) {
    ElMessage.success('设置已保存')
  } else {
    ElMessage.error(res?.error || '保存失败')
    await loadServerSettings()
  }
}

async function handleApprove(user) {
  try {
    await ElMessageBox.confirm(`确定通过用户「${user.username}」的注册审核？`, '审核确认', {
      type: 'info',
      confirmButtonText: '通过',
      cancelButtonText: '取消',
    })
  } catch { return }

  const res = await window.electronAPI?.cloudSync?.approveUser?.(user.id)
  if (res?.ok) {
    ElMessage.success('用户已通过审核')
    await loadUsers()
  } else {
    ElMessage.error(res?.error || '操作失败')
  }
}

async function handleDelete(user) {
  try {
    await ElMessageBox.confirm(`确定删除用户「${user.username}」？该操作将同时删除其云端数据。`, '确认删除', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch { return }

  const res = await window.electronAPI?.cloudSync?.deleteUser?.(user.id)
  if (res?.ok) {
    ElMessage.success('删除成功')
    await loadUsers()
  } else {
    ElMessage.error(res?.error || '删除失败')
  }
}

const categoryLabels = {
  ai_config: 'AI 配置', feature_visibility: '功能可见性', ssh_profile: 'SSH 连接', ssh_profiles: 'SSH 连接',
  ssh_folder: 'SSH 连接分组', ssh_private_key: 'SSH 私钥', ssh_import_source: 'SSH 导入源',
  ssh_preset_command: 'SSH 预设指令', ssh_preset_commands: 'SSH 预设指令', ssh_history: 'SSH 历史',
  dns_account: '域名账号', dns_accounts: '域名账号', local_storage: '应用偏好数据',
}
function categoryLabel(type) { return categoryLabels[type] || type }
function auditChangeTotal(record) {
  return Object.values(record.changes || {}).reduce((total, change) => total + Number(change.uploaded || 0) + Number(change.applied || 0) + Number(change.deleted || 0) + Number(change.conflicts || 0), 0)
}
function formatDuration(record) {
  const ms = Math.max(0, Number(record.finishedAt || 0) - Number(record.startedAt || record.finishedAt || 0))
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`
}
function shortId(value) { return value ? String(value).slice(0, 8) : '未知' }
function formatRelativeTime(ts) {
  const seconds = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  if (seconds < 86400 * 7) return `${Math.floor(seconds / 86400)} 天前`
  return formatTime(ts)
}

function formatTime(ts) {
  if (!ts) return '从未'
  return new Date(ts).toLocaleString()
}
</script>

<style scoped>
.cloud-overview { background: linear-gradient(145deg, #fff 60%, #f7f9ff); }
.cloud-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }
.cloud-kpis > div { display: flex; align-items: center; gap: 11px; min-height: 70px; padding: 12px; border: 1px solid #edf0f5; border-radius: 13px; background: rgba(255,255,255,.86); }
.cloud-kpis > div > span:last-child { display: flex; flex-direction: column; min-width: 0; }
.cloud-kpis small { color: #94a3b8; font-size: 11px; }
.cloud-kpis strong { margin-top: 3px; color: #1e293b; font-size: 21px; line-height: 1; }
.cloud-kpis strong.time { overflow: hidden; font-size: 12px; line-height: 1.25; text-overflow: ellipsis; white-space: nowrap; }
.kpi-icon { display: grid; place-items: center; flex: 0 0 auto; width: 36px; height: 36px; border-radius: 11px; font-size: 17px; }
.kpi-icon.blue { color: #2563eb; background: #eff6ff; }.kpi-icon.amber { color: #d97706; background: #fffbeb; }
.kpi-icon.violet { color: #7c3aed; background: #f5f3ff; }.kpi-icon.green { color: #059669; background: #ecfdf5; }
.data-category-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; }
.data-category-card { padding: 12px 13px; border: 1px solid #edf0f4; border-radius: 11px; background: #fff; transition: transform .18s ease, box-shadow .18s ease; }
.data-category-card:hover { transform: translateY(-1px); box-shadow: 0 7px 20px rgba(37, 60, 110, .07); }
.category-top,.category-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.category-top span { overflow: hidden; color: #475569; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.category-top strong { color: #4f46e5; font-size: 18px; }
.category-meta { margin-top: 5px; color: #a1aab8; font-size: 10px; }
.sync-history-list { display: flex; flex-direction: column; gap: 10px; max-height: 560px; overflow-y: auto; padding-right: 3px; }
.sync-history-item { padding: 14px; border: 1px solid #e8edf4; border-radius: 13px; background: #fff; }
.sync-history-line { display: flex; align-items: center; gap: 10px; }
.sync-status-dot { width: 9px; height: 9px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 0 4px #fee2e2; }
.sync-status-dot.success { background: #10b981; box-shadow: 0 0 0 4px #d1fae5; }
.sync-history-title { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.sync-history-title strong { color: #334155; font-size: 13px; }.sync-history-title small { margin-top: 2px; color: #94a3b8; font-size: 10px; }
.sync-change-total { color: #64748b; font-size: 11px; font-weight: 500; }
.sync-difference-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin: 12px 0 0 19px; }
.sync-difference-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 9px; border-radius: 8px; background: #f8fafc; }
.sync-difference-row > span { color: #64748b; font-size: 11px; }.sync-difference-row > div { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
.sync-difference-row em { padding: 2px 5px; border-radius: 5px; color: #2563eb; font-size: 9px; font-style: normal; background: #dbeafe; }
.sync-difference-row em.applied { color: #059669; background: #d1fae5; }.sync-difference-row em.deleted { color: #dc2626; background: #fee2e2; }.sync-difference-row em.conflict { color: #d97706; background: #fef3c7; }
.sync-difference-row small,.sync-no-change { color: #94a3b8; font-size: 10px; }.sync-no-change { margin: 10px 0 0 19px; }
.sync-error { margin: 10px 0 0 19px; padding: 8px 10px; border-radius: 8px; color: #b91c1c; font-size: 11px; background: #fef2f2; }
@media (max-width: 820px) { .cloud-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }.data-category-grid,.sync-difference-grid { grid-template-columns: 1fr; } }
</style>
