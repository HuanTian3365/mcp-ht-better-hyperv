# 架构与实现要点

> 面向维护者。用户文档见 [README](../README.md)。
>
> 本文记录**为什么这样做**以及**哪些地方会咬人**。工具行为（脚本生成、错误分层、提权和心跳等待）与工具定义一起被测试锁死，改动前请先看 `test/contract.test.js`。

---

## 1. 整条链路

```
MCP 客户端（Claude Desktop / Claude Code / Cursor / VS Code / Codex / ...）
  │  stdio JSON-RPC  或  Streamable HTTP
  ▼
mcp-ht-better-hyperv（Node 进程，可能运行在受限令牌下）
  └─① Start-Process -Verb RunAs → 宿主管理员 powershell.exe
       └─② Hyper-V API → PowerShell Direct（VMBus）
            └─③ 客机 Session 0（完整管理员令牌，无 UAC）
```

两个容易忽略的事实：

- **MCP server 本身不是管理员**。未提权时 `Get-VM` 直接报“你没有完成此任务所需的权限”，所以提权不是可选项，是链路的第一跳。
- **进入客机后权限反而更强**。PowerShell Direct 拿到的是完整管理员令牌，没有 UAC 门槛——这也是为什么只需要 Guest 的账户凭据，不需要 Guest 侧 UAC 配合。

---

## 2. 目录分层与模块职责

源码按职责分四层，依赖方向自上而下：`index` → `server` → `tools` → `hyperv` / `data`。

```
src/
  index.js              入口：参数解析、stdio/HTTP 启动
  runtime.js            启动时装配运行时（环境探测 + 设置 + 日志 + 执行器）
  settings.js           环境变量设置与校验
  server/
    mcp-server.js       MCP 工具注册与调用分发
    http-server.js      Streamable HTTP 传输与安全边界
    tool-registry.js    工具注册接口适配与串行队列
  hyperv/
    preflight.js        环境自检
    executor.js         提权执行器
    guest-script.js     客机与生命周期脚本生成
    input.js            鼠标/键盘动作编码与输入脚本生成
    clipboard.js        非 ASCII 文本的剪贴板注入脚本
    screenshot.js       截图脚本、RGB565 解码与命名
    png.js              PNG 编码
    errors.js           错误码与分层判定
    ps.js               PowerShell 调用
  data/
    local-config.js     数据目录与配置读写
    credentials.js      凭据存取
    local-log.js        操作日志
  tools/
    vm-list.js          hyperv_vm_list
    vm-screenshot.js    hyperv_vm_screenshot
    vm-lifecycle.js     hyperv_vm_start / _stop / _restart
    host-exec.js        hyperv_host_exec
    exec.js             hyperv_exec
    mouse.js            hyperv_mouse
    keyboard.js         hyperv_keyboard
    sequence.js         hyperv_sequence
    credential.js       hyperv_credential_set / _clear
```

| 文件 | 职责 |
|---|---|
| `src/index.js` | CLI 入口：解析传输方式和 HTTP 覆盖参数，启动 stdio 或 HTTP，处理退出信号 |
| `src/server/mcp-server.js` | MCP 协议层：`tools/list`、`tools/call`、工具错误映射、并发队列选择 |
| `src/server/http-server.js` | Streamable HTTP 会话管理、Bearer 认证、Host/Origin 校验、健康检查、监听与关闭 |
| `src/server/tool-registry.js` | 工具注册接口适配；收集 12 个定义；非并发安全工具的串行队列 |
| `src/runtime.js` | 启动时探测环境、加载设置、创建 logger 与 `OneShotExecutor`，供所有会话共享 |
| `src/settings.js` | 校验 `HYPERV_ELEVATE_TIMEOUT_MS` / `HYPERV_KEEP_SCRIPTS`，非法值回落 |
| `src/hyperv/preflight.js` | 环境自检：PowerShell 路径与版本、UAC 策略、管理员组、Hyper-V、会话交互性 |
| `src/hyperv/executor.js` | `OneShotExecutor`：提权执行任意脚本，结果经临时文件回传 |
| `src/hyperv/guest-script.js` | 生成三类脚本：客机执行、生命周期、`vmGate` 前置闸门 |
| `src/hyperv/input.js` | 键名/组合键映射、坐标与参数校验、鼠标键盘动作编码、按 VM 关联合成设备的输入脚本生成、动作失败到错误码的翻译 |
| `src/hyperv/clipboard.js` | 非 ASCII 文本的剪贴板注入：临时计划任务（`LogonType=Interactive`）+ `-EncodedCommand` 载荷 + 备份/还原与清理 |
| `src/hyperv/screenshot.js` | 截图脚本生成、`region` 校验、RGB565 解码与裁剪、文件名规则、PNG 前的“接近全黑”判定 |
| `src/hyperv/png.js` | 手写 PNG 编码（IHDR/IDAT/IEND + CRC32，`node:zlib` 压缩），无第三方依赖 |
| `src/hyperv/errors.js` | 错误码与分层判定（见 §4） |
| `src/hyperv/ps.js` | 不提权的 PowerShell 调用（`-EncodedCommand` + `-NonInteractive`） |
| `src/data/credentials.js` | 凭据读写，封装本地配置文件 |
| `src/data/local-config.js` | 数据目录解析（`DATA_DIR` → 默认目录）与原子写入 |
| `src/data/local-log.js` | 按天追加的操作日志 |
| `src/tools/*.js` | 12 个工具的定义、参数校验和输出格式 |

分层边界是刻意维持的：

- `src/tools/*.js` 不 import 任何 MCP SDK 类型，只依赖 `hyperv/` 与 `data/`。
- `src/server/*` 不认识任何具体工具，只认识“定义”这一份普通对象契约。
- `src/hyperv/*` 不写文件、不记日志，也不决定数据放在哪里。

---

## 3. 传输层

### 3.1 stdio 的 stdout 是协议专用

stdio 模式下，stdout 上的任何非 JSON-RPC 文本都会让客户端解析失败。约束落在这几处：

- 入口不使用 `console.log`；启动、环境探测、工具失败的诊断走 stderr。
- `data/local-log.js` 的镜像目标是 `ctx.logger`，由 `runtime.js` 绑定到 stderr。
- MCP SDK 自身的诊断也写 stderr。
- `--help` / `--version` 是 CLI 一次性输出，输出后不启动 server。

### 3.2 Streamable HTTP 使用有状态会话

`src/server/http-server.js` 为每个新会话创建一个 `StreamableHTTPServerTransport` 和一个 MCP `Server`，会话 ID 由 `randomUUID()` 生成。客户端后续请求带 `Mcp-Session-Id`；`DELETE` 关闭会话；最多保留 64 个会话，超额时关闭最早的一个。

所有会话共享同一个 runtime、tool host，以及**同一个非并发安全工具队列**。否则两个客户端同时触发生命周期操作时，工具声明所承诺的串行化就会失效。

HTTP 安全边界：

| 控制 | 行为 |
|---|---|
| 监听地址 | 默认 `127.0.0.1`；非回环且无 token 时拒绝启动 |
| 认证 | `MCP_HTTP_AUTH_TOKEN`，请求头 `Authorization: Bearer`，常量时间比较 |
| Host 校验 | `MCP_HTTP_ALLOWED_HOSTS` 主机名白名单，防 DNS rebinding |
| Origin | 默认拒绝任何 `Origin`；显式配置 `MCP_HTTP_CORS_ORIGIN` 才放行 |
| 请求体 | 默认 4 MiB，由 transport 的 `maxRequestBodySize` 强制 |
| 端点 | 只有 `MCP_HTTP_PATH`（默认 `/mcp`）；`/healthz` 仅返回固定状态 |
| TLS | 不内置；跨机器部署要求反向代理或 VPN |

---

## 4. 错误分层判定

**不使用错误消息文本做判定。** Windows 的错误消息是本地化字符串，换一种系统语言就完全不同，匹配必然失效。

按下列顺序逐层排除，每层只用语言无关信号：

| 层 | 判定手段 | 产物 |
|---|---|---|
| L1 | 本地 `config.json` 是否有该 VM 的凭据 | `NEED_CREDENTIAL` |
| L2 | preflight：Hyper-V / 提权能力 / 交互桌面 | `HYPERV_UNAVAILABLE` / `ELEVATION_UNAVAILABLE` |
| L3 | `Get-VM` 是否返回对象 | `VM_NOT_FOUND` |
| L4 | `VM.State` 枚举值 | `VM_NOT_RUNNING`（可自愈：自动 `Start-VM`） |
| L5 | **`VM.Heartbeat` 枚举值** | **`GUEST_UNAVAILABLE`** |
| L6 | 提权进程退出码 / 是否被取消 | `ELEVATION_DENIED` |
| L7 | `Invoke-Command` 的异常**类型名** | `AUTH_FAILED` / `GUEST_ERROR` |

参数校验发生在 L1 之前，不在这张表里：前 8 个工具沿用 `GUEST_ERROR` 表达参数问题（例如 `vm` 为空），
这是既有行为，不做改动。`hyperv_vm_screenshot` 的参数语义更细（`region` 越界、`savePath` 形态），
因此它单独使用 `INVALID_ARGUMENT`，避免把“你要的裁剪区域不合法”混进“执行失败”。错误码全集由
`test/contract.test.js` 锁定。

### L5 为什么必须存在

`Invoke-Command -VMName` 在“客机根本没装系统”和“密码错了”两种情况下抛出的是同一类异常（`PSDirectException`），仅凭异常类型无法区分。

少了这一层，后果是：新建一台没装系统的 VM → 报“密码错误” → 并且**自动删掉了用户存好的正确凭据**。

因此先用心跳把两种情况分开：

- `Heartbeat ∈ {NoContact, Lost, Error}` → `GUEST_UNAVAILABLE`，**保留凭据**，提示“这不是密码问题”
- 心跳正常但连接被拒 → 才是 `AUTH_FAILED`，清除凭据

### 心跳的保守解释

只有明确落在 `{NoContact, Lost, Error}` 才判定客机不可用。`Disabled` / `Unknown` / 空值一律放行去尝试连接——心跳服务被关闭不代表 PowerShell Direct 不可用，宁可尝试也不要误判。

---

## 5. 提权执行器：两个必须知道的约束

### 5.1 超时只能在提权进程内部计时

外层 launcher 运行在过滤令牌下（中等完整性），`Start-Process -Verb RunAs` 启动的是高完整性进程。两者之间：

- `$p.Kill()` → Access denied
- `taskkill /PID <pid> /T /F` → Access denied

**中等完整性进程无法终止高完整性进程**，这是 Windows 的强制约束。

所以 `hyperv_host_exec` 在提权脚本内部用 `[PowerShell]::Create()` 起嵌套 runspace，`WaitOne(timeout)` 到点 `Stop()`——自己停自己。外层 launcher 的等待预算放宽到 `timeout + 30s`，保证它还在等时内层已经收尾。

`hyperv_exec` 不同：它只限制宿主侧等待，客机内的命令无法从宿主撤销，因此超时后命令可能继续在客机里跑完。

### 5.2 脚本内容走 Base64，不走拼接

用户脚本文本以 UTF-8 Base64 传入，在提权进程内解码后 `[ScriptBlock]::Create`。

不用 here-string 拼接的原因：一行以 `'@` 结尾的用户代码会提前终止 here-string；不用插值字符串的原因：中文、引号、`$` 都会被 PowerShell 解析规则改写。Base64 里没有元字符。

客机侧同理：命令与工作目录都以 Base64 传给 `Invoke-Command`。

---

## 6. 数据与日志

### 6.1 数据目录

`src/data/local-config.js` 的规则：

```
DATA_DIR 非空  →  resolve(expandHome(DATA_DIR))
DATA_DIR 为空  →  path.join(homedir(), '.mcp', 'data', 'dsh-ht-better-hyperv')
```

`DATA_DIR` **就是**数据目录本身，不再追加目录名；因此 `D:\McpData` 会直接得到 `D:\McpData\config.json` 与 `D:\McpData\logs\`。

`config.json` 是明文 JSON，用“临时文件 + rename”原子替换，进程内写入串行化。VM 名是用户自选的，可以含大写、空格、中文；空密码也必须是合法值。选择自有文件而不是 MCP 客户端的共享凭据库，就是为了不把这两类合法值变成限制。

### 6.2 日志记录什么、不记录什么

**记录**：虚拟机名、用户名、`hasPassword` 布尔、退出码、耗时、输出长度、工作目录、错误码、环境探测结果。

**不记录**：密码本身、命令正文（可能含密码）。

清除凭据是**静默且破坏性**的动作，因此 `VM_NOT_FOUND` 与 `AUTH_FAILED` 两条路径都会写 `WARN` 日志——“凭据为什么没了”是事后最需要回答的问题。

日志写入失败会被吞掉：日志问题不该让一次正常的虚拟机操作变成失败。

---

## 7. MCP 映射

工具定义通过 `src/server/tool-registry.js` 的 `ctx.tools.register()` 适配器原样收集：

- `parameters` → `inputSchema`，不经过 Zod 转换，客户端看到的 schema 就是工具模块里写的那份
- `description` → `description`
- `execute(args)` → `tools/call` 的处理器
- `output.render(args, value)` → `content` 数组。工具可以返回任意多个内容块：截图工具用它交
  一个 `text` 加一个 `image`，其余工具的 `render` 只返回一个 `text` 块，因此它们的返回结构
  与扩展前完全一致。没有 `render` 时退化为“把返回值包成一个 `text` 块”
- `isConcurrencySafe()` 决定走直接执行还是共享串行队列
- 抛出的 `HyperVError` → `{ isError: true, content: [{ type: 'text', text: "[CODE] message" }] }`
- 未知工具名 → JSON-RPC `InvalidParams`，符合 MCP 对协议错误的约定

工具注册在 server 启动时完成一次。即使本机没有 Hyper-V，12 个工具也都会出现，调用时返回 `HYPERV_UNAVAILABLE` 和具体环境提示——让模型能问“为什么不可用”，而不是发现工具静默消失。

---

## 8. 客户端精简环境下的两个变量

MCP 客户端（含 SDK 的 `StdioClientTransport`）只传递一小份环境变量白名单，其中缺两个 Windows 自带变量，两者都会让 Hyper-V 调用直接失败：

| 变量 | 缺失后果 | 补法 |
|---|---|---|
| `COMPUTERNAME` | `Get-VM` 主机名为 null，抛 `VirtualizationException: 值不能为 null。参数名: name` | `os.hostname()` |
| `PATHEXT` | PowerShell 无法把 `whoami` 解析成 `whoami.exe`，`whoami /groups` 返回空，管理员组判定读成 false | Windows 默认扩展名列表 |

`src/runtime.js` 的 `restoreClientEnvironment()` 在启动时补这两个值，已存在时不覆盖。两者都是 Windows 为交互式 shell 自己设置的值，因此这是还原而不是新增校验；补全之外没有加任何检查。`test/client-environment.test.js` 锁住这个行为。

---

## 9. 管理员组判定为什么用 `whoami /groups`

UAC 过滤令牌（Medium 完整性级别）下，`BUILTIN\Administrators` 以 deny-only 形式存在：`WindowsIdentity.Groups` **不包含** `S-1-5-32-544`，而 `whoami /groups` 仍然列出该 SID。

如果按 `WindowsIdentity.Groups` 判定，一台正常机器上的普通（未提权）会话会读成 `inAdminGroup=false`，于是三个前置检查全部生效，5 个工具直接抛 `ELEVATION_UNAVAILABLE`，从未尝试执行。

因此判定固定为匹配 `whoami /groups` 输出里的 SID（SID 跨语言稳定，组名是本地化的，不能匹配组名）。`test/preflight.test.js` 用源码级断言锁死这一点，并在真机上比对 `whoami /groups` 与 `detectEnvironment().inAdminGroup`。

---

## 10. 截图链路

`hyperv_vm_screenshot` 不走 PowerShell Direct。它取的是 Hyper-V **宿主侧**合成显卡的当前帧，
因此只需要虚拟机 `Running`，不需要客机系统、不需要凭证，也不会碰凭证清理逻辑：

```
提权 powershell.exe
  ├─ Get-VM                                   → 存在？Running？
  ├─ Msvm_VideoHead                           → 客机当前分辨率
  ├─ Msvm_SettingsDefineState（关联）
  │    → Msvm_VirtualSystemSettingData（Realized）  ← 截图接口要求的 TargetSystem
  ├─ GetVirtualSystemThumbnailImage(w, h)      → RGB565 原始字节
  └─ [IO.File]::WriteAllBytes($PixelPath)      → 像素直接落盘
Node
  ├─ RGB565 小端 → RGB888（位复制），按 region 裁剪
  ├─ node:zlib + 手写 chunk → PNG
  └─ 写 PNG、返回 text + image 内容块
```

### 10.1 三个接口细节

| 细节 | 不这么做的后果 |
|---|---|
| `TargetSystem` 必须是 `Msvm_VirtualSystemSettingData` 的引用 | 传 `Msvm_ComputerSystem` 只会得到一条看不出原因的参数错误 |
| 分辨率取 `Msvm_VideoHead`，`InstanceID` 是空字符串 | 按 `InstanceID` 关联永远匹配不到；实测该属性为空，因此优先用 `SystemName`（VM GUID），取不到且全局只有一条时直接用它 |
| `ImageData` 长度是 `宽×高×2 + 4` | 那 4 字节是尾部填充，不是像素；当成像素会得到多出来的杂点 |

### 10.2 为什么像素走文件而不是 JSON

4K 的 RGB565 是 `3840×2160×2 ≈ 16.6 MB`，base64 或 JSON 数组再放大一轮，结果文件和 Node 侧
解析各要付一次几十兆的开销。因此 PowerShell 只把**元数据**写进结果文件（宽、高、字节数），
像素用 `[IO.File]::WriteAllBytes` 直接落到临时文件，Node 用一次 `readFile` 读二进制。

临时像素文件放在本进程自己的 `mkdtemp` 目录里，与执行器的临时目录分开：执行器结束时会把
它自己的目录整体删掉，借不到。

### 10.3 为什么手写 PNG

需求只有“把一段 RGB 变成合法 PNG”，为此引入图形库会给一个 Hyper-V 工具凭空加一串无关的
传递依赖。`src/hyperv/png.js` 只实现 8 位真彩色、filter 0、非隔行这一种输出：IHDR/IDAT/IEND
三个块，CRC32 查表，压缩交给 `node:zlib`。

### 10.4 全黑图片是正常现象

增强会话（Enhanced Session Mode）连接期间、或没有任何基本会话连接时，Hyper-V 暴露出来的
帧缓冲是空的。客机显示器超时关闭时也一样——真机复现过：同一台虚拟机上直接取图得到
`2073600` 个像素里只有 2 个非黑，向客机按一次 `Shift` 唤醒后立刻变回完整桌面。

工具在 `looksBlack()`（非黑像素少于万分之一）命中时，会在文本结果里追加一条 `note:`，避免
调用方把它当成工具故障去排查。

### 10.5 region 与 savePath 的策略

- **region 越界一律报错**，不自动裁剪到边界。静默改小区域会返回一张“看起来正常、实际上
  不是调用方要的范围”的图，比直接失败更难发现。
- **savePath 不设目录限制**，但要求绝对路径：MCP server 的工作目录对调用方不可见，相对路径
  没有可靠基准，猜一个位置比报错更糟。
- 点名 `.png` 文件路径时按原路径写入（覆盖）；指向目录或没有扩展名的路径时生成
  `<VM名>-<yyyyMMdd-HHmmss>.png`，撞名加 `-1`、`-2` 序号，不覆盖。
- 默认目录是 `<dataDir>/screenshots/`，其中 `dataDir` 就来自 §6.1 的解析结果，代码里不出现
  任何用户主目录常量。

---

## 11. 鼠标、键盘与编排

输入走 Hyper-V 的合成设备，不走 PowerShell Direct。`hyperv_mouse` / `hyperv_keyboard` /
`hyperv_sequence` 最终都把动作编码成一段 PowerShell，交给同一个提权执行器：

```
提权 powershell.exe
  ├─ Get-VM                                   → 存在？Running？EnhancedSessionTransportType？
  ├─ Msvm_ComputerSystem（Name = VM GUID）
  │    ├─ Msvm_SystemDevice → Msvm_Keyboard / Msvm_SyntheticMouse / Msvm_VideoHead
  │    └─ 分辨率：VideoHead.CurrentHorizontalResolution / CurrentVerticalResolution
  ├─ Assert-Point                              → 越界抛 OUT_OF_RANGE:（映射 INVALID_ARGUMENT）
  ├─ 逐动作执行：SetAbsolutePosition / ClickButton / SetButtonState / SetScrollPosition /
  │               TypeText / PressKey / ReleaseKey / Start-Sleep /
  │               waitForChange（每 500ms 取帧 + C# 逐像素比较）/ 取帧落盘
  └─ 结果 JSON：steps[]、failedStep、finalFrame、failureFrame
Node
  └─ 失败帧 RGB565 → PNG（沿用截图工具的命名与默认目录）
```

### 11.1 设备必须按 VM 关联

`Get-CimInstance Msvm_SyntheticMouse | Select-Object -First 1` 只在单台虚拟机运行时碰巧正确。
两台同时运行时它会拿到另一台的设备。正确路径是从 `Msvm_ComputerSystem` 经
`Msvm_SystemDevice` 关联到具体设备类；兜底也只能按 `SystemName`（VM GUID）过滤。

这台机器上设备实例的 `InstanceID` 读出来是**空字符串**，不能当关联键；`SystemName` 等于
`Msvm_ComputerSystem.Name`，是可靠的那个。

### 11.2 增强会话会让输入静默丢失

合成鼠标键盘的事件只到得了基本会话。增强会话（RDP / HvSocket）会“调用成功但没反应”，所以
脚本先看 `Get-VM` 的 `EnhancedSessionTransportType`：`HvSocket` 直接失败；读不到时退回
“分辨率非 0 但整屏接近全黑”的嗅探，同样拒绝执行。

### 11.3 非 ASCII 文本必须走客机内的计划任务

`Msvm_Keyboard.TypeText` 只接受 ASCII。中文等文本改为在客机里建一个临时计划任务
（`LogonType = Interactive`），动作是 `powershell.exe -NoProfile -STA -EncodedCommand`——
**不能用 `-File`**：真机上它返回 `-196608` 且一行脚本都不执行。载荷备份原剪贴板、写入新
文本、`SendKeys '^v'`、再还原，最后由宿主删除任务与临时文件。

两个限制写在工具描述里：只备份与还原**文本**（图片/文件无法保留）；`SendKeys` 发给前台窗口，
更高完整性级别的前台窗口会被 UIPI 挡掉。

### 11.4 序列为什么要分段

每次提权调用都要启动一个 PowerShell 进程（2–6 秒）。序列把连续动作编进**同一段**脚本，
中间只有真正的动作耗时；唯一断点是含非 ASCII 的 `type`，它必须回到客机剪贴板那条路径。
`waitForChange` 也在客机侧轮询（每 500ms 一帧），否则每轮都要重启提权进程。

失败语义是“立刻停”：脚本在第一个失败动作后 `break`，抓一帧现场画面落盘，Node 把帧编码成
PNG，错误文本里带步号、动作类型与原因；`OUT_OF_RANGE:` → `INVALID_ARGUMENT`，
`NO_CHANGE:` → `TIMEOUT`。

---

## 12. 已知边界

| 项 | 影响 |
|---|---|
| `PersistentExecutor`（常驻提权管道） | 每次调用仍有 2–6 秒的进程启动开销 |
| 客机交互式执行（Session 1） | 所有客机命令跑在 Session 0，GUI 窗口用户看不见 |
| Linux 客机支持 | PowerShell Direct 支持 Linux，本工具只处理 Windows |
| OAuth / 多用户授权 | HTTP 只有静态 Bearer token，面向单一操作者 |
| 截图不受客机控制 | 增强会话或客机息屏时只能得到全黑图，工具无法把画面“点亮” |

真机验证过的场景与未验证的场景属于验收记录，不随仓库公开；自动化检查见 `.github/workflows/ci.yml`。
