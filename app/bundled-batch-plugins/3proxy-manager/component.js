// Only the application confirms a task. Plugin actions never bypass review.
ctx.exports = {
  name: 'ProxyBatchManager',
  props: { api: Object, servers: Array, targetIds: Array, groupId: String },
  setup(props) {
    const { ref, reactive, computed, onMounted } = Vue;
    const tab = ref('packages'), busy = ref(false), catalogBusy = ref(false);
    const versions = ref([]), catalogError = ref(''), rawConfig = ref('');
    const results = ref([]), resultId = ref(''), resultAction = ref(''), draftLoaded = ref(false), lines = ref(100);
    const form = reactive({ configPath: '/etc/3proxy/3proxy.cfg', serviceName: 'ranpak-3proxy', binaryPath: '/opt/ranpak/3proxy/current/bin/3proxy', releaseTag: '', enableOnBoot: true, startAfterDeploy: true, listen: '0.0.0.0', port: 3128, socksEnabled: false, socksPort: 1080, maxconn: 256, allowedClients: '127.0.0.1/32\n::1/128', authEnabled: false, users: [{ username: '', password: '' }], reloadAfterApply: true });
    const execution = reactive({ concurrency: 5, timeoutSeconds: 3600, stopOnFailure: false });
    const targetsReady = computed(() => props.targetIds?.length > 0);
    const selectedResult = computed(() => results.value.find(r => r.profileId === resultId.value));
    const stateNames = { active: '运行中', inactive: '已停止', failed: '运行失败', activating: '启动中', deactivating: '停止中', reloading: '重载中', maintenance: '维护中' };
    const bootNames = { enabled: '已启用', 'enabled-runtime': '临时启用', disabled: '已禁用', static: '静态单元', masked: '已屏蔽', 'masked-runtime': '临时屏蔽', indirect: '间接启用', generated: '自动生成', transient: '临时单元' };
    function statusOf(row) {
      const fields = {}; let section = '';
      for (const line of String(row?.stdout || '').split(/\r?\n/)) {
        if (line.startsWith('=== ')) { section = line; continue; }
        if (section !== '=== summary ===' && section !== '=== properties ===') continue;
        const match = /^([A-Za-z_]+)=(.*)$/.exec(line);
        if (match) fields[match[1]] = match[2];
      }
      const ok = row?.status === 'succeeded';
      const missing = fields.LoadState === 'not-found';
      const state = !ok ? '检查失败' : missing ? '服务未安装' : stateNames[fields.ActiveState] || fields.ActiveState || '未知';
      const memory = /^\d+$/.test(fields.MemoryCurrent || '') && Number(fields.MemoryCurrent) < Number.MAX_SAFE_INTEGER ? (Number(fields.MemoryCurrent) / 1048576).toFixed(1) + ' MiB' : '不可用';
      return { version: !ok ? '—' : fields.RANPAK_INSTALLED === 'no' ? '未安装' : fields.RANPAK_VERSION || '未知（无版本记录）',
        state, tone: !ok || fields.ActiveState === 'failed' ? 'danger' : fields.ActiveState === 'active' ? 'success' : 'info',
        boot: !ok ? '—' : missing ? '—' : bootNames[fields.UnitFileState] || fields.UnitFileState || '未知',
        pid: /^[1-9]\d*$/.test(fields.MainPID || '') ? fields.MainPID : '—', memory,
        since: fields.ActiveEnterTimestamp || '—', subState: fields.SubState || '—', arch: fields.RANPAK_ARCH || '—',
        binary: fields.RANPAK_BINARY || '—', config: fields.RANPAK_CONFIG || '—', checkedAt: fields.RANPAK_CHECKED_AT || '—',
        exit: fields.ExecMainStatus || '—', result: fields.Result || '—' };
    }
    const serviceActions = [{ id: 'start', name: '启动' }, { id: 'stop', name: '停止' }, { id: 'restart', name: '重启' }, { id: 'reload', name: '重载' }, { id: 'enable', name: '开机启动' }, { id: 'disable', name: '禁用开机启动' }];
    const nameOf = id => props.servers.find(s => s.id === id)?.name || id;
    async function perform(fn) { busy.value = true; try { await fn(); } catch (e) { ElMessage.error(e.message); } finally { busy.value = false; } }
    function selectDefaultVersion() { if (!form.releaseTag && versions.value.length) form.releaseTag = versions.value[0].tag; }
    async function refreshOfficial() { catalogBusy.value = true; catalogError.value = ''; try { await props.api.refreshPackages(); versions.value = await props.api.listVersions(); selectDefaultVersion(); } catch(e) { catalogError.value = e.message; } finally { catalogBusy.value = false; } }
    onMounted(async () => { await perform(async () => { const saved = await props.api.getSettings(); if (saved.form) { Object.assign(form, saved.form); delete form.packageIds; rawConfig.value = saved.rawConfig || ''; Object.assign(execution, saved.execution || {}); draftLoaded.value = true; } versions.value = await props.api.listVersions(); selectDefaultVersion(); }); await refreshOfficial(); });
    function saveDraft() { return perform(async () => { await props.api.saveSettings({ form: JSON.parse(JSON.stringify(form)), execution: { ...execution }, rawConfig: rawConfig.value }); ElMessage.success('已加密保存当前组的 3proxy 配置草稿'); }); }
    function inspect(action) { return perform(async () => { const rows = await props.api.inspect(action, { ...form, lines: lines.value }); results.value = rows.filter(Boolean); resultId.value = rows[0]?.profileId || ''; resultAction.value = action; }); }
    function submit(action) { return perform(() => props.api.submit(action, { ...form, users: form.users.map(u => ({ ...u })), rawConfig: rawConfig.value }, { ...execution })); }
    function useResult() { if (selectedResult.value?.status !== 'succeeded') return; rawConfig.value = selectedResult.value.stdout; tab.value = 'raw'; }
    return { tab, busy, catalogBusy, versions, catalogError, rawConfig, results, resultId, resultAction, draftLoaded, lines, form, execution, targetsReady, selectedResult, serviceActions, nameOf, statusOf, refreshOfficial, saveDraft, inspect, submit, useResult };
  },
  template: `
    <div class="proxy-batch" v-loading="busy">
      <div class="proxy-title"><div><h3>3proxy 管理工具</h3><p>统一部署与维护组内服务器的 HTTP / SOCKS5 代理。</p></div><el-button @click="saveDraft">保存配置草稿</el-button></div>
      <p class="proxy-note">修改操作均创建待确认任务。配置草稿仅在本机加密保存{{ draftLoaded ? '，已载入本组草稿' : '' }}。</p>
      <el-form label-position="top" class="proxy-common"><el-form-item label="3proxy 配置路径"><el-input v-model="form.configPath" /></el-form-item><el-form-item label="服务名称"><el-input v-model="form.serviceName" /></el-form-item></el-form>
      <el-tabs v-model="tab">
        <el-tab-pane label="部署与服务" name="packages">
          <el-form label-position="top"><el-form-item label="3proxy 版本"><div class="proxy-version-picker"><el-select v-model="form.releaseTag" placeholder="选择安装版本" aria-label="3proxy 安装版本" :loading="catalogBusy" filterable><el-option v-for="version in versions" :key="version.tag" :value="version.tag" :label="version.tag" /></el-select><el-button :loading="catalogBusy" @click="refreshOfficial">刷新版本</el-button></div></el-form-item></el-form>
          <el-alert v-if="catalogError" type="warning" :closable="false" :title="catalogError + '；可使用已缓存的版本信息，或稍后刷新。'" />
          <p class="proxy-note">确认安装任务后自动读取服务器系统信息，选择该版本对应的官方可执行文件。本地已有文件时直接复用；缺失时从 GitHub 下载并保存，再继续上传安装。多台服务器需要同一个包时只下载一次。</p>
          <p class="proxy-note">统一安装到 /opt/ranpak/3proxy，生成 systemd 服务和「代理配置」表单中的配置；原配置与服务文件会先备份。安装进度、缓存命中和下载结果可在任务日志中查看。</p>
          <el-form label-position="top" class="proxy-fields"><el-form-item label="开机启动"><el-switch v-model="form.enableOnBoot" /></el-form-item><el-form-item label="安装后启动 / 重启"><el-switch v-model="form.startAfterDeploy" /></el-form-item></el-form>
          <div class="proxy-actions"><el-button type="primary" :disabled="!targetsReady || !versions.some(version => version.tag === form.releaseTag)" @click="submit('deploy')">创建安装任务</el-button></div>
          <section class="proxy-service-actions"><h4>状态与服务操作</h4><div class="proxy-actions"><el-button :disabled="!targetsReady" @click="inspect('status')">检查 3proxy 状态</el-button><el-button v-for="action in serviceActions" :key="action.id" :type="action.id === 'stop' ? 'danger' : 'default'" plain :disabled="!targetsReady" @click="submit(action.id)">{{ action.name }}</el-button></div><p class="proxy-note">检查仅读取信息；服务操作仍需预览并确认。安装或操作完成后可重新检查最新状态。</p></section>
        </el-tab-pane>
        <el-tab-pane label="代理配置" name="config"><el-form label-position="top" class="proxy-config-form">
          <div class="proxy-fields"><el-form-item label="监听 IP"><el-input v-model="form.listen" /></el-form-item><el-form-item label="HTTP 端口"><el-input-number v-model="form.port" :min="1" :max="65535" /></el-form-item><el-form-item label="最大连接数"><el-input-number v-model="form.maxconn" :min="1" :max="100000" /></el-form-item></div>
          <div class="proxy-fields"><el-form-item label="SOCKS5"><el-switch v-model="form.socksEnabled" /></el-form-item><el-form-item v-if="form.socksEnabled" label="SOCKS5 端口"><el-input-number v-model="form.socksPort" :min="1" :max="65535" /></el-form-item><el-form-item label="密码认证"><el-switch v-model="form.authEnabled" /></el-form-item></div>
          <el-form-item label="允许访问的客户端 IP / CIDR（每行一个）"><el-input v-model="form.allowedClients" type="textarea" :rows="4" /></el-form-item><p class="proxy-note">默认仅允许本机客户端；启用认证后还须提供密码。阻止访问回环、链路本地目标，仅开放目标端口 80、443 和 1025–65535。不会修改服务器防火墙。</p>
          <section v-if="form.authEnabled" class="proxy-users"><div class="proxy-section-title"><strong>代理认证用户</strong><el-button size="small" @click="form.users.push({ username: '', password: '' })">添加认证用户</el-button></div><div v-for="(user, index) in form.users" :key="index" class="proxy-user-row"><el-input v-model="user.username" :aria-label="'认证用户名 ' + (index + 1)" placeholder="用户名" /><el-input v-model="user.password" type="password" show-password :aria-label="'认证密码 ' + (index + 1)" placeholder="密码" autocomplete="new-password" /><el-button type="danger" text :disabled="form.users.length === 1" @click="form.users.splice(index, 1)">移除</el-button></div><p class="proxy-note">使用 3proxy 的 CL 认证，远端配置包含密码，仅服务用户可读（0600）；本机草稿、任务和脚本加密保存。</p></section>
          <el-form-item label="应用后操作"><el-switch v-model="form.reloadAfterApply" active-text="重载服务" inactive-text="仅保存配置" /></el-form-item></el-form><p class="proxy-note">3proxy 无独立的配置 dry-run 命令。表单校验通过后生成配置，运行时有效性以启动/重载结果为准。</p><div class="proxy-actions"><el-button type="primary" :disabled="!targetsReady" @click="submit('configure')">预览配置下发任务</el-button><el-button :disabled="!targetsReady" @click="inspect('config')">读取现有配置</el-button></div>
        </el-tab-pane>
        <el-tab-pane label="完整配置" name="raw"><p class="proxy-note">替换整个 3proxy.cfg。配置本身可包含 system、plugin 等执行指令，请核对完整正文；systemd 要求前台运行，请勿添加 daemon。没有 dry-run 校验。</p><el-input v-model="rawConfig" type="textarea" :rows="16" class="proxy-code" aria-label="3proxy 完整配置" spellcheck="false" /><div class="proxy-actions"><el-button :disabled="!targetsReady" @click="inspect('config')">读取现有配置</el-button><el-button type="primary" :disabled="!targetsReady || !rawConfig.trim()" @click="submit('rawConfig')">预览完整配置下发任务</el-button></div></el-tab-pane>
        <el-tab-pane label="日志" name="logs"><div class="proxy-actions"><el-input-number v-model="lines" :min="1" :max="1000" /><el-button :disabled="!targetsReady" @click="inspect('logs')">读取服务与访问日志</el-button></div></el-tab-pane>
      </el-tabs>
      <section v-if="results.length" class="proxy-results">
        <h4>{{ resultAction === 'status' ? '3proxy 状态检查结果' : '检查结果' }}</h4>
        <p v-if="resultAction === 'status'" class="proxy-note">以下为最近一次检查的快照。版本取自本工具部署时的记录；手动安装且无记录时显示未知。</p>
        <el-table :data="results" row-key="profileId">
          <el-table-column label="服务器" min-width="160"><template #default="{ row }"><strong>{{ nameOf(row.profileId) }}</strong></template></el-table-column>
          <el-table-column v-if="resultAction === 'status'" label="已安装版本" min-width="160"><template #default="{ row }">{{ statusOf(row).version }}</template></el-table-column>
          <el-table-column v-if="resultAction === 'status'" label="运行状态" min-width="120"><template #default="{ row }"><el-tag :type="statusOf(row).tone">{{ statusOf(row).state }}</el-tag></template></el-table-column>
          <el-table-column v-if="resultAction === 'status'" label="开机启动" min-width="120"><template #default="{ row }">{{ statusOf(row).boot }}</template></el-table-column>
          <el-table-column v-if="resultAction === 'status'" label="进程 PID" min-width="100"><template #default="{ row }">{{ statusOf(row).pid }}</template></el-table-column>
          <el-table-column label="检查结果" min-width="110"><template #default="{ row }"><el-tag :type="row.status === 'succeeded' ? 'success' : 'danger'">{{ row.status === 'succeeded' ? '检查完成' : '检查失败' }}</el-tag></template></el-table-column>
          <el-table-column label="详情" width="85"><template #default="{ row }"><el-button text :aria-label="'查看 ' + nameOf(row.profileId) + ' 检查详情'" @click="resultId = row.profileId">查看</el-button></template></el-table-column>
        </el-table>
        <div class="proxy-actions"><el-select v-model="resultId" aria-label="检查结果服务器"><el-option v-for="row in results" :key="row.profileId" :value="row.profileId" :label="nameOf(row.profileId)" /></el-select><el-button v-if="resultAction === 'config'" :disabled="selectedResult?.status !== 'succeeded'" @click="useResult">载入所选输出到完整配置</el-button></div>
        <el-descriptions v-if="resultAction === 'status' && selectedResult?.status === 'succeeded'" :column="1" border class="proxy-status-details">
          <el-descriptions-item label="检查时间（UTC）">{{ statusOf(selectedResult).checkedAt }}</el-descriptions-item>
          <el-descriptions-item label="运行子状态">{{ statusOf(selectedResult).subState }}</el-descriptions-item>
          <el-descriptions-item label="最近进入运行状态">{{ statusOf(selectedResult).since }}</el-descriptions-item>
          <el-descriptions-item label="服务内存">{{ statusOf(selectedResult).memory }}</el-descriptions-item>
          <el-descriptions-item label="CPU 架构">{{ statusOf(selectedResult).arch }}</el-descriptions-item>
          <el-descriptions-item label="可执行文件">{{ statusOf(selectedResult).binary }}</el-descriptions-item>
          <el-descriptions-item label="配置路径">{{ statusOf(selectedResult).config }}</el-descriptions-item>
          <el-descriptions-item label="主进程退出码 / 服务结果">{{ statusOf(selectedResult).exit }} / {{ statusOf(selectedResult).result }}</el-descriptions-item>
        </el-descriptions>
        <details v-if="resultAction === 'status'" :open="selectedResult?.status !== 'succeeded'"><summary>完整检查输出（含监听端口）</summary><pre class="proxy-output">{{ selectedResult?.error || '' }}{{ selectedResult?.stdout || '' }}{{ selectedResult?.stderr || '' }}</pre></details>
        <pre v-else class="proxy-output">{{ selectedResult?.error || '' }}{{ selectedResult?.stdout || '' }}{{ selectedResult?.stderr || '' }}</pre>
      </section>
      <details class="proxy-execution"><summary>批量执行参数</summary><el-form label-position="top" class="proxy-fields"><el-form-item label="并发数（1 为逐台）"><el-input-number v-model="execution.concurrency" :min="1" :max="20" /></el-form-item><el-form-item label="单台超时（秒）"><el-input-number v-model="execution.timeoutSeconds" :min="1" :max="7200" /></el-form-item><el-form-item label="失败策略"><el-switch v-model="execution.stopOnFailure" active-text="失败后停止派发" inactive-text="继续其余服务器" /></el-form-item></el-form></details>
    </div>
  `,
};
