<template>
  <div class="tool-page"><div class="mx-auto max-w-[1500px]">
    <header class="mb-4 flex flex-wrap items-center justify-between gap-3"><div><h1 class="text-xl font-semibold text-gray-900">二维码工作台</h1><p class="mt-1 text-sm text-gray-500">生成并美化二维码，或从图片、当前屏幕中识别二维码。</p></div><el-segmented v-model="mode" :options="[{ label: '生成与美化', value: 'generate' }, { label: '解析二维码', value: 'decode' }]" /></header>
    <div v-if="mode === 'generate'" class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_440px]">
      <section class="tool-card space-y-5">
        <div><div class="section-title">二维码内容</div><el-input v-model="text" type="textarea" :autosize="{ minRows: 5, maxRows: 12 }" placeholder="输入网址、文本或其他二维码内容…" /></div>
        <div><div class="section-title">基础设置</div><div class="control-grid">
          <label class="field"><span>尺寸</span><el-input-number v-model="size" :min="160" :max="2048" :step="32" /></label><label class="field"><span>留白</span><el-input-number v-model="margin" :min="0" :max="12" /></label>
          <label class="field"><span>纠错级别</span><el-select v-model="level"><el-option v-for="item in ['L','M','Q','H']" :key="item" :label="item" :value="item" /></el-select></label>
          <label class="field"><span>像素样式</span><el-select v-model="dotStyle"><el-option label="方形" value="square" /><el-option label="圆润" value="rounded" /><el-option label="圆点" value="dots" /><el-option label="液化连接" value="liquid" /></el-select></label>
          <label class="field"><span>圆润程度</span><el-slider v-model="roundness" :min="0" :max="50" :disabled="dotStyle === 'square'" /></label>
        </div></div>
        <div><div class="section-title">前景与背景</div><div class="control-grid">
          <label class="field"><span>前景类型</span><el-select v-model="foregroundType"><el-option label="纯色" value="solid" /><el-option label="渐变" value="gradient" /></el-select></label>
          <label class="field"><span>前景颜色</span><div class="color-row"><el-color-picker v-model="dark" /><el-color-picker v-if="foregroundType === 'gradient'" v-model="darkEnd" /></div></label>
          <label class="field"><span>渐变方向</span><el-select v-model="gradientDirection" :disabled="foregroundType !== 'gradient'"><el-option label="横向" value="horizontal" /><el-option label="纵向" value="vertical" /><el-option label="对角" value="diagonal" /><el-option label="径向" value="radial" /></el-select></label>
          <label class="field"><span>背景类型</span><el-select v-model="backgroundType"><el-option label="纯色" value="solid" /><el-option label="渐变" value="gradient" /><el-option label="背景图片" value="image" /><el-option label="透明" value="transparent" /></el-select></label>
          <label class="field"><span>背景颜色</span><div class="color-row"><el-color-picker v-model="light" /><el-color-picker v-if="backgroundType === 'gradient'" v-model="lightEnd" /></div></label>
          <label v-if="backgroundType === 'image'" class="field"><span>图片淡化</span><el-slider v-model="backgroundWash" :min="0" :max="90" /></label>
        </div><div class="mt-3 flex flex-wrap gap-2"><el-button @click="backgroundInput?.click()">选择背景图片</el-button><el-button @click="iconInput?.click()">选择中心图标</el-button><el-button v-if="backgroundImage" text type="danger" @click="backgroundImage = ''">移除背景</el-button><el-button v-if="centerIcon" text type="danger" @click="centerIcon = ''">移除图标</el-button><input ref="backgroundInput" hidden type="file" accept="image/*" @change="loadDecoration($event, 'background')" /><input ref="iconInput" hidden type="file" accept="image/*" @change="loadDecoration($event, 'icon')" /></div>
          <div v-if="centerIcon" class="mt-3 control-grid"><label class="field"><span>图标大小</span><el-slider v-model="iconScale" :min="10" :max="28" /></label><label class="field"><span>图标圆角</span><el-slider v-model="iconRadius" :min="0" :max="50" /></label></div>
        </div>
        <el-alert v-if="centerIcon && level !== 'H'" title="使用中心图标时建议将纠错级别设为 H，以提高扫码成功率。" type="warning" :closable="false" show-icon />
        <div class="flex flex-wrap gap-2"><el-button type="primary" @click="generate">生成二维码</el-button><el-button :icon="CopyDocument" :disabled="!dataUrl" @click="copyText(dataUrl, 'Data URL 已复制')">复制 Data URL</el-button><el-button :icon="Download" :disabled="!dataUrl" @click="downloadPng">下载 PNG</el-button></div>
      </section>
      <section class="tool-card preview-card"><img v-if="dataUrl" :src="dataUrl" alt="二维码预览" /><el-empty v-else description="输入内容后生成二维码" /><div v-if="dataUrl" class="preview-tip">复杂美化可能影响识别，请在实际使用设备上测试</div></section>
    </div>
    <div v-else class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_440px]">
      <section class="tool-card"><div class="section-title">选择解析来源</div><div class="drop-zone" @click="decodeInput?.click()" @dragover.prevent @drop.prevent="handleDrop"><UploadFilled class="drop-icon" /><strong>点击导入或拖入二维码图片</strong><span>支持 PNG、JPEG、WebP、GIF 等浏览器可读取格式</span><input ref="decodeInput" hidden type="file" accept="image/*" @change="decodeSelectedFile" /></div>
        <div class="my-4 flex items-center gap-3"><div class="h-px flex-1 bg-gray-200" /><span class="text-xs text-gray-400">或者</span><div class="h-px flex-1 bg-gray-200" /></div><el-button type="primary" :icon="FullScreen" :loading="screenLoading" @click="decodeCurrentScreen">解析当前屏幕</el-button><p class="mt-2 text-xs text-gray-500">将截取应用窗口所在显示器并在本机识别，不会上传截图。</p>
        <div v-if="decodeError" class="mt-4"><el-alert :title="decodeError" type="error" :closable="false" show-icon /></div><div v-if="decodedText" class="result-box"><div class="flex items-center justify-between gap-2"><strong>解析结果</strong><el-button size="small" :icon="CopyDocument" @click="copyText(decodedText)">复制</el-button></div><el-input v-model="decodedText" class="mt-3" type="textarea" :autosize="{ minRows: 5, maxRows: 14 }" readonly /><el-button v-if="isDecodedUrl" class="mt-3" type="primary" plain @click="openDecodedUrl">打开链接</el-button></div>
      </section><section class="tool-card preview-card"><img v-if="decodePreview" :src="decodePreview" alt="待解析图片" /><el-empty v-else description="导入图片后在此预览" /></section>
    </div><SourceCredit :sources="sources" class="mt-3" />
  </div></div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import QRCode from 'qrcode'
import jsQR from 'jsqr'
import { ElMessage } from 'element-plus'
import { CopyDocument, Download, FullScreen, UploadFilled } from '@element-plus/icons-vue'
import { copyText } from '../utils/devTools'
import SourceCredit from '../components/SourceCredit.vue'

const sources = [{ name: 'node-qrcode', url: 'https://github.com/soldair/node-qrcode' }, { name: 'jsQR', url: 'https://github.com/cozmo/jsQR' }]
const mode = ref('generate'), text = ref('https://example.com'), size = ref(420), margin = ref(3), level = ref('H')
const dotStyle = ref('rounded'), roundness = ref(34), foregroundType = ref('solid'), gradientDirection = ref('diagonal')
const dark = ref('#111827'), darkEnd = ref('#2563eb'), backgroundType = ref('solid'), light = ref('#ffffff'), lightEnd = ref('#dbeafe')
const backgroundImage = ref(''), backgroundWash = ref(66), centerIcon = ref(''), iconScale = ref(20), iconRadius = ref(24), dataUrl = ref('')
const backgroundInput = ref(), iconInput = ref(), decodeInput = ref(), decodePreview = ref(''), decodedText = ref(''), decodeError = ref(''), screenLoading = ref(false)
const isDecodedUrl = computed(() => /^https?:\/\//i.test(decodedText.value.trim()))
let generationToken = 0
watch([size, margin, level, dotStyle, roundness, foregroundType, gradientDirection, dark, darkEnd, backgroundType, light, lightEnd, backgroundImage, backgroundWash, centerIcon, iconScale, iconRadius], () => { if (dataUrl.value) generate() })

function loadImage(src) { return new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('图片读取失败')); image.src = src }) }
function fileToDataUrl(file) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('文件读取失败')); reader.readAsDataURL(file) }) }
function roundedRect(ctx, x, y, width, height, radius) { ctx.beginPath(); ctx.roundRect(x, y, width, height, Math.min(radius, width / 2, height / 2)); ctx.fill() }
function paint(ctx, type, first, second, canvasSize) { if (type !== 'gradient') return first; let fill; if (gradientDirection.value === 'radial') fill = ctx.createRadialGradient(canvasSize / 2, canvasSize / 2, 0, canvasSize / 2, canvasSize / 2, canvasSize * .7); else { const end = gradientDirection.value === 'horizontal' ? [canvasSize, 0] : gradientDirection.value === 'vertical' ? [0, canvasSize] : [canvasSize, canvasSize]; fill = ctx.createLinearGradient(0, 0, ...end) } fill.addColorStop(0, first); fill.addColorStop(1, second); return fill }
function isFinderCell(row, col, count) { return (row < 7 && col < 7) || (row < 7 && col >= count - 7) || (row >= count - 7 && col < 7) }

async function generate() {
  const token = ++generationToken
  if (!text.value) { dataUrl.value = ''; return }
  try {
    const qr = QRCode.create(text.value, { errorCorrectionLevel: level.value }), count = qr.modules.size, quiet = margin.value, total = count + quiet * 2, canvas = document.createElement('canvas')
    canvas.width = canvas.height = size.value
    const ctx = canvas.getContext('2d'), cell = size.value / total
    ctx.clearRect(0, 0, size.value, size.value)
    if (backgroundType.value === 'image' && backgroundImage.value) { const image = await loadImage(backgroundImage.value); ctx.drawImage(image, 0, 0, size.value, size.value); ctx.fillStyle = `rgba(255,255,255,${backgroundWash.value / 100})`; ctx.fillRect(0, 0, size.value, size.value) }
    else if (backgroundType.value !== 'transparent') { ctx.fillStyle = backgroundType.value === 'gradient' ? paint(ctx, 'gradient', light.value, lightEnd.value, size.value) : light.value; ctx.fillRect(0, 0, size.value, size.value) }
    ctx.fillStyle = paint(ctx, foregroundType.value, dark.value, darkEnd.value, size.value)
    const gap = dotStyle.value === 'dots' ? cell * .14 : cell * .04, radius = cell * roundness.value / 100
    for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) { if (!qr.modules.get(row, col)) continue; const x = (col + quiet) * cell, y = (row + quiet) * cell
      if (dotStyle.value === 'dots' && !isFinderCell(row, col, count)) { ctx.beginPath(); ctx.arc(x + cell / 2, y + cell / 2, (cell - gap * 2) / 2, 0, Math.PI * 2); ctx.fill() } else if (dotStyle.value === 'square') ctx.fillRect(x, y, cell + .25, cell + .25); else roundedRect(ctx, x + gap, y + gap, cell - gap * 2 + .25, cell - gap * 2 + .25, isFinderCell(row, col, count) ? radius * .35 : radius)
      if (dotStyle.value === 'liquid') { if (col + 1 < count && qr.modules.get(row, col + 1)) ctx.fillRect(x + cell * .5, y + gap, cell, cell - gap * 2); if (row + 1 < count && qr.modules.get(row + 1, col)) ctx.fillRect(x + gap, y + cell * .5, cell - gap * 2, cell) }
    }
    if (centerIcon.value) { const icon = await loadImage(centerIcon.value), iconSize = size.value * iconScale.value / 100, pad = iconSize * .14, x = (size.value - iconSize) / 2, y = x; ctx.fillStyle = '#fff'; roundedRect(ctx, x - pad, y - pad, iconSize + pad * 2, iconSize + pad * 2, (iconSize + pad * 2) * iconRadius.value / 100); ctx.save(); ctx.beginPath(); ctx.roundRect(x, y, iconSize, iconSize, iconSize * iconRadius.value / 100); ctx.clip(); ctx.drawImage(icon, x, y, iconSize, iconSize); ctx.restore() }
    if (token === generationToken) dataUrl.value = canvas.toDataURL('image/png')
  } catch (error) { ElMessage.error(error?.message || '二维码生成失败') }
}
async function loadDecoration(event, target) { const file = event.target.files?.[0]; if (!file) return; try { const value = await fileToDataUrl(file); if (target === 'background') { backgroundImage.value = value; backgroundType.value = 'image' } else { centerIcon.value = value; level.value = 'H' } } catch (error) { ElMessage.error(error.message) } event.target.value = '' }
function downloadPng() { const link = document.createElement('a'); link.href = dataUrl.value; link.download = 'qrcode-styled.png'; link.click() }
async function decodeDataUrl(src) { decodePreview.value = src; decodedText.value = ''; decodeError.value = ''; await nextTick(); try { const image = await loadImage(src), max = 2600, scale = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight)), canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale)); const ctx = canvas.getContext('2d', { willReadFrequently: true }); ctx.drawImage(image, 0, 0, canvas.width, canvas.height); const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height), result = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'attemptBoth' }); if (!result) throw new Error('未识别到二维码，请使用更清晰、完整且对比度较高的图片'); decodedText.value = result.data; ElMessage.success('二维码解析成功') } catch (error) { decodeError.value = error?.message || '二维码解析失败' } }
async function decodeSelectedFile(event) { const file = event.target.files?.[0]; if (file) await decodeDataUrl(await fileToDataUrl(file)); event.target.value = '' }
async function handleDrop(event) { const file = [...(event.dataTransfer?.files || [])].find(item => item.type.startsWith('image/')); if (!file) return ElMessage.warning('请拖入图片文件'); await decodeDataUrl(await fileToDataUrl(file)) }
async function decodeCurrentScreen() { if (!window.electronAPI?.captureCurrentScreenForQr) return ElMessage.warning('当前环境不支持屏幕解析'); screenLoading.value = true; try { const response = await window.electronAPI.captureCurrentScreenForQr(); if (!response?.ok) throw new Error(response?.error || '屏幕截图失败'); await decodeDataUrl(response.data) } catch (error) { decodeError.value = error?.message || '屏幕解析失败' } finally { screenLoading.value = false } }
function openDecodedUrl() { window.electronAPI?.openExternal?.(decodedText.value.trim()) || window.open(decodedText.value.trim(), '_blank', 'noopener') }
generate()
</script>

<style scoped>
.tool-page{min-height:100%;overflow:auto;background:#f8fafc;padding:0 1rem 1rem}.tool-card{border:1px solid #eef2f7;border-radius:1rem;background:#fff;padding:20px;box-shadow:0 4px 14px rgba(15,23,42,.06)}.section-title{margin-bottom:10px;color:#111827;font-size:14px;font-weight:700}.control-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px}.field{display:grid;min-width:0;gap:7px;color:#64748b;font-size:13px}.field>span{color:#374151;font-weight:600}.field :deep(.el-input-number),.field :deep(.el-select){width:100%}.color-row{display:flex;min-height:32px;align-items:center;gap:10px}.preview-card{min-height:480px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;position:sticky;top:10px;align-self:start}.preview-card img{max-width:100%;max-height:70vh;border-radius:12px;border:1px solid #e5e7eb;object-fit:contain}.preview-tip{color:#94a3b8;font-size:12px;text-align:center}.drop-zone{min-height:220px;border:2px dashed #cbd5e1;border-radius:14px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;color:#64748b;cursor:pointer;transition:.2s}.drop-zone:hover{border-color:#409eff;background:#f5faff;color:#409eff}.drop-icon{width:42px;height:42px}.drop-zone span{font-size:12px}.result-box{margin-top:18px;border-radius:12px;background:#f8fafc;padding:16px}:deep(.el-textarea__inner){font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px}@media(max-width:1279px){.preview-card{position:static;min-height:360px}}
</style>
