# 批量管理插件

在「服务器批量管理 → 选择服务器组 → 批量插件」使用。当前内置 **3proxy** 与 [Nginx 批量管理](nginx-batch.md)。3proxy 替代原 Squid 插件；原 Squid 的配置草稿和历史任务保留，不迁移为 3proxy 配置，也不会自动修改服务器上的 Squid 服务。

## 下载、上传与部署

1. 在「应用包与部署」中只选择一个 **3proxy 版本号**，按需调整代理配置、开机启动与安装后启动选项，点击「创建安装任务」。界面隐藏官方应用包列表、本地包列表和手动下载步骤。
2. 任务首先待确认，保存所选版本的候选发布包信息（URL、大小、官方哈希）、目标、配置与安装脚本模板。不会提前检查服务器、下载或上传文件。编辑后须重新保存并确认；版本与候选包不随后续版本刷新变化。
3. 确认执行后，后台逐台读取 Linux、CPU 架构、libc、发行版主版本及 systemd 信息。Debian/Ubuntu 匹配 DEB，RHEL/CentOS/Rocky/AlmaLinux/Oracle Linux 匹配对应 EL 主版本的 RPM。每台只从任务固定的版本中选择唯一匹配包，无匹配时明确报错。
4. 优先读取并校验本地缓存；有效文件直接上传，不访问 GitHub 下载。缺失或损坏时才从 [3proxy 官方 Releases](https://github.com/3proxy/3proxy/releases) 下载对应 DEB/RPM，校验大小和官方 SHA-256（如果发布方提供），在本地提取 ELF、检查真实架构并保存到 `RAN_PAK_RUNTIME_DIR/server-group-packages/3proxy/`。不运行包内安装脚本、不调用 dpkg/rpm 安装。
5. 多台服务器、多个任务需要同一发布文件时，共享一个缓存准备/下载过程；完成后分别上传。版本信息也保存在本机，已有完整版本信息和有效文件时可离线复用。取消某台任务不会中断其他目标共用的下载，完成的文件继续保留在缓存。
6. 包名、哈希、架构和 libc 是模板中明确声明的运行参数，在匹配完成后绑定；配置和安装步骤使用用户确认的正文。实际选择的文件、哈希、平台和完整执行正文保存到逐机运行记录，在任务详情的脚本快照中查看。任务日志依次显示系统检查、缓存命中/共享下载、上传与安装进度。MCP 不提供确认或直接上传入口。

确认后为每台服务器创建独立 SSH/SFTP 会话，上传到权限为 0700 的随机临时目录，文件权限 0600。上传前再次验证本地哈希，远端运行前也校验 SHA-256。超时包含连接、上传和执行；关闭页面不停止任务。取消会尝试关闭专属通道，无法确认远端停止时显示结果未知。

只将已提取并校验的可执行文件上传，安装到 `/opt/ranpak/3proxy/releases/<ELF 哈希前缀>/bin/3proxy`。**不下载源码、不编译，不执行 apt/yum/dnf/apk，也不自动安装依赖**。远端使用 ldd 检查运行库，缺少库或版本不兼容时明确失败；可换用匹配的官方版本或自行导入包含依赖/完全静态的预编译包。现有旧源码缓存不会出现在可选包中，也不能用于新任务。

匹配后的预编译文件直接部署，不经过系统包管理器。统一使用 `current` 符号链接作为活动版本。默认创建 `ranpak-3proxy` 系统用户和同名 systemd 服务，以非 root 用户前台运行，支持低端口能力、开机启动、启动/停止/重启和 USR1 重载。目标需为 systemd Linux，并使用 root 或免密 sudo 登录。

默认配置为 `/etc/3proxy/3proxy.cfg`，服务单元 `/etc/systemd/system/ranpak-3proxy.service`，日志 `/var/log/ranpak-3proxy/` 与 journal。已有配置和服务单元先备份为 `.ranpak-backup-<时间>-<进程号>`，失败报告错误、不自动回滚；原版本目录保留。手动配置与自定义二进制需要自行保持兼容性，不自动卸载旧代理或修改防火墙。

## 代理配置

- HTTP 默认 `0.0.0.0:3128`，可选 SOCKS5（默认端口 1080），两者不能占用同一端口。
- 默认仅允许 `127.0.0.1/32` 与 `::1/128` 客户端。支持客户端 IP/CIDR 白名单，认证与白名单同时生效。
- 支持多用户密码，使用 3proxy `auth strong` 和 `users` 的 CL 类型。**远端配置包含密码**，仅服务用户可读（0600）；本机配置草稿、任务与日志沿用 SQLite 加密，不参与云同步。
- 默认拒绝回环与链路本地目标，目标端口限制为 80、443、1025–65535，末尾 `deny *`。需要其他 ACL 时使用完整配置编辑。
- 配置下发替换整个文件，请先读取旧配置。3proxy 没有独立 dry-run 校验命令，应用只校验表单结构，不启动临时代理伪装成校验；运行配置有效性以服务启动/重载和日志为准。完整配置本身可包含 `system`、`plugin` 等执行指令，务必核对预览；systemd 配置应保持前台运行，不使用 `daemon`。

失败目标可重新创建待确认任务，保留同一包及哈希，重新生成临时上传目录；确认前不会重跑。应用重启不自动恢复未完成部署，旧任务和日志可继续查看。

## 插件扩展

批量插件独立于 SSH 插件，源码在 `batch-plugins/<插件 ID>/`，打包备用资源在 `app/bundled-batch-plugins/`，安装至 `RAN_PAK_RUNTIME_DIR/server-group-plugins/`。支持 ZIP 文件或 HTTP(S) 插件安装、刷新、启用/禁用和卸载第三方插件。插件代码与 SSH 插件一样，只安装可信来源。

组件导出 `ctx.exports`，收到 `groupId`、`servers`、`targetIds`、`api`。`api.inspect(action, config)` 仅允许应用内置的固定只读检查；`api.submit(action, config, options)` 与 `api.submitTask(input)` 始终创建待确认任务。`api.getSettings()` / `saveSettings(config)` 管理组级加密草稿。

Nginx 内置适配器另外提供 `getCache(query)`、`getCachedFile(fileId)`、`clearCache(profileIds)` 与 `onCacheChanged(callback)`。缓存查询无需选择执行目标，始终限制在当前组成员；正文按缓存文件 ID 获取，不接受远端任意文件路径。`submit` 的 `options.profileIds` 可指定当前组内单台服务器，用于独立配置下发。第三方插件不能使用 Nginx 缓存接口。

3proxy 使用 `listVersions()` 和 `refreshPackages()` 获取可选版本。主进程保留 `listPackages()`、`downloadPackage(id)`、`downloadMatchedPackages()`、`importPackage(input)` 等兼容接口，默认界面不再展示这些手动操作。包接口仅限内置 3proxy 适配器；第三方插件没有确认方法或任意本地文件上传权限。自动安装计划及任务附件仅由主进程内置部署适配器创建，普通页面/MCP 提交的对应字段会被忽略。

## 验证

`app` 目录运行 `npm run test:server-groups` 与 `npm run test:server-group-renderer-ipc`。覆盖官网发现、下载重定向、包校验、架构匹配、确认前零上传、SFTP 流、包快照编辑、失败重试、配置与 Shell 语法、插件隔离和原批量调度。

开发时按当前协作约定仅进行代码与逻辑检查，不自动执行测试、浏览器验证或构建。验证脚本保留在仓库中，默认界面流程已改为选择版本、创建并确认安装任务；不会部署真实服务器进行验证。

参考：[3proxy 配置手册](https://3proxy.org/doc/man3/3proxy.cfg.3.html)、[服务与信号](https://3proxy.org/doc/man8/3proxy.8.html)、[官方发布](https://github.com/3proxy/3proxy/releases)。
