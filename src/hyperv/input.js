/**
 * 客机输入（鼠标 / 键盘）：键码映射、坐标校验，以及提权输入脚本的生成。
 *
 * 输入和截图走的是同一类合成设备，但接口完全不同：
 *
 *   - 截图用 `Msvm_VirtualSystemManagementService.GetVirtualSystemThumbnailImage`；
 *   - 鼠标用 `Msvm_SyntheticMouse` 的 `SetAbsolutePosition` / `ClickButton` /
 *     `SetButtonState` / `SetScrollPosition`；
 *   - 键盘用 `Msvm_Keyboard` 的 `TypeText` / `PressKey` / `ReleaseKey`。
 *
 * 四个必须记住的事实，每一条都在真机上确认过：
 *
 *   1. **设备实例必须按虚拟机关联取得。** 对全局 `Msvm_SyntheticMouse` 取
 *      `Select-Object -First 1`，只在单台虚拟机运行时碰巧正确；两台同时运行时会拿到
 *      另一台的鼠标。正确路径是从 `Msvm_ComputerSystem` 经 `Msvm_SystemDevice` 关联，
 *      兜底也只能按 `SystemName`（虚拟机 GUID）过滤，绝不取全局第一条。
 *   2. 这台机器上设备实例的 `InstanceID` 读出来是空字符串，因此它不能当关联键；
 *      `SystemName` 是可靠的（等于 `Msvm_ComputerSystem.Name`）。
 *   3. 输入只对**基本会话**有效。增强会话期间画面走 RDP/HvSocket，合成鼠标键盘的事件
 *      到不了那个会话，调用会“成功但没反应”。`Get-VM` 的 `EnhancedSessionTransportType`
 *      在基本会话下是 `VMBus`、增强会话下是 `HvSocket`，这是可靠信号；读不到时退回
 *      “分辨率非 0 但整屏接近全黑”的嗅探。
 *   4. `SetAbsolutePosition` 的坐标是客机当前分辨率的像素坐标，左上角原点；越界在脚本
 *      里读回分辨率之后才判得了，因此坐标校验发生在脚本内部，并以 `OUT_OF_RANGE:` 前缀
 *      抛回上层。
 *
 * 本模块只做纯计算与字符串生成：不发命令、不写文件、不记日志。
 */
import { Code, HyperVError, classifyExecutionFailure } from './errors.js'

/** 一次输入脚本的执行预算。脚本里还可能包含等待与截图，因此给得比截图宽松。 */
export const INPUT_TIMEOUT_MS = 90000

/** 动作后的默认等待时间（毫秒）。 */
export const DEFAULT_SETTLE_MS = 250

/** `settleMs` 的上限：再长就应该显式用 `wait` / `hyperv_sequence` 表达。 */
export const MAX_SETTLE_MS = 60000

/** 单击次数上限。连点几十次不是“双击”，而是调用方该改用序列的迹象。 */
export const MAX_CLICK_COUNT = 20

/** 拖拽的中间点数：至少 4 个，这里取 5 个（含终点前的最后一个中间点）。 */
export const DRAG_INTERMEDIATE_POINTS = 5

/** `waitForChange` 的轮询间隔。 */
export const WAIT_FOR_CHANGE_POLL_MS = 500

/**
 * 鼠标按键下标。真机确认：1 = 左键，2 = 右键，3 = 中键。
 * 这是 `Msvm_SyntheticMouse` 的 `ButtonIndex` 约定，不是 Windows 的 VK 码。
 */
const BUTTON_INDEX = new Map([
  ['left', 1],
  ['right', 2],
  ['middle', 3],
])

/**
 * 具名键 → 虚拟键码（Windows VK）。
 *
 * 只收录稳定、与键盘布局无关的键。标点符号按键在 VK 层面是 OEM 码，布局相关，
 * 因此单独放在 `SYMBOL_CODES` 里，且只按美式布局映射，工具描述里写明了这一点。
 */
const NAMED_KEY_CODES = new Map([
  ['enter', 0x0d],
  ['return', 0x0d],
  ['esc', 0x1b],
  ['escape', 0x1b],
  ['tab', 0x09],
  ['space', 0x20],
  ['backspace', 0x08],
  ['delete', 0x2e],
  ['del', 0x2e],
  ['insert', 0x2d],
  ['ins', 0x2d],
  ['home', 0x24],
  ['end', 0x23],
  ['pageup', 0x21],
  ['pgup', 0x21],
  ['pagedown', 0x22],
  ['pgdn', 0x22],
  ['left', 0x25],
  ['arrowleft', 0x25],
  ['up', 0x26],
  ['arrowup', 0x26],
  ['right', 0x27],
  ['arrowright', 0x27],
  ['down', 0x28],
  ['arrowdown', 0x28],
  ['printscreen', 0x2c],
  ['pause', 0x13],
  ['capslock', 0x14],
  ['numlock', 0x90],
  ['scrolllock', 0x91],
  ['menu', 0x5d],
  ['apps', 0x5d],
  // 修饰键也能单独按：唤醒息屏的客机最常用的就是按一下 Shift（不输入任何字符）。
  ['shift', 0x10],
  ['ctrl', 0x11],
  ['control', 0x11],
  ['alt', 0x12],
  ['win', 0x5b],
])

/** 具名键的规范写法，用于输出与错误信息。 */
const CANONICAL_KEY_NAMES = new Map([
  [0x0d, 'Enter'],
  [0x1b, 'Esc'],
  [0x09, 'Tab'],
  [0x20, 'Space'],
  [0x08, 'Backspace'],
  [0x2e, 'Delete'],
  [0x2d, 'Insert'],
  [0x24, 'Home'],
  [0x23, 'End'],
  [0x21, 'PageUp'],
  [0x22, 'PageDown'],
  [0x25, 'Left'],
  [0x26, 'Up'],
  [0x27, 'Right'],
  [0x28, 'Down'],
])

/** F1–F12：0x70–0x7B。 */
for (let index = 1; index <= 12; index += 1) {
  NAMED_KEY_CODES.set(`f${index}`, 0x6f + index)
  CANONICAL_KEY_NAMES.set(0x6f + index, `F${index}`)
}

/**
 * 单字符标点 → VK。这些是 OEM 码，按美式布局给出。
 * 不是布局无关的承诺，工具描述里写明了这一点。
 */
const SYMBOL_CODES = new Map([
  ['-', 0xbd],
  ['=', 0xbb],
  [',', 0xbc],
  ['.', 0xbe],
  ['/', 0xbf],
  [';', 0xba],
  ["'", 0xde],
  ['[', 0xdb],
  [']', 0xdd],
  ['\\', 0xdc],
  ['`', 0xc0],
])

/** 修饰键（组合键里出现在 `+` 左边的部分）。 */
const MODIFIER_CODES = new Map([
  ['ctrl', 0x11],
  ['control', 0x11],
  ['shift', 0x10],
  ['alt', 0x12],
  ['win', 0x5b],
  ['meta', 0x5b],
  ['super', 0x5b],
])

/** 修饰键的规范写法。 */
const MODIFIER_NAMES = new Map([
  [0x11, 'Ctrl'],
  [0x10, 'Shift'],
  [0x12, 'Alt'],
  [0x5b, 'Win'],
])

/** 把一个值转义成 PowerShell 单引号字面量。 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 把一个普通值渲染成 PowerShell 字面量。
 *
 * 只处理动作描述里会出现的形状：数字、布尔、字符串、数组、有序字典。动作里的字符串
 * 全部是 ASCII（文本走 base64），因此不需要考虑编码。
 *
 * @param {unknown} value
 */
function psValue(value) {
  if (value === undefined || value === null) return '$null'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0'
  if (typeof value === 'boolean') return value ? '$true' : '$false'
  if (typeof value === 'string') return psQuote(value)
  if (Array.isArray(value)) return `@(${value.map((item) => psValue(item)).join(', ')})`
  if (typeof value === 'object') {
    const pairs = Object.entries(/** @type {Record<string, unknown>} */ (value))
      .filter(([, item]) => item !== undefined && item !== null)
      .map(([key, item]) => `${key} = ${psValue(item)}`)
    return `[ordered]@{ ${pairs.join('; ')} }`
  }
  return '$null'
}

/**
 * 参数校验：必须是整数。
 *
 * 输入类工具沿用 `INVALID_ARGUMENT`——它已经在错误码集合里，且“参数不合法”正是这些
 * 失败的含义；不新增错误码。
 *
 * @param {unknown} value
 * @param {string} field 面向调用方的参数名
 * @param {{ min?: number|null, max?: number|null }} [limits]
 */
export function requireInteger(value, field, limits = {}) {
  const { min = null, max = null } = limits
  if (!Number.isInteger(value)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 ${field} 必须是整数，收到：${JSON.stringify(value)}。`,
    )
  }
  if (min !== null && value < min) {
    throw new HyperVError(Code.INVALID_ARGUMENT, `参数 ${field} 不能小于 ${min}，收到 ${value}。`)
  }
  if (max !== null && value > max) {
    throw new HyperVError(Code.INVALID_ARGUMENT, `参数 ${field} 不能大于 ${max}，收到 ${value}。`)
  }
  return value
}

/**
 * 参数校验：可选整数，缺省时取回退值。
 *
 * @param {unknown} value
 * @param {string} field
 * @param {{ fallback: number, min?: number|null, max?: number|null }} options
 */
export function readInteger(value, field, options) {
  if (value === undefined || value === null) return options.fallback
  return requireInteger(value, field, { min: options.min, max: options.max })
}

/** `vm` 参数：必填、非空白。 */
export function requireVm(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name.length === 0) {
    throw new HyperVError(Code.INVALID_ARGUMENT, '参数 vm 不能为空。')
  }
  return name
}

/** `button` 参数：left / right / middle，默认 left。 */
export function parseButton(value) {
  if (value === undefined || value === null) return { name: 'left', index: BUTTON_INDEX.get('left') }
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!BUTTON_INDEX.has(name)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 button 只能是 left / right / middle，收到：${JSON.stringify(value)}。`,
    )
  }
  return { name, index: BUTTON_INDEX.get(name) }
}

/** `settleMs` 参数：默认 250，允许 0，上限 60000。 */
export function readSettleMs(value) {
  return readInteger(value, 'settleMs', { fallback: DEFAULT_SETTLE_MS, min: 0, max: MAX_SETTLE_MS })
}

/**
 * 校验并规范化一个具名键。
 *
 * @param {unknown} raw
 * @returns {{ code: number, name: string }}
 */
export function parseKeyName(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) {
    throw new HyperVError(Code.INVALID_ARGUMENT, '参数 key 不能为空。')
  }

  if (text.length === 1) {
    const upper = text.toUpperCase()
    if (upper >= 'A' && upper <= 'Z') return { code: upper.charCodeAt(0), name: upper }
    if (text >= '0' && text <= '9') return { code: text.charCodeAt(0), name: text }
    const symbol = SYMBOL_CODES.get(text)
    if (symbol !== undefined) return { code: symbol, name: text }
  }

  const named = NAMED_KEY_CODES.get(text.toLowerCase())
  if (named !== undefined) {
    return { code: named, name: CANONICAL_KEY_NAMES.get(named) ?? text }
  }

  throw new HyperVError(
    Code.INVALID_ARGUMENT,
    `参数 key 无法识别：${JSON.stringify(raw)}。`
    + '可用：Enter、Esc、Tab、Backspace、Delete、Insert、Home、End、PageUp、PageDown、'
    + '方向键（Left/Up/Right/Down）、Space、F1–F12、单个字母或数字、常见标点（美式布局）。',
  )
}

/**
 * 校验并规范化一个组合键，例如 `Ctrl+V`、`Ctrl+Shift+Esc`。
 *
 * 修饰键按书写顺序按下、逆序松开；重复出现的修饰键只按一次。
 *
 * @param {unknown} raw
 * @returns {{ keyCode: number, keyName: string, modifiers: number[], modifierNames: string[], text: string }}
 */
export function parseCombo(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) {
    throw new HyperVError(Code.INVALID_ARGUMENT, '参数 combo 不能为空。')
  }

  const parts = text.split('+').map((part) => part.trim())
  if (parts.some((part) => part.length === 0)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 combo 的格式不正确：${JSON.stringify(raw)}。示例：Ctrl+V、Ctrl+Shift+Esc。`,
    )
  }
  if (parts.length < 2) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 combo 至少需要一个修饰键加一个键，收到：${JSON.stringify(raw)}。示例：Ctrl+V。`,
    )
  }

  const modifiers = []
  const modifierNames = []
  for (const part of parts.slice(0, -1)) {
    const code = MODIFIER_CODES.get(part.toLowerCase())
    if (code === undefined) {
      throw new HyperVError(
        Code.INVALID_ARGUMENT,
        `参数 combo 里的 ${JSON.stringify(part)} 不是修饰键；可用 Ctrl、Shift、Alt、Win。`,
      )
    }
    if (modifiers.includes(code)) continue
    modifiers.push(code)
    modifierNames.push(MODIFIER_NAMES.get(code))
  }

  const key = parseKeyName(parts[parts.length - 1])
  if (MODIFIER_NAMES.has(key.code)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 combo 的最后一个键不能是修饰键本身，收到：${JSON.stringify(raw)}。`,
    )
  }

  return {
    keyCode: key.code,
    keyName: key.name,
    modifiers,
    modifierNames,
    text: [...modifierNames, key.name].join('+'),
  }
}

/**
 * 判断文本是否全部是 ASCII 可打印字符（外加制表符与换行）。
 *
 * `Msvm_Keyboard.TypeText` 只接受 ASCII 文本；任何非 ASCII 字符都必须走剪贴板注入，
 * 这条判断就是两条路径的分界。
 *
 * @param {string} text
 */
export function isAsciiText(text) {
  return typeof text === 'string' && /^[\t\r\n\x20-\x7e]*$/.test(text)
}

/**
 * 把 ASCII 文本拆成“打字段 + 回车/制表键”。
 *
 * `TypeText` 对换行的处理依赖客机与输入法状态，不可靠；把换行与制表符改成显式的
 * 按键动作，行为才是确定的。
 *
 * @param {string} text
 * @returns {Array<{ kind: 'type', text: string } | { kind: 'key', keyCode: number, keyName: string }>}
 */
export function splitAsciiText(text) {
  const segments = []
  let buffer = ''

  const flush = () => {
    if (buffer.length === 0) return
    segments.push({ kind: 'type', text: buffer })
    buffer = ''
  }

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\r') {
      // CRLF 只算一次回车；孤立的 CR 也当回车。
      flush()
      segments.push({ kind: 'key', keyCode: 0x0d, keyName: 'Enter' })
      if (text[index + 1] === '\n') index += 1
      continue
    }
    if (char === '\n') {
      flush()
      segments.push({ kind: 'key', keyCode: 0x0d, keyName: 'Enter' })
      continue
    }
    if (char === '\t') {
      flush()
      segments.push({ kind: 'key', keyCode: 0x09, keyName: 'Tab' })
      continue
    }
    buffer += char
  }
  flush()
  return segments
}

/**
 * 生成“查虚拟机 → 取本 VM 的输入设备 → 读分辨率 → 检查会话类型 → 顺序执行动作”的脚本。
 *
 * @param {{
 *   vm: string,
 *   actions: Array<Record<string, any>>,
 *   finalFramePath?: string,
 *   failureFramePath?: string,
 * }} input
 *   `finalFramePath`：全部动作成功后额外抓一帧原始像素写到这里（空串表示不要）。
 *   `failureFramePath`：任一动作失败时抓一帧写到这里（空串表示不要）。
 * @returns {string} PowerShell 源码，必须由提权执行器运行
 */
export function buildInputScript({ vm, actions, finalFramePath = '', failureFramePath = '' }) {
  const actionBlock = actions.length > 0
    ? actions.map((action) => `  ${psValue(action)}`).join('\n')
    : ''

  return String.raw`
$ErrorActionPreference = 'Stop'
$vmName = ${psQuote(vm)}
$ns = 'root\virtualization\v2'
$FinalFramePath = ${psQuote(finalFramePath)}
$FailureFramePath = ${psQuote(failureFramePath)}
$actions = @(
${actionBlock}
)

function Write-Failure {
  param([string]$Reason, [string]$Message)
  [ordered]@{ ok = $false; reason = $Reason; errorMessage = $Message } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) { Write-Failure 'VM_NOT_FOUND' "找不到名为 $vmName 的虚拟机。" }
if ([string]$vm.State -ne 'Running') {
  Write-Failure 'VM_NOT_RUNNING' ("当前状态是 " + [string]$vm.State + "，只有 Running 的虚拟机才有可输入的会话。")
}

$vmId = [string]$vm.Id
$cimVm = Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "Name='$vmId'" -ErrorAction SilentlyContinue
if (-not $cimVm) {
  Write-Failure 'HYPERV_UNAVAILABLE' "找不到虚拟机的 Msvm_ComputerSystem 实例（Name=$vmId）。"
}

# 按 VM 关联合成设备。这是多台虚拟机同时运行时唯一正确的取法：
# 全局 Msvm_SyntheticMouse / Msvm_Keyboard 里可能有别的机器的设备。
#
# 兜底也只能按 SystemName（虚拟机 GUID）过滤；绝不 Select-Object -First 1 全局第一条。
# 这台机器上设备实例的 InstanceID 是空字符串，因此它不能作为关联键。
function Get-VmDevice {
  param([string]$ClassName)
  $device = @(
    Get-CimAssociatedInstance -InputObject $script:cimVm -Association Msvm_SystemDevice -ResultClassName $ClassName -ErrorAction SilentlyContinue
  ) | Where-Object { [string]$_.SystemName -eq $script:vmId } | Select-Object -First 1
  if (-not $device) {
    $device = @(
      Get-CimInstance -Namespace $script:ns -ClassName $ClassName -ErrorAction SilentlyContinue |
        Where-Object { [string]$_.SystemName -eq $script:vmId }
    ) | Select-Object -First 1
  }
  return $device
}

$keyboard = Get-VmDevice 'Msvm_Keyboard'
$mouse = Get-VmDevice 'Msvm_SyntheticMouse'
$head = Get-VmDevice 'Msvm_VideoHead'

if (-not $keyboard) {
  Write-Failure 'HYPERV_UNAVAILABLE' "无法按虚拟机关联到 Msvm_Keyboard（$vmName）。客机可能尚未完全启动，或集成服务未就绪。"
}
if (-not $mouse) {
  Write-Failure 'HYPERV_UNAVAILABLE' "无法按虚拟机关联到 Msvm_SyntheticMouse（$vmName）。客机可能尚未完全启动，或集成服务未就绪。"
}
if (-not $head) {
  Write-Failure 'HYPERV_UNAVAILABLE' "无法确定该虚拟机的视频头（Msvm_VideoHead），因此读不到客机当前分辨率。"
}

$width = 0
$height = 0
try {
  $width = [int]$head.CurrentHorizontalResolution
  $height = [int]$head.CurrentVerticalResolution
} catch {
  $width = 0
  $height = 0
}
if ($width -le 0 -or $height -le 0) {
  Write-Failure 'HYPERV_UNAVAILABLE' "客机当前分辨率不可用（$width x $height），无法校验输入坐标。"
}

# 会话类型。基本会话下合成鼠标键盘的事件才到得了客机桌面；增强会话（HvSocket）走
# RDP 直通，事件会静默丢失，因此必须明确报错，而不是“成功但没反应”。
$transport = ''
try { $transport = [string]$vm.EnhancedSessionTransportType } catch { $transport = '' }
$sessionKind = 'basic'
if ($transport -eq 'HvSocket') {
  Write-Failure 'ENHANCED_SESSION' "虚拟机 $vmName 当前处于增强会话（EnhancedSessionTransportType=HvSocket）。增强会话期间鼠标键盘事件到不了客机桌面，本工具拒绝执行以避免返回一个没有效果的成功。请断开增强会话连接（vmconnect 里切回基本会话）后重试。"
}

$frameService = $null
$frameTarget = $null
$diffReady = $false

function Get-Frame {
  param([int]$FrameWidth, [int]$FrameHeight)
  if ($null -eq $script:frameService) {
    $script:frameService = Get-CimInstance -Namespace $script:ns -ClassName Msvm_VirtualSystemManagementService
    $script:frameTarget = @(
      Get-CimAssociatedInstance -InputObject $script:cimVm -Association Msvm_SettingsDefineState -ResultClassName Msvm_VirtualSystemSettingData -ErrorAction SilentlyContinue
    ) | Where-Object { [string]$_.VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized' } | Select-Object -First 1
    if (-not $script:frameTarget) {
      throw 'NO_SETTING_DATA:找不到该虚拟机的 Msvm_VirtualSystemSettingData（Microsoft:Hyper-V:System:Realized），无法截图。'
    }
  }
  $thumb = Invoke-CimMethod -InputObject $script:frameService -MethodName GetVirtualSystemThumbnailImage -Arguments @{
    TargetSystem = [CimInstance]$script:frameTarget
    WidthPixels  = [uint16]$FrameWidth
    HeightPixels = [uint16]$FrameHeight
  }
  $returnValue = [int]$thumb.ReturnValue
  if ($returnValue -ne 0) { throw "THUMBNAIL_FAILED:$returnValue" }
  $bytes = [byte[]]$thumb.ImageData
  if (-not $bytes -or $bytes.Length -eq 0) { throw 'THUMBNAIL_FAILED:0' }
  return ,$bytes
}

# 像素比较与“接近全黑”判定用 C# 实现：1920x1080 是 200 多万个像素，纯 PowerShell 循环
# 每次要好几秒，会让 waitForChange 的 500ms 轮询失去意义。
function Initialize-PixelHelper {
  if ($script:diffReady) { return }
  Add-Type -TypeDefinition @'
using System;
public static class MsvmPixelDiff {
  public static int CountChanged(byte[] a, byte[] b, int width, int x1, int y1, int x2, int y2) {
    int changed = 0;
    for (int y = y1; y < y2; y++) {
      int start = (y * width + x1) * 2;
      int end = (y * width + x2) * 2;
      for (int i = start; i < end; i += 2) {
        if (a[i] != b[i] || a[i + 1] != b[i + 1]) { changed += 1; }
      }
    }
    return changed;
  }

  public static int CountNonBlack(byte[] frame, int width, int height) {
    int total = width * height;
    int nonBlack = 0;
    for (int i = 0; i < total * 2; i += 2) {
      if (frame[i] != 0 || frame[i + 1] != 0) { nonBlack += 1; }
    }
    return nonBlack;
  }
}
'@
  $script:diffReady = $true
}

function Get-DiffCount {
  param([byte[]]$Before, [byte[]]$After, [int]$X1, [int]$Y1, [int]$X2, [int]$Y2)
  Initialize-PixelHelper
  return [MsvmPixelDiff]::CountChanged($Before, $After, $script:width, $X1, $Y1, $X2, $Y2)
}

if ($transport -ne 'VMBus') {
  # 读不到传输类型时的兜底嗅探：分辨率非 0（说明视频头在报告）但整屏接近全黑，
  # 说明画面根本没走合成显卡，输入大概率也到不了——按可疑处理并明确报错。
  try {
    $probe = Get-Frame $width $height
    Initialize-PixelHelper
    $nonBlack = [MsvmPixelDiff]::CountNonBlack($probe, $width, $height)
    $budget = [math]::Max(1, [int]($width * $height / 10000))
    if ($nonBlack -le $budget) {
      Write-Failure 'ENHANCED_SESSION_SUSPECT' "虚拟机 $vmName 的分辨率是 $width x $height，但整屏接近全黑（非黑像素 $nonBlack 个，阈值 $budget）。这通常意味着增强会话正在连接、或没有任何基本会话连接，此时合成鼠标键盘的事件到不了客机。"
    }
    $sessionKind = 'unknown'
  } catch {
    $sessionKind = 'unknown'
  }
}

function Assert-Point {
  param($X, $Y)
  if ($X -lt 0 -or $X -ge $script:width -or $Y -lt 0 -or $Y -ge $script:height) {
    throw "OUT_OF_RANGE:x=$X,y=$Y,width=$($script:width),height=$($script:height)"
  }
}

$stepResults = @()
$failedStep = $null
$finalFrameCaptured = $false
$finalFrameError = ''
$failureFrameCaptured = $false
$failureFrameError = ''
$startedAt = Get-Date

foreach ($action in $actions) {
  $stepStarted = Get-Date
  $detail = ''
  try {
    switch ([string]$action.kind) {
      'move' {
        Assert-Point $action.x $action.y
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{
          HorizontalPosition = [int32]$action.x
          VerticalPosition   = [int32]$action.y
        }
        $detail = "x=$($action.x),y=$($action.y)"
      }
      'click' {
        Assert-Point $action.x $action.y
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{
          HorizontalPosition = [int32]$action.x
          VerticalPosition   = [int32]$action.y
        }
        Start-Sleep -Milliseconds 80
        for ($n = 1; $n -le [int]$action.count; $n++) {
          if ($n -gt 1) { Start-Sleep -Milliseconds 100 }
          $null = Invoke-CimMethod -InputObject $mouse -MethodName ClickButton -Arguments @{ ButtonIndex = [uint32]$action.button }
        }
        $detail = "x=$($action.x),y=$($action.y),count=$($action.count)"
      }
      'drag' {
        Assert-Point $action.x $action.y
        Assert-Point $action.toX $action.toY
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{
          HorizontalPosition = [int32]$action.x
          VerticalPosition   = [int32]$action.y
        }
        Start-Sleep -Milliseconds 120
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetButtonState -Arguments @{
          ButtonIndex = [uint32]$action.button
          IsDown      = $true
        }
        # 中间点：从起点线性插值到终点，最后一个中间点就是终点，停在那里再松开。
        for ($i = 1; $i -le ${DRAG_INTERMEDIATE_POINTS}; $i++) {
          $px = [int][math]::Round($action.x + ($action.toX - $action.x) * $i / ${DRAG_INTERMEDIATE_POINTS})
          $py = [int][math]::Round($action.y + ($action.toY - $action.y) * $i / ${DRAG_INTERMEDIATE_POINTS})
          $null = Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{
            HorizontalPosition = [int32]$px
            VerticalPosition   = [int32]$py
          }
          Start-Sleep -Milliseconds 40
        }
        Start-Sleep -Milliseconds 120
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetButtonState -Arguments @{
          ButtonIndex = [uint32]$action.button
          IsDown      = $false
        }
        $detail = "from=$($action.x),$($action.y),to=$($action.toX),$($action.toY)"
      }
      'scroll' {
        Assert-Point $action.x $action.y
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{
          HorizontalPosition = [int32]$action.x
          VerticalPosition   = [int32]$action.y
        }
        Start-Sleep -Milliseconds 80
        $null = Invoke-CimMethod -InputObject $mouse -MethodName SetScrollPosition -Arguments @{ ScrollPositionDelta = [int32]$action.delta }
        $detail = "x=$($action.x),y=$($action.y),delta=$($action.delta)"
      }
      'type' {
        $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$action.textB64))
        $null = Invoke-CimMethod -InputObject $keyboard -MethodName TypeText -Arguments @{ AsciiText = $text }
        $detail = "chars=$($text.Length)"
      }
      'key' {
        $null = Invoke-CimMethod -InputObject $keyboard -MethodName PressKey -Arguments @{ KeyCode = [uint32]$action.keyCode }
        Start-Sleep -Milliseconds 60
        $null = Invoke-CimMethod -InputObject $keyboard -MethodName ReleaseKey -Arguments @{ KeyCode = [uint32]$action.keyCode }
        $detail = "key=$($action.keyName)"
      }
      'combo' {
        foreach ($modifier in $action.modifiers) {
          $null = Invoke-CimMethod -InputObject $keyboard -MethodName PressKey -Arguments @{ KeyCode = [uint32]$modifier }
          Start-Sleep -Milliseconds 30
        }
        $null = Invoke-CimMethod -InputObject $keyboard -MethodName PressKey -Arguments @{ KeyCode = [uint32]$action.keyCode }
        Start-Sleep -Milliseconds 60
        $null = Invoke-CimMethod -InputObject $keyboard -MethodName ReleaseKey -Arguments @{ KeyCode = [uint32]$action.keyCode }
        for ($i = $action.modifiers.Count - 1; $i -ge 0; $i--) {
          Start-Sleep -Milliseconds 30
          $null = Invoke-CimMethod -InputObject $keyboard -MethodName ReleaseKey -Arguments @{ KeyCode = [uint32]$action.modifiers[$i] }
        }
        $detail = "combo=$($action.comboText)"
      }
      'wait' {
        Start-Sleep -Milliseconds ([int]$action.ms)
        $detail = "ms=$($action.ms)"
      }
      'waitForChange' {
        $x1 = [int]$action.rx1
        $y1 = [int]$action.ry1
        $x2 = [int]$action.rx2
        $y2 = [int]$action.ry2
        # 负值表示“到画面边缘”：Node 侧不知道分辨率，无法提前填上右下角。
        if ($x2 -lt 0) { $x2 = $script:width }
        if ($y2 -lt 0) { $y2 = $script:height }
        if ($x1 -lt 0 -or $y1 -lt 0 -or $x2 -gt $script:width -or $y2 -gt $script:height -or $x2 -le $x1 -or $y2 -le $y1) {
          throw "OUT_OF_RANGE:region=$x1,$y1,$x2,$y2,width=$($script:width),height=$($script:height)"
        }
        $baseline = Get-Frame $script:width $script:height
        $deadline = (Get-Date).AddMilliseconds([int]$action.timeoutMs)
        $totalPixels = [double](($x2 - $x1) * ($y2 - $y1))
        $ratio = 0.0
        $changed = $false
        while ((Get-Date) -lt $deadline) {
          Start-Sleep -Milliseconds ${WAIT_FOR_CHANGE_POLL_MS}
          $current = Get-Frame $script:width $script:height
          $diff = Get-DiffCount $baseline $current $x1 $y1 $x2 $y2
          $ratio = [double]$diff / $totalPixels
          if ($ratio -gt [double]$action.threshold) { $changed = $true; break }
        }
        if (-not $changed) {
          throw ('NO_CHANGE:timeoutMs=' + $action.timeoutMs + ',threshold=' + $action.threshold + ',lastRatio=' + [math]::Round($ratio, 6))
        }
        $detail = "ratio=$([math]::Round($ratio, 6))"
      }
      'screenshot' {
        $bytes = Get-Frame $script:width $script:height
        [IO.File]::WriteAllBytes([string]$action.framePath, $bytes)
        $detail = "path=$($action.framePath)"
      }
      default {
        throw ("UNKNOWN_ACTION:" + [string]$action.kind)
      }
    }
    $stepResults += [ordered]@{
      step      = [int]$action.step
      kind      = [string]$action.kind
      ok        = $true
      elapsedMs = [int]((Get-Date) - $stepStarted).TotalMilliseconds
      detail    = $detail
    }
  } catch {
    $failedStep = [ordered]@{
      step      = [int]$action.step
      kind      = [string]$action.kind
      reason    = [string]$_.Exception.Message
      elapsedMs = [int]((Get-Date) - $stepStarted).TotalMilliseconds
    }
    # 现场截图：失败发生在动作之后，这一帧就是“停在这一步”的真实画面。
    if ($FailureFramePath) {
      try {
        $bytes = Get-Frame $script:width $script:height
        [IO.File]::WriteAllBytes([string]$FailureFramePath, $bytes)
        $failureFrameCaptured = $true
      } catch {
        $failureFrameError = [string]$_.Exception.Message
      }
    }
    break
  }
  if ([int]$action.settleMs -gt 0) { Start-Sleep -Milliseconds ([int]$action.settleMs) }
}

if ($null -eq $failedStep -and $FinalFramePath) {
  try {
    $bytes = Get-Frame $script:width $script:height
    [IO.File]::WriteAllBytes([string]$FinalFramePath, $bytes)
    $finalFrameCaptured = $true
  } catch {
    $finalFrameError = [string]$_.Exception.Message
  }
}

[ordered]@{
  ok                 = ($null -eq $failedStep)
  width              = $width
  height             = $height
  transport          = $transport
  session            = $sessionKind
  steps              = $stepResults
  failedStep         = $failedStep
  finalFrame         = $(if ($finalFrameCaptured) { $FinalFramePath } else { $null })
  finalFrameError    = $finalFrameError
  failureFrame       = $(if ($failureFrameCaptured) { $FailureFramePath } else { $null })
  failureFrameError  = $failureFrameError
  elapsedMs          = [int]((Get-Date) - $startedAt).TotalMilliseconds
} | ConvertTo-Json -Compress -Depth 8 | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * 脚本把“做不到”的原因写成结构化的 reason；这里把它翻成面向调用方的错误。
 *
 * 只有脚本级别的失败会走到这里（动作级失败由 `throwActionFailure` 处理）。
 *
 * @param {any} data 执行器返回的结果 JSON
 * @param {string} vm
 * @returns {never}
 */
export function throwInputScriptFailure(data, vm) {
  const reason = data?.reason
  if (reason === 'VM_NOT_FOUND') {
    throw new HyperVError(
      Code.VM_NOT_FOUND,
      `找不到名为 ${vm} 的虚拟机。请用 hyperv_vm_list 确认名称。`,
    )
  }
  if (reason === 'VM_NOT_RUNNING') {
    throw new HyperVError(
      Code.VM_NOT_RUNNING,
      `虚拟机 ${vm} 当前状态是 ${data?.errorMessage ?? '未知'}。只有 Running 的虚拟机才有可输入的会话。`,
    )
  }
  if (reason === 'ENHANCED_SESSION') {
    throw new HyperVError(Code.GUEST_ERROR, String(data?.errorMessage ?? '检测到增强会话，已拒绝执行输入。'))
  }
  if (reason === 'ENHANCED_SESSION_SUSPECT') {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `${String(data?.errorMessage ?? '画面接近全黑，疑似增强会话。')}`
      + '增强会话期间鼠标键盘事件到不了客机桌面，因此这里按失败返回，而不是执行一个没有效果的动作。',
    )
  }
  if (reason === 'HYPERV_UNAVAILABLE') {
    throw new HyperVError(
      Code.HYPERV_UNAVAILABLE,
      String(data?.errorMessage ?? `无法读取 ${vm} 的输入设备或分辨率。`),
    )
  }
  throw new HyperVError(
    Code.GUEST_ERROR,
    String(data?.errorMessage ?? `在 ${vm} 上执行输入脚本失败，未获得错误详情。`),
  )
}

/**
 * 把动作级失败翻译成错误码。
 *
 * 前缀由脚本写入：`OUT_OF_RANGE:`（坐标/区域越界）、`NO_CHANGE:`（waitForChange 超时）、
 * `THUMBNAIL_FAILED:`（截图接口返回非 0）、`NO_SETTING_DATA:`（找不到设置数据）。
 *
 * @param {string} reason 脚本返回的失败原因原文
 * @returns {'INVALID_ARGUMENT'|'TIMEOUT'|'GUEST_ERROR'|'HYPERV_UNAVAILABLE'}
 */
export function classifyActionFailure(reason) {
  const text = String(reason ?? '')
  if (text.startsWith('OUT_OF_RANGE:')) return Code.INVALID_ARGUMENT
  if (text.startsWith('NO_CHANGE:')) return Code.TIMEOUT
  if (text.startsWith('NO_SETTING_DATA:')) return Code.HYPERV_UNAVAILABLE
  return Code.GUEST_ERROR
}

/**
 * 把 `OUT_OF_RANGE:` 原文变成一句能读的话。
 *
 * @param {string} reason
 */
export function describeOutOfRange(reason) {
  const text = String(reason ?? '')
  const match = /^OUT_OF_RANGE:(.*)$/.exec(text)
  return match ? match[1] : text
}

/**
 * 估算一次输入脚本需要多少时间预算，供序列工具使用。
 */
export function estimateInputTimeoutMs(actions, { base = 15000, perAction = 1500, perFrame = 3000 } = {}) {
  let total = base
  for (const action of actions) {
    total += perAction
    total += Number.isFinite(action.settleMs) ? action.settleMs : 0
    if (action.kind === 'wait') total += action.ms ?? 0
    if (action.kind === 'waitForChange') total += action.timeoutMs ?? 0
    if (action.kind === 'waitForChange' || action.kind === 'screenshot') total += perFrame
  }
  return Math.min(600000, Math.max(20000, Math.round(total)))
}

/**
 * 把脚本返回的步骤级失败翻译成面向调用方的错误。
 *
 * 与 `throwInputScriptFailure`（脚本级前置失败）分开：这一步已经拿到分辨率，因此能把
 * 合法的取值范围写进消息里。
 *
 * @param {any} failed `data.failedStep`
 * @param {{ vm: string, width?: number, height?: number, stepLabel?: string }} context
 * @returns {never}
 */
export function throwActionFailure(failed, { vm, width, height, stepLabel = '' }) {
  const reason = String(failed?.reason ?? '')
  const code = classifyActionFailure(reason)
  const where = stepLabel.length > 0 ? `${stepLabel}（${failed?.kind ?? '动作'}）` : String(failed?.kind ?? '动作')

  if (code === Code.INVALID_ARGUMENT) {
    const bounds = Number.isInteger(width) && Number.isInteger(height)
      ? `坐标原点在客机画面左上角，x 取值 0..${width - 1}、y 取值 0..${height - 1}（当前分辨率 ${width}x${height}）。`
      : '坐标原点在客机画面左上角，按客机当前分辨率计算。'
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `${where} 越界：${describeOutOfRange(reason)}。${bounds}`,
    )
  }
  if (code === Code.TIMEOUT) {
    throw new HyperVError(
      Code.TIMEOUT,
      `${where} 失败：等待画面变化超时。${reason.startsWith('NO_CHANGE:') ? reason.slice('NO_CHANGE:'.length) : reason}。`
      + '可以放大 timeoutMs、放宽 threshold，或先用 hyperv_vm_screenshot 确认画面是否真的会变。',
    )
  }
  if (code === Code.HYPERV_UNAVAILABLE) {
    throw new HyperVError(Code.HYPERV_UNAVAILABLE, `${where} 失败：${reason}`)
  }
  throw new HyperVError(Code.GUEST_ERROR, `${where} 在 ${vm} 上失败：${reason}`)
}

/**
 * 跑一段输入脚本，并把失败映射成错误；成功时返回脚本写回的结构化结果。
 *
 * @param {{ run: (body: string, options?: any) => Promise<any> }} executor
 * @param {{ vm: string, actions: Array<Record<string, any>>, finalFramePath?: string,
 *           failureFramePath?: string, timeoutMs?: number }} input
 * @returns {Promise<any>}
 */
export async function runInputScript(executor, input) {
  const { vm, actions, finalFramePath = '', failureFramePath = '', timeoutMs = INPUT_TIMEOUT_MS } = input
  const outcome = await executor.run(
    buildInputScript({ vm, actions, finalFramePath, failureFramePath }),
    { timeoutMs },
  )

  // 闸门自己写了结构化的 reason：虚拟机不存在、没在运行、增强会话等，它比异常文本更具体。
  if (outcome.data?.reason) throwInputScriptFailure(outcome.data, vm)

  // 步骤级失败要先于通用分类处理：此时脚本是“有结果地失败”，failedStep 里的原因
  // 比 classifyExecutionFailure 能给出的任何文本都精确。
  if (outcome.data?.failedStep) {
    throwActionFailure(outcome.data.failedStep, {
      vm,
      width: Number(outcome.data?.width),
      height: Number(outcome.data?.height),
    })
  }

  const failure = classifyExecutionFailure(outcome, { vm })
  if (failure) throw failure

  return outcome.data
}
