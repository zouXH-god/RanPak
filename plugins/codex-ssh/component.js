;(function(ctx, Vue, ref, reactive, computed, watch, watchEffect, onMounted, onBeforeUnmount, onUnmounted, nextTick, toRef, toRefs, shallowRef, triggerRef, provide, inject, h, defineComponent, Icons, useRemoteConfig) {

var RefreshIcon = Icons.Refresh
var DownloadIcon = Icons.Download
var PromotionIcon = Icons.Promotion
var WarningIcon = Icons.Warning

function message(text, type) {
  var inst = Vue.getCurrentInstance()
  if (inst) inst.appContext.config.globalProperties.$message({ message: text, type: type || 'info' })
}

ctx.exports = {
  props: {
    profileId: { type: String, default: '' },
    exec: { type: Function, required: true },
    callSsh: { type: Function, default: null }
  },
  template: [
    '<div class="codex-ssh">',
      '<section class="codex-ssh-card codex-ssh-status">',
        '<div>',
          '<h3>本机 Codex CLI</h3>',
          '<p v-if="checking">正在检测本机环境...</p>',
          '<p v-else-if="status.installed"><el-tag type="success" effect="dark">已就绪</el-tag><span>{{ status.version }}</span></p>',
          '<p v-else><el-tag type="warning" effect="dark">未安装</el-tag><span>需要先安装 Codex CLI 才能开始会话</span></p>',
        '</div>',
        '<el-button :icon="RefreshIcon" :loading="checking" @click="checkCodex">重新检测</el-button>',
      '</section>',
      '<section v-if="!checking && !status.installed" class="codex-ssh-card codex-ssh-install">',
        '<el-icon><component :is="WarningIcon" /></el-icon>',
        '<div class="codex-ssh-install-copy">',
          '<h3>安装 Codex CLI</h3>',
          '<p v-if="status.npmAvailable">检测到 npm {{ status.npmVersion }}，可以自动执行官方安装命令。</p>',
          '<p v-else>未检测到 npm。请先安装 Node.js/npm，再按照官方文档安装 Codex CLI。</p>',
          '<code>{{ status.installCommand || "npm install --global @openai/codex" }}</code>',
          '<div class="codex-ssh-actions">',
            '<el-button type="primary" :icon="DownloadIcon" :loading="installing" :disabled="!status.npmAvailable" @click="installCodex">自动安装</el-button>',
            '<el-button @click="openDocs">查看官方安装文档</el-button>',
          '</div>',
        '</div>',
      '</section>',
      '<section v-if="status.installed" class="codex-ssh-card codex-ssh-session">',
        '<div class="codex-ssh-heading"><div><h3>复用当前 ran-pak SSH 连接</h3><p>Codex 通过一次性本地工具通道操作当前服务器，不会获得 IP、用户名、密码或私钥。</p></div><el-tag :type="connection.connected ? \'success\' : \'danger\'">{{ connection.connected ? \'SSH 已连接\' : \'SSH 未连接\' }}</el-tag></div>',
        '<el-alert v-if="!connection.connected" :title="connection.error || \'请先连接 SSH 服务器\'" type="error" :closable="false" show-icon />',
        '<el-alert v-else title="当前 Codex 会话固定绑定到此 SSH 连接；连接断开或 Codex 退出后，本地通道会自动失效。" type="success" :closable="false" show-icon />',
        '<label>会话指令</label>',
        '<el-input v-model="guidance" type="textarea" :rows="5" />',
        '<label>第一个要求</label>',
        '<el-input v-model="firstRequest" type="textarea" :rows="5" placeholder="例如：检查服务器磁盘占用，并给出安全的清理建议" />',
        '<div class="codex-ssh-actions codex-ssh-start">',
          '<el-button type="primary" size="large" :icon="PromotionIcon" :loading="starting" :disabled="!profileId || !connection.connected || !firstRequest.trim()" @click="startSession">在新终端中开始 Codex 会话</el-button>',
        '</div>',
      '</section>',
    '</div>'
  ].join(''),
  setup: function(props) {
    var checking = ref(true)
    var installing = ref(false)
    var starting = ref(false)
    var status = reactive({ installed: false, version: '', npmAvailable: false, npmVersion: '', installCommand: '', docsUrl: 'https://learn.chatgpt.com/docs/codex/cli#getting-started' })
    var connection = reactive({ connected: false, error: '' })
    var guidance = ref('你是一名谨慎、可靠的远程服务器运维助手。先了解服务器现状再行动，优先给出可验证、可回滚的方案；不要泄露凭据。')
    var firstRequest = ref('')
    async function checkCodex() {
      checking.value = true
      var res = await window.electronAPI?.localCodex?.status?.()
      checking.value = false
      if (!res?.ok) { message(res?.error || 'Codex 检测失败', 'error'); return }
      Object.assign(status, res.data || {})
    }
    async function installCodex() {
      installing.value = true
      var res = await window.electronAPI?.localCodex?.install?.()
      installing.value = false
      if (!res?.ok) { message(res?.error || 'Codex 安装失败', 'error'); return }
      Object.assign(status, res.data || {})
      message('Codex CLI 安装完成', 'success')
    }
    function openDocs() { window.electronAPI?.openExternal?.(status.docsUrl) }
    async function checkConnection() {
      if (!props.profileId) { Object.assign(connection, { connected: false, error: '请先连接 SSH 服务器' }); return false }
      var res = await window.electronAPI?.localCodex?.connectionStatus?.(props.profileId)
      if (!res?.ok) { Object.assign(connection, { connected: false, error: res?.error || 'SSH 状态检测失败' }); return false }
      Object.assign(connection, res.data || { connected: false, error: 'SSH 未连接' })
      return connection.connected
    }
    async function startSession() {
      if (!(await checkConnection())) { message(connection.error || '请先连接 SSH 服务器', 'error'); return }
      starting.value = true
      var res = await window.electronAPI?.localCodex?.start?.({ profileId: props.profileId, guidance: guidance.value, firstRequest: firstRequest.value })
      starting.value = false
      if (!res?.ok) { message(res?.error || 'Codex 会话启动失败', 'error'); return }
      message('Codex 会话已在新终端中启动', 'success')
    }
    watch(function() { return props.profileId }, checkConnection, { immediate: true })
    onMounted(checkCodex)
    return { checking: checking, installing: installing, starting: starting, status: status, connection: connection, guidance: guidance, firstRequest: firstRequest, checkCodex: checkCodex, checkConnection: checkConnection, installCodex: installCodex, openDocs: openDocs, startSession: startSession, RefreshIcon: RefreshIcon, DownloadIcon: DownloadIcon, PromotionIcon: PromotionIcon, WarningIcon: WarningIcon }
  }
}

})(this, Vue, ref, reactive, computed, watch, watchEffect, onMounted, onBeforeUnmount, onUnmounted, nextTick, toRef, toRefs, shallowRef, triggerRef, provide, inject, h, defineComponent, Icons, useRemoteConfig);
