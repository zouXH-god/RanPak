ctx.exports = {
  name: 'NginxBatchManager',
  props: { api: Object, servers: Array, targetIds: Array, groupId: String },
  setup(props) {
    const { ref, reactive, computed, onMounted, onUnmounted, watch } = Vue;
    const data = ref({ servers: [], sites: [], total: 0 }), keyword = ref(''), order = ref('desc'), page = ref(1), serverPage = ref(1);
    const loading = ref(false), submitting = ref(false), inspecting = ref(false), error = ref(''), notice = ref(''), tab = ref('inventory');
    const expanded = reactive({}), expandedIds = new Set(), settingsServer = ref(''), settingsReady = ref(false);
    const settings = reactive({ channel: 'stable', proxyUrl: '', enableOnBoot: true, startAfterInstall: true, profiles: {} });
    const execution = reactive({ concurrency: 5, timeoutSeconds: 1800, stopOnFailure: false });
    const detail = ref(null), detailVisible = ref(false), editing = ref(false), content = ref('');
    const logsVisible = ref(false), logServer = ref(null);
    const logsText = computed(() => {
      const row = logServer.value;
      if (!row) return '';
      const attempt = row.diagnostics;
      const lines = [row.name + ' (' + row.host + ')', '操作：' + (attempt?.action === 'status' ? '检查状态' : attempt?.action === 'sync' ? '刷新站点缓存' : '旧版采集'), '开始：' + date(attempt?.startedAt || row.lastAttemptAt)];
      if (attempt?.finishedAt) lines.push('结束：' + date(attempt.finishedAt));
      if (row.progress) lines.push('状态：' + progressText(row));
      else if (row.error) lines.push('失败原因：' + row.error);
      if (attempt?.omitted) lines.push('仅保留最近 200 条，已省略 ' + attempt.omitted + ' 条早期记录。');
      for (const entry of attempt?.entries || []) {
        lines.push('[' + date(entry.at) + '] [' + entry.level + '] ' + entry.message + (entry.path ? ' | ' + entry.path : '') + (entry.exitCode !== undefined ? ' | 退出码 ' + entry.exitCode : '') + (entry.durationMs !== undefined ? ' | ' + entry.durationMs + ' ms' : ''));
        if (entry.stderr) lines.push('远端错误输出：' + entry.stderr);
      }
      if (!attempt) lines.push('该记录没有详细采集日志，请重新执行一次检查或刷新以生成日志。');
      return lines.join('\n');
    });
    const serverRows = computed(() => data.value.servers.slice((serverPage.value - 1) * 20, serverPage.value * 20));
    const collecting = computed(() => data.value.servers.some(row => row.progress));
    const selectedSettings = computed(() => {
      if (!settingsServer.value) return {};
      if (!settings.profiles[settingsServer.value]) settings.profiles[settingsServer.value] = { binaryPath: '', configPath: '', prefix: '', serviceName: 'nginx', extraDirs: '' };
      return settings.profiles[settingsServer.value];
    });
    const canEdit = computed(() => detail.value?.loaded === true && !detail.value?.stale && !detail.value?.error && detail.value?.size <= 512 * 1024);
    const stateNames = { active: '运行中', inactive: '已停止', failed: '服务失败', activating: '启动中', deactivating: '停止中', reloading: '重载中', 'not-installed': '未安装', unknown: '未知' };
    const actions = [{ id: 'start', label: '启动' }, { id: 'stop', label: '停止' }, { id: 'restart', label: '重启' }, { id: 'reload', label: '重载' }, { id: 'enable', label: '开机启动' }, { id: 'disable', label: '禁用开机启动' }];
    let timer, unsubscribe, sequence = 0, destroyed = false;
    const plain = value => JSON.parse(JSON.stringify(value));
    const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未采集';
    const siteState = row => row.error || row.loaded === null ? '配置异常' : row.loaded ? '已加载' : '未启用';
    const serverState = row => row.stale ? '目标已变化' : stateNames[row.detected?.state] || row.detected?.state || '未检查';
    const progressText = row => row.progress ? row.progress.phase === 'queued' ? '等待采集' : row.progress.phase === 'connecting' ? '连接中' : '已读取 ' + row.progress.filesRead + ' 个文件' : row.result === 'failed' ? '采集失败' : row.result === 'succeeded' ? '检查完成' : '未采集';
    function queueRefresh() { clearTimeout(timer); timer = setTimeout(() => refresh(false), 250); }
    async function loadSites(id, current = 1) {
      const result = await props.api.getCache({ profileId: id, page: current, pageSize: 20 });
      if (!destroyed) expanded[id] = { sites: result.sites, total: result.total, page: current };
    }
    async function refresh(showLoading = true) {
      const current = ++sequence;
      if (showLoading) loading.value = true;
      try {
        const result = await props.api.getCache({ keyword: keyword.value, order: order.value, page: page.value, pageSize: 30 });
        if (destroyed || current !== sequence) return;
        data.value = result; error.value = '';
        if (logsVisible.value && logServer.value) await loadLogs(logServer.value.profileId);
        serverPage.value = Math.min(serverPage.value, Math.max(1, Math.ceil(result.servers.length / 20)));
        for (const id of expandedIds) await loadSites(id, expanded[id]?.page || 1);
      } catch (e) { if (!destroyed && current === sequence) error.value = e.message; }
      finally { if (!destroyed && current === sequence) loading.value = false; }
    }
    async function expand(row, rows) {
      expandedIds.clear(); rows.forEach(item => expandedIds.add(item.profileId));
      if (expandedIds.has(row.profileId)) try { await loadSites(row.profileId); } catch (e) { ElMessage.error(e.message); }
    }
    async function inspect(action) {
      inspecting.value = true; notice.value = '';
      let inspectionError = '';
      try {
        const rows = await props.api.inspect(action, plain(settings));
        const failed = rows.filter(row => row.status !== 'succeeded');
        notice.value = failed.length ? failed.length + ' 台检查失败。已有完整缓存会保留；请点击对应服务器的“采集日志”查看原因。' : '检查完成，本地缓存已更新。';
      } catch (e) { inspectionError = e?.message || String(e || '检查失败'); }
      finally { inspecting.value = false; await refresh(); if (inspectionError) error.value = inspectionError; }
    }
    async function openFile(row) {
      try { const file = await props.api.getCachedFile(row.fileId); detail.value = file; content.value = file.content; editing.value = false; detailVisible.value = true; }
      catch (e) { ElMessage.error(e.message); }
    }
    async function loadLogs(profileId) {
      const result = await props.api.getCache({ profileId, includeDiagnostics: true });
      if (!destroyed && logServer.value?.profileId === profileId) logServer.value = result.servers.find(row => row.profileId === profileId) || logServer.value;
    }
    async function openLogs(row) {
      logServer.value = row; logsVisible.value = true;
      try { await loadLogs(row.profileId); } catch (e) { ElMessage.error(e.message); }
    }
    async function submit(action) {
      submitting.value = true;
      try {
        if (action === 'configure') {
          await props.api.submit(action, { fileId: detail.value.fileId, content: content.value }, { ...plain(execution), profileIds: [detail.value.profileId] });
          editing.value = false; detailVisible.value = false;
        } else await props.api.submit(action, plain(settings), plain(execution));
        notice.value = '已创建待确认任务，请在任务详情核对目标和脚本后确认。操作完成后请手动刷新缓存。';
      } catch (e) { ElMessage.error(e.message); }
      finally { submitting.value = false; }
    }
    async function saveSettings() {
      try { await props.api.saveSettings({ settings: plain(settings), execution: plain(execution) }); ElMessage.success('已加密保存本组 Nginx 设置'); }
      catch (e) { ElMessage.error(e.message); }
    }
    async function clearSelected() {
      try { await props.api.clearCache([...props.targetIds]); expandedIds.clear(); detailVisible.value = false; await refresh(); ElMessage.success('已清理所选服务器的本地缓存'); }
      catch (e) { ElMessage.error(e.message); }
    }
    watch([keyword, order], () => { page.value = 1; serverPage.value = 1; queueRefresh(); });
    watch(page, queueRefresh);
    watch(() => props.servers, rows => { if (!rows.some(row => row.id === settingsServer.value)) settingsServer.value = rows.find(row => !row.missing)?.id || ''; queueRefresh(); }, { deep: true });
    onMounted(async () => {
      unsubscribe = props.api.onCacheChanged(queueRefresh);
      try {
        const saved = await props.api.getSettings();
        if (saved.settings) Object.assign(settings, saved.settings, { profiles: saved.settings.profiles || {} });
        if (saved.execution) Object.assign(execution, saved.execution);
      } catch (e) { error.value = e.message; }
      settingsReady.value = true; settingsServer.value = props.servers.find(row => !row.missing)?.id || '';
      await refresh();
    });
    onUnmounted(() => { destroyed = true; clearTimeout(timer); unsubscribe?.(); });
    return { data, keyword, order, page, serverPage, serverRows, loading, submitting, inspecting, collecting, error, notice, tab, expanded, settings, settingsServer, settingsReady, selectedSettings, execution, detail, detailVisible, editing, content, canEdit, actions, date, siteState, serverState, progressText, refresh, loadSites, expand, inspect, openFile, submit, saveSettings, clearSelected, logsVisible, logServer, logsText, openLogs };
  },
  template: `
  <section class="nginx-batch">
    <div class="nginx-heading"><div><h3>Nginx 批量管理</h3><p>先采集站点，再从本地缓存查找域名与配置文件。</p></div><el-button :disabled="!settingsReady" @click="saveSettings">保存设置</el-button></div>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-alert v-if="notice" :title="notice" type="info" show-icon closable @close="notice = ''" />
    <el-tabs v-model="tab">
      <el-tab-pane label="服务器与站点" name="inventory">
        <div class="nginx-toolbar"><el-button type="primary" :loading="inspecting" :disabled="!targetIds.length || collecting" @click="inspect('sync')">刷新站点缓存</el-button><el-button :disabled="!targetIds.length || inspecting || collecting" @click="inspect('status')">批量检查状态</el-button><el-button :disabled="!targetIds.length || inspecting || collecting" @click="clearSelected">清理所选缓存</el-button></div>
        <p class="nginx-note">进入页面、搜索和查看配置仅访问本地。已加载表示磁盘配置引用关系；未启用站点只读。站点数按去重后的配置文件统计。</p>
        <div class="nginx-search"><el-input v-model="keyword" clearable placeholder="搜索当前组缓存中的域名或配置文件名" aria-label="本地站点搜索" /><el-select v-model="order" aria-label="站点数量排序"><el-option label="站点数量：从多到少" value="desc" /><el-option label="站点数量：从少到多" value="asc" /></el-select></div>
        <div v-if="keyword.trim()" v-loading="loading">
          <p class="nginx-note">找到 {{ data.total }} 个站点文件，仅匹配域名与文件名。</p>
          <el-table :data="data.sites" row-key="fileId" empty-text="本地缓存中没有匹配站点"><el-table-column prop="serverName" label="服务器" min-width="140" /><el-table-column prop="filename" label="文件名" min-width="160" /><el-table-column label="域名" min-width="220"><template #default="{ row }"><span class="nginx-wrap">{{ row.domains.join(', ') || '未声明域名' }}</span></template></el-table-column><el-table-column label="状态" min-width="110"><template #default="{ row }">{{ row.stale ? '旧目标缓存' : siteState(row) }}</template></el-table-column><el-table-column label="配置" width="90"><template #default="{ row }"><el-button text @click="openFile(row)">查看</el-button></template></el-table-column></el-table>
          <el-pagination v-if="data.total > 30" v-model:current-page="page" :page-size="30" :total="data.total" layout="prev, pager, next, total" />
        </div>
        <div v-else v-loading="loading">
          <el-table :data="serverRows" row-key="profileId" empty-text="当前组没有可用服务器" @expand-change="expand">
            <el-table-column type="expand"><template #default="{ row }"><div class="nginx-expanded">
              <el-alert v-if="row.error" :title="row.error + (row.cachedAt ? '；上次完整缓存仍可查看。' : '；尚无完整站点缓存。')" type="warning" :closable="false" />
              <el-alert v-if="row.stale" title="SSH 连接目标已变化，以下为旧目标缓存，编辑已禁用。请重新采集。" type="warning" :closable="false" />
              <p v-for="warning in row.warnings" :key="warning" class="nginx-note">{{ warning }}</p>
              <el-table :data="expanded[row.profileId]?.sites || []" empty-text="暂无缓存站点，请选择服务器后刷新站点缓存"><el-table-column prop="filename" label="配置文件" min-width="170" /><el-table-column label="域名" min-width="210"><template #default="{ row: site }"><span class="nginx-wrap">{{ site.domains.join(', ') || '未声明域名' }}</span></template></el-table-column><el-table-column label="状态" min-width="100"><template #default="{ row: site }">{{ siteState(site) }}</template></el-table-column><el-table-column label="详情" width="90"><template #default="{ row: site }"><el-button text @click="openFile(site)">查看</el-button></template></el-table-column></el-table>
              <el-pagination v-if="expanded[row.profileId]?.total > 20" :current-page="expanded[row.profileId].page" :page-size="20" :total="expanded[row.profileId].total" layout="prev, pager, next, total" @current-change="loadSites(row.profileId, $event)" />
            </div></template></el-table-column>
            <el-table-column label="服务器" min-width="170"><template #default="{ row }"><strong>{{ row.name }}</strong><div class="nginx-note">{{ row.host }}</div></template></el-table-column>
            <el-table-column label="Nginx 版本" min-width="140"><template #default="{ row }">{{ row.detected.version || (row.detected.installed === false ? '未安装' : '未检查') }}</template></el-table-column>
            <el-table-column label="运行状态" min-width="110"><template #default="{ row }"><span :class="{ 'nginx-error': row.detected.state === 'failed', 'nginx-running': row.detected.state === 'active' && !row.stale }">{{ serverState(row) }}</span></template></el-table-column>
            <el-table-column label="站点文件数" min-width="110"><template #default="{ row }"><span class="nginx-count">{{ row.count === null ? '未采集' : row.count }}</span><div v-if="row.count !== null" class="nginx-note">{{ row.loadedCount }} 个已加载</div><div v-if="row.anomalyCount" class="nginx-error">{{ row.anomalyCount }} 个文件异常</div></template></el-table-column>
            <el-table-column label="缓存时间" min-width="170"><template #default="{ row }">{{ date(row.cachedAt) }}</template></el-table-column>
            <el-table-column label="最近检查" min-width="240"><template #default="{ row }"><span :class="{ 'nginx-error': row.result === 'failed' }">{{ progressText(row) }}</span><div v-if="row.lastAttemptAt" class="nginx-note">{{ date(row.lastAttemptAt) }}</div><div v-if="row.error" class="nginx-error nginx-wrap">{{ row.error }}</div><el-button v-if="row.hasDiagnostics || row.result === 'failed'" text type="primary" @click="openLogs(row)">采集日志</el-button></template></el-table-column>
          </el-table>
          <el-pagination v-if="data.servers.length > 20" v-model:current-page="serverPage" :page-size="20" :total="data.servers.length" layout="prev, pager, next, total" />
        </div>
      </el-tab-pane>
      <el-tab-pane label="安装与服务" name="service">
        <h4>从 Nginx 官方源安装或升级</h4><p class="nginx-note">支持官方提供软件包的 Debian、Ubuntu 和 RHEL 兼容发行版，需 systemd 与 root 或免密 sudo。安装所选渠道当前可用版本，已有配置保留。</p>
        <el-form label-position="top"><div class="nginx-fields"><el-form-item label="官方源渠道"><el-select v-model="settings.channel"><el-option value="stable" label="稳定版" /><el-option value="mainline" label="主线版" /></el-select></el-form-item><el-form-item label="默认 HTTP 代理"><el-input v-model="settings.proxyUrl" type="password" show-password placeholder="http://[用户名:密码@]主机:端口" autocomplete="new-password" /></el-form-item></div><p class="nginx-note">代理需由目标服务器访问；127.0.0.1 指目标服务器自身。仅本次安装生效；代理模式隐藏安装命令原始输出以保护凭据。</p><div class="nginx-fields"><el-form-item label="开机启动"><el-switch v-model="settings.enableOnBoot" /></el-form-item><el-form-item label="安装后启动 / 重启"><el-switch v-model="settings.startAfterInstall" /></el-form-item></div></el-form>
        <el-button type="primary" :loading="submitting" :disabled="!targetIds.length" @click="submit('install')">创建安装 / 升级任务</el-button>
        <h4>服务操作</h4><div class="nginx-toolbar"><el-button v-for="action in actions" :key="action.id" :type="action.id === 'stop' ? 'danger' : 'default'" plain :loading="submitting" :disabled="!targetIds.length" @click="submit(action.id)">{{ action.label }}</el-button></div><p class="nginx-note">修改均需在任务详情预览确认。重启与重载前会先运行 nginx -t；执行后请手动刷新缓存。</p>
        <h4>批量执行参数</h4><el-form label-position="top" class="nginx-fields"><el-form-item label="并发数"><el-input-number v-model="execution.concurrency" :min="1" :max="20" /></el-form-item><el-form-item label="单台超时（秒）"><el-input-number v-model="execution.timeoutSeconds" :min="1" :max="7200" /></el-form-item><el-form-item label="失败策略"><el-switch v-model="execution.stopOnFailure" active-text="停止派发" inactive-text="继续其余服务器" /></el-form-item></el-form>
      </el-tab-pane>
      <el-tab-pane label="逐机设置" name="settings">
        <p class="nginx-note">空白路径自动探测。附加目录按行填写，收集其中的站点文件。修改采集设置后需手动刷新。</p>
        <el-select v-model="settingsServer" aria-label="逐机设置服务器" filterable class="nginx-server-picker"><el-option v-for="server in servers.filter(item => !item.missing)" :key="server.id" :value="server.id" :label="server.name + ' · ' + server.host" /></el-select>
        <el-form v-if="settingsServer" label-position="top"><div class="nginx-fields"><el-form-item label="Nginx 二进制路径"><el-input v-model="selectedSettings.binaryPath" placeholder="自动探测" /></el-form-item><el-form-item label="主配置路径"><el-input v-model="selectedSettings.configPath" placeholder="自动探测" /></el-form-item></div><div class="nginx-fields"><el-form-item label="Nginx 前缀路径"><el-input v-model="selectedSettings.prefix" placeholder="自动探测 -p / --prefix" /></el-form-item><el-form-item label="systemd 服务名"><el-input v-model="selectedSettings.serviceName" placeholder="nginx" /></el-form-item></div><el-form-item label="附加站点目录（每行一个）"><el-input v-model="selectedSettings.extraDirs" type="textarea" :rows="4" placeholder="/etc/nginx/custom-sites" /></el-form-item><el-form-item label="此服务器安装代理覆盖"><el-input :model-value="selectedSettings.proxyUrl" @update:model-value="selectedSettings.proxyUrl = $event" type="password" show-password autocomplete="new-password" placeholder="留空表示此服务器直接连接" /></el-form-item><el-button @click="delete settings.profiles[settingsServer].proxyUrl">恢复使用默认代理</el-button></el-form>
      </el-tab-pane>
    </el-tabs>
    <el-drawer v-model="logsVisible" title="采集日志" size="min(960px, 96vw)" class="nginx-detail">
      <p class="nginx-note">{{ logServer?.name }} · 仅查看本地最近一次采集记录，不连接服务器。可选中下方文字复制。</p>
      <el-input :model-value="logsText" type="textarea" :rows="26" readonly class="nginx-code" aria-label="采集日志正文" spellcheck="false" />
      <template #footer><el-button @click="logsVisible = false">关闭</el-button></template>
    </el-drawer>
    <el-drawer v-model="detailVisible" title="缓存站点配置" size="min(960px, 96vw)" :close-on-click-modal="false" class="nginx-detail">
      <template v-if="detail"><el-descriptions :column="1" border><el-descriptions-item label="文件路径"><span class="nginx-wrap">{{ detail.path }}</span></el-descriptions-item><el-descriptions-item label="域名">{{ detail.domains.join(', ') || '未声明域名' }}</el-descriptions-item><el-descriptions-item label="监听">{{ detail.listens.join(', ') || '默认' }}</el-descriptions-item><el-descriptions-item label="状态">{{ detail.stale ? '旧目标缓存' : siteState(detail) }}</el-descriptions-item></el-descriptions>
      <el-alert v-if="!canEdit" :title="detail.stale ? '目标已变化，刷新后才能编辑' : detail.error || (detail.size > 524288 ? '配置超过 512 KiB 编辑上限，可查看全文' : '未启用站点首版仅支持查看与检索')" type="warning" :closable="false" />
      <p class="nginx-note">{{ editing ? '下发前检查远端哈希，备份后写入，nginx -t 通过后重载；校验失败恢复原文件。' : '以下正文来自本地缓存，查看不会连接服务器。' }}</p>
      <el-input v-model="content" type="textarea" :rows="24" :readonly="!editing" class="nginx-code" aria-label="站点配置正文" spellcheck="false" /></template>
      <template #footer><el-button v-if="!editing && canEdit" type="primary" @click="editing = true">编辑此站点</el-button><el-button v-if="editing" @click="content = detail.content; editing = false">放弃修改</el-button><el-button v-if="editing" type="primary" :loading="submitting" :disabled="!content.trim() || content === detail.content" @click="submit('configure')">创建配置下发任务</el-button><el-button @click="detailVisible = false">关闭</el-button></template>
    </el-drawer>
  </section>`
};
