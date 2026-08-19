<template>
  <aside class="open-page-rail">
    <div class="open-page-rail-drag"></div>
    <div class="open-page-list">
      <button
        v-for="page in pages"
        :key="page.key"
        :ref="(element) => setPageElement(page.key, element)"
        type="button"
        class="open-page-dot"
        :class="{ 'is-active': page.key === activeKey }"
        :aria-label="page.label"
        @click="goToPage(page)"
        @pointerenter="showPagePopover(page)"
        @pointerleave="scheduleHidePopover"
      >
        <el-icon><component :is="Icons[page.icon] || Icons.Document" /></el-icon>
      </button>
    </div>
  </aside>

  <Teleport to="body">
    <div
      v-if="hoveredPage"
      class="open-page-popover"
      :class="{ 'is-active': hoveredPage.key === activeKey }"
      :style="popoverStyle"
      @pointerenter="cancelHidePopover"
      @pointerleave="scheduleHidePopover"
      @click="goToPage(hoveredPage)"
    >
      <span class="open-page-popover-icon"><el-icon><component :is="Icons[hoveredPage.icon] || Icons.Document" /></el-icon></span>
      <span class="open-page-popover-name">{{ hoveredPage.label }}</span>
      <button type="button" class="open-page-close" :aria-label="`关闭 ${hoveredPage.label}`" @click.stop="closeOpenedPage(hoveredPage)">
        <el-icon><Close /></el-icon>
      </button>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import * as Icons from '@element-plus/icons-vue'
import { Close } from '@element-plus/icons-vue'
import { useOpenPages } from '../composables/useOpenPages'

const route = useRoute()
const router = useRouter()
const { pages, openPage, closePage, routeKey } = useOpenPages()
const pageElements = new Map()
const hoveredPage = ref(null)
const popoverPosition = ref({ left: 0, top: 0 })
let hideTimer = null

const activeKey = computed(() => routeKey(route))
const popoverStyle = computed(() => ({ left: `${popoverPosition.value.left}px`, top: `${popoverPosition.value.top}px` }))

watch(() => route.fullPath, () => openPage(route), { immediate: true })

function setPageElement(key, element) {
  if (element) pageElements.set(key, element)
  else pageElements.delete(key)
}

function showPagePopover(page) {
  cancelHidePopover()
  const element = pageElements.get(page.key)
  if (!element) return
  const rect = element.getBoundingClientRect()
  popoverPosition.value = {
    left: rect.left,
    top: Math.max(8, Math.min(rect.top, window.innerHeight - 48)),
  }
  hoveredPage.value = page
}

function scheduleHidePopover() {
  cancelHidePopover()
  hideTimer = window.setTimeout(() => { hoveredPage.value = null }, 90)
}

function cancelHidePopover() {
  if (hideTimer) window.clearTimeout(hideTimer)
  hideTimer = null
}

function goToPage(page) {
  if (page?.path && page.key !== activeKey.value) router.push(page.path)
}

async function closeOpenedPage(page) {
  cancelHidePopover()
  hoveredPage.value = null
  if (!await disconnectSshSessionsBeforeClose(page)) return
  const wasActive = page.key === activeKey.value
  const { next } = closePage(page.key)
  if (wasActive) await router.push(next?.path || '/home')
}

async function disconnectSshSessionsBeforeClose(page) {
  if (page?.routeName !== 'sshTool') return true
  const ssh = window.electronAPI?.ssh
  if (!ssh?.listSessions || !ssh?.disconnect) return true

  const response = await ssh.listSessions()
  if (!response?.ok) {
    ElMessage.error(response?.error || '检查 SSH 连接失败，已取消关闭终端')
    return false
  }

  const data = response.data || {}
  const profileIds = new Set(
    (data.profiles || [])
      .filter((profile) => profile?.status && profile.status !== 'disconnected')
      .map((profile) => profile.id)
      .filter(Boolean),
  )
  for (const shell of data.shells || []) {
    if (shell?.profileId) profileIds.add(shell.profileId)
  }
  for (const tunnel of data.tunnels || []) {
    if (tunnel?.profileId) profileIds.add(tunnel.profileId)
  }
  if (!profileIds.size) return true

  const results = await Promise.allSettled([...profileIds].map((profileId) => ssh.disconnect(profileId)))
  const failed = results.filter((result) => result.status === 'rejected' || !result.value?.ok)
  if (failed.length) {
    const firstError = failed.find((result) => result.status === 'rejected')?.reason?.message
      || failed.find((result) => result.status === 'fulfilled')?.value?.error
    ElMessage.error(firstError || `有 ${failed.length} 个 SSH 连接关闭失败，已取消关闭终端`)
    return false
  }
  return true
}

onBeforeUnmount(cancelHidePopover)
</script>

<style scoped>
.open-page-rail {
  position: sticky;
  top: 0;
  z-index: 90;
  display: flex;
  width: 56px;
  height: 100vh;
  flex-direction: column;
  border-right: 1px solid rgba(226, 232, 240, .9);
  background: rgba(248, 250, 252, .92);
  box-shadow: inset -1px 0 0 rgba(255, 255, 255, .8);
  backdrop-filter: blur(14px);
}
.open-page-rail-drag { height: 66px; flex: 0 0 auto; -webkit-app-region: drag; }
.open-page-list {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  overflow-y: auto;
  padding: 10px 7px 20px;
  scrollbar-width: none;
}
.open-page-list::-webkit-scrollbar { display: none; }
.open-page-dot {
  display: inline-flex;
  width: 38px;
  height: 38px;
  flex: 0 0 38px;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(203, 213, 225, .86);
  border-radius: 999px;
  background: #fff;
  color: #64748b;
  box-shadow: 0 5px 13px rgba(15, 23, 42, .07);
  transition: border-color .16s ease, color .16s ease, transform .16s ease, box-shadow .16s ease;
}
.open-page-dot:hover { border-color: #93c5fd; color: #2563eb; transform: scale(1.05); }
.open-page-dot.is-active { border-color: #60a5fa; background: #eff6ff; color: #2563eb; box-shadow: 0 7px 18px rgba(37, 99, 235, .18); }
</style>

<style>
.open-page-popover {
  position: fixed;
  z-index: 5000;
  display: flex;
  width: 202px;
  height: 40px;
  align-items: center;
  gap: 9px;
  overflow: hidden;
  border: 1px solid rgba(147, 197, 253, .9);
  border-radius: 999px;
  background: rgba(255, 255, 255, .98);
  padding: 0 7px 0 0;
  color: #334155;
  box-shadow: 0 14px 34px rgba(15, 23, 42, .2);
  cursor: pointer;
  animation: open-page-popover-in .14s ease-out;
  -webkit-app-region: no-drag;
}
.open-page-popover.is-active { background: #eff6ff; color: #1d4ed8; }
.open-page-popover-icon { display: inline-flex; width: 40px; height: 40px; flex: 0 0 40px; align-items: center; justify-content: center; border-radius: 999px; color: #2563eb; }
.open-page-popover-name { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.open-page-close { display: inline-flex; width: 25px; height: 25px; flex: 0 0 25px; align-items: center; justify-content: center; border: 0; border-radius: 999px; background: transparent; color: #94a3b8; }
.open-page-close:hover { background: #fee2e2; color: #dc2626; }
@keyframes open-page-popover-in { from { width: 40px; opacity: .75; } to { width: 202px; opacity: 1; } }
</style>
