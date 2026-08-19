;(function(ctx, Vue, ref, reactive, computed, watch, watchEffect,
  onMounted, onBeforeUnmount, onUnmounted, nextTick,
  toRef, toRefs, shallowRef, triggerRef,
  provide, inject, h, defineComponent, Icons, useRemoteConfig) {

var Plus = Icons.Plus
var Refresh = Icons.Refresh
var Edit = Icons.Edit
var Delete = Icons.Delete
var VideoPlay = Icons.VideoPlay
var Warning = Icons.Warning
var Clock = Icons.Clock

function showMessage(message, type) {
  var inst = Vue.getCurrentInstance()
  if (inst) inst.appContext.config.globalProperties.$message({
    message: message,
    type: type || 'info',
  })
}

function encodeBase64(value) {
  var bytes = new TextEncoder().encode(String(value || ''))
  var binary = ''
  for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function parseJobLine(line) {
  var text = String(line || '').trim()
  if (!text) return null
  if (text.charAt(0) === '@') {
    var specialMatch = text.match(/^(@\S+)\s+([\s\S]+)$/)
    return specialMatch ? { schedule: specialMatch[1], command: specialMatch[2] } : null
  }
  var match = text.match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]+)$/)
  return match ? { schedule: match[1], command: match[2] } : null
}

function parseCrontab(content) {
  var entries = []
  var pendingNote = ''
  String(content || '').split(/\r?\n/).forEach(function(line) {
    if (/^\s*#\s*RANPAK:\s*/i.test(line)) {
      pendingNote = line.replace(/^\s*#\s*RANPAK:\s*/i, '').trim()
      return
    }
    var disabledMatch = line.match(/^\s*#\s*RANPAK_DISABLED:\s*([\s\S]+)$/i)
    var parsedDisabled = disabledMatch ? parseJobLine(disabledMatch[1]) : null
    if (parsedDisabled) {
      entries.push({ type: 'job', enabled: false, schedule: parsedDisabled.schedule, command: parsedDisabled.command, note: pendingNote })
      pendingNote = ''
      return
    }
    var parsed = !/^\s*#/.test(line) ? parseJobLine(line) : null
    if (parsed && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) {
      entries.push({ type: 'job', enabled: true, schedule: parsed.schedule, command: parsed.command, note: pendingNote })
      pendingNote = ''
      return
    }
    if (pendingNote) {
      entries.push({ type: 'raw', raw: '# RANPAK: ' + pendingNote })
      pendingNote = ''
    }
    entries.push({ type: 'raw', raw: line })
  })
  if (pendingNote) entries.push({ type: 'raw', raw: '# RANPAK: ' + pendingNote })
  while (entries.length && entries[entries.length - 1].type === 'raw' && entries[entries.length - 1].raw === '') entries.pop()
  return entries
}

function serializeEntries(entries) {
  var lines = []
  entries.forEach(function(entry) {
    if (entry.type !== 'job') {
      lines.push(entry.raw || '')
      return
    }
    if (entry.note) lines.push('# RANPAK: ' + entry.note.replace(/[\r\n]+/g, ' '))
    var jobLine = entry.schedule.trim() + ' ' + entry.command.trim()
    lines.push(entry.enabled ? jobLine : '# RANPAK_DISABLED: ' + jobLine)
  })
  return lines.join('\n').replace(/\s+$/, '') + (lines.length ? '\n' : '')
}

ctx.exports = {
  props: {
    profileId: { type: String, default: '' },
    exec: { type: Function, required: true },
    callSsh: { type: Function, default: null },
  },

  template: [
    '<div class="crontab-manager">',
      '<div v-if="checking" class="cron-state"><el-icon class="is-loading"><Refresh /></el-icon><span>检测 crontab...</span></div>',
      '<div v-else-if="!available" class="cron-state cron-unavailable">',
        '<el-icon><Warning /></el-icon><strong>服务器未安装 crontab</strong>',
        '<small>请先安装 cron（Debian/Ubuntu）或 cronie（RHEL/CentOS）。</small>',
        '<el-button size="small" :icon="Refresh" @click="initialize">重新检测</el-button>',
      '</div>',
      '<template v-else>',
        '<div class="cron-head">',
          '<div class="cron-title"><span><el-icon><Clock /></el-icon></span><div><strong>Crontab 计划任务</strong><small>当前 SSH 用户 · {{ jobs.length }} 个任务</small></div></div>',
          '<div class="cron-actions">',
            '<el-button size="small" type="primary" :icon="Plus" @click="openCreate">新增任务</el-button>',
            '<el-button size="small" :icon="Refresh" :loading="loading" @click="loadCrontab">刷新</el-button>',
          '</div>',
        '</div>',
        '<el-alert v-if="errorText" :title="errorText" type="error" :closable="false" show-icon class="mb-3" />',
        '<el-tabs v-model="activeTab">',
          '<el-tab-pane label="任务列表" name="jobs">',
            '<el-table :data="jobs" border size="small" max-height="540" v-loading="loading" empty-text="暂无计划任务">',
              '<el-table-column label="状态" width="82" align="center">',
                '<template #default="{ row }"><el-switch :model-value="row.enabled" @change="toggleJob(row, $event)" /></template>',
              '</el-table-column>',
              '<el-table-column label="执行计划" width="190"><template #default="{ row }"><code class="cron-schedule">{{ row.schedule }}</code><small class="cron-human">{{ scheduleLabel(row.schedule) }}</small></template></el-table-column>',
              '<el-table-column label="命令" min-width="300"><template #default="{ row }"><code class="cron-command">{{ row.command }}</code><small v-if="row.note" class="cron-note">{{ row.note }}</small></template></el-table-column>',
              '<el-table-column label="操作" width="205" fixed="right" align="center">',
                '<template #default="{ row }">',
                  '<el-tooltip content="立即执行"><el-button circle text type="success" :icon="VideoPlay" :loading="runningIndex === row.index" @click="runNow(row)" /></el-tooltip>',
                  '<el-tooltip content="编辑"><el-button circle text type="primary" :icon="Edit" @click="openEdit(row)" /></el-tooltip>',
                  '<el-popconfirm title="确定删除这个计划任务？" @confirm="deleteJob(row)"><template #reference><el-button circle text type="danger" :icon="Delete" /></template></el-popconfirm>',
                '</template>',
              '</el-table-column>',
            '</el-table>',
            '<div class="cron-foot"><span>禁用任务会以 RANPAK_DISABLED 注释安全保留</span><span v-if="lastLoadedAt">更新于 {{ lastLoadedAt }}</span></div>',
          '</el-tab-pane>',
          '<el-tab-pane label="原始配置" name="raw">',
            '<el-alert title="原始模式会完整覆盖当前用户的 crontab，请确认格式正确后保存。" type="warning" :closable="false" show-icon class="mb-3" />',
            '<el-input v-model="rawContent" type="textarea" :rows="20" spellcheck="false" class="cron-raw-editor" />',
            '<div class="cron-raw-actions"><el-button size="small" @click="rawContent = loadedContent">撤销编辑</el-button><el-button size="small" type="primary" :loading="saving" @click="saveRaw">保存原始配置</el-button></div>',
          '</el-tab-pane>',
        '</el-tabs>',
      '</template>',

      '<el-dialog v-model="dialogVisible" :title="editingIndex < 0 ? \'新增计划任务\' : \'编辑计划任务\'" width="620px" append-to-body :close-on-click-modal="false">',
        '<el-form label-position="top">',
          '<el-form-item label="常用计划">',
            '<el-select v-model="preset" class="w-full" placeholder="选择模板（可选）" @change="applyPreset" clearable>',
              '<el-option v-for="item in presets" :key="item.value" :label="item.label" :value="item.value" />',
            '</el-select>',
          '</el-form-item>',
          '<el-form-item label="Cron 表达式" required><el-input v-model="form.schedule" placeholder="例如：*/5 * * * * 或 @reboot" /><div class="cron-field-help">分　时　日　月　周，也支持 @reboot、@daily、@hourly 等快捷表达式</div></el-form-item>',
          '<el-form-item label="执行命令" required><el-input v-model="form.command" type="textarea" :rows="5" placeholder="/path/to/script.sh >> /var/log/task.log 2>&1" /></el-form-item>',
          '<el-form-item label="备注"><el-input v-model="form.note" placeholder="任务用途（可选）" /></el-form-item>',
          '<el-form-item><el-checkbox v-model="form.enabled">保存后启用</el-checkbox></el-form-item>',
        '</el-form>',
        '<template #footer><el-button @click="dialogVisible = false">取消</el-button><el-button type="primary" :loading="saving" @click="saveJob">保存</el-button></template>',
      '</el-dialog>',

      '<el-dialog v-model="runDialogVisible" title="立即执行结果" width="720px" append-to-body>',
        '<div class="cron-run-command">$ {{ runCommand }}</div>',
        '<pre class="cron-run-output">{{ runOutput || \'命令执行完成，无输出\' }}</pre>',
      '</el-dialog>',
    '</div>',
  ].join('\n'),

  setup: function(props) {
    var checking = ref(true)
    var available = ref(false)
    var loading = ref(false)
    var saving = ref(false)
    var entries = ref([])
    var rawContent = ref('')
    var loadedContent = ref('')
    var errorText = ref('')
    var activeTab = ref('jobs')
    var lastLoadedAt = ref('')
    var dialogVisible = ref(false)
    var editingIndex = ref(-1)
    var preset = ref('')
    var runningIndex = ref(-1)
    var runDialogVisible = ref(false)
    var runCommand = ref('')
    var runOutput = ref('')
    var form = reactive({ schedule: '0 * * * *', command: '', note: '', enabled: true })
    var presets = [
      { label: '每 5 分钟', value: '*/5 * * * *' },
      { label: '每小时整点', value: '0 * * * *' },
      { label: '每天 00:00', value: '0 0 * * *' },
      { label: '每天 03:00', value: '0 3 * * *' },
      { label: '每周一 09:00', value: '0 9 * * 1' },
      { label: '每月 1 日 00:00', value: '0 0 1 * *' },
      { label: '服务器启动时', value: '@reboot' },
    ]

    var jobs = computed(function() {
      return entries.value.map(function(entry, index) {
        return entry.type === 'job' ? Object.assign({ index: index }, entry) : null
      }).filter(Boolean)
    })

    function exec(command) { return props.exec(command) }

    function scheduleLabel(schedule) {
      var labels = {
        '@reboot': '服务器启动时', '@hourly': '每小时', '@daily': '每天', '@weekly': '每周', '@monthly': '每月', '@yearly': '每年', '@annually': '每年',
        '*/5 * * * *': '每 5 分钟', '0 * * * *': '每小时整点', '0 0 * * *': '每天 00:00', '0 3 * * *': '每天 03:00',
      }
      return labels[schedule] || '自定义计划'
    }

    async function initialize() {
      checking.value = true
      available.value = false
      errorText.value = ''
      var result = await exec('command -v crontab >/dev/null 2>&1')
      available.value = result.code === 0
      checking.value = false
      if (available.value) await loadCrontab()
    }

    async function loadCrontab() {
      loading.value = true
      errorText.value = ''
      try {
        var result = await exec("crontab -l 2>/dev/null || true")
        var content = String(result.stdout || '')
        loadedContent.value = content
        rawContent.value = content
        entries.value = parseCrontab(content)
        lastLoadedAt.value = new Date().toLocaleTimeString()
      } catch (error) {
        errorText.value = error && error.message ? error.message : '读取 crontab 失败'
      } finally {
        loading.value = false
      }
    }

    async function writeCrontab(content) {
      var encoded = encodeBase64(content)
      var result = await exec("printf '%s' '" + encoded + "' | base64 -d | crontab - 2>&1")
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || '保存 crontab 失败')
    }

    async function persistEntries(successText) {
      saving.value = true
      errorText.value = ''
      try {
        var content = serializeEntries(entries.value)
        await writeCrontab(content)
        loadedContent.value = content
        rawContent.value = content
        showMessage(successText || 'Crontab 已保存', 'success')
        await loadCrontab()
        return true
      } catch (error) {
        errorText.value = error && error.message ? error.message : '保存 crontab 失败'
        showMessage(errorText.value, 'error')
        return false
      } finally {
        saving.value = false
      }
    }

    function openCreate() {
      editingIndex.value = -1
      preset.value = ''
      Object.assign(form, { schedule: '0 * * * *', command: '', note: '', enabled: true })
      dialogVisible.value = true
    }

    function openEdit(row) {
      editingIndex.value = row.index
      preset.value = ''
      Object.assign(form, { schedule: row.schedule, command: row.command, note: row.note || '', enabled: row.enabled })
      dialogVisible.value = true
    }

    function applyPreset(value) {
      if (value) form.schedule = value
    }

    function validSchedule(schedule) {
      var value = String(schedule || '').trim()
      if (/^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/.test(value)) return true
      return value.split(/\s+/).length === 5
    }

    async function saveJob() {
      if (!validSchedule(form.schedule)) return showMessage('Cron 表达式应为 5 个字段或受支持的 @ 快捷表达式', 'warning')
      if (!form.command.trim()) return showMessage('请输入执行命令', 'warning')
      var job = { type: 'job', schedule: form.schedule.trim(), command: form.command.trim(), note: form.note.trim(), enabled: form.enabled }
      if (editingIndex.value >= 0) entries.value.splice(editingIndex.value, 1, job)
      else entries.value.push(job)
      if (await persistEntries(editingIndex.value >= 0 ? '计划任务已更新' : '计划任务已创建')) dialogVisible.value = false
    }

    async function toggleJob(row, enabled) {
      var entry = entries.value[row.index]
      if (!entry) return
      entry.enabled = Boolean(enabled)
      await persistEntries(entry.enabled ? '计划任务已启用' : '计划任务已禁用')
    }

    async function deleteJob(row) {
      entries.value.splice(row.index, 1)
      await persistEntries('计划任务已删除')
    }

    async function saveRaw() {
      saving.value = true
      errorText.value = ''
      try {
        await writeCrontab(rawContent.value)
        showMessage('原始 crontab 已保存', 'success')
        await loadCrontab()
      } catch (error) {
        errorText.value = error && error.message ? error.message : '保存失败'
        showMessage(errorText.value, 'error')
      } finally {
        saving.value = false
      }
    }

    async function runNow(row) {
      runningIndex.value = row.index
      runCommand.value = row.command
      try {
        var result = await exec(row.command)
        runOutput.value = (result.stdout || '') + (result.stderr || '')
        if (result.code === 0) showMessage('命令执行完成', 'success')
        else showMessage('命令退出码：' + result.code, 'warning')
        runDialogVisible.value = true
      } finally {
        runningIndex.value = -1
      }
    }

    onMounted(function() {
      if (props.profileId) initialize()
    })

    watch(function() { return props.profileId }, function(profileId) {
      entries.value = []
      rawContent.value = ''
      loadedContent.value = ''
      if (profileId) initialize()
    })

    return {
      Plus: Plus, Refresh: Refresh, Edit: Edit, Delete: Delete, VideoPlay: VideoPlay, Warning: Warning, Clock: Clock,
      checking: checking, available: available, loading: loading, saving: saving, jobs: jobs,
      rawContent: rawContent, loadedContent: loadedContent, errorText: errorText, activeTab: activeTab, lastLoadedAt: lastLoadedAt,
      dialogVisible: dialogVisible, editingIndex: editingIndex, preset: preset, presets: presets, form: form,
      runningIndex: runningIndex, runDialogVisible: runDialogVisible, runCommand: runCommand, runOutput: runOutput,
      initialize: initialize, loadCrontab: loadCrontab, scheduleLabel: scheduleLabel, openCreate: openCreate,
      openEdit: openEdit, applyPreset: applyPreset, saveJob: saveJob, toggleJob: toggleJob, deleteJob: deleteJob,
      saveRaw: saveRaw, runNow: runNow,
    }
  },
}

})(this, Vue, ref, reactive, computed, watch, watchEffect,
  onMounted, onBeforeUnmount, onUnmounted, nextTick,
  toRef, toRefs, shallowRef, triggerRef,
  provide, inject, h, defineComponent, Icons, useRemoteConfig);
