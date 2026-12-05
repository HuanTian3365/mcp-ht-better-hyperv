/**
 * 环境自检。
 *
 * 本 server 只能操作它碰巧运行在其上的那台机器，因此这里不允许有任何假设：PowerShell
 * 的位置与版本、UAC 行为、组成员资格、Hyper-V 是否存在，全部在运行时探测。
 *
 * 一切判断都用与语言无关的信号：SID、枚举值、注册表数值、.NET 类型名。任何决策都不会
 * 依据本地化的消息文本。
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { runPowerShell } from './ps.js'

/**
 * 定位一个 PowerShell 可执行文件，优先 Windows PowerShell。
 *
 * 这个偏好是有意的，不是顺手写的：`Hyper-V` 模块是 Windows PowerShell 模块，在 PowerShell 7
 * 下它经 WinPSCompatSession 加载，而 `Invoke-Command -VMName`（PowerShell Direct）走这条路
 * 会多一层不确定性。所以 pwsh 只是回退方案，且用到它时会告知调用方。
 *
 * @returns {{ path: string, kind: 'windows-powershell'|'pwsh' }|null}
 */
export function findPowerShell() {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const candidates = [
    { p: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), kind: 'windows-powershell' },
    { p: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', kind: 'pwsh' },
    { p: 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe', kind: 'pwsh' },
  ]
  for (const c of candidates) {
    if (existsSync(c.p)) return { path: c.p, kind: c.kind }
  }

  // 最后一招：PATH 上 `pwsh` 实际指向什么。用 where.exe 而不是 shell 解析，避免依赖 shell。
  const probe = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const firstLine = (probe.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  if (firstLine && existsSync(firstLine)) return { path: firstLine, kind: 'pwsh' }

  return null
}

// 一次探测把所有需要的信号收成一个 JSON，避免为每项检查各起一个 PowerShell 进程。
const DETECT_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$o = [ordered]@{}
$o.pwshEdition  = $PSVersionTable.PSEdition
$o.pwshVersion  = $PSVersionTable.PSVersion.ToString()
$o.uiCulture    = (Get-UICulture).Name

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
$o.elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# S-1-5-32-544 就是 BUILTIN\Administrators。SID 跨语言稳定，组名却是本地化的，
# 因此只能匹配 SID，绝不能拿组名做比较。
$groups = (whoami /groups) -join [Environment]::NewLine
$o.inAdminGroup = [bool]($groups -match 'S-1-5-32-544')

$o.hypervService = [bool](Get-Service vmms -ErrorAction SilentlyContinue)
$o.hasGetVM      = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue)

# 本进程处在哪个会话，决定了 UAC 界面到底有没有机会显示出来。
# Session 0 是非交互的服务会话；交互用户位于 >= 1 的会话。
$o.sessionId       = (Get-Process -Id $PID).SessionId
$o.userInteractive = [Environment]::UserInteractive

$lsa = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$o.enableLUA    = (Get-ItemProperty $lsa -Name EnableLUA              -ErrorAction SilentlyContinue).EnableLUA
$o.uacConsent   = (Get-ItemProperty $lsa -Name ConsentPromptBehaviorAdmin -ErrorAction SilentlyContinue).ConsentPromptBehaviorAdmin

$o | ConvertTo-Json -Compress
`

/**
 * 环境探测结果。
 *
 * @typedef {Object} EnvironmentReport
 * @property {string}  powershellPath
 * @property {'windows-powershell'|'pwsh'} powershellKind
 * @property {string}  powershellEdition
 * @property {string}  powershellVersion
 * @property {string}  uiCulture
 * @property {boolean} elevated            当前令牌是否已经提权
 * @property {boolean} inAdminGroup        用户是否本地管理员（即使令牌已被 UAC 过滤）
 * @property {boolean} hypervAvailable     vmms 服务存在且 Get-VM 可用
 * @property {boolean} hypervServicePresent
 * @property {boolean} hasGetVm
 * @property {number|null} uacConsent       ConsentPromptBehaviorAdmin，未设置时为 null
 * @property {boolean} uacEnabled
 * @property {boolean} silentElevationPossible
 * @property {number|null} sessionId       本进程的 Windows 会话号；0 表示没有桌面
 * @property {boolean} userInteractive     本进程是否有可用的交互桌面
 * @property {string[]} notes              面向人的诊断说明，已经是中文
 */

/**
 * 探测当前机器。
 * @returns {EnvironmentReport}
 */
export function detectEnvironment() {
  const ps = findPowerShell()
  if (!ps) {
    return {
      powershellPath: '',
      powershellKind: 'windows-powershell',
      powershellEdition: '',
      powershellVersion: '',
      uiCulture: '',
      elevated: false,
      inAdminGroup: false,
      hypervAvailable: false,
      hypervServicePresent: false,
      hasGetVm: false,
      uacConsent: null,
      uacEnabled: false,
      silentElevationPossible: false,
      sessionId: null,
      userInteractive: false,
      notes: [
        '找不到可用的 PowerShell 可执行文件（powershell.exe 与 pwsh 均未发现）。',
        'No usable PowerShell executable was found.',
      ],
    }
  }

  const r = runPowerShell(ps.path, DETECT_SCRIPT, { timeoutMs: 20000 })
  let raw = {}
  try {
    const text = (r.stdout ?? '').trim()
    raw = text ? JSON.parse(text) : {}
  } catch {
    // 探测脚本输出被污染时按“什么都没探到”处理，由下面的 notes 说明缺哪一项。
    raw = {}
  }

  const notes = []
  const elevated = raw.elevated === true
  const inAdminGroup = raw.inAdminGroup === true
  const hypervServicePresent = raw.hypervService === true
  const hasGetVm = raw.hasGetVM === true
  const uacEnabled = raw.enableLUA !== 0
  const uacConsent = typeof raw.uacConsent === 'number' ? raw.uacConsent : null
  const sessionId = typeof raw.sessionId === 'number' ? raw.sessionId : null
  const userInteractive = raw.userInteractive === true

  // ConsentPromptBehaviorAdmin：0 表示不提权提示、直接提权。其他值都会显示 UAC 界面，
  // 仍然可用，但已经不再静默。
  const silentElevationPossible = !uacEnabled || uacConsent === 0 || elevated

  if (ps.kind === 'pwsh') {
    notes.push(
      '当前只找到 PowerShell 7（pwsh）。Hyper-V 是 Windows PowerShell 模块，在 pwsh 下经兼容层加载，PowerShell Direct 行为可能不稳。建议安装 Windows PowerShell 5.1。',
    )
  }
  if (!inAdminGroup && !elevated) {
    notes.push('当前用户不在本地 Administrators 组内，无法取得 Hyper-V 管理权限。')
  }
  if (!hypervServicePresent) {
    notes.push('未检测到 Hyper-V 管理服务 vmms，本机可能未启用 Hyper-V（Windows 家庭版不支持）。')
  }
  if (!hasGetVm) {
    notes.push('未找到 Get-VM 命令，Hyper-V PowerShell 模块不可用。')
  }
  if (!silentElevationPossible) {
    notes.push('UAC 会提示确认（ConsentPromptBehaviorAdmin 非 0），首次提权将弹出 UAC 对话框，需要人工点击“是”。')
  }
  if (!userInteractive) {
    notes.push(
      '当前进程没有可用的交互桌面（Session 0，或会话已断开/锁屏）。UAC 提权界面无法显示，任何需要提权的操作都会失败；请在已登录的桌面会话中运行本 MCP server 的宿主程序。',
    )
  }

  return {
    powershellPath: ps.path,
    powershellKind: ps.kind,
    powershellEdition: raw.pwshEdition ?? '',
    powershellVersion: raw.pwshVersion ?? '',
    uiCulture: raw.uiCulture ?? '',
    elevated,
    inAdminGroup,
    hypervAvailable: hypervServicePresent && hasGetVm,
    hypervServicePresent,
    hasGetVm,
    uacConsent,
    uacEnabled,
    silentElevationPossible,
    sessionId,
    userInteractive,
    notes,
  }
}
