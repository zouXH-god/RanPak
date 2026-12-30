import assert from 'node:assert/strict'
import { reactive, ref } from 'vue'
import { toIpcPayload } from '../src/utils/ipcPayload.js'

const group = ref({ name: '服务器组', remark: '测试', profileIds: ['server-1'] })
assert.throws(() => structuredClone(group.value), /clone/i)
assert.throws(() => structuredClone({ ...group.value }), /clone/i, 'nested profileIds remains a Proxy after a shallow spread')
assert.deepEqual(structuredClone(toIpcPayload(group.value)), { name: '服务器组', remark: '测试', profileIds: ['server-1'] })
const connection = reactive({ host: 'test.invalid', password: 'p\'"字', jumpHosts: [{ host: 'jump.invalid', port: 22, password: 'jump-password' }] })
assert.deepEqual(structuredClone(toIpcPayload(connection)), JSON.parse(JSON.stringify(connection)))
const plugin = { groupId: 'group', config: reactive({ users: [{ username: 'proxy', password: 'secret' }], enabled: false, port: 3128 }) }
assert.throws(() => structuredClone(plugin), /clone/i)
assert.equal(structuredClone(toIpcPayload(plugin)).config.users[0].password, 'secret')
for (const value of [undefined, null, 'group-id', true, 5]) assert.deepEqual(toIpcPayload(value), value)
console.log('Vue reactive form IPC payload regression tests passed')
