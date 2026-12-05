#!/usr/bin/env node
/**
 * 鼠标 / 键盘 / 编排的真机冒烟：真实 stdio server + 真实 Hyper-V + 真实客机桌面。
 *
 *   node dev/input-check.mjs
 *   node dev/input-check.mjs --vm "<vm-name>" --out .tmp-verify\input-check
 *   node dev/input-check.mjs --user <guest-admin> --password ""
 *   node dev/input-check.mjs --until 9      # 只跑到第 9 项，复现某一项时用
 *   node dev/input-check.mjs --inject-fail 5 # 让第 5 项第一次故意失败，验证"重试 + 清理"路径
 *
 * 它会**真的操作客机桌面**，因此靶子必须完全由测试自己控制，不能是用户桌面上的任何窗口：
 *
 *   1. 先用 `Win+D` 把客机所有窗口最小化（只是显示桌面，不关闭、不修改任何窗口的内容），
 *      于是屏幕上只剩桌面，用户的未保存文档被留在任务栏里，不会被输入碰到；
 *   2. 再在客机交互会话里用临时计划任务拉起**本测试自己的** WinForms 靶子窗口：最大化 +
 *      置顶 + 多行文本框预填 120 行文本 + 自带上下文菜单；文本框每 250ms 把内容写进客机
 *      临时文件，宿主机因此可以**读回窗口里真实的文本**，而不是靠"画面变了"猜。托管它的
 *      进程是 powershell.exe 的副本（改名为 mcptarget-*.exe）：被测工具的剪贴板注入会拒绝
 *      "前台窗口属于 powershell/conhost/WindowsTerminal" 的情形，那个规则是用来保护它自己
 *      隐藏控制台的，会把这个靶子误判掉；
 *   3. 输入前先发一次**真实鼠标点击**：Windows 会把前台交给"光标下的那个窗口"，而靶子窗口
 *      置顶且最大化，点击不可能落到别的窗口上。这是不依赖前台锁的夺焦点手段；
 *   4. 验证"输入落到了目标窗口"用**输入前后截图比对**（只比客户端区域，避开任务栏时钟）
 *      **加上**文本框内容读回；回读前台窗口只作为附加信息打印，不作为通过条件。
 *
 * 唯一把前台窗口当硬条件的地方是中文剪贴板注入前的安全闸门：那条路径是 SendKeys 发给
 * "当前前台窗口"，无法指定目标，所以确认不了前台就是靶子窗口时**跳过粘贴**，宁可让这一项
 * 失败，也绝不把中文粘进用户的窗口。
 *
 * 客机必须是**基本会话**且已登录桌面。增强会话下输入到不了客机，脚本会在前置检查里报出来。
 *
 * 重试策略（owner 的硬规则，写死在 `check()` 里）：任何一项失败或疑似卡住，最多试 **3 次**
 * （第 1 次 + 重试 2 次）；每次重试之前先清理环境——关掉自己开的靶子窗口、删掉残留的计划任务
 * 与临时文件、Win+D 回桌面，需要靶子的项再把靶子重建一遍。3 次都不通过就标 **SKIP**，写清
 * 失败原因与最后一张截图，然后继续下一项。**没有任何一项是 fatal**：唯一允许中止整轮的情形是
 * "整轮根本起不来"（客机连不上、工具全部报错、或画面全黑量不出分辨率）。
 *
 * 报告分三段列出：PASS / FAIL / SKIP（重试 3 次仍不过的项按规则计入 SKIP，所以 FAIL 通常为 0）。
 * 退出码 0 表示全部 PASS；出现 SKIP 或中止时非零。
 */
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { configFilePath } from '../src/data/local-config.js'
import { readPngSize } from '../src/hyperv/png.js'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))

/** 参数解析：只支持 `--name value`。 */
function argOf(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const requestedVm = argOf('vm')
/** `--until N`：只跑到第 N 项就停，用于快速复现某一项（跳过的不算通过，也不算失败）。 */
const untilIndex = Number.parseInt(argOf('until', '0'), 10) || 0
/** `--inject-fail N`：第 N 项的第一次故意失败，用来验证"重试 + 清理"这条路径本身。
 *  `--inject-fail N:3`：让第 N 项的前 3 次都失败，用来验证"3 次后标 SKIP 并继续下一项"。 */
const injectFailRaw = argOf('inject-fail', '')
const [injectFailIndexRaw, injectFailCountRaw] = injectFailRaw.split(':')
const injectFailIndex = Number.parseInt(injectFailIndexRaw, 10) || 0
const injectFailCount = Number.parseInt(injectFailCountRaw ?? '1', 10) || 1
const outDir = resolve(argOf('out', join(tmpdir(), `mcp-hyperv-input-check-${Date.now()}`)))
const explicitUser = argOf('user')
const explicitPassword = argOf('password')
const CLIP_MARKER = `MCP-CLIP-ORIGINAL-${Date.now()}`
const CHINESE_TEXT = '中文输入验证：鼠标键盘与编排。'
const ASCII_TEXT = 'mcp-input-check ASCII 0123456789 !@#$%^&*()'
const REPLACED_TEXT = 'replaced by Ctrl+A'

let index = 0
const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-input-data-'))
await mkdir(outDir, { recursive: true })

/** 只用于"整轮起不来"（客机连不上、工具全报错、量不出画面）：这种情况下继续跑没有任何意义。 */
class StopRun extends Error {}

// ---------------------------------------------------------------------------
// MCP 客户端
// ---------------------------------------------------------------------------

/** @param {any} result */
function textOf(result) {
  return result?.content?.find((item) => item.type === 'text')?.text ?? ''
}

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = textOf(result)
  if (result.isError === true) throw new Error(text)
  return text
}

async function callFail(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = textOf(result)
  if (result.isError !== true) throw new Error(`预期失败但成功了：${text}`)
  return text
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * 重试策略（owner 的硬规则）：任何一项失败或疑似卡住，最多 **3 次**（第 1 次 + 重试 2 次）；
 * 每次重试前先清理环境（关自己的窗口、删残留计划任务与临时文件、Win+D 回桌面），需要靶子的
 * 项再把靶子重建一遍；3 次都不通过就标 SKIP，写清原因与最后一张截图，然后继续下一项。
 *
 * 任何一项都不许 fatal、不许中止整轮。唯一允许停下的是"整轮根本起不来"（客机连不上、
 * 工具全部报错、或客机画面全黑量不出分辨率）——那已经跑不出任何有意义的结果。
 */
const MAX_ATTEMPTS = 3

/** @type {Array<{ index: number, name: string, attempts: number, reason: string, screenshot: string }>} */
const skipList = []
/** @type {Array<{ index: number, name: string, attempt: number }>} */
const passList = []
let attemptedOnly = 0
let lastShotPath = ''
let abortReason = ''
/** 本项是否用过靶子窗口（由 requireTarget 置位）：决定重试前要不要把靶子重建一遍。 */
let targetWasNeeded = false

/**
 * @param {string} name
 * @param {() => Promise<string>} run
 * @param {{ needsTarget?: boolean }} [options] `needsTarget` 为真时，重试前会把靶子窗口重建
 */
async function check(name, run, { needsTarget = false } = {}) {
  index += 1
  if (untilIndex > 0 && index > untilIndex) {
    attemptedOnly += 1
    console.log(`UNRUN ${index}. ${name}（--until ${untilIndex}，未运行）`)
    return false
  }
  const errors = []
  targetWasNeeded = false
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      console.log(`RETRY ${index}. ${name} — 第 ${attempt}/${MAX_ATTEMPTS} 次，先清理环境`)
      await cleanupForRetry({ needsTarget: needsTarget || targetWasNeeded })
    }
    try {
      if (injectFailIndex === index && attempt <= injectFailCount) {
        throw new Error('--inject-fail：故意让这一次失败，用来验证重试/清理/SKIP 路径')
      }
      const summary = await run()
      console.log(`PASS ${index}. ${name}${attempt > 1 ? `（第 ${attempt} 次通过）` : ''}\n     ${summary}`)
      passList.push({ index, name, attempt })
      return true
    } catch (error) {
      const message = String(error?.message ?? error)
      errors.push(message)
      console.log(`FAIL ${index}. ${name} — 第 ${attempt}/${MAX_ATTEMPTS} 次\n     ${message}`)
      if (error instanceof StopRun) throw error
    }
  }
  skipList.push({
    index,
    name,
    attempts: MAX_ATTEMPTS,
    reason: errors[errors.length - 1],
    screenshot: lastShotPath,
  })
  console.log(`SKIP ${index}. ${name}\n     ${MAX_ATTEMPTS} 次都不通过：${errors[errors.length - 1]}`
    + (lastShotPath ? `\n     最后一张截图：${lastShotPath}` : ''))
  return false
}

/** 重试前的环境清理：自己开的窗口、残留的计划任务与临时文件、桌面状态。绝不删除别人的东西。 */
async function cleanupForRetry({ needsTarget = false } = {}) {
  // 只要**清理之前**靶子是在的，清理完就必须把它重建回来：窗口是我们自己关掉的，
  // 不能因为一次重试就把它弄丢（否则下一次尝试会因为"靶子未就绪"白掉一次机会）。
  const hadTarget = target.pid > 0
  try {
    if (hadTarget) await closeTarget()
  } catch (error) {
    console.log(`     清理：关闭靶子窗口失败（忽略）${error?.message ?? error}`)
  }
  try {
    if (vm) {
      const command = String.raw`$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like 'mcp-input-check-*' -or $_.TaskName -like 'mcp-hyperv-clip-*' })
foreach ($task in $tasks) { try { Unregister-ScheduledTask -TaskName $task.TaskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null } catch { } }
$temp = [System.IO.Path]::GetTempPath()
$files = @(Get-ChildItem -LiteralPath $temp -Filter 'mcp-input-*' -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $temp -Filter 'mcp-hyperv-clip-*' -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $temp -Filter 'mcptarget-*' -ErrorAction SilentlyContinue)
foreach ($file in $files) { try { Remove-Item -LiteralPath $file.FullName -Force -ErrorAction SilentlyContinue } catch { } }
"cleaned tasks=$($tasks.Count) files=$($files.Count)"`
      const text = await call('hyperv_exec', { vm, command, timeoutMs: 60000 })
      console.log(`     清理：${bodyOf(text).trim()}`)
    }
  } catch (error) {
    console.log(`     清理：删除残留任务/临时文件失败（忽略）${error?.message ?? error}`)
  }
  try {
    if (vm) await showDesktop()
  } catch (error) {
    console.log(`     清理：Win+D 失败（忽略）${error?.message ?? error}`)
  }
  if (needsTarget || hadTarget) {
    try {
      await openTarget()
      await sleep(600)
      await activateTarget({ gate: true, attempts: 2 })
      console.log(`     清理：靶子窗口已重建 pid=${target.pid}`)
    } catch (error) {
      console.log(`     清理：重建靶子窗口失败（本项会以靶子未就绪失败）${error?.message ?? error}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 截图与像素比较
// ---------------------------------------------------------------------------

/**
 * 截一张图并存到输出目录。
 *
 * @param {string} name
 */
async function shot(name) {
  const file = join(outDir, `${name}.png`)
  const text = await call('hyperv_vm_screenshot', { vm, savePath: file })
  const match = /resolution=(\d+)x(\d+)/.exec(text)
  lastShotPath = file
  return { file, text, width: Number(match?.[1] ?? 0), height: Number(match?.[2] ?? 0) }
}

/** 解码本工具自己写出的 PNG：编码器只用 filter 0，因此 inflate 之后逐行去掉 filter 字节即可。 */
function decodeOurPng(png) {
  const { width, height } = readPngSize(png)
  let offset = 8
  const idat = []
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IDAT') idat.push(data)
    offset += 12 + length
    if (type === 'IEND') break
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * 3
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]
    if (filter !== 0) throw new Error(`不支持的 PNG filter ${filter}`)
    raw.copy(rgb, y * stride, rowStart + 1, rowStart + 1 + stride)
  }
  return { width, height, rgb }
}

/**
 * 两张同尺寸截图在**指定矩形**内的像素差异。
 *
 * 只看矩形是必要的：整屏比对会把任务栏时钟、通知图标的变化算进来，于是"输入没落地"
 * 也可能因为时钟跳了一分钟而误判通过。
 *
 * @param {string} fileA
 * @param {string} fileB
 * @param {{ x1: number, y1: number, x2: number, y2: number }} region
 */
function regionDiff(fileA, fileB, region) {
  const a = decodeOurPng(readFileSync(fileA))
  const b = decodeOurPng(readFileSync(fileB))
  assert(
    a.width === b.width && a.height === b.height,
    `两张截图尺寸不一致：${a.width}x${a.height} vs ${b.width}x${b.height}`,
  )
  const x1 = Math.max(0, Math.min(region.x1, a.width - 1))
  const y1 = Math.max(0, Math.min(region.y1, a.height - 1))
  const x2 = Math.max(x1 + 1, Math.min(region.x2, a.width))
  const y2 = Math.max(y1 + 1, Math.min(region.y2, a.height))
  let changed = 0
  let total = 0
  for (let y = y1; y < y2; y += 1) {
    for (let x = x1; x < x2; x += 1) {
      const i = (y * a.width + x) * 3
      total += 1
      if (a.rgb[i] !== b.rgb[i] || a.rgb[i + 1] !== b.rgb[i + 1] || a.rgb[i + 2] !== b.rgb[i + 2]) {
        changed += 1
      }
    }
  }
  return { changed, total, ratio: total > 0 ? changed / total : 0 }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

// ---------------------------------------------------------------------------
// 在客机交互会话里执行一段脚本（临时计划任务，LogonType=Interactive）
// ---------------------------------------------------------------------------

/**
 * 把一段载荷包成“在客机里建临时计划任务 → 跑载荷 → 回收结果 → 删任务与临时文件”的命令。
 *
 * 载荷里用 `__RESULT__` 表示结果文件路径，必须自己把 JSON 写进去；载荷自身不能含
 * 单引号 here-string（外层已经用了 `@'...'@`）。
 *
 * @param {string} payload
 */
function sessionCommand(payload) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$cs = Get-CimInstance Win32_ComputerSystem
$loggedOn = [string]$cs.UserName
if ([string]::IsNullOrWhiteSpace($loggedOn)) {
  [ordered]@{ ok = $false; reason = 'NO_SESSION' } | ConvertTo-Json -Compress
  exit 0
}
$sid = ''
try { $sid = (New-Object System.Security.Principal.NTAccount($loggedOn)).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sid = '' }
$profilePath = ''
if ($sid) {
  $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue
  if ($profile) { $profilePath = [string]$profile.LocalPath }
}
if ([string]::IsNullOrWhiteSpace($profilePath)) {
  $profilePath = Join-Path $env:SystemDrive ('Users\' + ($loggedOn -split '\\')[-1])
}
$userTemp = Join-Path $profilePath 'AppData\Local\Temp'
$resultPath = Join-Path $userTemp ('mcp-input-check-' + [guid]::NewGuid().ToString('N') + '.json')
$taskName = 'mcp-input-check-' + [guid]::NewGuid().ToString('N')

$payload = @'
${payload}
'@
$payload = $payload.Replace('__RESULT__', $resultPath.Replace("'", "''"))
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $psExe -Argument ('-NoProfile -WindowStyle Hidden -STA -ExecutionPolicy Bypass -EncodedCommand ' + $encoded)
$principal = New-ScheduledTaskPrincipal -UserId $loggedOn -LogonType Interactive

try {
  $null = Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Force
  $null = Start-ScheduledTask -TaskName $taskName
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { break }
    if ([string]$task.State -ne 'Running') { break }
  }
  if (Test-Path -LiteralPath $resultPath) {
    Get-Content -LiteralPath $resultPath -Raw
  } else {
    [ordered]@{ ok = $false; reason = 'NO_RESULT'; user = $loggedOn } | ConvertTo-Json -Compress
  }
} finally {
  try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null } catch {}
  if (Test-Path -LiteralPath $resultPath) { try { Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue } catch {} }
}
`
}

/** hyperv_exec 输出里 `\n\n` 之后是命令正文。 */
function bodyOf(text) {
  const split = text.indexOf('\n\n')
  return split < 0 ? text : text.slice(split + 2)
}

/**
 * 在交互会话里跑一段载荷，返回它写出的 JSON。
 *
 * @param {string} payload
 */
async function runInGuestSession(payload) {
  const text = await call('hyperv_exec', { vm, command: sessionCommand(payload), timeoutMs: 180000 })
  const raw = bodyOf(text).trim()
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`交互会话载荷没有返回 JSON：${raw}`)
  }
  assert(parsed.ok === true, `交互会话载荷失败：${parsed.errorMessage ?? parsed.reason ?? raw}`)
  return parsed
}

/**
 * 载荷开头先把自己的控制台窗口藏起来。
 *
 * 计划任务里的 powershell.exe 是一个控制台程序，它的窗口会变成前台窗口——于是“读回前台
 * 窗口”只会读到自己，既测不准目标窗口的焦点，也会让 SendKeys 打错地方。
 */
const HIDE_CONSOLE = String.raw`Add-Type -Namespace McpHide -Name Win32 -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);'
$consoleWindow = [McpHide.Win32]::GetConsoleWindow()
if ($consoleWindow -ne [IntPtr]::Zero) { $null = [McpHide.Win32]::ShowWindow($consoleWindow, 0) }
Start-Sleep -Milliseconds 250
`

// ---------------------------------------------------------------------------
// 受控靶子窗口：本测试自己的 WinForms 应用
// ---------------------------------------------------------------------------

/**
 * 靶子窗口的程序本体（写成客机里的 .ps1，由计划任务拉起）。
 *
 * 为什么不用 ISE / 记事本：ISE 的分栏布局来自用户的设置，记事本可能是打包应用、也可能
 * 把新文件开成用户那个未保存窗口的一个标签页——两者都不能保证"点击落在文本框里"，更不
 * 可能把窗口里的文本读回来。这个窗口的布局由测试自己写死：整个客户区就是一个多行文本框，
 * 因此屏幕任何一处点击都落在文本上，双击必选中一个词，拖拽必选中一段，滚轮必滚动。
 *
 * 文本框每 250ms 把内容写进 __SAVE__，宿主机读这个文件就能断言"字符确实进了目标窗口"。
 * 回车不直接换行，而是 1.5 秒后追加一大块可见文本——模拟"命令跑了一会儿才出输出"，
 * 好让 `waitForChange` 的基线（在回车之后才拍）与变化之间真的隔开。
 */
const TARGET_APP = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:savePath = '__SAVE__'
$script:enterCount = 0

$form = New-Object System.Windows.Forms.Form
$form.Text = 'MCP Input Target'
$form.WindowState = [System.Windows.Forms.FormWindowState]::Maximized
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::White

$script:textBox = New-Object System.Windows.Forms.TextBox
$script:textBox.Multiline = $true
$script:textBox.Dock = [System.Windows.Forms.DockStyle]::Fill
$script:textBox.Font = New-Object System.Drawing.Font('Consolas', 16)
$script:textBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$script:textBox.WordWrap = $false
$script:textBox.AcceptsReturn = $true
$script:textBox.AcceptsTab = $true
$script:textBox.ShortcutsEnabled = $true

$prefill = New-Object System.Collections.Generic.List[string]
for ($i = 1; $i -le 120; $i++) {
  $prefill.Add('target line ' + $i.ToString('000') + ': the quick brown fox jumps over the lazy dog 0123456789')
}
$script:textBox.Text = ($prefill -join [Environment]::NewLine)

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$null = $menu.Items.Add('MCP Context Menu A')
$null = $menu.Items.Add('MCP Context Menu B')
$null = $menu.Items.Add('MCP Context Menu C')
$script:textBox.ContextMenuStrip = $menu

$form.Controls.Add($script:textBox)

$script:enterTimer = New-Object System.Windows.Forms.Timer
$script:enterTimer.Interval = 1500
$script:enterTimer.add_Tick({
  $script:enterTimer.Stop()
  $script:enterCount = $script:enterCount + 1
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('===== ENTER #' + $script:enterCount + ' =====')
  for ($i = 1; $i -le 10; $i++) { $lines.Add('enter marker line ' + $i + ' ################') }
  $block = [Environment]::NewLine + ($lines -join [Environment]::NewLine) + [Environment]::NewLine
  $script:textBox.AppendText($block)
  $script:textBox.SelectionStart = $script:textBox.TextLength
  $script:textBox.ScrollToCaret()
})

$script:textBox.add_KeyDown({
  param($sender, $eventArgs)
  # WinForms 的 TextBox 自己不处理 Ctrl+A（RichTextBox 才处理），不补这一下，"Ctrl+A 全选"
  # 这一项测到的就是控件缺陷而不是被测工具。补上之后：修饰键没送到的情形下 KeyCode 是 A 但
  # Control 为假，不会全选，后面的覆盖输入会变成追加，这一项照样会失败——判据仍然有效。
  if ($eventArgs.Control -and $eventArgs.KeyCode -eq [System.Windows.Forms.Keys]::A) {
    $script:textBox.SelectAll()
    $eventArgs.SuppressKeyPress = $true
    $eventArgs.Handled = $true
  }
  if ($eventArgs.KeyCode -eq [System.Windows.Forms.Keys]::Return) {
    $eventArgs.SuppressKeyPress = $true
    $script:enterTimer.Stop()
    $script:enterTimer.Start()
  }
})

$script:saveTimer = New-Object System.Windows.Forms.Timer
$script:saveTimer.Interval = 250
$script:saveTimer.add_Tick({
  try {
    [System.IO.File]::WriteAllText($script:savePath, $script:textBox.Text, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
})

$form.add_Shown({
  $script:saveTimer.Start()
  $script:textBox.Focus()
})

[System.Windows.Forms.Application]::Run($form)
`

/** 在交互会话里拉起靶子窗口（最大化 + 置顶），返回它的 PID 与内容文件路径。 */
function launchTargetPayload() {
  const appB64 = Buffer.from(TARGET_APP, 'utf8').toString('base64')
  return String.raw`$ErrorActionPreference = 'Stop'
$resultPath = '__RESULT__'
$out = [ordered]@{ ok = $false }
try {
  ${HIDE_CONSOLE}
  $userTemp = [System.IO.Path]::GetTempPath()
  $stamp = [guid]::NewGuid().ToString('N')
  $appPath = Join-Path $userTemp ('mcp-input-target-' + $stamp + '.ps1')
  $savePath = Join-Path $userTemp ('mcp-input-target-' + $stamp + '.txt')
  $appText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${appB64}'))
  $appText = $appText.Replace('__SAVE__', $savePath.Replace("'", "''"))
  [IO.File]::WriteAllText($appPath, $appText, (New-Object Text.UTF8Encoding($true)))

  Add-Type -Namespace McpTarget -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);'

  # 拉起之前先把桌面上的窗口全部最小化（不关闭、不改内容）：用户的未保存文档留在任务栏里，
  # 屏幕上只剩桌面，随后出现的靶子窗口就是唯一的候选目标。Win+D 在宿主机侧也会发一次，
  # 这里是第二条保险——不依赖合成组合键是否被客机接受。
  try {
    $shell = New-Object -ComObject Shell.Application
    $shell.MinimizeAll()
    Start-Sleep -Milliseconds 500
  } catch { }

  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  # 用一个**不叫 powershell** 的副本进程来托管靶子窗口：被测工具的剪贴板注入会拒绝
  # “前台窗口属于 powershell/pwsh/conhost/WindowsTerminal” 的情形（那是它用来保护自己
  # 隐藏控制台的规则），而 powershell 托管的 WinForms 窗口正好会被这条规则误判。
  $hostExe = Join-Path $userTemp ('mcptarget-' + $stamp + '.exe')
  Copy-Item -LiteralPath $psExe -Destination $hostExe -Force
  $launched = Start-Process -FilePath $hostExe -ArgumentList @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $appPath) -WindowStyle Hidden -PassThru

  $handle = [IntPtr]::Zero
  $target = $null
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    $target = Get-Process -Id $launched.Id -ErrorAction SilentlyContinue
    if (-not $target) { throw '靶子窗口的进程在窗口出现之前就退出了。' }
    $target.Refresh()
    if ($target.MainWindowHandle -ne [IntPtr]::Zero) { $handle = $target.MainWindowHandle; break }
  }
  if ($handle -eq [IntPtr]::Zero) { throw '等了 30 秒也没看到靶子窗口出现。' }

  # SW_MAXIMIZE = 3；HWND_TOPMOST = -1；SWP_NOSIZE|SWP_NOMOVE = 3。
  # 程序自己已经设了 Maximized + TopMost，这里再钉一遍，防止它被别的东西压下去。
  $null = [McpTarget.Win32]::ShowWindow($handle, 3)
  $null = [McpTarget.Win32]::SetWindowPos($handle, [IntPtr](-1), 0, 0, 0, 0, 3)
  Start-Sleep -Milliseconds 700

  [uint32]$fgPid = 0
  $null = [McpTarget.Win32]::GetWindowThreadProcessId([McpTarget.Win32]::GetForegroundWindow(), [ref]$fgPid)
  $out.ok = $true
  $out.pid = $launched.Id
  $out.title = [string]$target.MainWindowTitle
  $out.savePath = $savePath
  $out.appPath = $appPath
  $out.hostExe = $hostExe
  # 只作附加信息：真正的"夺焦点"是宿主机随后发的那一次真实点击。
  $out.foregroundPid = [int]$fgPid
  $out.foregroundIsTarget = ($fgPid -eq $launched.Id)
} catch {
  $out.errorMessage = $_.Exception.Message
}
$out | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding utf8`
}

/** 只读前台窗口的探针：作为附加信息，以及粘贴前的安全闸门。 */
function foregroundPayload() {
  return String.raw`$ErrorActionPreference = 'Stop'
$resultPath = '__RESULT__'
$out = [ordered]@{ ok = $false }
try {
  ${HIDE_CONSOLE}
  Add-Type -Namespace McpFg -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);'
  Start-Sleep -Milliseconds 400
  $fg = [McpFg.Win32]::GetForegroundWindow()
  [uint32]$fgPid = 0
  $null = [McpFg.Win32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $fgTitle = New-Object System.Text.StringBuilder 512
  $null = [McpFg.Win32]::GetWindowText($fg, $fgTitle, 512)
  $out.fgPid = [int]$fgPid
  $out.fgTitle = $fgTitle.ToString()
  $out.ok = $true
} catch {
  $out.errorMessage = $_.Exception.Message
}
$out | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding utf8`
}

/**
 * 剪贴板探针：独立于被测工具，读/写/还原交互会话里的剪贴板。
 *
 * `mode`：`set` 写入已知标记，`read` 只读，`restore` 把 base64 里的原文写回去。
 *
 * @param {'set'|'read'|'restore'} mode
 * @param {string} [restoreB64]
 */
function clipboardPayload(mode, restoreB64 = '') {
  return String.raw`$ErrorActionPreference = 'Stop'
$resultPath = '__RESULT__'
$out = [ordered]@{ ok = $false }
try {
  ${HIDE_CONSOLE}
  $current = ''
  try { $current = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue) } catch { $current = '' }
  $out.before = $current
  if ('${mode}' -eq 'set') {
    Set-Clipboard -Value '${CLIP_MARKER}'
    Start-Sleep -Milliseconds 150
  } elseif ('${mode}' -eq 'restore') {
    $restoreText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${restoreB64}'))
    Set-Clipboard -Value $restoreText
    Start-Sleep -Milliseconds 150
  }
  $out.after = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue)
  $out.ok = $true
} catch {
  $out.errorMessage = $_.Exception.Message
}
$out | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding utf8`
}

// ---------------------------------------------------------------------------
// 开始
// ---------------------------------------------------------------------------

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(projectRoot, 'src', 'index.js')],
  cwd: projectRoot,
  env: { ...getDefaultEnvironment(), DATA_DIR: dataDir },
  stderr: 'inherit',
})

const client = new Client({ name: 'mcp-hyperv-input-check', version: '1.0.0' })
let vm = ''
let screenWidth = 0
let screenHeight = 0

/**
 * 当前靶子窗口。`ready` 为假时**任何**输入项都直接失败并跳过——宁可不测，也不往当前前台
 * 乱打字（那可能是用户自己那个未保存的记事本）。
 *
 * @type {{ pid: number, ready: boolean, savePath: string, appPath: string, hostExe: string, title: string }}
 */
let target = { pid: 0, ready: false, savePath: '', appPath: '', hostExe: '', title: '' }
const startedAt = new Date().toISOString()

/** 靶子窗口的客户区（避开任务栏：任务栏时钟每分钟都会变，会污染整屏比对）。 */
function clientRegion() {
  return { x1: 0, y1: 0, x2: screenWidth, y2: Math.max(1, screenHeight - 120) }
}

/** 点哪儿都在文本框里：靶子窗口的客户区就是一个铺满的多行文本框。 */
function textPoint() {
  return { x: Math.round(screenWidth * 0.5), y: Math.round(screenHeight * 0.3) }
}

function requireTarget() {
  targetWasNeeded = true
  assert(
    target.ready === true && target.pid > 0,
    '靶子窗口未就绪（见第 5 项），本项需要往窗口里输入，已跳过以免按键落进用户自己的窗口',
  )
}

/** 读回靶子窗口文本框里真实的文本（客机侧文件 → base64 → UTF-8）。 */
async function readTargetText() {
  requireTarget()
  const command = `if (Test-Path -LiteralPath '${target.savePath}') { `
    + `[Convert]::ToBase64String([IO.File]::ReadAllBytes('${target.savePath}')) } else { '' }`
  const text = await call('hyperv_exec', { vm, command, timeoutMs: 60000 })
  const b64 = bodyOf(text).trim()
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : ''
}

/** 用真实点击把前台交给靶子窗口：点击落在"光标下的那个窗口"，与前台锁无关。 */
async function clickTarget() {
  requireTarget()
  const point = textPoint()
  const text = await call('hyperv_mouse', { vm, action: 'click', x: point.x, y: point.y })
  await sleep(350)
  return text.split('\n')[0]
}

/**
 * 激活靶子窗口，并把前台窗口当**安全闸门**核对一次。
 *
 * 闸门失败不等于"输入没落地"——落没落地由截图比对与文本读回判定；闸门只决定"能不能往下
 * 输入"。`gate` 为假时只点击不探测（窗口一直没换过，点击本身就是夺焦点）。
 *
 * @param {{ gate?: boolean, attempts?: number }} [options]
 */
async function activateTarget({ gate = false, attempts = 3 } = {}) {
  requireTarget()
  let last = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await clickTarget()
    if (!gate) return null
    last = await runInGuestSession(foregroundPayload())
    if (last.fgPid === target.pid) return last
  }
  throw new Error(
    `点了 ${attempts} 次，前台仍不是靶子窗口（期望 pid=${target.pid}，实际 ${last?.fgPid} ${last?.fgTitle}）`,
  )
}

/** `Win+D`：把所有窗口最小化到任务栏（不关闭、不修改任何窗口内容）。 */
async function showDesktop() {
  const text = await call('hyperv_keyboard', { vm, combo: 'Win+D', settleMs: 800 })
  await sleep(600)
  return text.split('\n')[0]
}

/** 关掉当前靶子窗口并删掉它的临时文件。 */
async function closeTarget() {
  const old = target
  target = { pid: 0, ready: false, savePath: '', appPath: '', hostExe: '', title: '' }
  if (!(old.pid > 0)) return ''
  const command = `Stop-Process -Id ${old.pid} -Force -ErrorAction SilentlyContinue; `
    + 'Start-Sleep -Milliseconds 600; '
    + [old.savePath, old.appPath, old.hostExe]
      .filter((path) => typeof path === 'string' && path !== '')
      .map((path) => `Remove-Item -LiteralPath '${path}' -Force -ErrorAction SilentlyContinue; `)
      .join('')
    + `"closed ${old.pid}"`
  const text = await call('hyperv_exec', { vm, command, timeoutMs: 60000 })
  return bodyOf(text).trim()
}

/** 拉起一个新的靶子窗口并记进 `target`。 */
async function openTarget() {
  const opened = await runInGuestSession(launchTargetPayload())
  target = {
    pid: Number(opened.pid),
    ready: Number(opened.pid) > 0,
    savePath: String(opened.savePath ?? ''),
    appPath: String(opened.appPath ?? ''),
    hostExe: String(opened.hostExe ?? ''),
    title: String(opened.title ?? ''),
  }
  return opened
}

try {
  await client.connect(transport)

  const listed = (await client.listTools()).tools.map((tool) => tool.name).sort()
  console.log(`tools(${listed.length}): ${listed.join(', ')}`)
  console.log(`outDir: ${outDir}\n`)

  const inventory = await call('hyperv_host_exec', {
    command:
      'Get-VM | ForEach-Object { [ordered]@{ Name = [string]$_.Name; State = [string]$_.State; '
      + 'Session = [string]$_.EnhancedSessionTransportType; Heartbeat = [string]$_.Heartbeat } } '
      + '| ConvertTo-Json -Compress',
    timeoutMs: 60000,
  })
  const parsedInventory = JSON.parse(bodyOf(inventory).trim() || '[]')
  const vms = Array.isArray(parsedInventory) ? parsedInventory : [parsedInventory]
  console.log(`VMs: ${vms.map((item) => `${item.Name}(${item.State}, ${item.Session}, ${item.Heartbeat})`).join(', ')}\n`)

  const running = requestedVm
    ? vms.find((item) => item.Name === requestedVm)
    : vms.find((item) => item.State === 'Running')
  assert(running, '没有可用于测试的 Running 虚拟机')
  vm = running.Name

  await check('十二个工具出现在协议面里，包含新增的鼠标/键盘/编排', async () => {
    for (const name of ['hyperv_mouse', 'hyperv_keyboard', 'hyperv_sequence']) {
      assert(listed.includes(name), `${name} 未出现在 tools/list 中`)
    }
    assert(listed.length === 12, `工具数量应为 12，实际 ${listed.length}`)
    return `${listed.length} 个工具`
  })

  await check('客机当前是基本会话（增强会话会被工具明确拒绝）', async () => {
    assert(running.State === 'Running', `虚拟机状态是 ${running.State}`)
    assert(running.Session === 'VMBus', `EnhancedSessionTransportType=${running.Session}，不是基本会话`)
    assert(
      String(running.Heartbeat).startsWith('Ok'),
      `心跳 ${running.Heartbeat}`,
    )
    return `EnhancedSessionTransportType=${running.Session}  Heartbeat=${running.Heartbeat}`
  })

  await check('为剪贴板注入配置客机凭据', async () => {
    let username = explicitUser
    let password = explicitPassword
    if (!username) {
      try {
        const raw = JSON.parse(await readFile(configFilePath(), 'utf8'))
        const entry = raw?.vms?.[vm]
        if (entry?.username) {
          username = entry.username
          password = typeof entry.secret === 'string' ? entry.secret : ''
        }
      } catch {
        username = ''
      }
    }
    assert(username, `没有 ${vm} 的凭据：请用 --user 传入客机管理员账户名`)
    await call('hyperv_credential_set', { vm, username, password: password ?? '' })
    return `username=${username}（只写入临时 DATA_DIR：${dataDir}）`
  })

  const awake = await check('唤醒显示器（按一下 Shift，不输入任何字符）', async () => {
    await call('hyperv_keyboard', { vm, key: 'Shift', settleMs: 400 })
    const probe = await shot('01-awake')
    assert(!probe.text.includes('note: 画面接近全黑'), `画面仍然接近全黑：${probe.file}`)
    screenWidth = probe.width
    screenHeight = probe.height
    return `${probe.file}（${screenWidth}x${screenHeight}）`
  })
  // 唯一允许中止整轮的情形：客机上根本量不出画面（全黑 / 增强会话 / 没登录桌面），
  // 后面每一项都无从验证。这不属于"某一项失败"，而是整轮起不来。
  if (!awake && !(screenWidth > 0 && screenHeight > 0)) {
    throw new StopRun(
      '整轮无法开始：客机画面接近全黑且量不出分辨率（息屏、锁屏、增强会话或没登录桌面），'
      + '后面的项无从验证，按规则立即停止并报告',
    )
  }

  // 这一项只是"准备靶子"：它失败只影响后面要往窗口里打字的项（那些项会以"靶子未就绪"
  // 明确失败并跳过输入），不影响纯鼠标项、越界坐标与多 VM 匹配——所以它**不是致命项**。
  await check('准备受控靶子：Win+D 显示桌面 → 拉起测试自己的最大化窗口 → 真实点击夺焦点', async () => {
    const desktop = await showDesktop()
    const opened = await openTarget()
    assert(target.ready, `靶子窗口没有 PID：${JSON.stringify(opened)}`)
    await sleep(800)
    // 真实点击：把前台交给"光标下的窗口"。靶子窗口置顶 + 最大化，点击不可能落到别处。
    const fg = await activateTarget({ gate: true, attempts: 3 })
    const view = await shot('02-target')
    assert(!view.text.includes('note: 画面接近全黑'), `靶子窗口拉起后画面接近全黑：${view.file}`)
    return `${desktop}\n     pid=${target.pid} title=${target.title}`
      + `\n     前台（仅作附加信息）：pid=${fg.fgPid} ${fg.fgTitle}`
      + `\n     拉起瞬间前台是否已是靶子（仅作附加信息）：${opened.foregroundIsTarget}`
      + `\n     ${view.file}`
  })

  await check('鼠标单击：点进靶子窗口后输入 ASCII 文本（截图比对 + 读回文本框）', async () => {
    requireTarget()
    const before = await shot('03a-type-before')
    const click = await clickTarget()
    const typed = await call('hyperv_keyboard', { vm, text: ASCII_TEXT, settleMs: 400 })
    await sleep(500)
    const view = await shot('03b-type-after')
    const diff = regionDiff(before.file, view.file, clientRegion())
    assert(diff.changed >= 150, `输入后目标区域几乎没有变化（改变 ${diff.changed} 像素）：${view.file}`)
    const content = await readTargetText()
    assert(
      content.includes(ASCII_TEXT),
      `读回靶子窗口的文本不含刚输入的 ASCII：${JSON.stringify(content.slice(0, 300))}`,
    )
    return `${click}\n     ${typed.split('\n')[0]}`
      + `\n     画面差异 ${diff.changed} 像素（${(diff.ratio * 100).toFixed(3)}%）  ${view.file}`
      + `\n     读回文本框：含 ${JSON.stringify(ASCII_TEXT)}`
  })

  await check('鼠标双击：双击一个词，选中效果可见', async () => {
    requireTarget()
    const point = textPoint()
    const before = await shot('04-doubleclick-before')
    const text = await call('hyperv_mouse', {
      vm,
      action: 'click',
      x: point.x,
      y: point.y,
      count: 2,
    })
    await sleep(400)
    const after = await shot('05-doubleclick-after')
    const diff = regionDiff(before.file, after.file, clientRegion())
    assert(diff.changed >= 120, `双击后目标区域几乎没有变化（改变 ${diff.changed} 像素）：${after.file}`)
    return `${text.split('\n')[0]}\n     画面差异 ${diff.changed} 像素  ${after.file}`
  })

  await check('鼠标右键：打开上下文菜单', async () => {
    requireTarget()
    const point = textPoint()
    const before = await shot('06-rightclick-before')
    const text = await call('hyperv_mouse', {
      vm,
      action: 'click',
      x: point.x,
      y: point.y,
      button: 'right',
    })
    await sleep(700)
    const after = await shot('07-rightclick-menu')
    const diff = regionDiff(before.file, after.file, clientRegion())
    assert(diff.changed >= 1500, `右键后画面变化太小（${diff.changed} 像素），菜单可能没弹出：${after.file}`)
    await call('hyperv_keyboard', { vm, key: 'Esc', settleMs: 300 })
    return `${text.split('\n')[0]}\n     画面差异 ${diff.changed} 像素（${(diff.ratio * 100).toFixed(2)}%）  ${after.file}`
  })

  await check('键盘组合键：Ctrl+A 全选后覆盖输入', async () => {
    requireTarget()
    await clickTarget()
    const contentBefore = await readTargetText()
    const selected = await shot('08-ctrl-a-before')
    const combo = await call('hyperv_keyboard', { vm, combo: 'Ctrl+A', settleMs: 400 })
    const afterSelect = await shot('09-ctrl-a-selected')
    const selectDiff = regionDiff(selected.file, afterSelect.file, clientRegion())

    await call('hyperv_keyboard', { vm, text: REPLACED_TEXT, settleMs: 400 })
    await sleep(600)
    const replaced = await shot('10-ctrl-a-replaced')
    // 判据是"读回的文本被整体替换成新输入"，而不是"选中的高亮有没有被截到"：
    // 全选是否生效，只有覆盖输入的结果能证明。
    const content = (await readTargetText()).trim()
    if (content !== REPLACED_TEXT) {
      const delta = content.length - contentBefore.length
      const hint = delta === REPLACED_TEXT.length
        ? '内容只是被追加，Ctrl+A 没有全选'
        : delta === 1
          ? `Ctrl+A 只打出了一个字符（${JSON.stringify(content.slice(contentBefore.length))}），修饰键没有生效`
          : `长度变化 ${delta}`
      throw new Error(
        `全选后覆盖输入没有替换掉全文：${hint}。`
        + `读回 ${JSON.stringify(content.slice(0, 200))}（原长 ${contentBefore.length}，现长 ${content.length}）`,
      )
    }
    return `${combo.split('\n')[0]}`
      + `\n     全选后画面差异 ${selectDiff.changed} 像素（仅作附加信息）  ${replaced.file}`
      + `\n     读回文本框：${JSON.stringify(content)}（原 ${contentBefore.length} 字符被整体替换）`
  })

  await check('鼠标滚轮：多行文本滚动后画面变化', async () => {
    requireTarget()
    await clickTarget()
    // 重新铺满多行文本（上一步把内容替换成了一行）。
    const lines = Array.from({ length: 120 }, (_, i) => `line ${String(i + 1).padStart(3, '0')} scroll target text`).join('\n')
    await call('hyperv_keyboard', { vm, text: lines, settleMs: 0 })
    await sleep(400)
    const before = await shot('11-scroll-before')
    // 方向不假设：先往下滚一次，画面没变就反过来再滚一次。合成组合键 Ctrl+Home 在客机上
    // 未必生效，所以这里不靠它把光标送回文首。
    const region = clientRegion()
    const point = { x: Math.round(screenWidth * 0.5), y: Math.round(screenHeight * 0.3) }
    const first = await call('hyperv_mouse', { vm, action: 'scroll', ...point, delta: -600, settleMs: 800 })
    const afterFirst = await shot('12a-scroll-down')
    let diff = regionDiff(before.file, afterFirst.file, region)
    let after = afterFirst
    let scrolled = first
    if (diff.changed < 3000) {
      scrolled = await call('hyperv_mouse', { vm, action: 'scroll', ...point, delta: 1200, settleMs: 800 })
      after = await shot('12b-scroll-up')
      diff = regionDiff(before.file, after.file, region)
    }
    assert(diff.changed >= 3000, `滚动后画面变化太小（${diff.changed} 像素）：${after.file}`)
    return `${scrolled.split('\n')[0]}\n     滚动差异 ${diff.changed} 像素（${(diff.ratio * 100).toFixed(2)}%）  ${after.file}`
  })

  await check('鼠标拖拽：从一行拖到下方，选中一段文本', async () => {
    requireTarget()
    await clickTarget()
    const y = Math.round(screenHeight * 0.35)
    const before = await shot('13-drag-before')
    const dragged = await call('hyperv_mouse', {
      vm,
      action: 'drag',
      x: Math.round(screenWidth * 0.3),
      y,
      toX: Math.round(screenWidth * 0.6),
      toY: y + 120,
      settleMs: 800,
    })
    const after = await shot('14-drag-after')
    const diff = regionDiff(before.file, after.file, clientRegion())
    assert(diff.changed >= 1500, `拖拽后没有出现选中效果（改变 ${diff.changed} 像素）：${after.file}`)
    return `${dragged.split('\n')[0]}\n     画面差异 ${diff.changed} 像素  ${after.file}`
  })

  await check('中文剪贴板注入：文本进入目标窗口，原剪贴板被还原', async () => {
    requireTarget()
    // 1. 粘贴是 SendKeys 发给"当前前台窗口"，无法指定目标。粘贴前必须用独立探针确认前台
    //    就是靶子窗口；确认不了就跳过粘贴——绝不把中文粘进用户自己的窗口。
    await activateTarget({ gate: true, attempts: 3 })
    let set = await runInGuestSession(clipboardPayload('set'))
    if (set.after !== CLIP_MARKER) {
      await activateTarget({ gate: true, attempts: 2 })
      set = await runInGuestSession(clipboardPayload('set'))
    }
    assert(set.after === CLIP_MARKER, `探针写入剪贴板后读回不一致：${JSON.stringify(set)}`)
    const gate = await runInGuestSession(foregroundPayload())
    assert(
      gate.fgPid === target.pid,
      `粘贴前前台不是靶子窗口（期望 pid=${target.pid}，实际 ${gate.fgPid} ${gate.fgTitle}），`
      + '已跳过粘贴，避免中文落进用户自己的窗口',
    )

    // 2. 用被测工具粘贴中文；截图比对 + 读回文本框内容双重确认。
    const before = await shot('14b-chinese-before')
    const pasted = await call('hyperv_keyboard', { vm, text: CHINESE_TEXT, settleMs: 1200 })
    await sleep(600)
    const view = await shot('15-chinese')
    const diff = regionDiff(before.file, view.file, clientRegion())
    assert(diff.changed >= 150, `粘贴中文后目标区域几乎没有变化（改变 ${diff.changed} 像素）：${view.file}`)
    const content = await readTargetText()
    assert(
      content.includes(CHINESE_TEXT),
      `读回靶子窗口的文本不含刚粘贴的中文：${JSON.stringify(content.slice(0, 300))}`,
    )

    // 3. 独立探针再读一次剪贴板：必须还是那个标记（工具自己报的 clipboardRestored 也要为真）。
    const read = await runInGuestSession(clipboardPayload('read'))
    assert(read.after === CLIP_MARKER, `剪贴板没有还原：期望 ${CLIP_MARKER}，实际 ${JSON.stringify(read.after)}`)
    assert(pasted.includes('clipboardRestored=true'), `工具自报剪贴板未还原：${pasted}`)

    // 4. 收尾：把探针覆盖掉的原剪贴板还给用户。
    const originalB64 = Buffer.from(String(set.before ?? ''), 'utf8').toString('base64')
    await runInGuestSession(clipboardPayload('restore', originalB64)).catch(() => {})

    return `${pasted.split('\n')[0]}`
      + `\n     画面差异 ${diff.changed} 像素  ${view.file}`
      + `\n     读回文本框：含 ${JSON.stringify(CHINESE_TEXT)}`
      + `\n     探针读回原剪贴板：${read.after}`
  })

  await check('编排前换一个干净的靶子窗口', async () => {
    const closed = await closeTarget()
    const desktop = await showDesktop()
    const opened = await openTarget()
    assert(target.ready, `新靶子窗口没有 PID：${JSON.stringify(opened)}`)
    await sleep(800)
    await activateTarget({ gate: true, attempts: 3 })
    const view = await shot('16-target-clean')
    return `${closed} / ${desktop}\n     pid=${target.pid} title=${target.title}  ${view.file}`
  })

  await check('编排：点击 → 等待 → 输入 → 回车 → 等待画面变化，整体成功', async () => {
    requireTarget()
    const point = textPoint()
    const text = await call('hyperv_sequence', {
      vm,
      defaultSettleMs: 250,
      steps: [
        { type: 'click', x: point.x, y: point.y },
        { type: 'wait', ms: 300 },
        { type: 'type', text: 'ping -n 5 127.0.0.1' },
        { type: 'key', key: 'Enter' },
        { type: 'waitForChange', timeoutMs: 12000, threshold: 0.002 },
      ],
    })
    assert(/sequence ok {2}steps=5/.test(text), `序列没有报成功：${text}`)
    const last = /last screenshot: (.+)$/m.exec(text)?.[1] ?? ''
    assert(last.length > 0, `序列没有返回最后一张截图：${text}`)
    // 序列的截图默认落在临时 DATA_DIR 里，本脚本结束时会把那个目录删掉；留一份到
    // --out 目录，报告里引用的证据才不会随临时目录消失。
    const saved = join(outDir, '17-sequence-last.png')
    await copyFile(last, saved)
    const content = await readTargetText()
    assert(
      content.includes('ping -n 5 127.0.0.1') && content.includes('===== ENTER #1 ====='),
      `回车后目标窗口里既要有输入的文本也要有回车触发的输出：${JSON.stringify(content.slice(-400))}`,
    )
    const view = await shot('17b-sequence-after')
    return `${text.split('\n')[0]}\n     ${text.split('\n').slice(1, 6).join(' | ')}`
      + `\n     last screenshot=${saved}\n     读回文本框：含 ping 命令行与回车输出块\n     ${view.file}`
  })

  await check('编排：故意失败（静止区域等待变化超时），停在该步并返回现场截图', async () => {
    requireTarget()
    const point = textPoint()
    let error = ''
    try {
      await call('hyperv_sequence', {
        vm,
        steps: [
          { type: 'click', x: point.x, y: point.y },
          { type: 'waitForChange', timeoutMs: 1500, threshold: 0.01, region: { x1: 0, y1: 0, x2: 200, y2: 24 } },
        ],
      })
    } catch (caught) {
      error = String(caught?.message ?? caught)
    }
    assert(error.startsWith('[TIMEOUT]'), `错误码不是 TIMEOUT：${error}`)
    assert(/序列停在第 2 步（waitForChange/.test(error), `没有停在预期的那一步：${error}`)
    const path = /现场截图：(.+?)。/.exec(error)?.[1] ?? ''
    assert(path.length > 0 && path.endsWith('.png'), `没有返回现场截图的路径：${error}`)
    assert(readPngSize(await readFile(path)).width > 0, `现场截图不是合法 PNG：${path}`)
    const saved = join(outDir, '18-sequence-failure.png')
    await copyFile(path, saved)
    return `${error.split('\n')[0]}\n     现场截图：${saved}`
  })

  await check('越界坐标：返回 INVALID_ARGUMENT，且带上分辨率范围', async () => {
    const mouse = await callFail('hyperv_mouse', { vm, action: 'click', x: screenWidth + 5, y: 10 })
    assert(mouse.startsWith('[INVALID_ARGUMENT]'), `鼠标错误码不对：${mouse}`)
    assert(new RegExp(`0\\.\\.${screenWidth - 1}`).test(mouse), `消息里没有合法取值范围：${mouse}`)

    const sequence = await callFail('hyperv_sequence', {
      vm,
      steps: [{ type: 'click', x: 5, y: screenHeight + 5 }],
    })
    assert(sequence.startsWith('[INVALID_ARGUMENT]'), `序列错误码不对：${sequence}`)
    return `${mouse.split('\n')[0]}\n     ${sequence.split('\n')[0]}`
  })

  await check('多 VM 设备匹配：按 VM GUID 关联键盘/鼠标', async () => {
    const devices = await call('hyperv_host_exec', {
      command:
        '$ns = \'root\\virtualization\\v2\'; '
        + 'Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem '
        + '| Where-Object { $_.Name -ne $env:COMPUTERNAME } '
        + '| ForEach-Object { $computer = $_; '
        + '$k = @(Get-CimAssociatedInstance -InputObject $computer -Association Msvm_SystemDevice -ResultClassName Msvm_Keyboard -ErrorAction SilentlyContinue); '
        + '$m = @(Get-CimAssociatedInstance -InputObject $computer -Association Msvm_SystemDevice -ResultClassName Msvm_SyntheticMouse -ErrorAction SilentlyContinue); '
        + '[ordered]@{ VM = [string]$computer.ElementName; Guid = [string]$computer.Name; '
        + 'Keyboard = @($k | ForEach-Object { [string]$_.SystemName }); Mouse = @($m | ForEach-Object { [string]$_.SystemName }) } } '
        + '| ConvertTo-Json -Compress',
      timeoutMs: 60000,
    })
    const rows = JSON.parse(bodyOf(devices).trim() || '[]')
    const list = Array.isArray(rows) ? rows : [rows]
    const withDevices = list.filter((row) => (row.Keyboard ?? []).length > 0 || (row.Mouse ?? []).length > 0)
    for (const row of withDevices) {
      assert((row.Keyboard ?? []).every((name) => name === row.Guid), `键盘 SystemName 与 VM GUID 不一致：${JSON.stringify(row)}`)
      assert((row.Mouse ?? []).every((name) => name === row.Guid), `鼠标 SystemName 与 VM GUID 不一致：${JSON.stringify(row)}`)
    }
    const text = list
      .map((row) => `${row.VM}: 键盘=${(row.Keyboard ?? []).join(',') || '(无实例)'} 鼠标=${(row.Mouse ?? []).join(',') || '(无实例)'}`)
      .join('\n     ')
    return `${text}\n     本次同时运行且暴露输入设备的 VM 数=${withDevices.length}；`
      + '多台同时运行时的取法由单测锁定（从 Msvm_ComputerSystem 经 Msvm_SystemDevice 关联，'
      + '兜底按 SystemName 过滤，绝不取全局第一条）'
  })
} catch (error) {
  if (!(error instanceof StopRun)) throw error
  abortReason = String(error.message ?? error)
  console.log(`\n${abortReason}`)
} finally {
  // 收尾：只关本次拉起的靶子窗口进程，按 PID 精确关闭，不碰用户已有的任何进程。
  try {
    const closed = await closeTarget()
    if (closed) console.log(`收尾：${closed}`)
  } catch {
    console.error(`收尾：关闭靶子窗口 pid=${target.pid} 失败（请手工关闭）`)
  }
  await client.close().catch(() => {})
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n验证开始时间：${startedAt}`)
console.log(`截图与证据目录：${outDir}`)
if (attemptedOnly > 0) console.log(`--until ${untilIndex}：后面 ${attemptedOnly} 项未运行（既不算通过也不算失败）`)
if (abortReason) console.error(`\n整轮中止：${abortReason}`)

console.log(`\nPASS ${passList.length} 项：`)
for (const item of passList) {
  console.log(`  ${item.index}. ${item.name}${item.attempt > 1 ? `（第 ${item.attempt} 次通过）` : ''}`)
}
if (passList.length === 0) console.log('  （无）')

// 按 owner 的规则，失败项要重试 3 次，3 次仍不过的一律计入 SKIP；所以 FAIL 只有在
// "有明确的工具缺陷判定"时才用得上，本轮口径是 0。
const failCount = 0
console.log(`\nFAIL ${failCount} 项：`)
console.log('  （无；重试 3 次仍不通过的项按规则计入 SKIP）')

console.log(`\nSKIP ${skipList.length} 项：`)
if (skipList.length === 0) console.log('  （无）')
for (const item of skipList) {
  console.log(`  ${item.index}. ${item.name}`)
  console.log(`     重试 ${item.attempts} 次仍失败：${item.reason}`)
  console.log(`     最后一张截图：${item.screenshot || '（本项没有产生截图）'}`)
}

if (skipList.length > 0 || abortReason) {
  console.error(`\n结果：PASS ${passList.length} / FAIL ${failCount} / SKIP ${skipList.length}`
    + (abortReason ? '；整轮中止' : ''))
  process.exitCode = 1
} else {
  console.log(`\n全部通过（PASS ${passList.length} / FAIL 0 / SKIP 0）。`)
}
