<template>
  <div class="image-tool-page h-full min-h-0 overflow-hidden px-4 pb-4">
    <div class="flex h-full min-h-0 gap-4">
      <section class="min-w-0 flex-1 overflow-hidden rounded-lg bg-gray-100">
        <div class="flex h-full items-center justify-center p-5">
          <div class="w-full max-w-3xl rounded-lg bg-white p-6 shadow-sm">
            <div class="mb-5 flex items-center justify-between gap-4">
              <div>
                <h1 class="text-lg font-semibold text-gray-800">图片元信息清理</h1>
                <p class="mt-1 text-sm text-gray-500">批量移除 EXIF、GPS、XMP、IPTC、注释等信息，并保持原图片格式。</p>
              </div>
              <el-button type="primary" :icon="Upload" :disabled="processing" @click="selectFiles">选择图片</el-button>
            </div>

            <div v-if="!files.length" class="rounded-lg border border-dashed border-gray-200 py-16 text-center text-sm text-gray-400">
              请选择 JPEG、PNG、WebP、TIFF 或 GIF 图片
            </div>
            <div v-else class="space-y-2">
              <div class="flex items-center justify-between rounded border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600">
                <span>已选择 {{ files.length }} 张图片</span>
                <el-button size="small" text :disabled="processing" @click="clearFiles">清空</el-button>
              </div>
              <div class="max-h-[420px] space-y-2 overflow-y-auto">
                <div
                  v-for="(item, index) in fileRows"
                  :key="`${item.source}-${index}`"
                  class="flex items-center gap-3 rounded border border-gray-200 px-3 py-2"
                >
                  <el-icon><Picture /></el-icon>
                  <div class="min-w-0 flex-1">
                    <div class="truncate text-sm text-gray-700">{{ fileName(item.source) }}</div>
                    <div class="truncate text-xs text-gray-400" :title="item.output || item.source">
                      <template v-if="item.success">
                        {{ formatSize(item.original_size) }} → {{ formatSize(item.output_size) }} · {{ item.output }}
                      </template>
                      <template v-else-if="item.error">{{ item.error }}</template>
                      <template v-else>{{ item.source }}</template>
                    </div>
                  </div>
                  <el-tag
                    v-if="item.status"
                    size="small"
                    :type="item.status === '成功' ? 'success' : item.status === '失败' ? 'danger' : 'info'"
                  >
                    {{ item.status }}
                  </el-tag>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <aside class="flex w-[360px] shrink-0 flex-col rounded-lg border border-gray-200 bg-white">
        <div class="border-b border-gray-100 px-4 py-3">
          <h2 class="text-base font-semibold text-gray-800">清理设置</h2>
        </div>
        <div class="flex-1 p-4">
          <el-form label-position="top">
            <el-form-item label="输出目录">
              <div class="flex w-full gap-2">
                <el-input v-model="outputDir" readonly placeholder="请选择输出目录" />
                <el-button :icon="FolderOpened" :disabled="processing" @click="selectOutputDir">选择</el-button>
              </div>
            </el-form-item>
            <el-form-item label="色彩配置">
              <div class="flex w-full items-center justify-between rounded border border-gray-200 px-3 py-2">
                <span class="text-sm text-gray-600">保留 ICC 色彩配置</span>
                <el-switch v-model="keepIccProfile" :disabled="processing" />
              </div>
            </el-form-item>
          </el-form>

          <el-alert
            title="照片方向会在删除 EXIF 前自动校正。JPEG 和 WebP 将以高质量重新编码。"
            type="info"
            :closable="false"
            show-icon
          />
        </div>
        <div class="space-y-2 border-t border-gray-100 p-4">
          <el-button
            class="w-full"
            type="primary"
            :loading="processing"
            :disabled="!files.length || !outputDir"
            @click="processFiles"
          >
            开始清理
          </el-button>
          <el-button v-if="successCount" class="w-full !ml-0" @click="openOutputDir">打开输出目录</el-button>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { FolderOpened, Picture, Upload } from '@element-plus/icons-vue'
import { cleanImageMetadata } from '../utils/api/image'

const supportedPattern = /\.(jpe?g|png|webp|tiff?|gif)$/i
const files = ref([])
const rowState = ref([])
const outputDir = ref('')
const keepIccProfile = ref(false)
const processing = ref(false)
const successCount = ref(0)

const fileRows = computed(() => files.value.map((source, index) => ({ source, ...(rowState.value[index] || {}) })))

async function selectFiles() {
  if (!window.electronAPI?.selectImageFiles) {
    ElMessage.error('当前环境不支持本地批量选图')
    return
  }
  const selected = await window.electronAPI.selectImageFiles()
  if (!selected?.length) return
  const supported = selected.filter(path => supportedPattern.test(path))
  const skipped = selected.length - supported.length
  files.value = supported
  rowState.value = supported.map(() => ({ status: '', error: '' }))
  successCount.value = 0
  if (skipped) ElMessage.warning(`已忽略 ${skipped} 个不支持的文件`)
}

async function selectOutputDir() {
  const selected = await window.electronAPI?.selectOutputDirectory?.()
  if (selected) outputDir.value = selected
}

function clearFiles() {
  files.value = []
  rowState.value = []
  successCount.value = 0
}

async function processFiles() {
  processing.value = true
  successCount.value = 0
  rowState.value = files.value.map(() => ({ status: '处理中', error: '' }))

  try {
    const response = await cleanImageMetadata(files.value, outputDir.value, keepIccProfile.value)
    if (response?.code !== 200 || !response.data) throw new Error(response?.message || '清理请求失败')

    const results = response.data.results || []
    rowState.value = files.value.map((source, index) => {
      const result = results[index] || { source, success: false, error: '未返回处理结果' }
      return { ...result, status: result.success ? '成功' : '失败' }
    })
    successCount.value = response.data.success || 0

    if (response.data.failed) {
      ElMessage.warning(`清理完成：成功 ${response.data.success}，失败 ${response.data.failed}`)
    } else {
      ElMessage.success(`清理完成：${response.data.success}/${response.data.total}`)
    }
  } catch (error) {
    rowState.value = files.value.map(() => ({ status: '失败', error: error?.message || '清理失败' }))
    ElMessage.error(error?.message || '清理失败')
  } finally {
    processing.value = false
  }
}

function openOutputDir() {
  window.electronAPI?.openPath?.(outputDir.value)
}

function fileName(filePath) {
  return String(filePath || '').split(/[\\/]/).pop() || filePath
}

function formatSize(size) {
  if (!Number.isFinite(size)) return '-'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}
</script>
