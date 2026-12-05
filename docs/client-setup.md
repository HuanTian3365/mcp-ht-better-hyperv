# 客户端配置

本 server 既支持由客户端拉起的 **stdio**，也支持 **Streamable HTTP**。下面给出常见客户端的完整配置。

所有示例统一用 npm 包名调用（`npx -y @huantian/mcp-ht-better-hyperv`）。如果你全局安装过（`npm i -g @huantian/mcp-ht-better-hyperv`），可以把 `command` 换成 `mcp-ht-better-hyperv`、去掉 `args`。从源码仓库运行时，把 `command` 改成 `node`、`args` 改成 `src/index.js` 的绝对路径。

JSON 里的反斜杠要写成 `\\`。

## 通用 stdio JSON

```json
{
  "mcpServers": {
    "hyperv": {
      "command": "npx",
      "args": ["-y", "@huantian/mcp-ht-better-hyperv"],
      "env": {
        "DATA_DIR": "D:\\McpData"
      }
    }
  }
}
```

不设 `DATA_DIR` 时，数据目录是 `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv`。

## Claude Desktop（Windows）

配置文件：`%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "hyperv": {
      "command": "npx",
      "args": ["-y", "@huantian/mcp-ht-better-hyperv"],
      "env": { "DATA_DIR": "D:\\McpData" }
    }
  }
}
```

修改后重启 Claude Desktop。

## Claude Code

```powershell
claude mcp add hyperv --env DATA_DIR=D:\McpData -- npx -y @huantian/mcp-ht-better-hyperv
```

HTTP 方式：

```powershell
claude mcp add --transport http hyperv http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
```

## Cursor

项目级配置 `.cursor/mcp.json`，或全局 `%USERPROFILE%\.cursor\mcp.json`：

```json
{
  "mcpServers": {
    "hyperv": {
      "command": "npx",
      "args": ["-y", "@huantian/mcp-ht-better-hyperv"],
      "env": { "DATA_DIR": "D:\\McpData" }
    }
  }
}
```

## VS Code

工作区 `.vscode/mcp.json`：

```json
{
  "servers": {
    "hyperv": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@huantian/mcp-ht-better-hyperv"],
      "env": { "DATA_DIR": "D:\\McpData" }
    }
  }
}
```

HTTP 方式（VS Code 使用 `"type": "http"`）：

```json
{
  "servers": {
    "hyperv": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Codex

`%USERPROFILE%\.codex\config.toml`：

```toml
[mcp_servers.hyperv]
command = "npx"
args = ["-y", "@huantian/mcp-ht-better-hyperv"]
env = { DATA_DIR = "D:\\McpData" }
```

## 通用 Streamable HTTP JSON

不同客户端对 `type` 的取值可能写作 `http`、`streamable-http` 或省略；请以客户端文档为准。

```json
{
  "mcpServers": {
    "hyperv": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## 其他客户端

- 只接受命令的客户端：命令 `npx`，参数 `-y @huantian/mcp-ht-better-hyperv`；全局安装后命令可直接写 `mcp-ht-better-hyperv`。从源码运行时才用 `node` + `src/index.js` 的绝对路径。
- 支持 Streamable HTTP 的客户端：URL 填 `http://127.0.0.1:8787/mcp`，并加 `Authorization: Bearer <token>`。
- 若客户端只支持旧的 SSE 传输，本 server 不提供 `/sse`；请使用同时支持 Streamable HTTP 的客户端或加一个兼容代理。

## 公共环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATA_DIR` | `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv` | 数据目录；为空或全空白时按未设置处理，开头的 `~` 会被展开 |
| `HYPERV_ELEVATE_TIMEOUT_MS` | `90000` | 一次提权进程的等待上限，必须为不小于 5000 的数值 |
| `HYPERV_KEEP_SCRIPTS` | `false` | 保留临时提权脚本。脚本含**明文凭据**，仅在排查时临时开启 |
| `MCP_TRANSPORT` | `stdio` | `stdio` 或 `http` |
| `MCP_HTTP_HOST` | `127.0.0.1` | HTTP 监听地址 |
| `MCP_HTTP_PORT` | `8787` | HTTP 端口，`0` 表示自动选择 |
| `MCP_HTTP_PATH` | `/mcp` | MCP 端点路径，必须以 `/` 开头 |
| `MCP_HTTP_AUTH_TOKEN` | 空 | MCP 请求需要的 Bearer token；非回环监听时**必填** |
| `MCP_HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1` | 允许的 `Host` 头主机名，逗号分隔 |
| `MCP_HTTP_CORS_ORIGIN` | 空 | 允许一个浏览器源；`*` 仅建议在隔离环境使用 |
| `MCP_HTTP_MAX_BODY_BYTES` | `4194304` | JSON-RPC 请求体上限，最小 1024 |

非法值会回落到默认值并写入日志，不会阻止 server 启动。
