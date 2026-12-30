# 域名管理 MCP

在桌面应用的「域名解析」页面点击「MCP 服务」，手动选择范围和账号后创建服务；也可点击域名旁的「创建域名 MCP」预选该域名。

- 单域名：只允许指定账号下该域名的解析操作。
- 单账号：允许该账号下的域名及解析操作。
- 当前所有账号：固定授权创建时已有的账号，之后新增账号需重新创建服务才可访问。

现在所有创建入口统一进入「MCP 通道」模块，创建后只复制一个信息链接。外部工具 GET 该链接即可取得 Streamable HTTP MCP 配置、工具目录、参数定义和 HTTP 调用示例。配置包含独立 Bearer 令牌，不包含 DNS 账号密钥。服务仅监听 `127.0.0.1`，可选择自定义小时数、指定到期时间或永久有效；服务及令牌加密保存于本机，退出应用后停止监听，重启后自动恢复原地址与令牌。可在服务列表复制配置、修改有效期、撤销或重试恢复失败的服务。原端口被占用时会显示失败，不会擅自更换地址。各服务独立授权，可同时运行。

| 工具 | 用法 |
| --- | --- |
| `dns_scope` | `{}` 查看授权范围与账号名称 |
| `dns_list_domains` | `{account?}` 查询域名，多账号服务必须传账号名称 |
| `dns_list_records` | `{account?,domain?,domainId?,page?,limit?,key?,record_type?}` 分页查询解析 |
| `dns_add_record` | 在域名参数之外提交 `rr,record_type,value,line?` |
| `dns_update_record` | 新增记录的参数加上 `record_id` |
| `dns_delete_record` | 域名参数加上 `record_id` |
| `dns_set_record_status` | 域名参数加上 `record_id,status`，状态为 `ENABLE` 或 `DISABLE` |

单域名服务可以省略域名和账号参数，单账号服务可以省略账号参数。传入域名 ID 时必须与域名一致。更新、删除、启停前会从该域名查询并确认记录 ID 的归属。账号密钥更新后使用最新配置；账号被删除或服务商类型改变后拒绝操作该账号。

没有动态 MCP 支持但具有本机 HTTP 工具的会话，也可以调用 `POST http://127.0.0.1:<端口>/tools/<工具名>`，正文为 JSON，设置 `Content-Type: application/json` 和 `Authorization: Bearer <令牌>`。返回 MCP content 文本结果，操作失败时为 `isError: true`。可先请求 `dns_scope`。

解析功能沿用现有服务商实现，例如 Cloudflare 和 GoDaddy 不支持解析启停时会返回错误。授权包含真实 DNS 记录修改权限，请只分享给可信会话。重启后无需重新创建未过期的服务。

验证：`node app/tests/dns-mcp.test.js`。

可与 SSH、服务器组、工作流工具组合到同一通道，详见 [统一 MCP 通道](mcp-hub.md)。
