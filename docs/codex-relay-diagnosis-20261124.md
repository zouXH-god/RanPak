# 2026-11-24 手机云端中继只读诊断

设备：DUCMWWNRPVGYJZWC（25060RK16C）；APK 最后更新于 2026-11-21 19:25:48（Asia/Shanghai）。手机默认网络为已验证的移动数据网络。

目标为当前选中的“自用电脑”，deviceId 为 e94eea32-79d0-45a4-9de0-7d9249bd09ca，会话为 01a20c5a-dffb-7343-ab74-e93e135220a3。

## 已确认的同步错误

手机界面及只读请求均返回：

```text
CODEX_RPC
thread 01a20c5a-dffb-7343-ab74-e93e135220a3 is not materialized yet; thread/turns/list is unavailable before first user message
```

这是电脑侧 Codex 返回的业务错误：空会话尚未产生第一条用户消息，轮次列表尚不可用。RanPak 的 threads.read 与 threads.outline 直接调用 thread/turns/list，未把这种明确的未落盘状态转换为空历史/空目录，导致手机反复显示同步失败。无需发测试消息来使会话落盘。

后续修复应只匹配已确认的这类未落盘错误并返回空结果，保留其他真实 RPC/权限/历史错误；不能把所有 CODEX_RPC 视为空会话。手机也不应因这个业务状态反复重连。

## 强制云端中继验证

2026-11-24 15:05:30 至 15:06:34（Asia/Shanghai），通过手机现有账户及生产仓库的请求通道执行 preferRelay=true 的只读诊断，绕过手机的局域网直连选择：

| 请求 | 次数 | 结果 |
|---|---:|---|
| threads.list（limit=1） | 6 | 全部成功，耗时 2112–2342 ms |
| threads.metadata | 2 | 全部成功，耗时 71 / 77 ms |
| threads.read（limit=1，historyFormat=2） | 2 | 都返回上述未落盘 CODEX_RPC，耗时 125 / 127 ms |
| threads.outline | 2 | 都返回上述未落盘 CODEX_RPC，耗时 124 / 153 ms |

初次建立中继连接后，64 秒采样中未观察到 relay.connected=false；没有出现请求超时、目标离线、分块损坏或消息队列已满。该短时采样无法排除间歇性断连。

原始结果：[relay-diagnostic.txt](diagnostics/20261124/relay-diagnostic.txt)。未输出消息正文、账户令牌或配对凭证。

## 尚不能确定的离线问题

诊断前的 CodexSync 日志在 15:00:01、15:03:36 等时间有 OFFLINE。现有日志仅记录错误码，未记录对应云端 WebSocket 的关闭码、失败类型、目标设备在线状态和传输路径，因此不能据此判断是手机到云端断开、主机到云端断开还是短暂不可达。本轮未复现该问题，不应声称云端始终稳定。

本地 PC 另有一条 15:00:49 的 DESKTOP_STATE_INVALID：另一会话 01a1d37b-39dd-76b3-8c0e-99d78241830d 的 state.history[*].id 缺失。它属于桌面状态解析层的单条结构异常，不能当作云端中继断连的证据。

本次仅新增 opt-in 的只读诊断入口并安装诊断测试 APK；没有更换手机业务 APK、修改远端网关，也没有发送会话输入、恢复/中断任务或审批。诊断结束后已重新打开手机应用。
