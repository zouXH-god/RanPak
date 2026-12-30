<template>
  <div class="h-full min-h-0 overflow-auto px-4 pb-6">
    <div class="mx-auto flex max-w-[1100px] flex-col gap-4">
      <header class="flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div>
          <h1 class="text-xl font-semibold text-gray-900">设备控制</h1>
          <p class="mt-1 text-sm text-gray-500">查看并控制同一云端账号下的其他 Windows 电脑。</p>
        </div>
        <div class="flex items-center gap-2">
          <el-tag :type="state.connected ? 'success' : 'danger'" effect="light">
            {{ state.connected ? '控制服务已连接' : '控制服务未连接' }}
          </el-tag>
          <el-button :loading="refreshing" @click="refresh">刷新</el-button>
          <router-link to="/codex-remote"><el-button>Codex 管理</el-button></router-link>
        </div>
      </header>

      <section class="rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 class="font-semibold text-gray-900">本机被控设置</h2>
            <p class="mt-1 text-sm text-gray-500">仅影响当前电脑；关闭时，远程关机和重启仍需在本机确认。</p>
          </div>
          <div class="flex items-center gap-3">
            <span class="text-sm text-gray-600">允许远程直接关机</span>
            <el-switch
              :model-value="state.allowRemotePowerWithoutConfirmation"
              :loading="powerSettingSaving"
              @change="setDirectPower"
            />
          </div>
        </div>
        <el-alert
          v-if="state.allowRemotePowerWithoutConfirmation"
          class="mt-3"
          type="warning"
          :closable="false"
          title="已允许控制端无需本机确认便可关机或重启这台电脑。"
        />
      </section>

      <section class="rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 class="font-semibold text-gray-900">本机快捷应用 · {{ state.quickApps.length }}</h2>
            <p class="mt-1 text-sm text-gray-500">选择应用快捷方式，自动保存名称与图标，供其他电脑和手机远程启动。</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <el-button :loading="appsSaving" :disabled="appsSaving" @click="configureApps('add')">添加快捷方式</el-button>
            <el-button :loading="appsSaving" :disabled="appsSaving" @click="configureApps('sync')">快速设置：同步固定应用</el-button>
          </div>
        </div>
        <p class="mt-2 text-xs text-gray-500">仅同步开始菜单右侧固定的快捷应用，移除已取消固定的条目，并保留手动添加的快捷方式。</p>
        <div v-if="state.quickApps.length" class="mt-4 grid max-h-80 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
          <div v-for="app in state.quickApps" :key="app.id" class="flex min-w-0 items-center gap-3 border-b border-gray-100 py-2">
            <img v-if="app.icon" :src="app.icon" alt="" class="h-8 w-8 shrink-0 object-contain" />
            <span v-else class="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-gray-100 text-sm" aria-hidden="true">{{ app.name.slice(0, 1) }}</span>
            <span class="min-w-0 flex-1 truncate text-sm" :title="app.name">{{ app.name }}</span>
            <el-button text :disabled="appsSaving" :aria-label="`移除 ${app.name}`" @click="configureApps('remove', app.id)">移除</el-button>
          </div>
        </div>
        <el-empty v-else :image-size="48" description="尚未配置快捷应用，可添加快捷方式或同步开始菜单固定应用" />
      </section>

      <el-alert v-if="state.lastError" type="warning" :closable="false" :title="state.lastError" />

      <section v-if="!selected" class="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
        <div class="mb-4 flex items-center justify-between">
          <div>
            <h2 class="font-semibold text-gray-900">设备列表</h2>
            <p class="mt-1 text-sm text-gray-500">显示同一账号下的电脑、手机与当前设备。</p>
          </div>
          <span class="text-sm text-gray-400">在线 {{ onlineCount }} / {{ state.devices.length }}</span>
        </div>

        <div v-if="state.devices.length" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <article v-for="device in state.devices" :key="device.deviceId" class="device-card"
            :class="{ 'drag-ready': draggingDeviceId === device.deviceId }"
            @dragenter.prevent="onDeviceDragEnter(device, $event)" @dragover.prevent="onDeviceDragEnter(device, $event)"
            @dragleave="onDeviceDragLeave(device, $event)" @drop.prevent="onDeviceDrop(device, $event)">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <h3 class="truncate font-semibold text-gray-800">{{ deviceIcon(device) }} {{ device.name || platformLabel(device) }}</h3>
                <p class="mt-1 text-xs text-gray-500">{{ platformLabel(device) }}<span v-if="device.isSelf"> · 本机</span></p>
                <p class="mt-1 truncate text-xs text-gray-400">{{ device.deviceId }}</p>
              </div>
              <span class="status-dot" :class="device.online ? 'online' : 'offline'"></span>
            </div>
            <div class="mt-5 flex items-center justify-between">
              <span class="text-xs" :class="device.online ? 'text-emerald-600' : 'text-gray-400'">
                {{ device.online ? '在线' : `离线 · ${formatTime(device.lastSeenAt)}` }}
              </span>
              <div class="flex gap-2">
                <el-button size="small" @click="renameDevice(device)">编辑名称</el-button>
                <el-button v-if="!device.isSelf" size="small" type="success" plain :disabled="!device.online || !state.connected" @click="sendFile(device)">传文件</el-button>
                <el-button
                  v-if="device.platform === 'windows' && !device.isSelf"
                  size="small" type="primary" :disabled="!device.online || !state.connected"
                  @click="connectDevice(device)"
                >连接控制</el-button>
                <el-tag v-else size="small" type="info">{{ device.isSelf ? '当前设备' : '状态展示' }}</el-tag>
              </div>
            </div>
          </article>
        </div>
        <el-empty v-else :description="state.connected ? '暂无其他电脑，请在另一台 PC 登录同一账号' : '请先在设置中登录云端账号'" />
      </section>

      <section v-if="state.fileTransfers?.length" class="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
        <div class="mb-4 flex items-center justify-between">
          <div>
            <h2 class="font-semibold text-gray-900">快速文件互传</h2>
            <p class="mt-1 text-sm text-gray-500">优先使用局域网直连，无法直连时自动经云端中继。</p>
          </div>
        </div>
        <div class="space-y-3">
          <div v-for="transfer in state.fileTransfers" :key="transfer.id" class="rounded-lg border border-gray-200 p-3">
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="truncate text-sm font-medium text-gray-800">{{ transfer.direction === 'send' ? '发送' : '接收' }}：{{ transfer.name }}</div>
                <div class="mt-1 text-xs text-gray-400">{{ transfer.route === 'direct' ? '局域网直连' : '云端中继' }} · {{ transferLabel(transfer) }}</div>
              </div>
              <span v-if="transfer.direction === 'receive' && transfer.status === 'completed'" class="text-xs text-emerald-600">已保存到下载目录</span>
            </div>
            <el-progress class="mt-2" :percentage="transferPercent(transfer)" :status="transfer.status === 'failed' ? 'exception' : transfer.status === 'completed' ? 'success' : undefined" />
            <p v-if="transfer.error" class="mt-1 text-xs text-red-500">{{ transfer.error }}</p>
          </div>
        </div>
      </section>

      <section v-if="state.transferHistory?.length" class="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
        <div class="mb-4">
          <h2 class="font-semibold text-gray-900">传输历史</h2>
          <p class="mt-1 text-sm text-gray-500">最近完成的发送与接收记录。</p>
        </div>
        <div class="divide-y divide-gray-100">
          <div v-for="item in state.transferHistory" :key="item.id" class="flex flex-wrap items-center justify-between gap-4 py-3">
            <div class="min-w-0">
              <div class="truncate text-sm font-medium text-gray-800">{{ item.direction === 'send' ? '发送' : '接收' }}：{{ item.name }}</div>
              <div class="mt-1 text-xs text-gray-400">{{ item.deviceName }} · {{ formatFileSize(item.size) }} · {{ formatTime(item.completedAt) }}</div>
              <div v-if="item.path" class="mt-1 truncate text-xs text-gray-400">{{ item.path }}</div>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <el-tag size="small" type="success">已完成</el-tag>
              <el-button size="small" plain :disabled="!item.path" @click="openTransferFile(item)">打开文件</el-button>
              <el-button size="small" plain :disabled="!item.path" @click="openTransferFolder(item)">打开文件夹</el-button>
              <el-button size="small" plain type="danger" @click="deleteTransferHistory(item)">删除</el-button>
            </div>
          </div>
        </div>
      </section>

      <template v-if="selected">
        <section class="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <el-button plain @click="disconnect">返回列表</el-button>
              <div>
                <h2 class="font-semibold text-gray-900">{{ selected.name }}</h2>
                <p class="mt-1 text-xs text-gray-400">{{ sessionLabel }}</p>
              </div>
            </div>
            <el-tag :type="sessionReady ? 'success' : 'warning'">{{ sessionReady ? '已连接' : '正在连接' }}</el-tag>
          </div>
        </section>

        <section class="control-grid">
          <article class="panel media-panel">
            <div class="panel-title">正在播放</div>
            <div v-if="media.available" class="mt-5">
              <img v-if="mediaCoverUrl" class="media-cover object-cover" :src="mediaCoverUrl" alt="媒体封面" />
              <div v-else class="media-cover">♫</div>
              <h3 class="mt-4 truncate text-lg font-semibold text-gray-900">{{ media.title || '未知曲目' }}</h3>
              <p class="mt-1 truncate text-sm text-gray-500">{{ media.artist || media.albumTitle || media.sourceAppId || '未知艺术家' }}</p>
              <div class="mt-5 h-1.5 overflow-hidden rounded-full bg-gray-100">
                <div class="h-full rounded-full bg-blue-500" :style="{ width: `${mediaProgress}%` }"></div>
              </div>
              <div class="mt-1 flex justify-between text-xs text-gray-400">
                <span>{{ duration(media.positionMs) }}</span><span>{{ duration(media.durationMs) }}</span>
              </div>
            </div>
            <el-empty v-else :image-size="64" :description="media.error ? `媒体状态读取失败：${media.error}` : '目标电脑当前没有媒体会话'" />
            <div class="mt-5 flex justify-center gap-3">
              <el-button circle :disabled="!sessionReady" @click="send('media.previous')">⏮</el-button>
              <el-button circle type="primary" size="large" :disabled="!sessionReady" @click="send('media.playPause')">
                {{ media.status === 'playing' ? '⏸' : '▶' }}
              </el-button>
              <el-button circle :disabled="!sessionReady" @click="send('media.next')">⏭</el-button>
            </div>
          </article>

          <article class="panel">
            <div class="flex items-center justify-between gap-3">
              <div class="panel-title">音量</div>
              <el-tag :type="system.muted ? 'warning' : 'info'">
                {{ system.volumePercent == null ? '未知' : `${system.volumePercent}%${system.muted ? ' · 静音' : ''}` }}
              </el-tag>
            </div>
            <div class="mt-4 flex gap-2">
              <el-input-number v-model="volumeInput" :min="0" :max="100" :step="1" step-strictly class="flex-1" />
              <el-button type="primary" :disabled="!sessionReady" @click="setVolume">设置音量</el-button>
            </div>
            <div class="mt-5 grid grid-cols-3 gap-2">
              <el-button :disabled="!sessionReady" @click="send('volume.down')">音量 −</el-button>
              <el-button :disabled="!sessionReady" @click="send('volume.mute')">静音</el-button>
              <el-button :disabled="!sessionReady" @click="send('volume.up')">音量 +</el-button>
            </div>

            <div class="mt-7 flex items-center justify-between gap-3">
              <div class="panel-title">电源</div>
              <el-tag :type="system.locked ? 'warning' : 'success'">{{ system.locked ? '已锁屏' : '已解锁' }}</el-tag>
            </div>
            <div class="mt-3 grid grid-cols-2 gap-2">
              <el-button :disabled="!sessionReady" @click="send('power.lock')">锁定</el-button>
              <el-button :disabled="!sessionReady" @click="confirmPower('power.sleep', '睡眠')">睡眠</el-button>
              <el-button type="danger" plain :disabled="!sessionReady" @click="confirmPower('power.restart', '重启')">重启</el-button>
              <el-button type="danger" plain :disabled="!sessionReady" @click="confirmPower('power.shutdown', '关机')">关机</el-button>
            </div>
          </article>

          <article class="panel keyboard-panel">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <h2 class="panel-title">快捷应用</h2>
              <el-button :disabled="!sessionReady || !selected.capabilities?.quickApps" @click="send('apps.list', { offset: 0 })">刷新应用列表</el-button>
            </div>
            <p v-if="!selected.capabilities?.quickApps" class="mt-3 text-sm text-gray-500">目标电脑需要更新客户端以支持快捷应用。</p>
            <div v-else-if="selected.quickApps?.length" class="mt-4 grid max-h-80 grid-cols-2 gap-2 overflow-auto sm:grid-cols-3">
              <button v-for="app in selected.quickApps" :key="app.id" type="button" :disabled="!sessionReady" :title="`启动 ${app.name}`"
                class="flex min-w-0 items-center gap-3 rounded-lg border border-gray-200 p-3 text-left hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-50"
                @click="send('apps.launch', { id: app.id })">
                <img v-if="app.icon" :src="app.icon" alt="" class="h-8 w-8 shrink-0 object-contain" />
                <span v-else aria-hidden="true" class="text-gray-500">{{ app.name.slice(0, 1) }}</span>
                <span class="truncate text-sm">{{ app.name }}</span>
              </button>
            </div>
            <el-empty v-else :image-size="48" :description="selected.quickAppsLoaded ? '目标电脑尚未配置快捷应用，请在该 PC 上添加或同步开始菜单固定应用' : '连接后自动获取，也可点击刷新应用列表重试'" />
          </article>

          <article class="panel keyboard-panel">
            <div class="panel-title">键盘输入</div>
            <p class="mt-2 text-sm text-gray-500">文字会通过目标电脑剪贴板粘贴到当前聚焦窗口。</p>
            <el-input v-model="inputText" class="mt-4" type="textarea" :rows="4" maxlength="4096" show-word-limit placeholder="输入要发送的文字" />
            <div class="mt-3 flex justify-end">
              <el-button type="primary" :disabled="!sessionReady || !inputText" @click="sendText">发送文字</el-button>
            </div>
            <div class="mt-5 flex flex-wrap gap-2">
              <el-button v-for="key in keys" :key="key.value" size="small" :disabled="!sessionReady" @click="send('input.key', { key: key.value })">{{ key.label }}</el-button>
              <el-button size="small" :disabled="!sessionReady" @click="send('input.chord', { keys: ['ctrl', 'a'] })">Ctrl+A</el-button>
              <el-button size="small" :disabled="!sessionReady" @click="send('input.chord', { keys: ['ctrl', 'c'] })">Ctrl+C</el-button>
              <el-button size="small" :disabled="!sessionReady" @click="send('input.chord', { keys: ['ctrl', 'v'] })">Ctrl+V</el-button>
              <el-button size="small" :disabled="!sessionReady" @click="send('input.chord', { keys: ['alt', 'tab'] })">Alt+Tab</el-button>
            </div>
          </article>

          <article class="panel keyboard-panel">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div class="panel-title">屏幕截取</div>
                <p class="mt-2 text-sm text-gray-500">点击后截取目标电脑当前主屏幕，图片仅返回当前控制端。</p>
              </div>
              <el-button type="primary" :loading="screenshotLoading" :disabled="!sessionReady" @click="captureScreen">截取屏幕</el-button>
            </div>
            <div v-if="screenshot" class="mt-4 overflow-hidden rounded-lg border border-gray-200 bg-gray-950">
              <img class="mx-auto block max-h-[640px] max-w-full object-contain" :src="screenshotUrl" alt="目标电脑屏幕截图" />
            </div>
            <el-empty v-else :image-size="56" description="尚未截取屏幕" />
          </article>
        </section>
      </template>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

const api = window.electronAPI?.remoteControl
const state = reactive({ connected: false, selfDeviceId: '', devices: [], quickApps: [], fileTransfers: [], transferHistory: [], lastError: '', lastCommandResult: null, allowRemotePowerWithoutConfirmation: false })
const appsSaving = ref(false)

async function configureApps(action, id) {
  appsSaving.value = true
  try {
    const next = await invoke(() => action === 'add' ? api.addQuickApps() : action === 'sync' ? api.syncQuickApps() : api.removeQuickApp(id))
    if (next) {
      applyState(next)
      if (action === 'sync') ElMessage.success(`已同步，当前共 ${next.quickApps.length} 个快捷应用`)
    }
  } finally { appsSaving.value = false }
}
const selectedId = ref('')
const refreshing = ref(false)
const powerSettingSaving = ref(false)
const inputText = ref('')
const volumeInput = ref(0)
const screenshotLoading = ref(false)
const draggingDeviceId = ref('')
let screenshotTimer = null
let unsubscribe = null
let lastResultTimestamp = 0

const selected = computed(() => state.devices.find((device) => device.deviceId === selectedId.value) || null)
const media = computed(() => selected.value?.state?.media || { available: false })
const mediaCoverUrl = computed(() => media.value?.cover?.data ? `data:${media.value.cover.mimeType || 'image/jpeg'};base64,${media.value.cover.data}` : '')
const system = computed(() => selected.value?.state?.system || { volumePercent: null, muted: false, locked: false })
const screenshot = computed(() => selected.value?.screenshot || null)
const screenshotUrl = computed(() => screenshot.value?.data ? `data:${screenshot.value.mimeType || 'image/jpeg'};base64,${screenshot.value.data}` : '')
const sessionReady = computed(() => selected.value?.session?.status === 'connected' && selected.value?.online)
watch(sessionReady, (ready) => {
  if (ready && selected.value?.capabilities?.quickApps) send('apps.list', { offset: 0 })
})
const sessionLabel = computed(() => sessionReady.value ? `通过${selected.value?.session?.route === 'relay' ? '云端中继' : '局域网'}连接` : '正在建立安全会话…')
const onlineCount = computed(() => state.devices.filter((device) => device.online).length)
const mediaProgress = computed(() => {
  const total = Number(media.value.durationMs) || 0
  return total ? Math.min(100, Math.max(0, (Number(media.value.positionMs) || 0) / total * 100)) : 0
})
const keys = [
  { label: 'Enter', value: 'enter' }, { label: 'Esc', value: 'escape' },
  { label: 'Tab', value: 'tab' }, { label: 'Backspace', value: 'backspace' },
  { label: '↑', value: 'up' }, { label: '↓', value: 'down' },
  { label: '←', value: 'left' }, { label: '→', value: 'right' },
]

function applyState(next) {
  if (!next) return
  Object.assign(state, next)
}

async function invoke(operation, showError = true) {
  if (!api) {
    if (showError) ElMessage.error('设备控制仅可在桌面应用中使用')
    return null
  }
  const result = await operation()
  if (!result?.ok) {
    if (showError) ElMessage.error(result?.error || '操作失败')
    return null
  }
  return result.data
}

async function refresh() {
  refreshing.value = true
  try {
    applyState(await invoke(() => api.refresh()))
    if (selectedId.value && sessionReady.value) await send('state.get')
  } finally { refreshing.value = false }
}

async function setDirectPower(enabled) {
  powerSettingSaving.value = true
  try {
    const next = await invoke(() => api.setDirectPower(enabled))
    if (next) {
      applyState(next)
      ElMessage.success(enabled ? '当前电脑已允许远程直接关机' : '当前电脑已恢复关机二次确认')
    }
  } finally { powerSettingSaving.value = false }
}

async function connectDevice(device) {
  selectedId.value = device.deviceId
  const next = await invoke(() => api.openSession(device.deviceId))
  if (!next) selectedId.value = ''
  else applyState(next)
}

async function renameDevice(device) {
  try {
    const { value } = await ElMessageBox.prompt('名称会同步到同一账号下的其他设备。', '编辑设备名称', {
      inputValue: device.name || '', inputPlaceholder: '输入设备名称', inputPattern: /^.{1,128}$/,
      inputErrorMessage: '名称不能为空且不能超过 128 个字符', confirmButtonText: '保存', cancelButtonText: '取消',
    })
    const next = await invoke(() => api.renameDevice(device.deviceId, value.trim()))
    if (next) applyState(next)
  } catch {}
}

async function sendFile(device) {
  const next = await invoke(() => api.sendFile(device.deviceId))
  if (next) applyState(next)
}

async function openTransferFile(item) {
  await invoke(() => api.openTransferFile(item.id))
}

async function openTransferFolder(item) {
  await invoke(() => api.openTransferFolder(item.id))
}

async function deleteTransferHistory(item) {
  const deletesFile = item.direction === 'receive' && item.path
  try {
    await ElMessageBox.confirm(
      deletesFile
        ? `将删除接收文件“${item.name}”及其传输记录，此操作无法撤销。`
        : `将移除“${item.name}”的传输记录，发送时选取的原文件不会被删除。`,
      '删除传输记录',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    )
    const next = await invoke(() => api.deleteTransferHistory(item.id))
    if (next) {
      applyState(next)
      ElMessage.success(deletesFile ? '文件和传输记录已删除' : '传输记录已删除')
    }
  } catch {}
}

function canDropFile(device) {
  return !device.isSelf && device.online && state.connected
}

function onDeviceDragEnter(device, event) {
  if (!canDropFile(device) || !event.dataTransfer?.types?.includes('Files')) return
  draggingDeviceId.value = device.deviceId
  event.dataTransfer.dropEffect = 'copy'
}

function onDeviceDragLeave(device, event) {
  if (event.currentTarget.contains(event.relatedTarget)) return
  if (draggingDeviceId.value === device.deviceId) draggingDeviceId.value = ''
}

async function onDeviceDrop(device, event) {
  draggingDeviceId.value = ''
  if (!canDropFile(device)) return ElMessage.warning('只能向在线设备发送文件')
  const file = event.dataTransfer?.files?.[0]
  if (!file) return
  const next = await invoke(() => api.sendDroppedFile(device.deviceId, file))
  if (next) {
    applyState(next)
    ElMessage.success(`开始发送 ${file.name}`)
  }
}

function transferPercent(transfer) {
  if (transfer.status === 'completed') return 100
  return transfer.size ? Math.min(100, Math.round((transfer.transferred || 0) / transfer.size * 100)) : 0
}

function formatFileSize(value) {
  const size = Number(value) || 0
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

function transferLabel(transfer) {
  const labels = { waiting: '等待接收端', sending: '发送中', receiving: '接收中', completed: '已完成', failed: '失败' }
  return `${labels[transfer.status] || transfer.status} · ${formatBytes(transfer.transferred || 0)} / ${formatBytes(transfer.size || 0)}`
}

function formatBytes(value) {
  const size = Number(value) || 0
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`
  return `${(size / 1024 / 1024).toFixed(1)} MiB`
}

async function disconnect() {
  const id = selectedId.value
  selectedId.value = ''
  if (id) applyState(await invoke(() => api.closeSession(id), false))
}

async function send(command, args = {}) {
  if (!selectedId.value) return
  await invoke(() => api.command(selectedId.value, command, args))
}

async function sendText() {
  const text = inputText.value
  await send('input.text', { text })
  inputText.value = ''
}

async function setVolume() {
  const value = Math.min(100, Math.max(0, Math.round(Number(volumeInput.value) || 0)))
  volumeInput.value = value
  await send('volume.set', { value })
}

async function captureScreen() {
  screenshotLoading.value = true
  clearTimeout(screenshotTimer)
  screenshotTimer = setTimeout(() => { screenshotLoading.value = false }, 15000)
  await send('screen.capture')
}

async function confirmPower(command, label) {
  try {
    const targetHint = ['power.shutdown', 'power.restart'].includes(command)
      ? '系统将强制关闭目标电脑中正在运行的应用，未保存的内容可能丢失。目标电脑还会显示二次确认。'
      : ''
    await ElMessageBox.confirm(`确定要让“${selected.value?.name}”${label}吗？${targetHint}`, `${label}电脑`, { type: 'warning', confirmButtonText: label, cancelButtonText: '取消' })
    await send(command)
  } catch {}
}

function duration(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function formatTime(value) {
  if (!value) return '未知时间'
  return new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function platformLabel(device) {
  return String(device?.platform).toLowerCase() === 'android' ? 'Android 手机' : 'Windows 电脑'
}

function deviceIcon(device) {
  return String(device?.platform).toLowerCase() === 'android' ? '📱' : '🖥️'
}

watch(() => state.lastCommandResult, (result) => {
  if (!result?.timestamp || result.timestamp === lastResultTimestamp) return
  lastResultTimestamp = result.timestamp
  if (!result.ok) ElMessage.error(result.error || '目标电脑执行失败')
  else if (result.launchedApp) ElMessage.success(`已请求启动 ${result.launchedApp}`)
}, { deep: true })

watch(() => system.value.volumePercent, (value) => {
  if (value != null && Number.isFinite(Number(value))) volumeInput.value = Number(value)
}, { immediate: true })

watch(() => screenshot.value?.capturedAt, (value) => {
  if (!value) return
  screenshotLoading.value = false
  clearTimeout(screenshotTimer)
})

onMounted(async () => {
  if (!api) return
  unsubscribe = api.onState(applyState)
  applyState(await invoke(() => api.getState(), false))
  if (state.connected) await refresh()
})

onBeforeUnmount(() => {
  clearTimeout(screenshotTimer)
  unsubscribe?.()
  if (selectedId.value && api) api.closeSession(selectedId.value)
})
</script>

<style scoped>
.device-card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; transition: border-color .2s, box-shadow .2s; }
.device-card:hover { border-color: #bfdbfe; box-shadow: 0 8px 24px rgba(15, 23, 42, .06); }
.device-card.drag-ready { border-color: #10b981; background: #ecfdf5; box-shadow: 0 0 0 3px rgba(16,185,129,.14); }
.status-dot { width: 10px; height: 10px; border-radius: 999px; margin-top: 5px; flex: none; }
.status-dot.online { background: #10b981; box-shadow: 0 0 0 4px #d1fae5; }
.status-dot.offline { background: #9ca3af; box-shadow: 0 0 0 4px #f3f4f6; }
.control-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.panel { border: 1px solid #e5e7eb; border-radius: 12px; background: white; padding: 20px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
.panel-title { font-weight: 600; color: #111827; }
.keyboard-panel { grid-column: 1 / -1; }
.media-cover { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 18px; color: white; font-size: 32px; background: linear-gradient(145deg, #60a5fa, #7c3aed); box-shadow: 0 10px 24px rgba(99,102,241,.22); }
@media (max-width: 760px) { .control-grid { grid-template-columns: 1fr; } .keyboard-panel { grid-column: auto; } }
</style>
