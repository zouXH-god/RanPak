---
name: cloud-sync-config
description: >-
  新增云端同步配置类型的标准流程。当需要将新的本地配置加入云端同步、
  添加 registerDataType、创建同步 composable、或用户提到"加入云端同步"
  "新增同步类型"时使用。
---

# 云端同步配置 — 新增流程

## 架构概览

```
本地写入 → triggerSync(type, 3s防抖) → POST /api/sync/:type/merge → 云端合并
云端变更 → 30s轮询 GET /api/sync/status → pullDataType → writer写回 → onDataUpdated广播 → 前端刷新
```

两种合并策略：
- **对象型**（`mergeObject`）：整体覆盖，按 `_updatedAt` 取最新。适用于单一配置对象。
- **列表型**（`mergeList`）：按 `id` + `updatedAt` 逐项合并。适用于数组型数据。

## 新增步骤清单

以下用 `{TYPE}` 表示同步类型标识符（如 `feature_visibility`），用 `{Name}` 表示功能名称。

```
需要修改的文件（按顺序）：
1. app/services/tools-config.js  — 读写函数 + triggerSync
2. app/services/api-server.js    — GET/PUT 端点
3. app/main.js                   — registerDataType
4. cloud/handlers/sync.go        — validDataTypes 白名单
5. cloud/services/merge.go       — MergeData switch
6. web/src/utils/api/tools.ts    — fetch/update API
7. web/src/composables/use{Name}.js — 状态管理 composable
8. 页面组件                       — 集成 composable + 监听云端变更
```

---

### Step 1: 后端读写函数

在 `app/services/tools-config.js` 中：

1. 在 `DEFAULT_TOOLS_CONFIG` 添加字段默认值
2. 在 `normalizeConfig` 添加校验逻辑
3. 新增 `read{Name}()` 和 `write{Name}()` 函数
4. **write 函数末尾必须调用 `triggerSync`**
5. 在 `module.exports` 中导出

```javascript
// write 函数末尾的固定模式：
try {
    const cloudSync = require("./cloud-sync");
    cloudSync.triggerSync("{TYPE}");
} catch {}
```

### Step 2: API 端点

在 `app/services/api-server.js` 的 `createApiApp()` 中添加（在 `authMiddleware` 之后）：

```javascript
app.get("/api/tools/{TYPE_PATH}", asyncRoute((_req, res) => {
    sendSuccess(res, toolsConfig.read{Name}());
}));

app.put("/api/tools/{TYPE_PATH}", asyncRoute((req, res) => {
    sendSuccess(res, toolsConfig.write{Name}(req.body || {}));
}));
```

### Step 3: 注册同步数据类型

在 `app/main.js` 的 `// --- Cloud Sync IPC ---` 区块添加：

```javascript
cloudSync.registerDataType('{TYPE}', () => {
    const tc = require('./services/tools-config');
    return { ...tc.read{Name}(), _updatedAt: Date.now() };
}, (data) => {
    const tc = require('./services/tools-config');
    tc.write{Name}(data);
});
```

**关键规则：**
- reader 必须展开数据并附加 `_updatedAt: Date.now()`（对象型合并依赖此字段）
- writer **不要**手动广播 `cloud-sync:data-updated`，`onDataUpdated` 回调已统一处理
- 使用 `require()` 延迟加载 tools-config，避免模块加载时序问题

### Step 4: 云端服务白名单

在 `cloud/handlers/sync.go` 的 `validDataTypes` map 中添加：

```go
"{TYPE}": true,
```

### Step 5: 云端合并策略

在 `cloud/services/merge.go` 的 `MergeData` switch 中：

- 单一配置对象 → 加入 `"ai_config", "feature_visibility"` 分支（mergeObject）
- 列表型数据 → 加入 `"ssh_profiles", "ssh_history", "dns_accounts"` 分支（mergeList）

### Step 6: 前端 API 函数

在 `web/src/utils/api/tools.ts` 中添加：

```typescript
export async function fetch{Name}() {
    return serverRequest("/tools/{TYPE_PATH}")
}

export async function update{Name}(config: any) {
    return serverRequest("/tools/{TYPE_PATH}", "PUT", null, config)
}
```

### Step 7: 前端 Composable

在 `web/src/composables/use{Name}.js` 中创建，遵循固定模式：

```javascript
import { computed, ref } from 'vue'
import { fetch{Name}, update{Name} } from '../utils/api/tools'

// 全局共享状态（模块级，所有组件共用同一份数据）
const data = ref(/* 默认值 */)
let _loaded = false
let _saveTimer = null

async function load() {
  try {
    const res = await fetch{Name}()
    if (res?.code === 200 && res.data) {
      data.value = res.data
    }
    _loaded = true
  } catch {}
}

function debouncedSave() {
  if (_saveTimer) clearTimeout(_saveTimer)
  _saveTimer = setTimeout(() => {
    update{Name}(data.value)
  }, 300)
}

export function use{Name}() {
  if (!_loaded) load()

  // 云端同步推送时调用，直接覆盖本地状态
  function applyCloudUpdate(remoteData) {
    data.value = remoteData
  }

  // 修改数据的方法...
  function setSomething(value) {
    data.value = value
    debouncedSave()
  }

  return {
    data,
    load,
    setSomething,
    applyCloudUpdate,
  }
}
```

**要点：**
- 状态声明在模块顶层（`ref` 在 `export function` 外面），保证全局共享
- 修改操作使用 **防抖保存**（300ms），避免批量操作产生大量 API 请求
- `applyCloudUpdate` 仅赋值不触发 save，防止"云端写入→再上传"循环

### Step 8: 页面集成

在需要使用该配置的页面组件中：

```javascript
import { onMounted, onUnmounted } from 'vue'
import { use{Name} } from '../composables/use{Name}'

const { data, load, applyCloudUpdate } = use{Name}()

let _removeCloudListener = null

onMounted(async () => {
  await load()
  _removeCloudListener = window.electronAPI?.cloudSync?.onDataUpdated?.((payload) => {
    if (payload?.type === '{TYPE}') applyCloudUpdate(payload.data)
  })
})

onUnmounted(() => {
  _removeCloudListener?.()
})
```

**显示过滤模式**（如功能可见性控制首页/侧边栏）：
- composable 返回计算属性（如 `hiddenSet`）
- 页面/组件通过 computed 过滤列表，响应式自动更新

---

## 常见陷阱

1. **不要在 writer 中手动广播** `cloud-sync:data-updated`。`main.js` 中 `cloudSync.onDataUpdated` 已统一广播。
2. **不要在 main.js 模块顶层 require tools-config**。必须在回调函数内延迟 require，否则会因环境变量未设置导致路径错误。
3. **对象型数据的 reader 必须附加 `_updatedAt`**。云端 mergeObject 依赖此字段判断冲突归属。
4. **write 函数中 triggerSync 必须包在 try-catch 中**。cloud-sync 模块可能未加载。
5. **composable 的 applyCloudUpdate 不能触发 save**。否则形成"云端→本地→上传→云端"死循环（cloud-sync.js 的 `_writingFromCloud` 只保护后端层，前端需自行避免）。
6. **修改 Go 服务后需重新编译部署**。`cloud/handlers/sync.go` 和 `cloud/services/merge.go` 是编译型代码。

## 现有同步类型参考

| 类型标识 | 数据形式 | 合并策略 | triggerSync 位置 |
|---------|---------|---------|----------------|
| `ai_config` | 对象 | mergeObject | `tools-config.js` writeToolsConfig |
| `feature_visibility` | 对象 | mergeObject | `tools-config.js` writeFeatureVisibility |
| `ssh_profiles` | 列表 | mergeList | `ssh/index.js` writeStore |
| `ssh_preset_commands` | 列表 | mergeList | `ssh/index.js` writeStore |
| `ssh_history` | 列表 | mergeList | `main.js` ssh:save-history IPC |
| `dns_accounts` | 列表 | mergeList | `config.js` saveDnsConfig |
