<template>
  <div class="space-y-3">
    <el-select v-model="source.kind" class="w-full" aria-label="工具类型" @change="reset">
      <el-option label="SSH 连接与 SFTP" value="ssh" /><el-option label="DNS 域名解析" value="dns" /><el-option label="服务器组" value="group" /><el-option label="工作流编辑" value="workflow" />
    </el-select>
    <template v-if="source.kind === 'ssh'">
      <el-radio-group v-model="source.mode"><el-radio-button value="profile">单连接</el-radio-button><el-radio-button value="folder">文件夹</el-radio-button></el-radio-group>
      <el-select v-if="source.mode === 'folder'" v-model="source.args.folderId" class="w-full" filterable placeholder="选择 SSH 文件夹"><el-option v-for="f in options.folders" :key="f.id" :label="folderLabel(f)" :value="f.id" /></el-select>
      <el-select v-else v-model="source.args.profileId" class="w-full" filterable placeholder="选择 SSH 连接"><el-option v-for="p in options.profiles" :key="p.id" :label="`${p.name} (${p.username}@${p.host})`" :value="p.id" /></el-select>
      <p class="text-sm text-gray-600">可编辑连接、连接和断开、执行命令及操作 SFTP。文件夹包含子文件夹，按当前成员判断权限。</p>
    </template>
    <template v-else-if="source.kind === 'dns'">
      <el-radio-group v-model="source.args.scope"><el-radio-button value="domain">单域名</el-radio-button><el-radio-button value="account">单账号</el-radio-button><el-radio-button value="all">当前所有账号</el-radio-button></el-radio-group>
      <el-select v-if="source.args.scope !== 'all'" v-model="source.args.account" class="w-full" placeholder="选择 DNS 账号" filterable @change="accountChanged"><el-option v-for="a in options.accounts" :key="a.value" :label="a.label" :value="a.value" /></el-select>
      <el-select v-if="source.args.scope === 'domain'" v-model="source.args.domain" class="w-full" placeholder="选择域名" :loading="loading" filterable @change="domainChanged"><el-option v-for="d in domains" :key="d.domainId" :label="d.domain" :value="d.domain" /></el-select>
      <p class="text-sm text-gray-600">可查询、增删改和启停解析记录。所有账号以创建时的列表为准。</p>
    </template>
    <template v-else-if="source.kind === 'group'">
      <el-select v-model="source.args.groupId" class="w-full" placeholder="选择服务器组" filterable><el-option v-for="g in options.groups" :key="g.id" :label="g.name" :value="g.id" /></el-select>
      <p class="text-sm text-gray-600">检查服务器、提交任务、查询状态及日志。命令与脚本仍需在应用中预览确认后执行。</p>
    </template>
    <template v-else>
      <el-select v-model="source.args.workflowId" class="w-full" placeholder="选择已保存的工作流" filterable><el-option v-for="w in options.workflows" :key="w.id" :label="w.name" :value="w.id" /></el-select>
      <p class="text-sm text-gray-600">读取节点目录、编辑规则和画布快照，提交修改提案。不会直接运行工作流。</p>
    </template>
  </div>
</template>
<script setup>
import { onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { getDomainList } from '../utils/api/dns.ts'
const source = defineModel({ required: true })
const props = defineProps({ options: { type: Object, required: true } })
const domains = ref([]), loading = ref(false)
let request = 0
function reset() { source.value.mode = 'profile'; source.value.args = source.value.kind === 'dns' ? { scope: 'account' } : {}; domains.value = []; request++ }
function folderLabel(folder) {
  const names = [folder.name], seen = new Set([folder.id]); let parent = folder.parentId
  while (parent && !seen.has(parent)) { seen.add(parent); const f = props.options.folders.find(f => f.id === parent); if (!f) break; names.unshift(f.name); parent = f.parentId }
  return names.join(' / ')
}
async function loadDomains() {
  const current = ++request, account = source.value.args.account
  if (!account) return
  loading.value = true
  try { const res = await getDomainList(account); if (current === request) { if (!Array.isArray(res?.data)) throw new Error('读取域名失败'); domains.value = res.data } }
  catch (e) { ElMessage.error(e.message) } finally { if (current === request) loading.value = false }
}
function accountChanged() { source.value.args.domain = ''; source.value.args.domainId = ''; domains.value = []; loadDomains() }
function domainChanged() { source.value.args.domainId = String(domains.value.find(d => d.domain === source.value.args.domain)?.domainId || '') }
onMounted(() => { if (source.value.kind === 'dns') loadDomains() })
</script>
