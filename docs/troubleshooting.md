# 排查

| 现象 | 原因与处理 |
|---|---|
| 普通 shell 里 `Get-VM` 报“你没有完成此任务所需的权限” | 正常。宿主侧操作改用 `hyperv_host_exec` |
| `HYPERV_UNAVAILABLE` | 未安装/未启用 Hyper-V，或没有 `Get-VM`。看 `hyperv_vm_list` 返回的环境提示 |
| `ELEVATION_DENIED` | UAC 被拒或没有交互桌面。检查 `ConsentPromptBehaviorAdmin`，或让启动 MCP 客户端的进程以管理员身份运行 |
| `ELEVATION_UNAVAILABLE`（不在管理员组） | 运行账户必须在本地 `Administrators` 组内，且需要交互桌面完成 UAC |
| `GUEST_UNAVAILABLE` | 客机没起来（未装系统 / 开机中 / 崩溃）。用 vmconnect 或远程桌面确认能登录；凭证未被删除 |
| `AUTH_FAILED` | 密码错、账户不在客机 Administrators 组、或空密码但客机未放开 `LimitBlankPasswordUse`。凭证已被清除，需重新提供 |
| `hyperv_vm_screenshot` 返回全黑 PNG | 增强会话连接中、没有基本会话连接、或客机息屏。先在 vmconnect 里用基本会话连接一下、或按个键唤醒 |
| `INVALID_ARGUMENT`（截图） | `region` 越界或 `x2≤x1`、`y2≤y1`，或 `savePath` 不是绝对路径 / 扩展名不是 `.png`。越界不会被自动裁剪 |
| `INVALID_ARGUMENT`（鼠标/键盘/编排） | 坐标或 `waitForChange` 的 `region` 超出客机当前分辨率；鼠标与编排的 `x/y` 越界不会被夹到边界。参数类型、键名、动作类型不合法也用它 |
| 输入“成功但没反应” | 多数是增强会话：`Get-VM <name> \| Select EnhancedSessionTransportType` 应为 `VMBus`；是 `HvSocket` 时在 vmconnect 里切回基本会话 |
| 中文没有输入进去 | 非 ASCII 走剪贴板注入：确认该 VM 已 `hyperv_credential_set`，且客机上已登录桌面（不是锁屏）；前台是管理员权限窗口时 `SendKeys` 会被 UIPI 挡掉 |
| 空密码连不上 | 在客机内执行：<br>`Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa' -Name LimitBlankPasswordUse -Value 0`<br>`Restart-Service WinRM`<br>⚠️ 先放开策略、再清空密码 |
| HTTP 401 | 没带或带错 `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` |
| HTTP 403 `Host not allowed` | 把客户端 URL 中的主机名加入 `MCP_HTTP_ALLOWED_HOSTS` |
| HTTP 403 `Browser origins...` | 浏览器客户端需要设置 `MCP_HTTP_CORS_ORIGIN` |
| 找不到可用 PowerShell | 需要 Windows PowerShell 5.1 或 PowerShell 7 |
| stdio 下看不到任何诊断 | 客户端如果丢弃 stderr，环境探测与提权失败的诊断只剩数据目录里的日志 |

日志优先看 `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv\logs\hyperv-*.log`（或 `DATA_DIR\logs\`）。

## 日志里能看到什么

记录：VM 名、用户名、`hasPassword` 布尔、退出码、耗时、输出长度、工作目录、错误码、配置/环境探测结果。

**不记录**：密码本身、命令正文（可能含密码）。

清除凭证是静默且破坏性的动作，因此 `VM_NOT_FOUND` 与 `AUTH_FAILED` 两条路径都会写 `WARN` 日志。日志写入失败会被吞掉，不会让 VM 操作失败。

示例：

```text
2026-12-05T18:30:05.123+08:00 [INFO] guest.exec {"vm":"Win11-测试","guestExitCode":0,...}
```
