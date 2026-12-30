# SSH 连接共享

在 SSH 页面顶部点击「MCP 服务」，进入统一 MCP 模块，选择单连接或指定文件夹后创建通道，再复制一个信息链接给同一电脑上的其他 AI 会话。不需要先连接服务器，也不需要在 RanPak 中创建 Codex 会话。列表支持复制、撤销、修改有效期和重试恢复。

也可右键连接标签、连接历史、配置树中的连接或文件夹，选择「创建 MCP 共享」：进入统一模块，直接按 24 小时有效期创建对应范围的通道并复制信息链接。之后可在列表修改有效期或设为永久有效。

共享内容包含 Streamable HTTP MCP 配置和普通 HTTP 调用说明。支持动态 MCP 的客户端可使用配置；具备本地命令或网络请求工具的 AI 会话可直接发送 HTTP 请求，执行命令、读取和写入文本文件、列出目录。没有本地工具访问能力的网页聊天不能直接使用本机地址。

共享服务只监听 `127.0.0.1`，使用独立 Bearer 令牌，不包含 SSH 密码或私钥。同一份共享信息可供多个客户端同时使用。重复复制复用当前授权，不延长有效期。

创建时可选择自定义小时数、指定到期时间或永久有效；已有服务也可修改有效期。共享服务在本机加密保存，应用重启自动恢复原来的端口、令牌与授权。点击「停止共享」、删除单连接配置或到期会撤销对应授权。断开 SSH 保留共享授权，AI 可以使用同一令牌重新连接。停止共享不影响应用内 Codex 会话自己的 SSH 授权，也不保证取消此前已开始执行的远程命令。

令牌拥有此连接配置的管理权限，请只分享给可信会话。RanPak 必须持续运行；命令和 SFTP 操作需要先连接服务器。修改配置后需断开再连接才作用于新 SSH 会话。返回的配置保持密码和私钥口令脱敏，但可以提交新认证信息。

新增工具（仅共享 MCP 开放，应用内 Codex 的会话桥接保持原有范围）：

| 工具 | 参数与作用 |
| --- | --- |
| `ssh_get_connection` | `{}`，查询此连接配置和状态 |
| `ssh_update_connection` | 局部更新 name、host、port、username、remark、folderId、password、passphrase、privateKeyName、privateKeyPath、keepaliveInterval、jumpHosts；省略字段保留原值 |
| `ssh_connect` / `ssh_disconnect` | `{}`，主动连接或断开 |
| `ssh_sftp_mkdir` | `{remotePath}`，创建目录 |
| `ssh_sftp_rename` | `{from,to}`，重命名或移动 |
| `ssh_sftp_delete` | `{remotePath,recursive?}`，删除文件或目录 |
| `ssh_sftp_upload` | `{localPath,remotePath}`，上传本机文件或目录 |
| `ssh_sftp_download` | `{remotePath,localDir,localName?}`，下载文件 |
| `ssh_sftp_download_directory` | `{remotePath,localDir}`，下载目录为压缩包，需要远程 tar |

以上工具也支持 `POST /tools/<工具名>`，JSON 正文与 MCP 参数相同，使用共享信息中的 Bearer 令牌。单连接服务固定绑定被分享的连接 ID。文件夹服务先调用 `ssh_list_connections {}` 获取可用连接，其他工具必须额外传入 `profileId`；服务实时校验连接是否位于所选文件夹或其子文件夹，移出后立即失去后续操作权限，之后移入的连接自动纳入范围。不同请求的连接选择相互隔离。

重启只恢复 MCP 监听，不自动建立服务器 SSH 连接。可先调用 `ssh_connect`。原端口被占用时列表会显示恢复失败，释放端口后点击「重试恢复」，不会自动更换端口导致旧配置失效。应用内 Codex 的临时会话桥接不持久化。

统一模块也可组合 SSH 与 DNS、服务器组、工作流工具，详见 [统一 MCP 通道](mcp-hub.md)。信息链接返回实时工具目录、参数及调用方式。
