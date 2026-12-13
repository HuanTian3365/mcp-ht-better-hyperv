# Changelog

## 0.1.1 — 2026-12-14

### 文档

- 中英两份 README 按项目 README 规范重排：开头标题、徽标、一句话、文档跳转；正文 关于项目 → 如何开始 → 如何使用 → 环境要求 → 如何配置 → 安全说明 → 重要限制 → 文档 → 开发与测试 → 项目授权 → 赞助作者。
- 新增 `assets/wechat.png`、`assets/alipay.jpg` 两张赞助二维码，`files` 加上 `assets`，二维码随包发布。

### 验证

- `npm run check`：65 个测试全部通过。
- `npm pack --dry-run`：41 个文件，含两份 README 与 assets，无 dev/、test/、folder-alias。

## 0.1.0 — 2026-12-05

首个版本：一个独立的 Hyper-V MCP server，通过 stdio 或 Streamable HTTP 向任意 MCP 客户端提供 12 个 `hyperv_*` 工具。

### 工具

- 8 个基础工具：虚拟机列表（含客机心跳与凭证状态）、启动/停止/重启、宿主机提权执行、客机 PowerShell Direct 执行、凭证保存与删除。
- 第 9 个 `hyperv_vm_screenshot`：截取虚拟机当前屏幕，存成 PNG，并把绝对路径与图片本身（MCP `image` 内容块）一起返回。不需要客机系统，也不需要凭证。
  - 尺寸取 `Msvm_VideoHead` 的当前分辨率，画面取 `Msvm_VirtualSystemManagementService.GetVirtualSystemThumbnailImage`（`TargetSystem` 是经 `Msvm_SettingsDefineState` 关联得到的 `Msvm_VirtualSystemSettingData`）。
  - `region` 越界直接报 `INVALID_ARGUMENT`，不自动裁剪；`savePath` 支持目录、无扩展名路径与 `.png` 文件路径，默认落在 `<数据目录>/screenshots/`。
  - 原始 RGB565 像素由 PowerShell 直接写临时文件，Node 读取后解码、裁剪、编码 PNG（`node:zlib` 手写，不引入依赖），避免大分辨率时几十兆的 JSON 中间结果。
  - 描述里写明：增强会话连接期间或没有基本会话连接时可能得到全黑图片，这不是工具故障；RGB565 有轻微色阶损失；4K 更慢。
- 第 10、11、12 个 `hyperv_mouse` / `hyperv_keyboard` / `hyperv_sequence`，把已真机验证过的输入路径固化成工具。前 9 个工具的名称、描述、schema、错误码与行为均未改动。
  - `hyperv_mouse`：`move` / `click`（`count=2` 为双击）/ `drag` / `scroll`；坐标按 `Msvm_VideoHead` 的当前分辨率校验，越界返回 `INVALID_ARGUMENT`；合成鼠标只对基本会话有效，`EnhancedSessionTransportType=HvSocket` 时明确报错，读不到该属性时退回“分辨率非 0 但整屏接近全黑”的嗅探。
  - `hyperv_keyboard`：纯 ASCII 走 `Msvm_Keyboard.TypeText`（换行/制表符变成真实 `Enter`/`Tab`）；含任何非 ASCII 字符时自动走客机交互会话里的临时计划任务（`LogonType=Interactive`，`powershell.exe -NoProfile -STA -EncodedCommand`，绝不用 `-File`）：先备份原剪贴板、`Set-Clipboard`、`Ctrl+V`、再还原，用完删除任务与临时文件。缺凭据返回 `NEED_CREDENTIAL`，客机没有登录会话返回明确的 `GUEST_ERROR`。
  - `hyperv_sequence`：把多个动作编进同一段客机脚本，支持 `click` / `type` / `key` / `combo` / `scroll` / `drag` / `wait` / `waitForChange` / `screenshot`；`waitForChange` 在客机侧每 500ms 取一帧按像素差异比较；任一步失败立即停止，返回步号、动作类型、原因与现场截图。
  - 输入设备按 VM 关联取得：从 `Msvm_ComputerSystem` 经 `Msvm_SystemDevice` 关联到 `Msvm_Keyboard` / `Msvm_SyntheticMouse` / `Msvm_VideoHead`，兜底按 `SystemName`（VM GUID）过滤，绝不全局取第一条；这台机器上设备实例的 `InstanceID` 是空字符串，不能当关联键。
- `INVALID_ARGUMENT` 用于截图、鼠标、键盘与编排的参数及坐标校验，原有错误码与判定顺序未改动。
- MCP 层由「只返回一个 text 块」扩展为「按工具定义的 `render` 返回多个内容块」。前 8 个工具的返回结构没有任何变化。

### 传输与数据

- 支持 stdio 与 Streamable HTTP 两种传输；stdio 模式下 stdout 只承载 MCP 协议。
- 数据目录由 `DATA_DIR` 指定，默认 `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv`，凭证、按天日志与截图都在其下。
- 两个可调设置通过环境变量提供：`HYPERV_ELEVATE_TIMEOUT_MS` 与 `HYPERV_KEEP_SCRIPTS`。
- HTTP 侧提供 Bearer 认证、Host/Origin 校验、请求体上限与会话数量上限；非回环监听强制要求 token，不提供 TLS。

### 判定与行为

- 错误按语言无关的信号分层判定（SID、枚举值、.NET 类型名、退出码），不匹配本地化错误文本。
- 凭证清理策略固定：只有 `VM_NOT_FOUND` 与 `AUTH_FAILED` 会清除凭证；`GUEST_UNAVAILABLE`、`VM_NOT_RUNNING`、`TIMEOUT` 一律保留。
- 客机执行前先等待心跳，只有 `NoContact` / `Lost` / `Error` 判定为客机不可用；关机的虚拟机会自动启动并等待 `Running`。
- 客户端传入精简环境时补回 `COMPUTERNAME` 与 `PATHEXT`：缺前者 `Get-VM` 抛 `VirtualizationException: 值不能为 null。参数名: name`，缺后者 PowerShell 无法解析 `whoami`，管理员组探测会读成 false。
- 管理员组判定使用 `whoami /groups` 匹配 SID `S-1-5-32-544`：UAC 过滤令牌把 Administrators 记为 deny-only，`WindowsIdentity.Groups` 不包含它，若按令牌组判定会让多个工具误报 `ELEVATION_UNAVAILABLE`。

### 开发

- 源码按 `server` / `hyperv` / `data` / `tools` 四层组织。
- 附带自动化测试（`npm run check`）与只读或真机冒烟脚本：`npm run live-check`、`npm run screenshot-check`、`npm run input-check`。
- 文档中英双语：`README.md` / `README.en.md`、`SECURITY.md` / `SECURITY.en.md`、`CONTRIBUTING.md` / `CONTRIBUTING.en.md`。
