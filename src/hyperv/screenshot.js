/**
 * 虚拟机屏幕截图：脚本生成、RGB565 解码、裁剪与文件命名。
 *
 * 截图链路和客机执行是两条完全不同的路：
 *
 *   - 客机执行走 PowerShell Direct，需要客机里有活系统、需要凭证；
 *   - 截图走 Hyper-V 宿主的合成显卡：`Msvm_VirtualSystemManagementService` 的
 *     `GetVirtualSystemThumbnailImage`，只需要虚拟机通电，不需要客机系统、不需要凭证。
 *
 * 三个必须记住的接口细节：
 *
 *   1. `TargetSystem` 必须是 `Msvm_VirtualSystemSettingData` 的引用，不是
 *      `Msvm_ComputerSystem`。传错类型只会得到一条看不出原因的参数错误。
 *   2. 尺寸来自 `Msvm_VideoHead` 的 `CurrentHorizontalResolution` /
 *      `CurrentVerticalResolution`。这台机器上该实例的 `InstanceID` 读出来是空字符串，
 *      不能当关联键；优先用 `SystemName`（虚拟机 GUID），取不到时若全局只有一条就用它。
 *   3. 返回的 `ImageData` 是 RGB565 小端、从上到下、每像素 2 字节、没有文件头，长度是
 *      `宽×高×2` 再加 4 字节尾部填充。那 4 字节是填充，不是像素，必须忽略。
 *
 * 本模块只做纯计算：不发命令、不写文件、不记日志。落盘与目录策略在工具层。
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import path from 'node:path'
import { Code, HyperVError } from './errors.js'

/** 截图脚本的执行预算。4K 取图加落盘明显慢于 1080p，但仍是秒级。 */
export const SCREENSHOT_TIMEOUT_MS = 60000

/**
 * `GetVirtualSystemThumbnailImage` 的返回码。
 *
 * 这些值来自 Hyper-V WMI 文档，跨语言稳定；32775 在真机上确实会出现（请求的尺寸超过客机
 * 当前分辨率时就会命中），所以它必须有一条能读懂的解释，而不是一个裸数字。
 */
const THUMBNAIL_RETURN_VALUES = {
  32768: 'Failed',
  32769: 'Access Denied',
  32770: 'Not Supported',
  32771: 'Status is unknown',
  32772: 'Timeout',
  32773: 'Invalid parameter',
  32774: 'System is in use',
  32775: 'Invalid state for this operation',
  32776: 'Incorrect data type',
  32777: 'System is not available',
  32778: 'Out of memory',
}

/** 把一个值转义成 PowerShell 单引号字面量。 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 生成“查虚拟机 → 读分辨率 → 取缩略图 → 原始像素落盘”的提权脚本。
 *
 * 原始像素直接写文件，不经过 JSON：4K 的 RGB565 有三十多兆，塞进结果文件会让提权进程的
 * 结果通道和 Node 侧的解析都白付一次几十兆的开销。结果文件里只放元数据。
 *
 * @param {{ vm: string, pixelPath: string }} input `pixelPath` 是宿主上的绝对路径
 * @returns {string} PowerShell 源码，必须由提权执行器运行
 */
export function buildScreenshotScript({ vm, pixelPath }) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$vmName = ${psQuote(vm)}
$PixelPath = ${psQuote(pixelPath)}
$ns = 'root\virtualization\v2'

$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) {
  [ordered]@{ ok = $false; reason = 'VM_NOT_FOUND' } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}
if ([string]$vm.State -ne 'Running') {
  [ordered]@{ ok = $false; reason = 'VM_NOT_RUNNING'; state = [string]$vm.State } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

# 分辨率就是客机当前的显示模式，由合成显卡的 Msvm_VideoHead 报告。
# 注意：这台机器上该实例的 InstanceID 是空字符串，不能拿它做关联键；SystemName 是虚拟机
# GUID，优先按它匹配。匹配不到时，若全局只有一条视频头，就认为就是它（只有通电的虚拟机
# 才会报告分辨率，正常单机场景下不会歧义）。
$vmId = [string]$vm.Id
$heads = @(Get-CimInstance -Namespace $ns -ClassName Msvm_VideoHead -ErrorAction SilentlyContinue)
$head = @($heads | Where-Object { [string]$_.SystemName -eq $vmId }) | Select-Object -First 1
if (-not $head -and $heads.Count -eq 1) { $head = $heads[0] }
if (-not $head) {
  [ordered]@{
    ok           = $false
    reason       = 'HYPERV_UNAVAILABLE'
    errorMessage = '无法确定该虚拟机的视频头（Msvm_VideoHead），因此读不到客机当前分辨率。'
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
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
  [ordered]@{
    ok           = $false
    reason       = 'HYPERV_UNAVAILABLE'
    errorMessage = "客机当前分辨率不可用（$width x $height）。"
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

# 截图接口的 TargetSystem 必须是 Msvm_VirtualSystemSettingData 的引用，不是 Msvm_ComputerSystem。
# 通过 Msvm_SettingsDefineState 关联取 Realized 的那一份设置数据。
$cimVm = Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "Name='$vmId'"
$settingData = @(
  Get-CimAssociatedInstance -InputObject $cimVm -Association Msvm_SettingsDefineState -ResultClassName Msvm_VirtualSystemSettingData -ErrorAction SilentlyContinue
) |
  Where-Object { [string]$_.VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized' } |
  Select-Object -First 1
if (-not $settingData) {
  [ordered]@{
    ok           = $false
    reason       = 'HYPERV_UNAVAILABLE'
    errorMessage = '找不到该虚拟机的 Msvm_VirtualSystemSettingData（Microsoft:Hyper-V:System:Realized），无法调用截图接口。'
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

$service = Get-CimInstance -Namespace $ns -ClassName Msvm_VirtualSystemManagementService
$thumb = Invoke-CimMethod -InputObject $service -MethodName GetVirtualSystemThumbnailImage -Arguments @{
  TargetSystem = [CimInstance]$settingData
  WidthPixels  = [uint16]$width
  HeightPixels = [uint16]$height
}

$returnValue = [int]$thumb.ReturnValue
if ($returnValue -ne 0) {
  [ordered]@{
    ok           = $false
    reason       = 'THUMBNAIL_FAILED'
    returnValue  = $returnValue
    width        = $width
    height       = $height
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

$bytes = [byte[]]$thumb.ImageData
if (-not $bytes -or $bytes.Length -eq 0) {
  [ordered]@{
    ok           = $false
    reason       = 'THUMBNAIL_FAILED'
    returnValue  = 0
    errorMessage = '截图接口返回成功，但没有任何像素数据。'
    width        = $width
    height       = $height
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

[IO.File]::WriteAllBytes($PixelPath, $bytes)

[ordered]@{ ok = $true; width = $width; height = $height; bytes = $bytes.Length } |
  ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * 把截图接口的返回码翻译成一句能读的失败说明。
 *
 * @param {unknown} returnValue
 */
export function describeThumbnailReturnValue(returnValue) {
  const value = Number(returnValue)
  const name = THUMBNAIL_RETURN_VALUES[value]
  if (!name) {
    return `Hyper-V 截图接口返回 ${Number.isFinite(value) ? value : String(returnValue)}，该返回码没有已知解释。`
  }
  if (value === 32775) {
    // 真机上确实会命中：请求的宽高超过客机当前分辨率（例如对 1080p 客机请求 3840x2160）
    // 就返回这个码，所以它必须有一条能读懂的说明，而不是一个裸数字。
    return 'Hyper-V 截图接口返回 32775（Invalid state for this operation）：该操作在虚拟机当前状态下无效。'
      + '最常见的原因是请求的截图尺寸超过了客机当前分辨率；虚拟机正在启动、关机、快照或迁移等过渡状态时也会出现。'
      + '请先用 hyperv_vm_list 确认虚拟机处于 Running，再重试。'
  }
  return `Hyper-V 截图接口返回 ${value}（${name}）。`
}

/**
 * 校验 region 的结构与自身取值，这一步不需要知道分辨率。
 *
 * 越界一律报错，绝不自动裁剪到边界：静默改小请求区域，会让调用方拿到一张“看起来对、其实
 * 不是自己要的范围”的图，这种错误比失败更难发现。
 *
 * @param {unknown} region
 * @returns {{ x1: number, y1: number, x2: number, y2: number } | null}
 */
export function parseRegion(region) {
  if (region === undefined || region === null) return null
  if (typeof region !== 'object' || Array.isArray(region)) {
    throw new HyperVError(Code.INVALID_ARGUMENT, '参数 region 必须是一个对象：{ x1, y1, x2, y2 }。')
  }

  const source = /** @type {Record<string, unknown>} */ (region)
  /** @type {Record<string, number>} */
  const box = {}
  for (const key of ['x1', 'y1', 'x2', 'y2']) {
    const value = source[key]
    if (!Number.isInteger(value)) {
      throw new HyperVError(
        Code.INVALID_ARGUMENT,
        `参数 region.${key} 必须是整数像素值，收到：${JSON.stringify(value)}。`,
      )
    }
    box[key] = /** @type {number} */ (value)
  }

  if (box.x1 < 0 || box.y1 < 0 || box.x2 < 0 || box.y2 < 0) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 region 不能为负：收到 x1=${box.x1}, y1=${box.y1}, x2=${box.x2}, y2=${box.y2}。`
      + '原点在左上角，坐标必须不小于 0。',
    )
  }
  if (box.x2 <= box.x1 || box.y2 <= box.y1) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 region 的右下角必须大于左上角：收到 x1=${box.x1}, y1=${box.y1}, x2=${box.x2}, y2=${box.y2}。`,
    )
  }

  return /** @type {{ x1: number, y1: number, x2: number, y2: number }} */ (box)
}

/**
 * 拿到分辨率之后再检查 region 是否落在画面内。
 *
 * @param {{ x1: number, y1: number, x2: number, y2: number }} region
 * @param {number} width 客机当前分辨率宽度
 * @param {number} height 客机当前分辨率高度
 */
export function checkRegionWithinResolution(region, width, height) {
  if (region.x2 > width || region.y2 > height) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 region 超出客机当前分辨率 ${width}x${height}：收到 x2=${region.x2}, y2=${region.y2}。`
      + '坐标以左上角为原点、按客机当前分辨率计算，越界不会被自动裁剪。',
    )
  }
  return region
}

/**
 * 把 RGB565 小端原始像素解码成 RGB888，并按 region 裁剪。
 *
 * 直接按裁剪区域解码，而不是先整幅解码再裁：4K 整幅 RGB 是 25 MB，多一份没有意义的副本。
 *
 * @param {Buffer} raw 截图接口返回的原始字节
 * @param {number} width 原始宽度
 * @param {number} height 原始高度
 * @param {{ x1: number, y1: number, x2: number, y2: number } | null} [region]
 * @returns {{ width: number, height: number, rgb: Buffer }}
 */
export function decodeRgb565(raw, width, height, region = null) {
  const needed = width * height * 2
  if (raw.length < needed) {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `截图数据不完整：${width}x${height} 至少需要 ${needed} 字节，实际只有 ${raw.length} 字节。`,
    )
  }

  const box = region ?? { x1: 0, y1: 0, x2: width, y2: height }
  const outWidth = box.x2 - box.x1
  const outHeight = box.y2 - box.y1
  const rgb = Buffer.allocUnsafe(outWidth * outHeight * 3)

  let out = 0
  for (let y = box.y1; y < box.y2; y += 1) {
    // 每行只走到需要的列，跳过的部分不读。
    let index = (y * width + box.x1) * 2
    for (let x = 0; x < outWidth; x += 1) {
      const value = raw[index] | (raw[index + 1] << 8)
      index += 2
      const r5 = (value >> 11) & 0x1f
      const g6 = (value >> 5) & 0x3f
      const b5 = value & 0x1f
      // 位复制而不是简单左移：5 位全 1 必须映射到 255，否则白色会变成 248。
      rgb[out] = (r5 << 3) | (r5 >> 2)
      rgb[out + 1] = (g6 << 2) | (g6 >> 4)
      rgb[out + 2] = (b5 << 3) | (b5 >> 2)
      out += 3
    }
  }

  return { width: outWidth, height: outHeight, rgb }
}

/**
 * 判断一帧是不是接近全黑。
 *
 * 增强会话期间、或没有任何基本会话连接时，Hyper-V 暴露出来的帧缓冲就是空的。这既不是
 * 工具故障，也不该让调用方自己去猜，所以结果里点明一句。阈值取万分之一：正常桌面不可能
 * 只有这么少的非黑像素，而黑帧里常带一两个未初始化像素，用“全零”判定会漏。
 *
 * @param {Buffer} rgb
 */
export function looksBlack(rgb) {
  const pixels = Math.floor(rgb.length / 3)
  if (pixels === 0) return true
  const budget = Math.max(1, Math.floor(pixels / 10000))
  let nonBlack = 0
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] !== 0 || rgb[i + 1] !== 0 || rgb[i + 2] !== 0) {
      nonBlack += 1
      if (nonBlack > budget) return false
    }
  }
  return true
}

/**
 * 把虚拟机名变成文件名里安全的一段。
 *
 * Windows 文件名不允许 `\ / : * ? " < > |`，空白在路径里也容易引起麻烦，一并换成下划线。
 * 这不是路径清洗（那要处理 `..` 和保留设备名），只是把 VM 名塞进文件名的必要替换。
 *
 * @param {string} name
 */
export function sanitizeVmName(name) {
  const replaced = String(name ?? '').replace(/[\\/:*?"<>|\s]/g, '_')
  return replaced.length > 0 ? replaced : 'vm'
}

/**
 * 文件名里的时间戳：`yyyyMMdd-HHmmss`，本地时间。
 *
 * @param {Date} date
 */
export function formatTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 生成默认文件名 `<VM名>-<yyyyMMdd-HHmmss>.png`。
 *
 * @param {string} vm
 * @param {Date} [date]
 */
export function screenshotFileName(vm, date = new Date()) {
  return `${sanitizeVmName(vm)}-${formatTimestamp(date)}.png`
}

/**
 * 默认截图目录：跟随数据目录，即 `<dataDir>/screenshots/`。
 *
 * 数据目录本身由 `data/local-config.js` 解析（`DATA_DIR` 优先），这里不重复那套逻辑，
 * 也不硬编码任何用户主目录。
 *
 * @param {string} dataDir
 */
export function screenshotDir(dataDir) {
  return join(String(dataDir), 'screenshots')
}

/**
 * 取路径的文件状态，不存在时返回 null。
 *
 * @param {string} target
 */
async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

/**
 * 在目录里挑一个还没被占用的文件名：同名已存在就加序号，绝不覆盖。
 *
 * @param {string} dir
 * @param {string} fileName
 */
async function uniqueFileName(dir, fileName) {
  const extension = path.extname(fileName)
  const base = fileName.slice(0, fileName.length - extension.length)
  for (let index = 0; index < 1000; index += 1) {
    const candidate = index === 0 ? fileName : `${base}-${index}${extension}`
    if (!(await statOrNull(path.join(dir, candidate)))) return candidate
  }
  throw new HyperVError(
    Code.GUEST_ERROR,
    `在 ${dir} 下无法生成不重复的文件名（已尝试 1000 次），请清理该目录或改用 savePath 指定文件。`,
  )
}

/**
 * 按 `savePath` 决定最终写哪个文件。
 *
 * 判断顺序：显式目录（结尾分隔符或已存在的目录）→ 点名 .png → 已存在但不是 .png 的文件 →
 * 无扩展名按目录 → 其它扩展名报错。
 *
 * 截图工具和序列工具（`hyperv_sequence` 的 `screenshot` 步骤）共用这一份规则，所以它住在
 * 能力层而不是某个工具里：两条路径写出来的文件名与默认目录必须完全一致。
 *
 * @param {{ savePath: string, dataDir: string, vm: string, now: Date }} input
 * @returns {Promise<string>} 绝对文件路径
 */
export async function resolveScreenshotTarget({ savePath, dataDir, vm, now }) {
  const fileName = screenshotFileName(vm, now)

  if (savePath.length === 0) {
    const dir = screenshotDir(dataDir)
    return path.join(dir, await uniqueFileName(dir, fileName))
  }

  // 相对路径没有可靠的基准目录（MCP server 的工作目录对调用方不可见），因此直接拒绝，
  // 而不是猜一个位置。
  if (!path.isAbsolute(savePath)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 savePath 必须是绝对路径，收到：${savePath}。`,
    )
  }

  const info = await statOrNull(savePath)
  if (/[\\/]$/.test(savePath) || info?.isDirectory()) {
    const dir = path.resolve(savePath)
    return path.join(dir, await uniqueFileName(dir, fileName))
  }

  const extension = path.extname(savePath).toLowerCase()
  if (extension === '.png') {
    // 调用方点名的文件就用它本身：返回的路径必须与请求一致，覆盖是这里的既定语义。
    return savePath
  }
  if (info) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 savePath 指向一个已存在的文件，但不是 .png：${savePath}。`,
    )
  }
  if (extension === '') {
    const dir = path.resolve(savePath)
    return path.join(dir, await uniqueFileName(dir, fileName))
  }
  throw new HyperVError(
    Code.INVALID_ARGUMENT,
    `参数 savePath 的扩展名必须是 .png（或指向目录），收到：${extension}。`,
  )
}
