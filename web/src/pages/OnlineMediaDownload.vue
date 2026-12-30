<template>
  <div class="h-full min-h-0 overflow-auto px-4 pb-6">
    <div class="mx-auto flex min-h-full max-w-[1500px] flex-col gap-4">
      <header class="rounded-lg border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div class="flex flex-wrap items-center gap-3">
          <div class="min-w-0 flex-1">
            <h1 class="text-xl font-semibold text-gray-900">在线视频下载</h1>
            <p class="mt-1 text-sm text-gray-500">由 yt-dlp 提供解析能力，支持单条、多链接和播放列表。</p>
          </div>
          <el-tag :type="status?.installed ? 'success' : 'warning'" effect="plain">{{ statusLabel }}</el-tag>
          <el-tag :type="status?.ffmpegAvailable ? 'success' : 'warning'" effect="plain">FFmpeg {{ status?.ffmpegAvailable ? '可用' : '不可用' }}</el-tag>
          <el-button :icon="Setting" @click="router.push({ path: '/settings', query: { section: 'yt-dlp' } })">下载器设置</el-button>
        </div>
        <div class="mt-3 flex flex-wrap gap-2">
          <el-tag v-for="platform in platforms" :key="platform" size="small" effect="plain">{{ platform }}</el-tag>
        </div>
      </header>

      <section class="rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
        <el-form label-position="top">
          <el-form-item label="媒体或播放列表链接（每行一个，最多 50 个）">
            <el-input v-model="urlText" type="textarea" :rows="4" placeholder="https://www.youtube.com/watch?v=..." />
          </el-form-item>
          <div class="grid gap-4 lg:grid-cols-3">
            <el-form-item label="登录态">
              <el-select v-model="auth.mode" class="w-full">
                <el-option label="不使用 Cookie" value="none" />
                <el-option label="Cookie 文件" value="file" />
                <el-option label="从浏览器读取" value="browser" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="auth.mode === 'file'" label="Cookie 文件">
              <div class="flex w-full gap-2"><el-input v-model="auth.cookieFile" readonly /><el-button @click="pickCookie">选择</el-button></div>
            </el-form-item>
            <el-form-item v-if="auth.mode === 'browser'" label="浏览器">
              <div class="flex w-full gap-2">
                <el-select v-model="auth.browser"><el-option v-for="browser in browsers" :key="browser" :label="browser" :value="browser" /></el-select>
                <el-input v-model="auth.browserProfile" placeholder="Profile（可选）" />
              </div>
            </el-form-item>
          </div>
          <div class="flex justify-end"><el-button type="primary" :loading="analyzing" :disabled="!status?.installed" @click="analyze">解析链接</el-button></div>
        </el-form>
      </section>

      <section v-if="mediaRows.length" class="rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
        <div class="mb-3 flex items-center justify-between"><h2 class="font-semibold text-gray-900">解析结果</h2><span class="text-xs text-gray-500">已选 {{ selectedRows.length }} 项</span></div>
        <el-table :data="mediaRows" max-height="360" @selection-change="selectedRows = $event">
          <el-table-column type="selection" width="44" />
          <el-table-column label="媒体" min-width="340">
            <template #default="scope"><div class="flex items-center gap-3"><el-image class="h-12 w-20 shrink-0 rounded bg-gray-100" :src="scope.row.thumbnail" fit="cover" /><div class="min-w-0"><div class="truncate text-sm font-medium">{{ scope.row.title }}</div><div class="mt-1 text-xs text-gray-500">{{ scope.row.author || scope.row.platform || '-' }} · {{ durationText(scope.row.duration) }}</div></div></div></template>
          </el-table-column>
          <el-table-column prop="playlistTitle" label="播放列表" min-width="180" show-overflow-tooltip />
          <el-table-column prop="platform" label="平台" width="130" />
          <el-table-column label="格式数" width="80"><template #default="scope">{{ scope.row.formats?.length || '-' }}</template></el-table-column>
        </el-table>
        <el-alert v-if="playlistTruncated" class="mt-3" type="warning" :closable="false" title="播放列表较大，本次仅展示前 500 项。" />

        <div class="mt-4 grid gap-4 lg:grid-cols-[240px_minmax(0,1fr)_auto]">
          <el-form-item label="下载格式" class="mb-0">
            <el-select v-model="options.preset" class="w-full"><el-option v-for="item in presets" :key="item.value" :label="item.label" :value="item.value" :disabled="item.needsFfmpeg && !status?.ffmpegAvailable" /></el-select>
          </el-form-item>
          <el-form-item v-if="options.preset === 'advanced'" label="精确格式" class="mb-0">
            <el-select v-model="options.formatId" filterable class="w-full" placeholder="选择 format_id">
              <el-option v-for="format in advancedFormats" :key="format.id" :label="formatLabel(format)" :value="format.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="输出目录" class="mb-0">
            <div class="flex gap-2"><el-input v-model="options.outputDir" class="min-w-[280px]" placeholder="默认：下载/RanPak" /><el-button :icon="FolderOpened" @click="pickOutput">选择</el-button></div>
          </el-form-item>
          <div class="flex items-end justify-end"><el-button type="primary" :loading="submitting" :disabled="!canSubmit" @click="submitJobs">加入下载队列</el-button></div>
        </div>
      </section>

      <section class="rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
        <div class="mb-3 flex items-center justify-between"><h2 class="font-semibold text-gray-900">下载队列</h2><el-button size="small" @click="loadJobs">刷新</el-button></div>
        <el-table :data="jobs" max-height="420" empty-text="暂无下载任务">
          <el-table-column prop="title" label="标题" min-width="260" show-overflow-tooltip />
          <el-table-column label="状态" width="100"><template #default="scope"><el-tag size="small" :type="jobTag(scope.row.status)">{{ statusText[scope.row.status] || scope.row.status }}</el-tag></template></el-table-column>
          <el-table-column label="进度" min-width="210"><template #default="scope"><el-progress :percentage="Math.round(scope.row.progress || 0)" :status="scope.row.status === 'failed' ? 'exception' : scope.row.status === 'success' ? 'success' : undefined" /><div class="text-xs text-gray-400">{{ bytes(scope.row.downloadedBytes) }} / {{ bytes(scope.row.totalBytes) }}<span v-if="scope.row.speed"> · {{ bytes(scope.row.speed) }}/s</span><span v-if="scope.row.eta"> · 剩余 {{ durationText(scope.row.eta) }}</span></div></template></el-table-column>
          <el-table-column prop="error" label="信息" min-width="220" show-overflow-tooltip />
          <el-table-column label="操作" width="280" fixed="right"><template #default="scope"><el-button v-if="['queued','running','processing'].includes(scope.row.status)" size="small" text type="danger" @click="cancel(scope.row)">取消</el-button><el-button v-if="['failed','canceled','interrupted'].includes(scope.row.status)" size="small" text type="primary" @click="retry(scope.row)">重试</el-button><el-button v-if="scope.row.outputPath" size="small" text @click="openFile(scope.row)">打开</el-button><el-button v-if="scope.row.outputPath" size="small" text @click="openLocation(scope.row)">位置</el-button><el-button v-if="scope.row.logs?.length" size="small" text @click="selectedLog = scope.row">日志</el-button></template></el-table-column>
        </el-table>
      </section>

      <el-alert type="info" :closable="false" title="请仅下载你有权保存的非 DRM 内容。平台改版、账号权限、地区限制或风控可能导致解析失败；快手暂不支持。" />
      <SourceCredit :sources="sources" class="mt-auto pb-2 pt-4" />
      <el-dialog v-model="logDialogVisible" title="任务日志" width="760px"><pre class="max-h-[460px] overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-4 text-xs leading-5 text-slate-100">{{ selectedLog?.logs?.join('\n') || '暂无日志' }}</pre></el-dialog>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { FolderOpened, Setting } from '@element-plus/icons-vue'
import SourceCredit from '../components/SourceCredit.vue'
import { fetchToolsConfig } from '../utils/api/tools'
import { analyzeNetworkUrls, cancelNetworkDownloadJob, createNetworkDownloadJobs, fetchNetworkDownloadJobs, fetchNetworkDownloadStatus, retryNetworkDownloadJob } from '../utils/api/networkDownload'

const router = useRouter()
const platforms = ['Bilibili', '抖音', '微博', '腾讯视频', 'YouTube', 'X', 'TikTok', 'Twitch']
const sources = [{ name: 'yt-dlp/yt-dlp', url: 'https://github.com/yt-dlp/yt-dlp' }]
const browsers = ['chrome', 'edge', 'firefox', 'brave', 'chromium', 'opera', 'vivaldi']
const presets = [
  { label: '最佳视频', value: 'best', needsFfmpeg: true },
  ...[2160, 1440, 1080, 720, 480, 360].map(value => ({ label: `${value}p 以内`, value: String(value), needsFfmpeg: true })),
  { label: '原始音频', value: 'audio-original' }, { label: 'MP3', value: 'mp3', needsFfmpeg: true }, { label: 'M4A', value: 'm4a', needsFfmpeg: true }, { label: '高级格式', value: 'advanced' },
]
const statusText = { queued: '等待中', running: '下载中', processing: '处理中', success: '已完成', failed: '失败', canceled: '已取消', interrupted: '已中断' }
const status = ref(null), urlText = ref(''), results = ref([]), selectedRows = ref([]), jobs = ref([])
const selectedLog = ref(null)
const analyzing = ref(false), submitting = ref(false)
const auth = reactive({ mode: 'none', cookieFile: '', browser: 'chrome', browserProfile: '' })
const options = reactive({ preset: 'best', formatId: '', outputDir: '' })
let timer = null
const statusLabel = computed(() => !status.value?.installed ? 'yt-dlp 未安装' : status.value.updateAvailable ? `yt-dlp ${status.value.version} · 有更新` : `yt-dlp ${status.value.version}`)
const mediaRows = computed(() => results.value.flatMap(result => result.type === 'playlist' ? result.entries : [result]))
const playlistTruncated = computed(() => results.value.some(item => item.truncated))
const advancedFormats = computed(() => selectedRows.value[0]?.formats || mediaRows.value[0]?.formats || [])
const canSubmit = computed(() => selectedRows.value.length > 0 && (options.preset !== 'advanced' || options.formatId))
const logDialogVisible = computed({ get: () => Boolean(selectedLog.value), set: value => { if (!value) selectedLog.value = null } })

onMounted(async () => {
  const [statusRes, configRes] = await Promise.all([fetchNetworkDownloadStatus(), fetchToolsConfig()])
  status.value = statusRes?.data || null
  const cfg = configRes?.data?.ytDlp || {}
  Object.assign(auth, { mode: cfg.cookieMode || 'none', cookieFile: cfg.cookieFile || '', browser: cfg.browser || 'chrome', browserProfile: cfg.browserProfile || '' })
  options.outputDir = cfg.outputDir || ''
  await loadJobs(); timer = window.setInterval(loadJobs, 1500)
})
onBeforeUnmount(() => { if (timer) window.clearInterval(timer) })
async function analyze() { analyzing.value = true; const res = await analyzeNetworkUrls({ urls: urlText.value, auth: { ...auth } }); analyzing.value = false; if (res?.data) { results.value = res.data; selectedRows.value = []; ElMessage.success(`解析到 ${mediaRows.value.length} 项内容`) } else ElMessage.error(res?.message || '解析失败，请检查链接、Cookie 或平台限制') }
async function submitJobs() { submitting.value = true; const res = await createNetworkDownloadJobs({ items: selectedRows.value, options: { ...options }, auth: { ...auth } }); submitting.value = false; if (res?.data) { ElMessage.success(`已加入 ${res.data.length} 个任务`); await loadJobs() } else ElMessage.error(res?.message || '创建任务失败') }
async function loadJobs() { const res = await fetchNetworkDownloadJobs(); if (res?.data) jobs.value = res.data }
async function cancel(job) { await cancelNetworkDownloadJob(job.id); await loadJobs() }
async function retry(job) { await retryNetworkDownloadJob(job.id); await loadJobs() }
function openLocation(job) { window.electronAPI?.showItemInFolder?.(job.outputPath) }
function openFile(job) { window.electronAPI?.openPath?.(job.outputPath) }
async function pickCookie() { const value = await window.electronAPI?.selectCookieFile?.(); if (value) auth.cookieFile = value }
async function pickOutput() { const value = await window.electronAPI?.selectOutputDirectory?.(); if (value) options.outputDir = value }
function durationText(seconds) { if (!seconds) return '未知时长'; const minutes = Math.floor(seconds / 60); return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` }
function bytes(value) { const n = Number(value || 0); if (!n) return '-'; const units = ['B','KB','MB','GB']; const i = Math.min(3, Math.floor(Math.log(n) / Math.log(1024))); return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}` }
function formatLabel(f) { return `${f.id} · ${f.resolution || f.note || f.extension} · ${f.videoCodec || '-'} / ${f.audioCodec || '-'}` }
function jobTag(value) { return value === 'success' ? 'success' : value === 'failed' ? 'danger' : ['canceled','interrupted'].includes(value) ? 'warning' : 'primary' }
</script>
