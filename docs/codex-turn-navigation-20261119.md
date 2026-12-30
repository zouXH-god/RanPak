# 移动端逐轮历史与目录（2026-11-19）

本轮仅更新 Codex 远程网关与 Android 对话加载/导航，保留已有项目、图片、文件、折叠、计划及表单功能。其他工作区改动未纳入 PC 增量资源。

实现：默认最新一轮；目录后台分页读取短摘要，点击按需加载指定轮次；到顶部逐轮补载，巨轮按原有字节预算续读；历史阅读保持位置与窗口，回到最新后继续输入。目录游标绑定会话，正文游标绑定会话和轮次。原生 thread/items/list 的 ThreadItemEntry.item 已正确展开。

验证：64 项网关检查、35 项 Android 定向 JVM 检查通过，Debug 与 AndroidTest 构建成功。本机 Codex 0.170.0 只读查询验证了 summary 格式，未向真实会话发送测试指令。模拟器隔离导航流程通过，覆盖缓存最新一轮、limit1、目录跳转、历史静默同步、上一轮、返回最新和手势补载。

PC 增量仅替换 gateway.js 并新增 navigation.js，全部 22,536 个归档文件及 319 个外置文件标记校验通过。已覆盖安装 D:/ranPak/resources/app.asar 并重启 RanPak，原包与安装脚本位于 release/codex-turn-navigation-20261119/。

手机目前未通过 ADB 或 mDNS 连接，未安装到真机。APK 位于同目录 RanApk-debug.apk；模拟器覆盖安装成功，未清数据。

2026-11-19 22:45（Asia/Shanghai）：新版逐轮加载与对话目录 APK 已通过 adb install -r 成功覆盖安装到手机 DUCMWWNRPVGYJZWC，保留应用数据；系统包信息确认更新时间为 22:45:55。
