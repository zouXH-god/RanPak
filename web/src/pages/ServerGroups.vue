<template>
  <section class="server-groups" aria-label="服务器批量管理">
    <header class="page-heading">
      <div><h1>服务器批量管理</h1><p>按组检查服务器，预览脚本后批量执行。</p></div>
      <div class="actions"><el-button v-if="available" @click="openHistory">全部任务记录</el-button><el-button :icon="Refresh" :loading="loading" @click="refresh">刷新</el-button></div>
    </header>
    <el-alert v-if="!available" title="请在桌面应用中使用服务器批量管理" description="该模块通过 Electron 连接本机加密存储与 SSH 服务。" type="info" :closable="false" />
    <div v-else class="workspace" v-loading="loading">
      <aside class="group-sidebar" aria-label="服务器组">
        <div class="sidebar-title"><strong>服务器组</strong><el-button :icon="Plus" size="small" aria-label="新增服务器组" @click="openGroup()">新增</el-button></div>
        <el-empty v-if="!groups.length" description="先创建一个服务器组" :image-size="64" />
        <button v-for="group in groups" :key="group.id" type="button" class="group-item" :class="{ active: group.id === groupId }" :aria-pressed="group.id === groupId" @click="groupId = group.id">
          <el-icon><Folder /></el-icon><span>{{ group.name }}</span><small>{{ group.profileIds.length }}</small>
        </button>
        <p class="sidebar-note">同一 SSH 连接可以加入多个组。移除成员不会删除连接。</p>
      </aside>
      <main class="group-content">
        <el-empty v-if="!activeGroup" description="创建或选择服务器组开始管理"><el-button type="primary" @click="openGroup()">创建服务器组</el-button></el-empty>
        <template v-else>
          <div class="group-heading"><div><h2>{{ activeGroup.name }}</h2><p>{{ activeGroup.remark || `${servers.length} 台服务器` }}</p></div><div class="actions"><el-button :icon="Edit" text @click="openGroup(activeGroup)">编辑组</el-button><el-button type="danger" text @click="deleteGroup">删除组</el-button></div></div>
          <el-tabs v-model="tab">
            <el-tab-pane label="服务器" name="servers">
              <div class="toolbar"><div class="actions"><el-button type="primary" :icon="Plus" @click="openMembers">添加服务器</el-button><el-button :disabled="!selected.length" type="danger" plain @click="removeMembers">移出组</el-button></div><span class="muted">已选 {{ selected.length }} / {{ servers.length }} 台</span></div>
              <div class="toolbar batch-toolbar"><div class="actions"><el-button :disabled="!servers.length" :loading="checking" @click="inspect(true)">连接测试</el-button><el-button :disabled="!servers.length" :loading="checking" @click="inspect(false)">批量检查</el-button><el-button :disabled="!servers.length" @click="openExecution()">执行命令</el-button><el-button :disabled="!servers.length" @click="openExecution(null, true)">执行脚本</el-button></div><div class="actions"><el-button @click="mcpRouter.push({path:'/mcp',query:{kind:'group',groupId}})">创建 MCP 通道</el-button><el-button :disabled="!servers.length" @click="codexVisible = true">使用 Codex</el-button></div></div>
              <p class="muted selection-note">未勾选时，检查和执行操作以整个组为目标。普通用户提权需配置免密 sudo。</p>
              <el-table :data="servers" row-key="id" empty-text="当前组还没有服务器，点击「添加服务器」" @selection-change="selected = $event">
                <el-table-column type="selection" width="42" />
                <el-table-column prop="name" label="名称" min-width="140" />
                <el-table-column label="SSH 目标" min-width="200"><template #default="{ row }"><code v-if="!row.missing">{{ row.username }}@{{ row.host }}:{{ row.port }}</code><span v-else class="error-text">配置已删除，请移出组</span></template></el-table-column>
                <el-table-column label="检查状态" width="140"><template #default="{ row }"><el-tag :type="statusType(row.status)" effect="plain">{{ statusLabel(row.status) }}</el-tag></template></el-table-column>
                <el-table-column label="操作" width="110"><template #default="{ row }"><el-button text :disabled="!checks[row.id]" @click="showCheck(row.id)">查看检查</el-button></template></el-table-column>
              </el-table>
              <div v-if="bridges.length" class="bridge-list"><strong>MCP 授权会话</strong><div v-for="bridge in bridges" :key="bridge.id" class="bridge-row"><span>{{ bridge.profileIds.length }} 台 · {{ bridge.expiresAt === null ? '永久有效' : date(bridge.expiresAt) + ' 到期' }}</span><el-button size="small" type="danger" plain @click="closeBridge(bridge.id)">关闭授权</el-button></div><p class="muted">新加入成员需重新授权；关闭授权不终止已确认任务。</p></div>
            </el-tab-pane>
            <el-tab-pane label="批量插件" name="plugins" lazy><ServerGroupPlugins :key="groupId" :group-id="groupId" :servers="servers" @task-submitted="pluginTaskSubmitted" /></el-tab-pane>
            <el-tab-pane label="脚本库" name="scripts">
              <div class="toolbar"><p class="muted">脚本保存在本机，执行前仍需预览确认。</p><el-button type="primary" :icon="Plus" @click="openScript()">新增脚本</el-button></div>
              <el-table :data="scripts" empty-text="还没有保存脚本"><el-table-column prop="name" label="名称" min-width="150" /><el-table-column prop="description" label="说明" min-width="180" show-overflow-tooltip /><el-table-column prop="shell" label="Shell" width="80" /><el-table-column label="操作" min-width="250"><template #default="{ row }"><el-button text type="primary" :disabled="!servers.length" @click="openExecution(row)">执行</el-button><el-button text @click="openScript(row)">编辑</el-button><el-button text @click="openScript({ ...row, id: undefined, name: `${row.name} 副本` })">复制</el-button><el-button text type="danger" @click="deleteScript(row)">删除</el-button></template></el-table-column></el-table>
            </el-tab-pane>
            <el-tab-pane name="tasks"><template #label>任务记录 <el-badge v-if="pendingCount" :value="pendingCount" class="pending-badge" /></template>
              <p class="muted task-note">Codex 提交的任务会出现在这里。待确认任务不会执行；关闭此页面后，已启动任务继续运行。</p>
              <el-table :data="tasks" empty-text="暂无任务，执行命令或让 Codex 提交脚本后可在此查看"><el-table-column prop="name" label="任务" min-width="170" /><el-table-column label="来源" width="80"><template #default="{ row }">{{ row.source === 'codex' ? 'Codex' : row.source === 'plugin' ? '插件' : '手动' }}</template></el-table-column><el-table-column prop="targetCount" label="服务器" width="80" /><el-table-column label="状态" width="160"><template #default="{ row }"><el-tag :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag></template></el-table-column><el-table-column label="创建时间" min-width="175"><template #default="{ row }">{{ date(row.createdAt) }}</template></el-table-column><el-table-column label="操作" width="120"><template #default="{ row }"><el-button text type="primary" @click="openTask(row.id)">{{ row.status === 'pending' ? '预览与确认' : '查看详情' }}</el-button></template></el-table-column></el-table>
            </el-tab-pane>
          </el-tabs>
        </template>
      </main>
    </div>

    <el-dialog v-model="historyVisible" title="全部任务记录" width="min(1000px, 94vw)">
      <p class="muted">包含已删除服务器组的任务，历史快照和日志仍可查看。</p>
      <el-table :data="allTasks" empty-text="暂无任务"><el-table-column prop="name" label="任务" min-width="160" /><el-table-column label="服务器组" min-width="140"><template #default="{ row }">{{ groups.find(g => g.id === row.groupId)?.name || '已删除的组' }}</template></el-table-column><el-table-column label="状态" width="160"><template #default="{ row }"><el-tag :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag></template></el-table-column><el-table-column label="创建时间" min-width="170"><template #default="{ row }">{{ date(row.createdAt) }}</template></el-table-column><el-table-column label="操作" width="110"><template #default="{ row }"><el-button text type="primary" @click="openTask(row.id)">查看详情</el-button></template></el-table-column></el-table>
    </el-dialog>
    <el-dialog v-model="groupVisible" :title="groupForm.id ? '编辑服务器组' : '新增服务器组'" width="min(480px, 92vw)" :close-on-click-modal="false">
      <el-form label-position="top" @submit.prevent="saveGroup"><el-form-item label="组名称"><el-input v-model="groupForm.name" maxlength="100" autofocus /></el-form-item><el-form-item label="备注"><el-input v-model="groupForm.remark" type="textarea" :rows="3" maxlength="2000" /></el-form-item></el-form>
      <template #footer><el-button @click="groupVisible = false">取消</el-button><el-button type="primary" :loading="busy" @click="saveGroup">保存</el-button></template>
    </el-dialog>
    <el-dialog v-model="membersVisible" title="添加服务器" width="min(720px, 94vw)" :close-on-click-modal="false" destroy-on-close>
      <el-tabs v-model="memberTab"><el-tab-pane label="选择已有 SSH 连接" name="existing"><el-select v-model="memberIds" multiple filterable placeholder="搜索并选择 SSH 连接" class="full-width"><el-option v-for="profile in availableProfiles" :key="profile.id" :label="`${profile.name} · ${profile.username}@${profile.host}`" :value="profile.id" /></el-select><p class="muted">认证信息直接使用已有 SSH 配置。</p><el-button type="primary" :loading="busy" :disabled="!memberIds.length" @click="addMembers">加入当前组</el-button></el-tab-pane><el-tab-pane label="新建 SSH 连接" name="new"><ServerGroupConnectionForm v-if="memberTab === 'new'" @saved="connectionSaved" /></el-tab-pane><el-tab-pane label="批量新建连接" name="batch"><ServerGroupConnectionForm v-if="memberTab === 'batch'" batch :group-id="memberGroupId" @batch-saved="batchConnectionsSaved" /></el-tab-pane></el-tabs>
    </el-dialog>
    <el-dialog v-model="scriptVisible" :title="scriptForm.id ? '编辑脚本' : '新增脚本'" width="min(840px, 94vw)" :close-on-click-modal="false">
      <el-form label-position="top"><el-form-item label="名称"><el-input v-model="scriptForm.name" /></el-form-item><el-form-item label="说明"><el-input v-model="scriptForm.description" /></el-form-item><div class="toolbar"><el-radio-group v-model="scriptForm.shell"><el-radio-button value="sh">sh</el-radio-button><el-radio-button value="bash">bash</el-radio-button></el-radio-group><el-button @click="scriptFile?.click()">导入 .sh</el-button><input ref="scriptFile" type="file" accept=".sh" hidden @change="importScript($event, scriptForm)" /></div><el-form-item label="脚本正文"><el-input v-model="scriptForm.body" class="code-input" type="textarea" :rows="13" spellcheck="false" /></el-form-item></el-form>
      <template #footer><el-button @click="scriptVisible = false">取消</el-button><el-button type="primary" :loading="busy" @click="saveScript">保存脚本</el-button></template>
    </el-dialog>
    <el-dialog v-model="executionVisible" :title="executionIsScript ? '创建批量脚本任务' : '创建批量命令任务'" width="min(880px, 94vw)" :close-on-click-modal="false">
      <el-form label-position="top"><el-form-item label="任务名称"><el-input v-model="execution.name" /></el-form-item><el-form-item label="目标服务器"><el-select v-model="execution.profileIds" multiple class="full-width"><el-option v-for="server in servers.filter(s => !s.missing)" :key="server.id" :label="`${server.name} · ${server.host}`" :value="server.id" /></el-select></el-form-item>
        <div v-if="executionIsScript" class="toolbar"><el-select placeholder="从脚本库载入" clearable @change="loadExecutionScript"><el-option v-for="script in scripts" :key="script.id" :label="script.name" :value="script.id" /></el-select><el-button @click="executionFile?.click()">导入 .sh</el-button><input ref="executionFile" type="file" accept=".sh" hidden @change="importScript($event, execution)" /></div>
        <el-form-item label="Shell"><el-radio-group v-model="execution.shell"><el-radio-button value="sh">sh</el-radio-button><el-radio-button value="bash">bash</el-radio-button></el-radio-group></el-form-item><el-form-item :label="executionIsScript ? '脚本正文' : '命令（支持多行）'"><el-input v-model="execution.body" type="textarea" class="code-input" :rows="10" placeholder="例如：uname -a" spellcheck="false" /></el-form-item>
        <div class="execution-options"><el-form-item label="并发数（1 为逐台）"><el-input-number v-model="execution.concurrency" :min="1" :max="20" /></el-form-item><el-form-item label="单台超时（秒）"><el-input-number v-model="execution.timeoutSeconds" :min="1" :max="7200" /></el-form-item><el-form-item label="失败策略"><el-switch v-model="execution.stopOnFailure" active-text="失败后停止派发" inactive-text="继续其余服务器" /></el-form-item></div>
      </el-form><template #footer><el-button @click="executionVisible = false">取消</el-button><el-button type="primary" :loading="busy" :disabled="!execution.profileIds.length || !execution.body.trim()" @click="submitExecution">创建并预览任务</el-button></template>
    </el-dialog>
    <el-dialog v-model="codexVisible" title="使用 Codex 管理当前组" width="min(620px, 92vw)" :close-on-click-modal="false">
      <el-alert type="info" :closable="false" title="只读检查可自动执行，命令和脚本需在应用中确认" />
      <p class="muted">授权当前组的现有成员，有效期 12 小时。将打开本机 Codex CLI 交互终端。</p><el-form label-position="top"><el-form-item label="第一个要求"><el-input v-model="firstRequest" type="textarea" :rows="5" placeholder="例如：检查组内发行版和 nginx 版本，为各服务器编写 nginx 升级脚本，提交给我确认。" /></el-form-item></el-form>
      <template #footer><el-button @click="codexVisible = false">取消</el-button><el-button type="primary" :loading="codexStarting" :disabled="!firstRequest.trim()" @click="startCodex">授权并打开 Codex</el-button></template>
    </el-dialog>
    <el-dialog v-model="checkVisible" title="服务器检查结果" width="min(900px, 94vw)"><el-select v-model="checkId" class="full-width"><el-option v-for="(check, id) in checks" :key="id" :value="id" :label="servers.find(s => s.id === id)?.name || id" /></el-select><pre class="log-output">{{ checks[checkId]?.error || checks[checkId]?.stdout || '连接正常' }}{{ checks[checkId]?.stderr ? '\n' + checks[checkId].stderr : '' }}</pre></el-dialog>

    <el-drawer v-model="taskVisible" title="任务详情" size="min(1000px, 96vw)" :close-on-click-modal="false" @closed="closeTask">
      <template v-if="task">
        <div class="toolbar"><div><h2>{{ task.name }}</h2><p class="muted">{{ task.source === 'codex' ? 'Codex 提交' : task.source === 'plugin' ? (task.pluginName || '插件') + ' 提交' : '手动创建' }} · 版本 {{ task.version }} · {{ task.id }}</p></div><el-tag :type="statusType(task.status)">{{ statusLabel(task.status) }}</el-tag></div>
        <template v-if="task.status === 'pending'">
          <el-alert :title="task.deployment ? '确认后自动检查系统、准备本地缓存并上传安装；请核对目标、固定版本及安装脚本模板' : '确认后将向以下服务器派发脚本，请核对每个目标和完整正文'" type="warning" :closable="false" />
          <p v-if="task.deployment" class="muted">3proxy 版本：{{ task.deployment.versionTag }}。执行时仅从本次保存的该版本发布包中匹配，优先复用本地文件；缺失时下载一次并缓存。正文中的 RANPAK 运行参数在匹配完成后绑定，实际文件和执行正文会保存在逐机记录中。</p>
          <el-form label-position="top" class="review-form"><el-form-item label="任务名称"><el-input v-model="review.name" /></el-form-item><div class="execution-options"><el-form-item label="Shell"><el-select v-model="review.shell"><el-option label="sh" value="sh" /><el-option label="bash" value="bash" /></el-select></el-form-item><el-form-item label="并发数"><el-input-number v-model="review.concurrency" :min="1" :max="20" /></el-form-item><el-form-item label="单台超时（秒）"><el-input-number v-model="review.timeoutSeconds" :min="1" :max="7200" /></el-form-item></div><el-form-item label="失败策略"><el-switch v-model="review.stopOnFailure" active-text="失败后停止派发" inactive-text="继续其余服务器" /></el-form-item>
            <section v-for="target in review.targets" :key="target.id" class="target-review"><div class="toolbar"><strong>{{ target.name }}</strong><el-button :disabled="review.targets.length === 1" type="danger" text @click="review.targets = review.targets.filter(t => t.id !== target.id)">移除目标</el-button></div><code class="endpoint">{{ target.username }}@{{ target.host }}:{{ target.port }}</code><p v-if="target.jumpHosts.length" class="muted">跳板机：{{ target.jumpHosts.map(h => `${h.username}@${h.host}:${h.port}`).join(' → ') }}</p><p v-for="file in task.files?.[target.id] || []" :key="file.remotePath" class="muted">上传：{{ file.name }} · {{ file.version }} · 预编译包 · {{ file.arch }} / {{ file.libc }} · {{ file.size }} 字节<br />SHA-256：{{ file.sha256 }}<br />发布包：{{ file.sourceName || file.name }}<br />临时路径：{{ file.remotePath }}</p><el-input v-model="target.body" :aria-label="`${target.name} 脚本正文`" class="code-input" type="textarea" :rows="8" spellcheck="false" /></section>
          </el-form><p class="muted">修改后先保存预览。连接目标发生变化时，请点「刷新目标与预览」后重新核对。</p>
        </template>
        <template v-else>
          <p class="muted">{{ task.shell }} · 并发 {{ task.concurrency }} · 单台超时 {{ task.timeoutSeconds }} 秒 · {{ task.stopOnFailure ? '失败后停止派发' : '失败后继续' }}</p>
          <el-table :data="task.targets" row-key="id" @selection-change="retryIds = $event.map(t => t.id)"><el-table-column type="selection" width="42" :selectable="row => retryable(row.id)" /><el-table-column prop="name" label="服务器" min-width="120" /><el-table-column label="目标" min-width="180"><template #default="{ row }"><code>{{ row.username }}@{{ row.host }}:{{ row.port }}</code></template></el-table-column><el-table-column label="结果" min-width="160"><template #default="{ row }"><el-tag :type="statusType(runFor(row.id)?.status)">{{ statusLabel(runFor(row.id)?.status || 'queued') }}</el-tag><small class="run-detail">{{ runFor(row.id)?.code != null ? `退出码 ${runFor(row.id).code} · ` : '' }}{{ runFor(row.id)?.durationMs != null ? `${(runFor(row.id).durationMs / 1000).toFixed(1)} 秒` : '' }}</small></template></el-table-column><el-table-column width="90" label="日志"><template #default="{ row }"><el-button text @click="selectLog(row.id)">查看</el-button></template></el-table-column></el-table>
          <el-collapse class="snapshot-collapse"><el-collapse-item title="查看本次执行的完整脚本快照"><section v-for="target in task.targets" :key="target.id"><strong>{{ target.name }}</strong><p v-for="file in runFor(target.id)?.files || task.files?.[target.id] || []" :key="file.remotePath" class="muted">实际文件：{{ file.name }} · {{ file.version }} · {{ file.arch }} / {{ file.libc }}<br />SHA-256：{{ file.sha256 }}</p><pre class="script-snapshot">{{ runFor(target.id)?.resolvedBody || target.body }}</pre></section></el-collapse-item></el-collapse>
          <div class="log-heading"><el-select v-model="logId" placeholder="选择服务器" @change="resetLogs"><el-option v-for="target in task.targets" :key="target.id" :label="target.name" :value="target.id" /></el-select><el-radio-group v-model="logStream" @change="resetLogs"><el-radio-button value="stdout">stdout</el-radio-button><el-radio-button value="stderr">stderr</el-radio-button></el-radio-group></div>
          <el-alert v-if="runFor(logId)?.error" :title="runFor(logId).error" type="warning" :closable="false" /><pre class="log-output" aria-live="polite">{{ logText || '暂无输出' }}</pre><div class="toolbar"><span class="muted">{{ logTruncated ? '输出超过 1 MiB，已截断。' : '' }}</span><el-button :disabled="!hasMoreLogs" @click="loadLogs">加载更多日志</el-button></div>
        </template>
      </template>
      <template #footer><div v-if="task" class="actions footer-actions"><template v-if="task.status === 'pending'"><el-button type="danger" plain :loading="busy" @click="rejectTask">拒绝</el-button><el-button :loading="busy" @click="saveReview">{{ reviewDirty ? '保存修改并刷新预览' : '刷新目标与预览' }}</el-button><el-button type="primary" :disabled="reviewDirty" :loading="busy" @click="confirmTask">确认执行 {{ task.targets.length }} 台</el-button></template><template v-else><el-button v-if="task.status === 'running'" type="danger" :loading="busy" @click="cancelTask">取消任务</el-button><el-button v-else :disabled="!retryIds.length" :loading="busy" @click="retryTask">为选中目标创建新任务</el-button></template><el-button @click="taskVisible = false">关闭</el-button></div></template>
    </el-drawer>
  </section>
</template>

<script setup>
import { useRouter } from 'vue-router'
const mcpRouter = useRouter()
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Refresh, Plus, Folder, Edit } from '@element-plus/icons-vue'
import ServerGroupConnectionForm from '../components/ServerGroupConnectionForm.vue'
import ServerGroupPlugins from '../components/ServerGroupPlugins.vue'
import { toIpcPayload } from '../utils/ipcPayload'

const api = window.electronAPI?.serverGroups
const available = Boolean(api)
const groups = ref([]), servers = ref([]), scripts = ref([]), tasks = ref([]), bridges = ref([]), profiles = ref([])
const groupId = ref(''), tab = ref('servers'), selected = ref([]), loading = ref(false), busy = ref(false), checking = ref(false)
const activeGroup = computed(() => groups.value.find(g => g.id === groupId.value))
const pendingCount = computed(() => tasks.value.filter(t => t.status === 'pending').length)
const groupVisible = ref(false), groupForm = ref({}), membersVisible = ref(false), memberTab = ref('existing'), memberIds = ref([])
const memberGroupId = ref('')
const availableProfiles = computed(() => profiles.value.filter(p => !groups.value.find(g => g.id === memberGroupId.value)?.profileIds.includes(p.id)))
const scriptVisible = ref(false), scriptForm = ref({ body: '' }), scriptFile = ref(), executionFile = ref()
const executionVisible = ref(false), executionIsScript = ref(false), execution = ref({ profileIds: [], body: '' })
const codexVisible = ref(false), firstRequest = ref(''), codexStarting = ref(false)
const checks = ref({}), checkVisible = ref(false), checkId = ref('')
const taskVisible = ref(false), task = ref(null), review = ref(null), reviewBaseline = ref(''), retryIds = ref([])
const historyVisible = ref(false), allTasks = ref([])
const reviewDirty = computed(() => review.value && JSON.stringify(review.value) !== reviewBaseline.value)
const logId = ref(''), logStream = ref('stdout'), logText = ref(''), logOffset = ref(0), logTotal = ref(0), logTruncated = ref(false)
const hasMoreLogs = computed(() => logOffset.value < logTotal.value)
let unsubscribe, refreshTimer, taskRequest = 0, logRequest = 0, readingLog = false
const labels = { not_checked: '未检查', disconnected: '未检查', pending: '待确认', running: '执行中', queued: '等待派发', succeeded: '成功', failed: '失败', connection_failed: '连接失败', timeout: '超时，待检查', unknown: '结果未知', cancelled: '已取消', interrupted: '中断，待检查', skipped: '未派发', rejected: '已拒绝' }
const statusLabel = status => labels[status] || '未检查'
const statusType = status => status === 'succeeded' ? 'success' : ['failed', 'connection_failed'].includes(status) ? 'danger' : ['pending', 'timeout', 'unknown', 'interrupted'].includes(status) ? 'warning' : 'info'
const date = value => value === null ? '永久有效' : new Date(value).toLocaleString('zh-CN', { hour12: false })
async function pluginTaskSubmitted(id) { try { tab.value = 'tasks'; await refreshGroup(); await openTask(id) } catch (e) { ElMessage.error(e.message) } }
async function openHistory() { try { allTasks.value = await call('listTasks'); historyVisible.value = true } catch (e) { ElMessage.error(e.message) } }
async function call(method, payload) { if (!api) throw new Error('请在桌面应用中使用'); const r = await api[method](toIpcPayload(payload)); if (!r.ok) throw new Error(r.error); return r.data }
async function action(fn) { busy.value = true; try { await fn() } catch (e) { ElMessage.error(e.message) } finally { busy.value = false } }
async function refresh() {
  if (!api) return
  loading.value = true
  try { [groups.value, scripts.value] = await Promise.all([call('listGroups'), call('listScripts')]); if (!groups.value.some(g => g.id === groupId.value)) groupId.value = groups.value[0]?.id || ''; await refreshGroup() }
  catch (e) { ElMessage.error(e.message) } finally { loading.value = false }
}
async function refreshGroup() {
  const id = groupId.value
  if (!id) { servers.value = []; tasks.value = []; bridges.value = []; return }
  const [nextServers, nextTasks, nextBridges] = await Promise.all([call('profiles', id), call('listTasks', id), call('listBridges', id)])
  if (id !== groupId.value) return
  servers.value = nextServers; tasks.value = nextTasks; bridges.value = nextBridges
}
watch(groupId, () => { selected.value = []; checks.value = {}; servers.value = []; refreshGroup().catch(e => ElMessage.error(e.message)) })
onMounted(async () => { await refresh(); unsubscribe = api?.onChanged(() => { if (!refreshTimer) refreshTimer = setTimeout(async () => { refreshTimer = null; try { groups.value = await call('listGroups'); if (!groups.value.some(g => g.id === groupId.value)) groupId.value = groups.value[0]?.id || ''; await refreshGroup(); if (taskVisible.value && task.value) await refreshTask() } catch (e) { ElMessage.error(e.message) } }, 300) }) })
onUnmounted(() => { unsubscribe?.(); clearTimeout(refreshTimer); taskRequest++; logRequest++ })
function openGroup(group) { groupForm.value = group ? { ...group, profileIds: [...group.profileIds] } : { name: '', remark: '', profileIds: [] }; groupVisible.value = true }
function saveGroup() { return action(async () => { const g = await call('saveGroup', groupForm.value); groupVisible.value = false; groups.value = await call('listGroups'); groupId.value = g.id; await refreshGroup() }) }
async function deleteGroup() {
  try { await ElMessageBox.confirm('删除此组会保留 SSH 配置和任务历史，未派发的任务目标将停止派发。', '删除服务器组', { type: 'warning' }) } catch { return }
  return action(async () => { await call('deleteGroup', groupId.value); await refresh() })
}
async function openMembers() {
  try { const r = await window.electronAPI.ssh.listProfiles(); if (!r.ok) throw new Error(r.error); profiles.value = r.data; memberIds.value = []; memberTab.value = 'existing'; memberGroupId.value = groupId.value; membersVisible.value = true } catch (e) { ElMessage.error(e.message) }
}
async function addIds(ids) {
  const group = (await call('listGroups')).find(g => g.id === memberGroupId.value)
  if (!group) throw new Error('服务器组已删除')
  await call('saveGroup', { ...group, profileIds: [...new Set([...group.profileIds, ...ids])] }); membersVisible.value = false; await refresh()
}
function addMembers() { return action(() => addIds(memberIds.value)) }
function connectionSaved(profile) { return action(() => addIds([profile.id])) }
function batchConnectionsSaved(result) { return action(async () => { membersVisible.value = false; await refresh(); ElMessage.success(`已新增 ${result.createdCount} 台服务器${result.duplicateCount ? `，去重 ${result.duplicateCount} 项` : ''}${result.skippedCount ? `，跳过组内已有连接 ${result.skippedCount} 台` : ''}`) }) }
function removeMembers() { return action(async () => { await call('saveGroup', { ...activeGroup.value, profileIds: activeGroup.value.profileIds.filter(id => !selected.value.some(s => s.id === id)) }); selected.value = []; await refresh() }) }
async function inspect(connectionOnly) {
  const id = groupId.value, ids = (selected.value.length ? selected.value : servers.value).filter(s => !s.missing).map(s => s.id)
  checking.value = true
  try { const results = await call('inspect', { groupId: id, profileIds: ids, connectionOnly }); if (id !== groupId.value) return; checks.value = Object.fromEntries(results.filter(Boolean).map(r => [r.profileId, r])); checkId.value = ids[0]; checkVisible.value = true; await refreshGroup() }
  catch (e) { ElMessage.error(e.message) } finally { checking.value = false }
}
function showCheck(id) { checkId.value = id; checkVisible.value = true }
function openScript(script) { scriptForm.value = script ? { ...script } : { name: '', description: '', shell: 'sh', body: '' }; scriptVisible.value = true }
function saveScript() { return action(async () => { await call('saveScript', scriptForm.value); scriptVisible.value = false; scripts.value = await call('listScripts') }) }
async function deleteScript(script) { try { await ElMessageBox.confirm(`删除脚本「${script.name}」？历史任务快照会保留。`, '删除脚本') } catch { return }; return action(async () => { await call('deleteScript', script.id); scripts.value = await call('listScripts') }) }
async function importScript(event, destination) {
  const file = event.target.files?.[0]; event.target.value = ''
  if (!file) return
  try { if (file.size > 1024 * 1024) throw new Error('脚本不能超过 1 MiB'); destination.body = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); if (!destination.name) destination.name = file.name.replace(/\.sh$/i, '') }
  catch { ElMessage.error('导入失败：请选择 1 MiB 以内的 UTF-8 脚本') }
}
function openExecution(script, asScript = false) { executionIsScript.value = Boolean(script || asScript); execution.value = { groupId: groupId.value, name: script?.name || '', profileIds: (selected.value.length ? selected.value : servers.value).filter(s => !s.missing).map(s => s.id), body: script?.body || '', shell: script?.shell || 'sh', concurrency: 5, timeoutSeconds: 600, stopOnFailure: false }; executionVisible.value = true }
function loadExecutionScript(id) { const script = scripts.value.find(s => s.id === id); if (script) Object.assign(execution.value, { name: script.name, body: script.body, shell: script.shell }) }
function submitExecution() { return action(async () => { const t = await call('submitTask', { ...execution.value, name: execution.value.name || (executionIsScript.value ? '批量脚本' : '批量命令') }); executionVisible.value = false; tab.value = 'tasks'; await refreshGroup(); await openTask(t.id) }) }
async function startCodex() { codexStarting.value = true; try { await call('startCodex', { groupId: groupId.value, firstRequest: firstRequest.value }); codexVisible.value = false; tab.value = 'tasks'; await refreshGroup(); ElMessage.success('Codex 已打开，提交的任务将在任务记录中等待确认') } catch (e) { ElMessage.error(e.message) } finally { codexStarting.value = false } }
function closeBridge(id) { return action(async () => { await call('closeBridge', id); await refreshGroup() }) }
function setReview() { review.value = { name: task.value.name, shell: task.value.shell, concurrency: task.value.concurrency, timeoutSeconds: task.value.timeoutSeconds, stopOnFailure: task.value.stopOnFailure, targets: task.value.targets.map(t => ({ ...t })) }; reviewBaseline.value = JSON.stringify(review.value) }
async function openTask(id) {
  try { taskVisible.value = true; task.value = null; retryIds.value = []; const sequence = ++taskRequest; const t = await call('getTask', id); if (sequence !== taskRequest) return; task.value = t; setReview(); logId.value = t.targets[0]?.id || ''; await resetLogs() } catch (e) { ElMessage.error(e.message) }
}
async function refreshTask() { const id = task.value?.id; if (!id) return; const sequence = ++taskRequest; const updated = await call('getTask', id); if (sequence !== taskRequest || id !== task.value?.id) return; const wasPending = task.value.status === 'pending'; task.value = updated; if (wasPending && updated.status !== 'pending') review.value = null; if (!wasPending || updated.status !== 'pending') { logTotal.value = Math.max(logTotal.value, logOffset.value + 1); await loadLogs() } }
function closeTask() { taskRequest++; logRequest++; task.value = null; review.value = null }
function saveReview() { return action(async () => { const updated = await call('editTask', { id: task.value.id, version: task.value.version, ...review.value, profileIds: review.value.targets.map(t => t.id), overrides: Object.fromEntries(review.value.targets.map(t => [t.id, t.body])) }); task.value = { ...updated, runs: [] }; setReview(); await refreshGroup(); ElMessage.success('已刷新目标快照，请核对后确认执行') }) }
function confirmTask() { return action(async () => { if (reviewDirty.value) throw new Error('请先保存修改并重新预览'); await call('confirmTask', { id: task.value.id, version: task.value.version }); await refreshTask(); await refreshGroup() }) }
function rejectTask() { return action(async () => { await call('rejectTask', { id: task.value.id, version: task.value.version }); await refreshTask(); await refreshGroup() }) }
function cancelTask() { return action(async () => { await call('cancelTask', task.value.id); await refreshTask() }) }
const runFor = id => task.value?.runs.find(r => r.profileId === id)
const retryable = id => task.value?.status !== 'running' && ['failed', 'connection_failed', 'timeout', 'unknown', 'interrupted', 'skipped', 'cancelled'].includes(runFor(id)?.status)
function retryTask() { return action(async () => { const current = task.value; const t = await call('retryTask', { id: current.id, profileIds: retryIds.value }); await openTask(t.id); await refreshGroup() }) }
async function selectLog(id) { logId.value = id; await resetLogs() }
async function resetLogs() { logRequest++; readingLog = false; logText.value = ''; logOffset.value = 0; logTotal.value = 0; logTruncated.value = false; await loadLogs() }
async function loadLogs() {
  if (!task.value || !logId.value || readingLog || task.value.status === 'pending') return
  const request = logRequest, id = task.value.id, profileId = logId.value, stream = logStream.value
  readingLog = true
  try { const r = await call('taskLogs', { taskId: id, profileId, stream, offset: logOffset.value, limit: 65536 }); if (request !== logRequest || task.value?.id !== id) return; logText.value += r.text; logOffset.value = r.nextOffset; logTotal.value = r.total; logTruncated.value = r.truncated }
  catch (e) { ElMessage.error(e.message) } finally { if (request === logRequest) readingLog = false }
}
</script>

<style scoped>
.server-groups { padding: 28px 32px 40px; color: #263446; min-width: 0; }
.page-heading, .group-heading, .toolbar, .sidebar-title, .bridge-row, .log-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
h1 { font-size: 24px; font-weight: 650; margin: 0; } h2 { font-size: 19px; font-weight: 600; margin: 0; overflow-wrap: anywhere; }
.page-heading p, .group-heading p { color: #596574; font-size: 14px; margin: 8px 0 0; }.page-heading { margin-bottom: 28px; }
.workspace { display: grid; grid-template-columns: 210px minmax(0, 1fr); min-height: 570px; background: #fff; border: 1px solid #e5e8ed; border-radius: 14px; overflow: hidden; }
.group-sidebar { padding: 20px 12px; border-right: 1px solid #e5e8ed; background: #fcfcfd; }.sidebar-title { padding: 0 2px 20px; gap: 6px; }.sidebar-title strong { white-space: nowrap; }
.group-item { display: flex; align-items: center; gap: 10px; width: 100%; padding: 12px; background: transparent; border: 0; border-radius: 8px; color: inherit; text-align: left; cursor: pointer; margin-bottom: 4px; transition: background-color 160ms ease-out; }
.group-item span { flex: 1; overflow-wrap: anywhere; }.group-item small { font-variant-numeric: tabular-nums; color: #596574; }.group-item:hover { background: #f1f4f7; }.group-item.active { background: #fce8e0; color: #693a29; font-weight: 600; }
.sidebar-note { color: #596574; font-size: 12px; line-height: 1.7; padding: 12px 8px; margin-top: 24px; }.group-content { min-width: 0; padding: 24px; }.group-heading { margin-bottom: 20px; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }.actions :deep(.el-button + .el-button) { margin-left: 0; }.toolbar { margin: 16px 0; flex-wrap: wrap; }.batch-toolbar { padding-top: 12px; border-top: 1px solid #e5e8ed; }
.muted { color: #596574; font-size: 13px; line-height: 1.65; }.selection-note { margin: 0 0 16px; }.task-note { margin: 12px 0 20px; }.error-text { color: #b42318; font-size: 13px; }
code, .log-output, .script-snapshot, .code-input :deep(textarea) { font-family: Consolas, 'Cascadia Code', monospace; font-size: 13px; overflow-wrap: anywhere; }.code-input :deep(textarea) { line-height: 1.65; tab-size: 2; }
.full-width { width: 100%; }.execution-options { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px 24px; }.execution-options :deep(.el-select) { width: 130px; }
.bridge-list { margin-top: 28px; padding-top: 20px; border-top: 1px solid #e5e8ed; }.bridge-row { margin-top: 12px; font-size: 13px; }.pending-badge { margin-left: 6px; }
.review-form { margin-top: 20px; }.target-review { padding: 16px 0 24px; border-top: 1px solid #e5e8ed; }.target-review .toolbar { margin-top: 0; }.endpoint { display: block; margin-bottom: 12px; }
.log-output, .script-snapshot { white-space: pre-wrap; background: #172331; color: #edf2f7; padding: 18px; border-radius: 8px; line-height: 1.7; max-height: 430px; overflow: auto; margin: 16px 0; min-height: 100px; }.log-heading { justify-content: flex-start; flex-wrap: wrap; margin-top: 20px; }.run-detail { display: block; margin-top: 6px; color: #596574; font-variant-numeric: tabular-nums; }.snapshot-collapse { margin-top: 20px; }
.footer-actions { justify-content: flex-end; }.server-groups :deep(:focus-visible) { outline: 2px solid #95623f; outline-offset: 3px; }.server-groups ::selection { background: #f8d6c4; color: #263446; }
@media (max-width: 1100px) { .server-groups { padding: 22px 18px; }.workspace { grid-template-columns: 175px minmax(0, 1fr); }.group-content { padding: 18px; }.group-heading { align-items: flex-start; } }
@media (max-width: 760px) { .workspace { grid-template-columns: 1fr; }.group-sidebar { border-right: 0; border-bottom: 1px solid #e5e8ed; }.group-item { display: inline-flex; width: auto; max-width: 100%; margin-right: 8px; }.sidebar-note { margin: 8px 0 0; }.sidebar-title { padding-bottom: 12px; }.page-heading, .group-heading { flex-wrap: wrap; }.group-content { overflow-x: auto; }.execution-options { gap: 8px 16px; } }
@media (prefers-reduced-motion: reduce) { .group-item { transition: none; } }
</style>
