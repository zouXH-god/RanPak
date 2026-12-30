# 远端 RanPak 会话连接诊断（2026-11-20）

## 范围

目标电脑：PC-20230422CTNN，设备 ID `860e2815-ca69-4cba-bc15-317ec5c4725d`。
使用用户提供的一次性配对信息连接，校验 TLS 证书指纹。仅读取状态、会话元数据、最新历史及与问题有关的客户端日志；没有发送任务输入、恢复任务、审批或停止任务，没有修改远端程序。

## 已确认的结果

- `wss://10.0.20.4:13755/codex` 认证成功，`status.get` 用时 7 ms。
- 网关 enabled/ready 均为 true，CLI 为 `0.171.0`，lastError 为空。
- 会话列表成功返回，用时 1116 ms。网络和网关整体服务正常。
- 三个近期桌面会话均能发现桌面 owner，但实时快照等待约 5 秒失败，metadata 返回 `connected=false`、`control=readOnly` 和“电脑实时连接暂不可用，当前显示已保存的记录”。
- 同一会话在等待后的退避期内仍能读取保存历史和目录。已部署的上一版读取降级修复生效，但没有恢复桌面实时控制链路。

| 会话 | ID | metadata 耗时 | 最新历史状态 | 历史读取耗时 |
| --- | --- | ---: | --- | ---: |
| 调研商品模块对接可行性 | 01a1e8c8-dc8b-75d0-940a-c428142ac517 | 5024 ms | completed | 667 ms |
| 连接远程 SSH 主机 | 01a1f790-86db-77e3-b739-968d7aaacfaa | 5026 ms | interrupted | 24 ms |
| 创建 HTML 登录界面 | 01a1f72e-8f41-7e31-983a-c355566f5290 | 5013 ms | completed | 685 ms |

因此，当前直接导致“会话无法操作”的原因是：桌面实时快照获取失败，网关无法确认原客户端状态，主动禁用写入。`notLoaded` 是共享 daemon 返回的状态，不能直接解读为任务失败。

列表中的部分旧会话返回 `confirmationRequired`，这是另一种情况：没有发现在线 owner，且未确认可以恢复。该保护状态不能通过直接启动第二个执行实例绕过。

## 日志与本机对照

远端官方客户端日志中存在成功的 `thread/read`、`thread/turns/list` 和 `turn/start` 响应。例如 2026-11-20 06:37:39.116 UTC 的 turn/start 响应成功；此操作由原客户端发生，并非本次诊断发起。

同日日志还存在：

```text
06:30:49.005Z warning [IpcClient] Received broadcast but no handler is configured method=thread-stream-following-changed
```

这提示桌面广播处理链路值得进一步检查，但日志来自哪个内部 IPC client、是否与本次网关请求一一对应仍未证实，不能单凭这一条认定官方客户端不支持协议。

本机使用相同仓库的 `CodexDesktop` 只读订阅本会话，可立即收到 `thread-stream-state-changed` version 11 的 snapshot，来源与 discovery owner 一致。说明当前实现并非在所有电脑上都无法工作。

本机已安装客户端静态检查确认协议表含 state version 11 / following version 1。REA 全包完整性检查发现一个外置 serialport 原生模块声明哈希与文件不一致；记录后继续的主文件语义分析触发 provider timeout。对协议字符串的定向读取可用，但这些本机证据不能证明远端客户端包版本一致。

## 源码中确认存在的恢复缺口

`app/services/codex-remote/desktop.js` 的 discover 在 `threads` 已有记录时复用 `row.owner`。快照失败会清除 following 并设置退避，但不会重新执行 owner discovery。如果旧 owner 已失去该会话、仍保持 IPC 连接，就可能一直向同一个旧 owner 重试。

此外，首次列表只进行 owner discovery 时，`view()` 会返回 `control=live`、`connected=false`；打开会话获取快照失败后才变为只读。列表所示的 live 不是实时快照已确认的证据。

## 结论与边界

已确认故障位于 RanPak 与官方客户端之间的实时会话状态连接，非手机到 RanPak 的网络中断。历史可读不代表写入链路正常，重装 APK 不能单独修复该链路。

后续检查需要同时覆盖订阅失败后的 owner 重新发现、桌面广播接收诊断，以及实时快照状态展示。收到用户随后提供的 `ranpak-codex-diagnosis.json` 与 `.md` 报告后，已确认远端官方桌面客户端为 `26.1111.21308`，其 `thread-stream-state-changed` 使用 version 13，而当时 PC 网关仅接受 version 11，并静默丢弃其他版本。该版本号门槛是远端未得到实时快照的直接原因；v13 状态体的具体差异仍需远端运行日志或实际帧进一步验证。

2026-11-20 源码修复已移除接收侧版本号门槛，改为仅校验网关实际处理所需的结构；结构无法处理时记录脱敏诊断并保留会话可用性。该改动在本机自动化验证通过，尚未部署到远端电脑，因此不能据此称远端故障已修复。

本次诊断没有远端命令执行或程序更新通道；配对接口提供的是 Codex 网关访问能力。诊断凭据仅保存在本机临时目录，没有写入此文档。
