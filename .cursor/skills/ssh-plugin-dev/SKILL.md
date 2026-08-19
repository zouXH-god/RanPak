---
name: ssh-plugin-dev
description: >-
  SSH 工具插件的开发标准流程。当需要创建新的 SSH 管理插件、编写 plugin
  component.js、定义 manifest.json、或用户提到"编写插件""新增 SSH 插件"
  "创建插件"时使用。
---

# SSH 插件开发指南

## 架构概览

```
plugins/{plugin-id}/
  manifest.json       # 元信息（必须）
  component.js        # Vue 组件入口（必须）
  style.css           # 样式文件（可选）
```

插件通过 `new Function()` 在渲染进程沙箱中执行，不参与 Vite 编译。Vue runtime compiler 已启用，组件使用 **template 字符串 + setup 函数**。

Element Plus 已全局注册，`<el-button>` / `<el-table>` 等可直接在 template 中使用。

## Step 1: manifest.json

```json
{
  "id": "your-plugin-id",
  "name": "显示名称",
  "version": "1.0.0",
  "description": "功能描述",
  "icon": "svg:<svg viewBox='0 0 24 24' ...>...</svg>",
  "author": "作者",
  "minAppVersion": "1.0.0",
  "entry": "component.js",
  "style": "style.css",
  "capabilities": ["exec"]
}
```

字段规则：
- `id`: 必须，小写字母数字加连字符，如 `docker-manager`
- `name`: 必须，中文或英文显示名
- `version`: 必须，语义化版本号
- `entry`: 必须，JS 入口文件名
- `style`: 可选，CSS 文件名
- `icon`: 可选，`svg:` 前缀内联 SVG
- `capabilities`: 声明使用的 API，可选值 `exec` / `shell` / `httpFetch`

## Step 2: component.js 结构

```javascript
;(function (ctx, Vue, ref, reactive, computed, watch, watchEffect,
  onMounted, onBeforeUnmount, onUnmounted, nextTick,
  toRef, toRefs, shallowRef, triggerRef,
  provide, inject, h, defineComponent, Icons, useRemoteConfig) {

// 从 Icons 中解构需要的图标
var Plus = Icons.Plus
var Refresh = Icons.Refresh
var Warning = Icons.Warning

// ElMessage / ElMessageBox 访问方式
function showMessage(msg, type) {
  var inst = Vue.getCurrentInstance()
  if (inst) inst.appContext.config.globalProperties.$message({
    message: msg, type: type || 'info'
  })
}

function showConfirm(msg, title, opts) {
  var inst = Vue.getCurrentInstance()
  if (!inst) return Promise.reject()
  return inst.appContext.config.globalProperties.$confirm(
    msg, title, opts || {}
  )
}

ctx.exports = {
  props: {
    profileId: { type: String, default: '' },
    exec: { type: Function, required: true },
    callSsh: { type: Function, default: null },
  },

  template: '<div class="your-plugin">...</div>',

  setup: function (props) {
    // props.exec(cmd) -> Promise<{code, stdout, stderr}>
    // props.callSsh(action, ...args) -> 调用 SSH 扩展 API
    // useRemoteConfig(props.exec) -> 远程服务器配置读写

    var loading = ref(false)
    // ... 业务逻辑 ...

    return { loading /* 暴露给 template 的变量和方法 */ }
  },
}

})(this, Vue, ref, reactive, computed, watch, watchEffect,
  onMounted, onBeforeUnmount, onUnmounted, nextTick,
  toRef, toRefs, shallowRef, triggerRef,
  provide, inject, h, defineComponent, Icons, useRemoteConfig);
```

## 沙箱可用 API

### 函数参数（自动注入）

| 参数 | 来源 | 说明 |
|------|------|------|
| `Vue` | vue 完整模块 | `Vue.getCurrentInstance()` 等 |
| `ref` / `reactive` / `computed` / `watch` ... | vue | Composition API |
| `onMounted` / `onBeforeUnmount` / `onUnmounted` | vue | 生命周期 |
| `nextTick` | vue | DOM 更新后回调 |
| `h` / `defineComponent` | vue | 渲染函数/组件定义 |
| `Icons` | @element-plus/icons-vue | 图标组件对象 |
| `useRemoteConfig` | 本项目 composable | 远程服务器 JSON 配置读写 |

### Props 契约

| Prop | 类型 | 说明 |
|------|------|------|
| `profileId` | String | 当前 SSH 连接 ID |
| `exec` | Function | `exec(cmd)` 在远程执行 shell 命令，返回 `{code, stdout, stderr}` |
| `callSsh` | Function | `callSsh(action, ...args)` 调用 SSH 扩展 API |

### 全局可用

- `window.electronAPI.ssh.*` — SSH 完整 IPC（startShell / writeShell / onShellData 等）
- `window.electronAPI.httpFetch(url, options)` — HTTP 请求代理

## Step 3: style.css

由于无 scoped 机制，所有选择器必须以根 class 为命名空间前缀：

```css
.your-plugin { padding: 4px 0; }
.your-plugin .some-element { ... }
```

## 关键规则

### template 字符串注意事项

1. **反引号转义**: template 字符串在 JS 反引号内，如内容含反引号需转义（`\``）或用数组 `.join('\n')` 拼接
2. **模板插值转义**: `${...}` 在反引号字符串中会被 JS 解析，Vue 模板中的 `${}` 使用需改写
3. **推荐用数组拼接大模板**:
   ```javascript
   template: [
     '<div class="my-plugin">',
       '<el-button @click="refresh">刷新</el-button>',
     '</div>',
   ].join('\n')
   ```

### 图标使用

不能 `import`，从 `Icons` 参数解构：

```javascript
var Plus = Icons.Plus

// template 中通过动态组件使用：
// <el-button :icon="PlusIcon" />
// 或
// <el-icon><component :is="PlusIcon" /></el-icon>

// setup return 中暴露
return { PlusIcon: Plus }
```

### ElMessage / ElMessageBox

不能 `import`，通过 `getCurrentInstance()` 访问全局属性：

```javascript
function showMessage(msg, type) {
  var inst = Vue.getCurrentInstance()
  if (inst) inst.appContext.config.globalProperties.$message({
    message: msg, type: type || 'info'
  })
}
```

### useRemoteConfig

用于在远程服务器 `~/.ranpak/config.json` 中持久化模块配置：

```javascript
var remoteConfig = useRemoteConfig(props.exec)
await remoteConfig.ensureLoaded()
var savedValue = remoteConfig.get('your-namespace', 'key', 'default')
await remoteConfig.set('your-namespace', 'key', 'newValue')
```

### watch profileId 切换连接

当用户切换 SSH 连接时需重置状态：

```javascript
watch(function () { return props.profileId }, function () {
  // 重置所有状态，重新检测/加载数据
})
```

## 标准功能模式

大多数 SSH 管理插件遵循相同模式：

1. **检测阶段**: `which <tool>` 检查工具是否安装
2. **未安装提示**: 显示安装命令，提供"重新检测"按钮
3. **管理面板**: Tab 分区组织功能（列表、配置、日志等）
4. **操作反馈**: 命令执行后用 `showMessage` 提示成功/失败
5. **状态刷新**: 操作后自动刷新列表

## 现有插件参考

| 插件 ID | 功能 | 复杂度 | 参考价值 |
|---------|------|--------|----------|
| `systemd-manager` | Systemd 服务管理 | 低 | 入门模板 |
| `nginx-manager` | Nginx 站点/SSL/日志 | 中 | 多 Tab + 远程配置 |
| `kvm-manager` | KVM 虚拟机管理 | 中 | 快照 + 存储池 + 网络 |
| `docker-manager` | Docker 全面管理 | 高 | xterm 终端 + 文件管理 + Compose |

插件源码位于 `plugins/{plugin-id}/`。
