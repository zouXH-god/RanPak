<template>
  <el-form label-position="top" @submit.prevent="save">
    <template v-if="batch"><el-form-item label="服务器地址列表"><el-input v-model="hosts" type="textarea" :rows="6" placeholder="每行一个 IP 或域名，也可用空格或逗号分隔。例如：&#10;192.168.1.10&#10;server.example.com&#10;2001:db8::10" aria-label="服务器地址列表" spellcheck="false" /></el-form-item><p class="connection-note">已输入 {{ hostCount }} 项；支持 IPv4、IPv6 和域名。重复地址自动去重，域名忽略大小写；组内相同地址、端口和用户名的连接会跳过。</p></template>
    <div class="connection-grid">
      <el-form-item :label="batch ? '名称前缀（可选）' : '连接名称'"><el-input v-model="form.name" :maxlength="batch ? 80 : undefined" :placeholder="batch ? '例如：生产节点；留空使用服务器地址命名' : '例如：生产节点 01'" /></el-form-item>
      <el-form-item v-if="!batch" label="Host"><el-input v-model="form.host" placeholder="IP 或域名" /></el-form-item>
      <el-form-item label="端口"><el-input-number v-model="form.port" :min="1" :max="65535" /></el-form-item>
      <el-form-item label="用户名"><el-input v-model="form.username" /></el-form-item>
    </div>
    <el-form-item label="密码"><el-input v-model="form.password" type="password" show-password autocomplete="new-password" /></el-form-item>
    <el-form-item label="私钥">
      <el-select v-model="form.privateKeyName" clearable placeholder="选择已有私钥" style="flex: 1"><el-option v-for="key in keys" :key="key.id" :label="key.name" :value="key.name" /></el-select>
      <el-button class="key-button" @click="keyVisible = true">新增私钥</el-button>
    </el-form-item>
    <el-form-item label="私钥口令"><el-input v-model="form.passphrase" type="password" show-password autocomplete="new-password" /></el-form-item>
    <div class="hop-heading"><strong>跳板机</strong><el-button size="small" @click="form.jumpHosts.push({ host: '', port: 22, username: 'root', password: '', privateKeyName: '', passphrase: '' })">添加跳板机</el-button></div>
    <el-collapse v-if="form.jumpHosts.length">
      <el-collapse-item v-for="(hop, index) in form.jumpHosts" :key="index" :title="`跳板机 ${index + 1} · ${hop.host || '待配置'}`">
        <div class="connection-grid">
          <el-form-item label="Host"><el-input v-model="hop.host" /></el-form-item>
          <el-form-item label="端口"><el-input-number v-model="hop.port" :min="1" :max="65535" /></el-form-item>
          <el-form-item label="用户名"><el-input v-model="hop.username" /></el-form-item>
          <el-form-item label="密码"><el-input v-model="hop.password" type="password" show-password /></el-form-item>
          <el-form-item label="私钥"><el-select v-model="hop.privateKeyName" clearable><el-option v-for="key in keys" :key="key.id" :label="key.name" :value="key.name" /></el-select></el-form-item>
          <el-form-item label="私钥口令"><el-input v-model="hop.passphrase" type="password" show-password /></el-form-item>
        </div>
        <el-button type="danger" plain size="small" @click="form.jumpHosts.splice(index, 1)">移除跳板机</el-button>
      </el-collapse-item>
    </el-collapse>
    <p class="connection-note">{{ batch ? '以上端口、用户名、密码或私钥及跳板机配置共用于本次全部服务器。每台服务器保存为独立 SSH 连接，后续可单独维护；不会覆盖已有连接的认证信息。' : '保存到现有 SSH 配置，并加入当前服务器组。以后可在 SSH 工具中维护认证信息。' }}</p>
    <el-alert v-if="batchError" :title="batchError" type="error" :closable="false" class="batch-error" />
    <el-button type="primary" native-type="submit" :loading="saving" :disabled="batch && !hostCount">{{ batch ? '批量保存并加入组' : '保存连接并加入组' }}</el-button>
  </el-form>
  <el-dialog v-model="keyVisible" title="新增私钥" width="min(560px, 90vw)" append-to-body :close-on-click-modal="false" @closed="keyForm = { name: '', content: '', password: '' }">
    <el-form label-position="top">
      <el-form-item label="私钥名称"><el-input v-model="keyForm.name" /></el-form-item>
      <el-form-item label="私钥内容"><el-input v-model="keyForm.content" type="textarea" :rows="8" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" /></el-form-item>
      <el-form-item label="私钥口令"><el-input v-model="keyForm.password" type="password" show-password /></el-form-item>
    </el-form>
    <template #footer><el-button @click="keyVisible = false">取消</el-button><el-button type="primary" :loading="keySaving" @click="saveKey">保存私钥</el-button></template>
  </el-dialog>
</template>
<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { toIpcPayload } from '../utils/ipcPayload'
const props = defineProps({ batch: { type: Boolean, default: false }, groupId: { type: String, default: '' } })
const emit = defineEmits(['saved', 'batch-saved'])
const hosts = ref(''), batchError = ref('')
const hostCount = computed(() => hosts.value.split(/[\s,，;；]+/u).filter(Boolean).length)
const form = ref({ name: '', host: '', port: 22, username: 'root', password: '', passphrase: '', privateKeyName: '', jumpHosts: [] })
watch([hosts, form], () => { batchError.value = '' }, { deep: true })
const keys = ref([]), saving = ref(false), keySaving = ref(false), keyVisible = ref(false)
const keyForm = ref({ name: '', content: '', password: '' })
async function loadKeys() { const r = await window.electronAPI.ssh.listPrivateKeys(); if (!r.ok) throw new Error(r.error); keys.value = r.data }
onMounted(() => loadKeys().catch(e => ElMessage.error(e.message)))
async function saveKey() {
  if (keys.value.some(key => key.name === keyForm.value.name.trim())) return ElMessage.error('该私钥名称已存在，请使用其他名称')
  keySaving.value = true
  try { const r = await window.electronAPI.ssh.savePrivateKey(toIpcPayload(keyForm.value)); if (!r.ok) throw new Error(r.error); await loadKeys(); form.value.privateKeyName = r.data.name; keyVisible.value = false }
  catch (e) { ElMessage.error(e.message) } finally { keySaving.value = false }
}
async function save() {
  saving.value = true
  batchError.value = ''
  try {
    if (props.batch) {
      const result = await window.electronAPI.serverGroups.batchAddServers(toIpcPayload({ groupId: props.groupId, hosts: hosts.value, namePrefix: form.value.name, shared: form.value }))
      if (!result.ok) throw new Error(result.error)
      emit('batch-saved', result.data)
      return
    }
    if (!form.value.host.trim() || !form.value.username.trim()) throw new Error('请填写 Host 和用户名')
    const r = await window.electronAPI.ssh.saveProfile(toIpcPayload(form.value))
    if (!r.ok) throw new Error(r.error)
    emit('saved', r.data)
  } catch (e) { if (props.batch) batchError.value = e.message; else ElMessage.error(e.message) } finally { saving.value = false }
}
</script>
<style scoped>
.connection-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
.key-button { margin-left: 8px; }.hop-heading { display: flex; justify-content: space-between; align-items: center; margin: 8px 0 12px; }
.connection-note { color: #596574; font-size: 13px; margin: 20px 0 12px; }
.batch-error { margin-bottom: 16px; }
@media (max-width: 640px) { .connection-grid { grid-template-columns: 1fr; } }
</style>
