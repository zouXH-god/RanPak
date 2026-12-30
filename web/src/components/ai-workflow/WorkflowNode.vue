<script setup>
import { Handle, Position } from '@vue-flow/core'
import { computed } from 'vue'

const props = defineProps({ id: String, type: String, data: Object, selected: Boolean })
const status = computed(() => props.data?.status || 'pending')
const inputs = computed(() => props.data?.inputs || [])
const outputs = computed(() => props.data?.outputs || [])
</script>

<template>
  <div class="wf-node" :class="[`is-${status}`, { selected }]">
    <div class="wf-node-head">
      <span class="wf-node-dot" />
      <strong>{{ data?.label || type }}</strong>
      <small>{{ status }}</small>
    </div>
    <div class="wf-node-body">
      <div class="wf-ports">
        <div class="wf-port-column">
          <div v-for="(port, index) in inputs" :key="port.id" class="wf-port input">
            <Handle :id="port.id" type="target" :position="Position.Left" :style="{ top: `${48 + index * 24}px` }" />
            <span>{{ port.label || port.id }}</span><em>{{ port.type }}</em>
          </div>
        </div>
        <div class="wf-port-column output">
          <div v-for="(port, index) in outputs" :key="port.id" class="wf-port output">
            <span>{{ port.label || port.id }}</span><em>{{ port.type }}</em>
            <Handle :id="port.id" type="source" :position="Position.Right" :style="{ top: `${48 + index * 24}px` }" />
          </div>
        </div>
      </div>
      <p v-if="data?.error" class="wf-error">{{ data.error }}</p>
      <p v-else class="wf-summary">{{ data?.summary || '点击节点配置参数' }}</p>
    </div>
  </div>
</template>

<style scoped>
.wf-node{width:230px;border:1px solid #d9e1ec;border-radius:10px;background:white;box-shadow:0 5px 18px #0f172a14;overflow:hidden}.wf-node.selected{outline:2px solid #6366f1}.wf-node-head{height:36px;padding:0 10px;display:flex;align-items:center;gap:7px;color:#263247;background:#f7f8fb}.wf-node-head strong{font-size:12px;flex:1}.wf-node-head small{font-size:9px;color:#78849a}.wf-node-dot{width:8px;height:8px;border-radius:50%;background:#94a3b8}.is-running .wf-node-dot{background:#f59e0b}.is-succeeded .wf-node-dot{background:#10b981}.is-failed .wf-node-dot{background:#ef4444}.wf-node-body{padding:9px 12px 10px}.wf-ports{display:flex;justify-content:space-between;min-height:28px}.wf-port-column{display:flex;flex-direction:column;gap:8px}.wf-port{display:flex;align-items:center;gap:4px;font-size:10px;color:#475569}.wf-port em{font-style:normal;color:#94a3b8;font-size:9px}.wf-port.output{justify-content:flex-end}.wf-summary,.wf-error{font-size:10px;margin:8px 0 0;color:#8a94a6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.wf-error{color:#dc2626;white-space:normal}
</style>
