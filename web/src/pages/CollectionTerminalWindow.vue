<template>
  <main class="collection-page">
    <header>
      <div><h1>集合终端</h1><p>选择一个或多个终端，统一发送相同输入</p></div>
      <div class="send-box">
        <el-input v-model="command" placeholder="输入要发送的命令" @keyup.enter="sendCommand" />
        <el-button @click="selectAll">全选</el-button>
        <el-button type="primary" :disabled="!selected.length || !command" @click="sendCommand">发送到 {{ selected.length }} 个终端</el-button>
      </div>
    </header>
    <section class="terminal-grid">
      <article v-for="item in items" :key="item.key" class="terminal-card" :class="{ selected: selected.includes(item.key) }">
        <div class="card-head">
          <el-checkbox :model-value="selected.includes(item.key)" @change="toggle(item.key)">{{ item.profileName }} · {{ item.title }}</el-checkbox>
          <button title="移出集合" @click="remove(item.key)">×</button>
        </div>
        <div :ref="(element) => setHost(item.key, element)" class="terminal-host"></div>
      </article>
    </section>
    <div v-if="!items.length" class="empty">在 SSH 终端标签上点击右键，选择“提取到集合终端”</div>
  </main>
</template>

<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

const api = window.electronAPI?.ssh
const items = ref([]), selected = ref([]), command = ref('')
const hosts = new Map(), views = new Map(), mounting = new Set()
let offData, offList, resizeObserver

function setHost(key, element) { if (element) hosts.set(key, element); else hosts.delete(key) }
function toggle(key) { selected.value = selected.value.includes(key) ? selected.value.filter((value) => value !== key) : [...selected.value, key] }
function selectAll() { selected.value = selected.value.length === items.value.length ? [] : items.value.map((item) => item.key) }
async function remove(key) { await api.removeCollectionTerminal(key) }
async function sendCommand() {
  if (!command.value || !selected.value.length) return
  const data = command.value.endsWith('\n') || command.value.endsWith('\r') ? command.value : `${command.value}\r`
  await Promise.all(items.value.filter((item) => selected.value.includes(item.key)).map((item) => api.writeShell({ profileId: item.profileId, shellId: item.shellId, data })))
  command.value = ''
}
async function mountView(item) {
  if (views.has(item.key) || mounting.has(item.key)) return
  mounting.add(item.key)
  await nextTick(); const host = hosts.get(item.key)
  if (!host || views.has(item.key)) { mounting.delete(item.key); return }
  host.replaceChildren()
  const terminal = new Terminal({ cursorBlink: true, fontFamily: 'Consolas, monospace', fontSize: 12, theme: { background: '#0f172a', foreground: '#e5e7eb' } })
  const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(host); fit.fit()
  try {
    const response = await api.startShell({ profileId: item.profileId, shellId: item.shellId, rows: terminal.rows, cols: terminal.cols })
    if (response?.ok && response.data?.buffer) terminal.write(response.data.buffer)
    terminal.onData((data) => api.writeShell({ profileId: item.profileId, shellId: item.shellId, data }))
    views.set(item.key, { terminal, fit, item, host })
  } catch (error) {
    terminal.write(`\r\n[集合终端挂载失败: ${error?.message || '未知错误'}]\r\n`)
    views.set(item.key, { terminal, fit, item, host })
  } finally {
    mounting.delete(item.key)
  }
}
async function applyItems(next) {
  items.value = next || []; selected.value = selected.value.filter((key) => items.value.some((item) => item.key === key))
  for (const [key, view] of views) if (!items.value.some((item) => item.key === key)) { view.terminal.dispose(); views.delete(key) }
  await nextTick(); for (const item of items.value) await mountView(item)
}
onMounted(async () => {
  offData = api.onShellData((payload) => { const view = views.get(`${payload.profileId}:${payload.shellId}`); view?.terminal.write(String(payload.data || '')) })
  offList = api.onCollectionTerminals(applyItems); await applyItems(await api.listCollectionTerminals())
  resizeObserver = new ResizeObserver(() => { for (const view of views.values()) { try { view.fit.fit(); api.resizeShell({ profileId: view.item.profileId, shellId: view.item.shellId, rows: view.terminal.rows, cols: view.terminal.cols }) } catch {} } })
  resizeObserver.observe(document.body)
})
onBeforeUnmount(() => { offData?.(); offList?.(); resizeObserver?.disconnect(); for (const view of views.values()) view.terminal.dispose() })
</script>

<style scoped>
.collection-page{box-sizing:border-box;min-height:100vh;padding:16px;background:#0b1220;color:#e2e8f0}header{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:14px}h1{margin:0;font-size:20px}p{margin:4px 0 0;color:#94a3b8;font-size:12px}.send-box{display:flex;align-items:center;gap:8px;width:min(720px,65vw)}.send-box .el-input{flex:1}.terminal-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(430px,1fr));gap:12px}.terminal-card{overflow:hidden;border:1px solid #263248;border-radius:10px;background:#0f172a}.terminal-card.selected{border-color:#3b82f6;box-shadow:0 0 0 2px rgba(59,130,246,.18)}.card-head{display:flex;align-items:center;justify-content:space-between;height:36px;padding:0 10px;border-bottom:1px solid #263248}.card-head button{border:0;background:none;color:#94a3b8;font-size:20px;cursor:pointer}.terminal-host{box-sizing:border-box;height:310px;padding:8px}.terminal-host :deep(.xterm){height:100%}.empty{display:grid;height:60vh;place-content:center;color:#64748b}
</style>
