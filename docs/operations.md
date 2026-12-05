# 数据目录、凭据与 HTTP 安全

## 数据目录

默认：

```text
%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv\
├── config.json       客机凭证（明文 JSON，可直接编辑）
├── logs\
│   └── hyperv-YYYY-MM-DD.log
└── screenshots\       hyperv_vm_screenshot 的默认输出目录
```

设置非空 `DATA_DIR` 后，该目录**直接**作为数据目录：

```powershell
$env:DATA_DIR = "D:\McpData"
```

结果：

```text
D:\McpData\
├── config.json
├── logs\hyperv-YYYY-MM-DD.log
└── screenshots\
```

`DATA_DIR` 为空串或全空白时按未设置处理。路径会展开开头的 `~` 并解析为绝对路径。凭证、日志与截图始终在同一数据目录下。

## 客机凭证

- 以明文 JSON 存在 `config.json`（`DATA_DIR` 下的同名文件）。
- 每台虚拟机一条，键是 `hyperv_vm_list` 显示的 VM 名，允许空密码。
- 允许的 VM 名不受凭据键字符集限制，中文与大写字母都可以。
- 只有 `VM_NOT_FOUND` 与 `AUTH_FAILED` 会清除凭证；`GUEST_UNAVAILABLE`、`VM_NOT_RUNNING`、超时都不会。

## 错误码全表

| 情况 | 错误码 | 凭证 |
|---|---|---|
| 没存过该 VM 的凭证 | `NEED_CREDENTIAL` | 不变 |
| 本机没有 Hyper-V | `HYPERV_UNAVAILABLE` | 不变 |
| 当前用户不在 Administrators 组，且未提权 | `ELEVATION_UNAVAILABLE` | 不变 |
| UAC 提权被拒/无法显示 | `ELEVATION_DENIED` | 不变 |
| 虚拟机不存在 | `VM_NOT_FOUND` | **清除** |
| 虚拟机无法进入 Running | `VM_NOT_RUNNING` | **保留** |
| 已通电但客机无响应（心跳坏） | `GUEST_UNAVAILABLE` | **保留**（不是密码问题） |
| 心跳正常但登录被拒 | `AUTH_FAILED` | **清除** |
| 宿主等待超时 | `TIMEOUT` | 不变 |
| 其他执行失败 | `GUEST_ERROR` | 不变 |
| 截图/输入参数不合法 | `INVALID_ARGUMENT` | 不变 |

工具失败在 MCP 结果里是 `isError: true`，文本以 `[错误码]` 开头；协议级错误（例如未知工具名）才是 JSON-RPC error。

## HTTP 监听与安全

默认配置是**只监听回环 + 无认证**：只有本机进程能连，适合本机客户端。

需要跨机器访问时：

1. **必须先设置 `MCP_HTTP_AUTH_TOKEN`**。非回环地址没有 token 会直接拒绝启动。
2. 设置 `MCP_HTTP_HOST=0.0.0.0`（或具体网卡地址）。
3. 把客户端实际使用的 `Host` 主机名/IP 加进 `MCP_HTTP_ALLOWED_HOSTS`，例如：

   ```powershell
   $env:MCP_HTTP_HOST = "0.0.0.0"
   $env:MCP_HTTP_PORT = "8787"
   $env:MCP_HTTP_AUTH_TOKEN = "<long-random-token>"
   $env:MCP_HTTP_ALLOWED_HOSTS = "hyperv-host,192.168.1.10"
   npx @huantian/mcp-ht-better-hyperv --transport http
   ```

4. 本 server **不提供 TLS**。跨机器使用时请放在 HTTPS 反向代理或 VPN 后面；纯 HTTP 上的静态 token 会被同网段窃听。
5. 用防火墙只放行需要的来源地址。
6. 浏览器客户端需要显式设置 `MCP_HTTP_CORS_ORIGIN` 为它的源；默认拒绝任何带 `Origin` 的请求，避免任意网页调用本机 Hyper-V 管理接口。
7. `Host` 校验用于 DNS rebinding 防护；`Authorization` 使用常量时间比较。会话状态保存在内存中，最多 64 个；重启即失效。`/healthz` 不要求 token，且只返回固定的状态与名称。若连健康检查也不想暴露，请不要把端口暴露到不可信网络。
