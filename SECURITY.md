# 安全说明

简体中文 | [English](SECURITY.en.md)

本文件说明 `mcp-ht-better-hyperv` 能做什么、需要什么权限、哪些工具最危险、默认的安全边界在哪里，以及如何报告漏洞。

一句话概括：**它是一个本机 Hyper-V 的远程控制面。谁能让它执行，就等于拿到了宿主机管理员权限、客机管理员权限，以及客机桌面的鼠标键盘。** 请只在你能接受这个等价关系的前提下部署。

---

## 1. 这个包能做什么

通过 MCP（stdio 或 Streamable HTTP）向模型暴露 12 个 `hyperv_*` 工具：

| 能力 | 工具 |
|---|---|
| 读取 Hyper-V 清单：电源状态、代次、CPU/内存、客机心跳、是否已存凭证 | `hyperv_vm_list` |
| 截取客机当前屏幕，存成 PNG，并把图片内容块返回给客户端 | `hyperv_vm_screenshot` |
| 启动 / 停止 / 重启虚拟机（`shutdown` 干净关机或 `turnoff` 断电） | `hyperv_vm_start`、`hyperv_vm_stop`、`hyperv_vm_restart` |
| 在**宿主机**上以管理员权限执行任意 PowerShell | `hyperv_host_exec` |
| 在**客机**内以完整管理员令牌执行 PowerShell（PowerShell Direct） | `hyperv_exec` |
| 用合成鼠标 / 键盘操作客机桌面，并把动作编成一次调用 | `hyperv_mouse`、`hyperv_keyboard`、`hyperv_sequence` |
| 保存 / 删除客机管理员凭证 | `hyperv_credential_set`、`hyperv_credential_clear` |

这不是一个“只读监控”工具：除了 `hyperv_vm_list`，其余工具都会改变宿主机或客机的状态，或者把客机里的内容带出来。

---

## 2. 需要什么权限

- **操作系统**：Windows 10/11（Pro/Enterprise/Education）或 Windows Server，且已启用 Hyper-V（`vmms` 服务可用、`Get-VM` 可运行）。
- **宿主机账户**：运行 MCP server 的账户必须在本地 `Administrators` 组内。宿主侧操作通过 `Start-Process -Verb RunAs` 提权；`hyperv_host_exec` 最终以**高完整性（管理员）令牌**执行脚本。
- **UAC**：首次提权会弹出 UAC 确认，需要有人在**已登录的交互桌面**上点“是”。`ConsentPromptBehaviorAdmin=0`（静默批准）时不会弹窗；Session 0、锁屏或断开连接的会话里 UAC 界面无法显示，此时提权工具返回 `ELEVATION_UNAVAILABLE`。
- **客机账户**：`hyperv_exec`、`hyperv_keyboard`（非 ASCII 路径）、`hyperv_sequence` 的部分步骤需要该 VM 的客机本地管理员凭证（`hyperv_credential_set`）；进入客机后是**完整管理员令牌，不经过客机 UAC**。
- **网络**：stdio 模式完全不需要网络端口；HTTP 模式默认只监听回环地址。
- **运行时**：Node.js >= 20，仅依赖 `@modelcontextprotocol/sdk`。

不要求的：域管理员、Hyper-V 之外的宿主机配置、任何云服务账号。

---

## 3. 最危险的工具

按“被滥用时的影响面”排序，而不是按调用频率。

### 3.1 `hyperv_host_exec`（最高）

在宿主机上以管理员权限执行任意 PowerShell。这意味着可以读写宿主机上的任何文件、修改注册表与服务、安装软件、关闭安全软件、访问同网段的其他机器。工具自身只做两件事：超时由提权进程内部计时并真正终止脚本、输出截断到 20 万字符（保留头尾）。**它没有命令白名单，也不应该被当作白名单使用。**

### 3.2 `hyperv_exec`（高）

经 PowerShell Direct 在客机内以完整管理员令牌执行命令，**不经过客机 UAC**。客机是独立机器，但通常与宿主机、内网、以及保存着凭证的那台宿主机互信。注意两点：宿主侧超时只限制“等待”，客机里的命令会继续跑完；客机内是 Session 0 后台会话，命令能跑但弹出的 GUI 窗口用户看不见。

### 3.3 `hyperv_mouse` / `hyperv_keyboard` / `hyperv_sequence`（高，但受会话类型限制）

合成输入直接作用于客机桌面：能点击按钮、拖拽文件、在已登录的用户会话里输入文本、按组合键（`Ctrl+Shift+Esc`、`Win+D` 等）。要点：

- 只对**基本会话**（`EnhancedSessionTransportType=VMBus`）有效；增强会话（RDP / HvSocket）期间事件会被静默丢弃，工具会主动拒绝执行而不是返回“成功但没反应”。
- 坐标按客机当前分辨率校验，越界返回 `INVALID_ARGUMENT`，不会自动夹到边界。
- **非 ASCII 文本走剪贴板注入**：宿主机通过 PowerShell Direct 在客机里建一个临时计划任务（`LogonType=Interactive`），备份客机剪贴板 → 写入文本 → `Ctrl+V` → 还原。因此**客机的剪贴板会被临时改写**；只备份与还原**文本**，原内容是图片或文件时无法保留。
- 前台窗口若属于更高完整性级别，`SendKeys` 会被 UIPI 挡掉（工具会明确报错）。
- `hyperv_sequence` 把这些动作串成一次调用，包括 `waitForChange`（按像素差异判断画面变化）和 `screenshot`。**任何一步失败都会附一张该时刻的现场截图**，这张图同样可能包含屏幕上的敏感内容。

### 3.4 `hyperv_vm_screenshot`（中高：数据面）

截图不需要客机系统、不需要凭证，只要 VM 处于 `Running`。画面会（1）作为 MCP `image` 内容块交给客户端（也就是交给模型服务），（2）默认落盘到数据目录的 `screenshots\`。客机桌面上出现过的密码管理器、聊天窗口、内部系统页面都会随之流出。用完请自己清理这些 PNG。

### 3.5 生命周期工具（中）

`hyperv_vm_stop` 的 `turnoff` 相当于拔电源：客机里未保存的数据会丢。非并发安全工具共用一条串行队列，避免两个提权操作互相穿插，但这只是执行顺序保证，不是权限边界。

### 3.6 `hyperv_credential_set` / `hyperv_credential_clear`（中）

前者把客机管理员用户名/密码写进数据目录的 `config.json`（明文，见 §5）；后者删除凭证，并且在 `VM_NOT_FOUND`、`AUTH_FAILED` 两条路径上会自动触发。凭证一旦删除，需要重新提供才能继续用客机工具。

---

## 4. 默认安全边界

设计取向是“本机单操作者”，不是多租户网关。

| 项 | 默认行为 |
|---|---|
| 传输 | `stdio`（默认）不监听任何端口，stdout 只承载 MCP JSON-RPC，日志写 stderr 与数据目录 |
| HTTP 监听地址 | `MCP_HTTP_HOST=127.0.0.1`，只听回环 |
| 非回环监听 | **强制要求 `MCP_HTTP_AUTH_TOKEN`**；非回环地址没有 token 时直接拒绝启动，不会“先跑起来再提醒” |
| 认证 | 单一静态 Bearer token，常量时间比较；会话状态保存在内存，最多 64 个，重启即失效 |
| `Host` 校验 | 默认只允许 `localhost`、`127.0.0.1`、`::1`，用于 DNS rebinding 防护；对外提供服务必须显式加进 `MCP_HTTP_ALLOWED_HOSTS` |
| CORS | **默认拒绝**任何带 `Origin` 的请求；需要浏览器客户端时用 `MCP_HTTP_CORS_ORIGIN` 显式放行一个源（`*` 仅建议在隔离环境使用） |
| TLS | **不提供**。跨机器访问请放在 HTTPS 反向代理或 VPN 后面；纯 HTTP 上的静态 token 会被同网段窃听 |
| 请求体上限 | `MCP_HTTP_MAX_BODY_BYTES=4194304`（4 MiB），最小 1024 |
| 健康检查 | `GET /healthz` 不要求 token，只返回固定状态与名称；不想暴露就不要把端口放到不可信网络 |
| 输出与日志 | 宿主命令输出截断到 20 万字符并标注省略量；日志记录 VM 名、用户名、`hasPassword` 布尔、退出码、耗时、输出长度、工作目录与错误码，**不记录密码、不记录命令正文** |

**明确不做的**：不要把这个 HTTP 端点直接暴露到公网；不要在多用户共享的机器上把它当成“给大家用的 Hyper-V 面板”；不要指望 token 之外的租户隔离。

---

## 5. 凭证明文存储与 `HYPERV_KEEP_SCRIPTS`

- 客机凭证保存在 `<数据目录>\config.json`，默认 `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv\config.json`。只有一处数据源，就是一个**明文 JSON**，可以直接用记事本打开编辑；写入时请求 `0o600` 权限位，但 Windows 上真正起作用的是该目录的 ACL，请把 `DATA_DIR` 放在只有你本人可读的位置（不要放共享目录、不要放进同步盘）。
- 凭证**不会**回显给客户端，日志里只有 `hasPassword` 布尔值。但 `config.json` 本身没有任何加密或 DPAPI 包装，能读文件就能读密码。
- 不需要时请用 `hyperv_credential_clear` 删除；`VM_NOT_FOUND` 与 `AUTH_FAILED` 会自动清除，`GUEST_UNAVAILABLE`、`VM_NOT_RUNNING`、`TIMEOUT` 会保留（这些不是密码问题）。
- `HYPERV_KEEP_SCRIPTS=true` 会**保留**临时提权/客机脚本文件，而这些脚本里含**明文凭据**（连接客机时用于 `New-PSSession -Credential` 等）。默认是 `false`，脚本用完即删。仅在你需要排查提权链路时临时打开，用完立刻改回 `false`，并手动清理 `%TEMP%` 下残留的 `*.ps1`。开启时 server 会在启动日志里写一条 `config.keepScripts-enabled` 告警。

---

## 6. 如何报告漏洞

- **首选**：通过 GitHub Security Advisories 私下报告 —— <https://github.com/HuanTian3365/mcp-ht-better-hyperv/security/advisories/new>。这样在修复发布前细节不会公开。
- 如果不方便用 Advisories，可以在 <https://github.com/HuanTian3365/mcp-ht-better-hyperv/issues> 开一个 issue，但**只写“存在某类问题、希望私下沟通”**，不要在 issue 里贴可复现的利用代码、真实主机名或凭证。
- 请附上：受影响的版本（`package.json` 的 `version` 或 `npm ls mcp-ht-better-hyperv` 的输出）、Node 与 Windows 版本、复现步骤、你判断的影响面（宿主机 / 客机 / 数据面）。
- 这是一个单人维护的项目，没有承诺 SLA；会尽量在确认后尽快发布修复，并在 CHANGELOG 里说明。

### 不在支持范围

- 攻击者已经拥有宿主机管理员权限，或本来就能让 MCP 客户端执行任意命令——这类场景下本包没有额外的防线可绕过。
- 用户主动把 HTTP 端口暴露到公网、或使用弱 token / 关闭 `Host` 校验与 CORS 限制后产生的后果。
- 增强会话（RDP / HvSocket）期间**输入事件无效**、截图全黑——这是 Hyper-V 的既有行为，属于文档里写明的能力限制，不是安全漏洞。
- `HYPERV_KEEP_SCRIPTS=true` 主动留下的明文脚本文件——这是文档写明的风险选项。
- 上游依赖（`@modelcontextprotocol/sdk` 等）的漏洞：请同时报告给上游；本项目会在可行时升级版本。
