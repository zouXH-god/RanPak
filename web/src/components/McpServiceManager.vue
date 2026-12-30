<template><span hidden aria-hidden="true"></span></template>
<script setup>
import { watch } from 'vue'
import { useRouter } from 'vue-router'
const props = defineProps({ kind: String, profiles: Array, folders: Array, accounts: Array, initialProfile: String, initialFolder: String, quickCreate: Boolean, initialAccount: String, initialDomain: Object })
const visible = defineModel({ type: Boolean })
const router = useRouter()
watch(visible, value => {
  if (!value) return
  visible.value = false
  const query = { kind: props.kind }
  if (props.initialProfile) query.profileId = props.initialProfile
  if (props.initialFolder) query.folderId = props.initialFolder
  if (props.initialAccount) query.account = props.initialAccount
  if (props.initialDomain) { query.domain = props.initialDomain.domain; query.domainId = String(props.initialDomain.domainId || '') }
  if (props.quickCreate) query.quick = '1'
  router.push({ path: '/mcp', query })
})
</script>
