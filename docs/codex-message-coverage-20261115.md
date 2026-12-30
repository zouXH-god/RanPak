# Codex 消息适配检查 · 2026-11-15

本次检查覆盖 RanPak 电脑网关、桌面会话桥接及 RanApk 的解析、展示、交互与截断策略。检查代码和协议，不修改产品实现、不打包安装，也没有向真实会话发送测试消息。

## 2026-11-16 补完状态

以下原始审计表保留的是修改前的情况；本轮已完成常用聊天路径的补齐，不代表手机原生支持所有宿主 API。

- 消费任务步骤、工具进度、错误/自动重试、模型提示、Hook、自动审批审查、思考分段、文件补丁与轮次差异。步骤说明和工具进度全文保留，操作输出仍按预算限制。
- 对 19 种 ThreadItem 提供已有或新增的基础展示；补充 Hook 上下文、动态工具输出、子代理信息与跳转、网页动作/结果、等待、审查结果与上下文整理。MCP 显示内容块、结构化结果和错误；大参数不会挤掉工具身份和结果。
- 部分答案与异步问题进入阅读区；支持选项/填空回答，保留当前计划模式，已有后续用户回答时停用旧问题入口。临时通知按锚点恢复，不会将最终答案重新埋入过程。
- 审批支持本会话允许、服务端提供的命令/网络规则、权限子集与 turn/session 范围。新增私密回答、新版带标题枚举、多选、布尔默认 false、类型校验和 URL 授权流程；设备验证明确留在电脑处理。
- 处理改名、模式、归档、回滚、关闭与删除等生命周期事件；关闭后暂停自动重连该会话。详情页展示已收到的用量、目标、排队、附件与环境状态。元数据及临时事件参与既有缓存。
- 网关响应宿主时间请求；未注册动态工具返回明确失败，未实现的宿主请求返回协议错误，不再静默等待。账号认证数据不广播给手机。
- `threads.read.updates` 补回进度等临时状态；按完整记录淘汰，最多 16 MiB。回滚、关闭、删除、断线和访问范围变化清理相关缓存。它是当前网关进程的有限缓存，不是持久完整事件日志。

仍需电脑能力：实时语音/音频播放、仅 fileId 的远程附件下载、MCP App UI、设备证明/验证、宿主认证刷新，以及独立终端和全局管理功能。手机提供适用的文字说明或拒绝/取消入口，不伪造这些操作成功。技能/引用/音频输入可见附件说明；文本元素标注保留原文展示，未重建桌面富文本装饰。旧协议 execCommandApproval/applyPatchApproval 明确返回不支持，当前 v2 审批正常支持。

验证：电脑网关 60 项测试通过；Android 首轮 42 项定向 JVM 测试通过，最后展示边界修正后重跑相关 32 项通过，Debug 与 AndroidTest APK 构建通过。模拟器表单 1 项通过并复查截图；第一次坐标点击超时，最终通过语义点击验证提交回调，未据此宣称完成所有触摸/键盘场景。未向真实会话发送测试指令。

安装：电脑六个增量模块已校验安装并重启 RanPak；备份、清单和安装脚本位于 `release/codex-message-adaptation-20261116/`。手机未通过 USB/无线调试连接，新 APK 已输出，尚未安装到真机。

## 协议基线与结论

- 本机 PATH CLI 为 0.166.0；实际正在运行的共享 daemon 为 **0.169.0**，由 `app-server daemon version` 只读确认。网关已实现选用与 daemon 同版本的 managed binary。
- 使用网关实际缓存的 `codex-cli_0.169.0` 生成 Schema：`ServerNotification.json` 内含 `ThreadItem`，共有 **19 种条目、86 种通知、11 种服务端请求**。
- 官方参考：[Codex App Server](https://learn.chatgpt.com/docs/app-server)。文档列的是常见类型；本地 Schema 另有 `hookPrompt`、`sleep`、`subAgentActivity` 等，且实际协作类型名为 `collabAgentToolCall`，不能只照文档里的 `collabToolCall` 编写判断。
- 完整名称、条目字段和路由检查结果见 [协议清单](./codex-protocol-inventory-20261115.json)。清单中的路由字段只表示静态条件，不能等同于端到端支持。

普通文字、计划、命令、文件修改和部分图片可用，但消息适配尚不完整。手机只显式消费 8 种原生通知，另由电脑把 `serverRequest/resolved` 转为 `request.resolved`。电脑白名单涵盖原生请求中的 5 种交互；这 5 种内部也有未支持的决策与表单变体。

## 优先修复的问题

| 优先级 | 问题与证据 | 用户影响 / 建议 |
| --- | --- | --- |
| 高 | `gateway.notification()` 仅放行 `thread/`、`turn/`、`item/`、`serverRequest/`，`error`、`warning`、`model/*` 等被过滤。 | 重试原因、额度/认证错误、模型切换或验证要求不显示。补充会话范围内的提示路由；保留 `willRetry`、错误码和详情。没有会话范围的全局通知应单独设计权限与投递范围。 |
| 高 | `turn/plan/updated` 和 `item/mcpToolCall/progress` 已可通过电脑路由，但手机 `applyEvent()` 无消费分支。 | 执行步骤及其状态、工具进度说明直接被忽略。这与原生计划正文 `plan` 是两类数据，需要各自适配。 |
| 高 | `codexChatTurns()` 只将尾部 `final_answer` 放入结果区；`partial_answer` 既不属于结果，也不走无 phase 的兼容处理。 | 已稳定生成的部分答案留在进度区，完成后默认折叠。需明确部分答案的展示和后续延展规则，兼顾已有“中途 final 回复归位”的修复。 |
| 高 | `agentMessage` 的 `delivery`、`questions` 字段未进入手机模型。 | 异步问题只剩正文，选项和回答入口缺失；不要仅依赖 `requestUserInput` 服务端请求。 |
| 高 | `mobileItem()` 的 `boundedJson` 字段优先级未保护 `server`、`tool`、`namespace`，且 MCP 的大 `arguments` 可能先占满预算。 | 纯函数构造验证：带 50000 字符参数的 MCP 条目投影后仅剩 `id,type,status,arguments,truncated`，工具名称与 `result` 均丢失。应优先保留身份、状态、错误和结果摘要，再对参数/正文分别分配预算。 |
| 高 | 截断/大事件保护只识别 `agentMessage`、`plan`、`userMessage` 及它们的 delta。 | `turn/plan/updated.explanation`、MCP `progress.message` 未被识别为用户可读进度；大事件会变成 resync，手机当前还会忽略这些事件。应按具体字段和事件语义决定保留全文。`review` 若承载用户需要阅读的审查结果，也需独立归类。 |
| 中 | MCP 的 `error.message` 不进入手机正文，`result` 直接作为 JSON 展示。 | 工具失败可能只有失败状态，缺少原因；结构化内容与资源链接阅读不便。应解析内容块并保留错误说明。 |
| 中 | `thread/settings/updated` 等会话变化未消费。 | 电脑切换计划模式、改名、回滚等变化可能依赖轮询才恢复；其中步骤进度、工具进度等临时事件无法靠历史完整找回。 |

上述证据入口：

- PC：`app/services/codex-remote/gateway.js` 的 `notification`、`publish`、`validateDecision`；`history.js` 的 `PRIORITY`、`mobileItem`；`runtime.js` 的初始化能力；`desktop.js` 的 `APPROVALS` 与 `desktopTurns`。
- Android：`codex/CodexRepository.kt` 的 `applyEvent`、`parseItem`；`codex/CodexPresentation.kt` 的 `CodexItem`、`codexChatTurns`；`CodexInteractionUi.kt` 的 `RequestCard`。

## 19 种会话条目

“基础支持”表示能展示主要内容，不表示所有字段或关联事件已经覆盖。所有条目都可能通过通用生命周期抵达手机，但未知类型当前只回退成 `text` 或类型名，无法保留其结构化信息。

| 类型 | 现状 | 缺口 |
| --- | --- | --- |
| `userMessage` | 基础支持 | 文本及 URL/本地图片可读；`skill`、`mention`、音频和仅 `fileId` 的图片无完整呈现。`clientId`、文本元素标注未进入手机模型。 |
| `hookPrompt` | 无专门解析 | `fragments[].text`、hook 来源无法阅读，回退为类型名。 |
| `agentMessage` | 部分支持 | 正文及 phase 保留；缺 `partial_answer` 结果语义、异步 `delivery/questions`、记忆引用与 moderation 元数据。 |
| `functionCallOutput` | 基础支持 | 文字/图片引用可用，命名空间及其他内容块缺少展示。 |
| `plan` | 已适配主要流程 | 正文、delta、完成权威替换、展开阅读及确认/修改可用；不等同于 `turn/plan/updated` 的任务步骤。 |
| `reasoning` | 部分支持 | 解析 `summary`，忽略 `content`；不处理 summary 分段或文本 delta。原始推理可选择不展示，但应明确过滤，减少无效流量。 |
| `commandExecution` | 基础支持 | 命令、输出、状态、退出码可用；`cwd`、动作、时长、进程和来源信息缺少展示，终端交互事件未适配。 |
| `fileChange` | 基础支持 | 路径、差异、状态可用；`patchUpdated`、轮次聚合 diff 不更新手机。旧 `outputDelta` 兼容事件也未消费。 |
| `mcpToolCall` | 部分支持 | 名称、状态和 JSON 结果可用；缺错误正文、参数展示、进度、结构化内容、MCP App UI。大参数还有预算挤占问题。 |
| `dynamicToolCall` | 无专门解析 | 参数、返回 `contentItems`、成功状态和命名空间未呈现；对应 `item/tool/call` 请求也无处理。 |
| `collabAgentToolCall` | 无专门解析 | 子代理目标、提示、代理状态、结果及跳转缺失。 |
| `subAgentActivity` | 无专门解析 | 子代理路径、会话、活动种类和模型信息缺失。 |
| `webSearch` | 仅专用标题 | 能显示“搜索网页”，正文仍回退到类型名；查询、打开/页内查找动作、结果链接未呈现。 |
| `imageView` | 基础支持 | 本地路径和图片按需预览可用。 |
| `sleep` | 无专门解析 | 无等待时长或等待状态展示。 |
| `imageGeneration` | 部分支持 | 本地保存路径/内联结果可预览；仅 `fileId` 的附件无法读取，失败详情、输入图等未适配。 |
| `enteredReviewMode` | 无专门解析 | 不显示进入审查及 `review` 内容。 |
| `exitedReviewMode` | 无专门解析 | 不显示退出审查及 `review` 内容；需区分审查结果和操作信息的保留策略。 |
| `contextCompaction` | 最小支持 | 已有“整理上下文”标题；条目自身不带正文，缺更明确的状态提示。 |

## 通知缺口

| 分类 | 具体通知 | 当前行为 |
| --- | --- | --- |
| 用户错误与警告 | `error`、`warning`、`guardianWarning`、`configWarning`、`deprecationNotice` | 电脑过滤，不会产生手机提示；最终 `turn/completed.error.message` 仍可显示，但缺重试期间和详细错误。 |
| 任务步骤与差异 | `turn/plan/updated`、`turn/diff/updated`、`item/fileChange/patchUpdated` | 电脑可转发，手机忽略；步骤不是计划正文。 |
| 工具过程 | `item/mcpToolCall/progress`、`item/commandExecution/terminalInteraction` | 电脑可转发，手机忽略。前者是给用户阅读的进度信息。 |
| 思考流 | `item/reasoning/summaryTextDelta`、`summaryPartAdded`、`textDelta` | 电脑转发，手机忽略；只能等完整 item 更新。原始推理不必默认展示。 |
| 自动审批审查 | `item/autoApprovalReview/started`、`completed`，`autoApprovalReview/strictReviewRequired` | 前两者可转发但手机忽略，后者被电脑前缀白名单过滤；缺等待/拒绝原因。 |
| Hook | `hook/started`、`hook/completed` | 电脑过滤，未显示 hook 执行进度或失败。 |
| 会话变化 | `thread/name/updated`、`settings/updated`、`project/updated`、`archived`、`unarchived`、`deleted`、`closed`、`reverted`、`readState/changed`、`section/changed` | 手机无对应更新。`closed` 只在电脑侧清理请求，未使手机立即切换连接状态；回滚也没有删除当前展示中的旧条目。 |
| 目标/排队/附件 | `thread/goal/updated`、`goal/cleared`、`prediction/updated`、`queue/changed`、`attachment/updated` | 电脑可转发，手机无消费和对应模型；附件包含工作树、PR 等结构，不等同于普通图片。 |
| 用量和环境 | `thread/tokenUsage/updated`、`environment/connected`、`environment/disconnected` | 电脑可转发，手机未显示。 |
| 模型提示 | `model/rerouted`、`verification`、`safetyBuffering/updated`、`modelProvider/authRecoveryStarted`、`authRecoveryCompleted` | 电脑过滤；模型切换、验证、缓冲或认证恢复原因不显示。 |
| 实时语音 | `thread/realtime/*` | 没有语音会话入口、流处理及播放；不能因为前缀可通过就称为已支持。 |
| 独立进程 | `command/exec/outputDelta`、`process/outputDelta`、`process/exited` | 未引入这些 API，无输出/终端展示；不属于普通会话命令输出已适配部分。 |
| 全局管理类 | 账号/OAuth、额度、MCP 启动与事件流、项目变化、配置导入、文件监听、文件模糊搜索、Windows 沙箱等 | 当前无对应产品界面，且多数会被路由过滤；应按功能需要实现，不应全部广播到手机。完整名称见 JSON 清单。 |

## 11 种服务端请求

| 请求 | 适配情况 |
| --- | --- |
| `item/commandExecution/requestApproval` | 支持一次允许/拒绝/取消；网关支持字符串 `acceptForSession`，手机没有此入口。对象型 execpolicy/network policy 决策未支持，`additionalPermissions`、策略修订内容展示不全。 |
| `item/fileChange/requestApproval` | 支持基础决定；缺本会话允许入口与 `grantRoot` 说明。 |
| `item/tool/requestUserInput` | 支持选项及自由文本；未处理 `isBlocking`、`isSecret`、`isOther`、header 等语义。特别是 `isSecret` 当前仍为普通可见文本输入。 |
| `mcpServer/elicitation/request` | 仅部分表单：简单文本、数字、布尔、旧式 enum。缺 URL 外部授权、`openai/userVerification`、`openaiForm` 兼容名、数组多选和新版带标题枚举。required 布尔默认 false 时不触发输入回调，答案 Map 没有值，可能无法提交。原生 `openai/form` 能力未在网关初始化显式声明。 |
| `item/permissions/requestApproval` | 支持本轮全量允许/拒绝；无逐项子集选择和 session 范围授权。 |
| `item/tool/call` | 未处理；若网关自有线程使用客户端动态工具，不能在这里完成执行回调。桌面拥有者上的动态工具应由原客户端继续执行，不能手机和电脑重复执行。 |
| `currentTime/read` | 网关未处理。若上游向此代理连接请求时间，将缺少应答；应由电脑宿主答复，非手机问卷。 |
| `attestation/generate` | 未处理；属于宿主证明能力，不应转成手机审批。是否需要响应取决于协商能力与上游流程。 |
| `account/chatgptAuthTokens/refresh` | 未转发，符合不向手机泄露认证数据的边界；如要支持代理自有凭据刷新，应在电脑另行实现。 |
| `applyPatchApproval` | 旧协议审批未处理，当前主要依赖 v2 路径；应明确拒绝或提供兼容转换，避免静默等待。 |
| `execCommandApproval` | 旧协议审批未处理，同上。 |

网关还列了 `tool/requestUserInput` 别名，但本地 0.169.0 的 ServerRequest 联合中没有此名称；桌面 `APPROVALS` 也没有相应别名路由，不能据此认定完成兼容。

## 建议实施顺序

1. 补用户可读通知：错误/重试、任务步骤、工具进度；完善这些字段的全文保护，并改为“身份与状态优先、详情单独限额”。
2. 修正 `partial_answer`、异步问题、MCP 错误与子代理条目，使有用答案和当前工作状态不会被埋入通用操作行。
3. 补原生审批决策、秘密输入、布尔/枚举/多选表单和 URL 流；对暂不支持的交互返回明确状态，保留电脑处理入口。
4. 补会话生命周期/模式同步、搜索详情、审查和等待展示，再按需求扩展用量、附件、MCP App UI 和语音。

不建议为追求覆盖率把 86 种通知全部原样转发。账号、宿主服务、原始推理和音频流应分别按权限、用途、体积与展示能力处理。对于用户正文和进度则应建立明确字段规则，避免继续依靠宽泛的类型白名单。


2026-11-16 09:51（Asia/Shanghai）：新版 APK 已通过 `adb install -r` 成功覆盖安装到手机 `DUCMWWNRPVGYJZWC`，保留应用数据；系统包信息确认更新时间为 09:51:35。
