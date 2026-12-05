/**
 * 非 ASCII 文本的剪贴板注入。
 *
 * `Msvm_Keyboard.TypeText` 只接受 ASCII，中文、emoji、任何非 ASCII 字符都到不了客机。
 * 真机验证过的可行路径是：
 *
 *   1. 宿主机通过 PowerShell Direct 在客机里以管理员身份建一个**临时计划任务**；
 *   2. 任务主体是 `LogonType = Interactive`，因此它真的跑在已登录用户的那一个会话里，
 *      能访问该会话的剪贴板与前台窗口；
 *   3. 任务动作是 `powershell.exe -NoProfile -WindowStyle Hidden -STA -EncodedCommand <base64>`
 *      （控制台窗口必须先隐藏，否则下面的 SendKeys 会把 Ctrl+V 发给自己）。**不能用
 *      `-File`**：真机上 `-File` 返回 -196608 且脚本一行都不执行；
 *   4. 脚本备份原剪贴板 → 写入新文本 → `SendKeys '^v'` → 等目标窗口读完剪贴板 → 还原；
 *   5. 宿主机等任务结束，读回结果，然后**一定要**删掉临时任务与临时文件。
 *
 * 两个限制在这里显式承认，而不是假装没有：
 *
 *   - 剪贴板只按**文本**备份与还原。原来若是一张图、一组文件，`Get-Clipboard` 读不到，
 *     还原成空文本，这部分内容会丢。工具描述里写明了。
 *   - `SendKeys` 发给前台窗口。若前台是更高完整性级别的窗口（例如以管理员启动的编辑器），
 *     UIPI 会挡掉合成按键，此时只能看到“剪贴板已还原、但目标没变化”。
 *
 * 本模块只生成脚本：不发命令、不写文件、不记日志。
 */
import { credentialBlock, vmGate } from './guest-script.js'

/** 计划任务里执行的 PowerShell 路径（相对客机系统盘）。
 *  必须写成 `Join-Path`：`$env:SystemRoot\System32\...` 在 PowerShell 里会在变量后面直接跟
 *  反斜杠，解析成 UnexpectedToken（真机上报 ParserError，脚本一行都不执行）。 */
const GUEST_POWERSHELL = String.raw`Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'`

/**
 * 生成“在客机交互会话里粘贴文本”的提权脚本。
 *
 * @param {{ vm: string, credential: { username: string, secret: string }, text: string,
 *           sendEnter?: boolean }} input
 *   `sendEnter` 为真时，粘贴完再按一次回车——省掉一次宿主往返。
 * @returns {string} PowerShell 源码，必须由提权执行器运行
 */
export function buildClipboardPasteScript({ vm, credential, text, sendEnter = false }) {
  const textB64 = Buffer.from(text, 'utf8').toString('base64')

  return String.raw`
$ErrorActionPreference = 'Stop'
${vmGate(vm)}
${credentialBlock(credential)}

$textB64 = '${textB64}'
$sendEnter = ${sendEnter ? '$true' : '$false'}

$runner = {
  param($TextB64, $SendEnter)

  $ErrorActionPreference = 'Stop'
  $taskName = 'mcp-hyperv-clip-' + [guid]::NewGuid().ToString('N')
  $resultPath = ''
  $out = [ordered]@{ ok = $false; reason = 'UNKNOWN' }

  try {
    # 1. 必须有已登录的交互会话：LogonType=Interactive 的计划任务只能跑在有桌面会话的
    #    用户下；没有会话时任务会直接失败，或更糟——注册成功但永远不运行。
    $cs = Get-CimInstance -ClassName Win32_ComputerSystem
    $loggedOn = [string]$cs.UserName
    $explorer = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='explorer.exe'" -ErrorAction SilentlyContinue)
    if ([string]::IsNullOrWhiteSpace($loggedOn) -or $explorer.Count -eq 0) {
      return [ordered]@{
        ok        = $false
        reason    = 'NO_INTERACTIVE_SESSION'
        user      = $loggedOn
        explorer  = $explorer.Count
      }
    }

    # 2. 结果文件放在该登录用户的临时目录：任务以普通用户令牌运行，只能写自己的目录；
    #    管理员用同一条绝对路径读回来。
    $sid = ''
    try {
      $sid = (New-Object System.Security.Principal.NTAccount($loggedOn)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
      $sid = ''
    }
    $profilePath = ''
    if ($sid) {
      $profile = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue
      if ($profile) { $profilePath = [string]$profile.LocalPath }
    }
    if ([string]::IsNullOrWhiteSpace($profilePath)) {
      $profilePath = Join-Path $env:SystemDrive ('Users\' + ($loggedOn -split '\\')[-1])
    }
    $userTemp = Join-Path $profilePath 'AppData\Local\Temp'
    if (-not (Test-Path -LiteralPath $userTemp)) {
      return [ordered]@{
        ok           = $false
        reason       = 'NO_USER_TEMP'
        user         = $loggedOn
        errorMessage = "找不到登录用户的临时目录：$userTemp"
      }
    }
    $resultPath = Join-Path $userTemp ('mcp-hyperv-clip-' + [guid]::NewGuid().ToString('N') + '.json')

    # 3. 任务动作：-NoProfile -WindowStyle Hidden -STA -EncodedCommand。-File 在这台客机上
    #    实测返回 -196608 且脚本一行都不执行，所以这里绝不能出现 -File。
    #    载荷里的文本以 base64 传递，引号、换行、非 ASCII 都能原样抵达。
    $payloadTemplate = @'
$ErrorActionPreference = 'Stop'
$resultPath = '__RESULT_PATH__'
$textB64 = '__TEXT_B64__'
$sendEnter = __SEND_ENTER__
$out = [ordered]@{ ok = $false; stage = 'start' }
try {
  # 先把自己的控制台窗口藏掉：计划任务里的 powershell.exe 是控制台程序，它一旦成为前台
  # 窗口，下面 SendKeys 发出的 Ctrl+V 就会粘到自己身上，而不是调用方要的那个输入框。
  # Windows 11 默认把控制台托管给 Windows Terminal，因此还要等“终端类进程”彻底让出前台。
  Add-Type -Namespace McpClip -Name Win32 -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);'
  $consoleWindow = [McpClip.Win32]::GetConsoleWindow()
  if ($consoleWindow -ne [IntPtr]::Zero) { $null = [McpClip.Win32]::ShowWindow($consoleWindow, 0) }
  $terminalNames = @('WindowsTerminal', 'powershell', 'pwsh', 'conhost', 'OpenConsole')
  $foregroundReady = $false
  $foregroundDeadline = (Get-Date).AddSeconds(3)
  while ((Get-Date) -lt $foregroundDeadline) {
    Start-Sleep -Milliseconds 200
    $fg = [McpClip.Win32]::GetForegroundWindow()
    if ($fg -eq [IntPtr]::Zero) { continue }
    [uint32]$fgPid = 0
    $null = [McpClip.Win32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
    if ($fgPid -eq 0 -or $fgPid -eq $PID) { continue }
    $fgProcess = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
    if (-not $fgProcess) { continue }
    if ($terminalNames -contains [string]$fgProcess.ProcessName) { continue }
    $foregroundReady = $true
    break
  }
  if (-not $foregroundReady) {
    $out.ok = $false
    $out.reason = 'NO_FOREGROUND_TARGET'
    $out.errorMessage = '隐藏注入脚本自己的控制台后，前台窗口仍然是终端类进程；此时发送 Ctrl+V 只会粘到注入脚本自己身上。'
    $out | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding utf8
    return
  }
  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($textB64))
  $out.stage = 'read-clipboard'
  $original = $null
  try { $original = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { $original = $null }
  $hasOriginal = $null -ne $original
  $out.stage = 'set-clipboard'
  Set-Clipboard -Value $text
  Start-Sleep -Milliseconds 150
  $out.stage = 'sendkeys'
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 800
  if ($sendEnter) {
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 200
  }
  $out.stage = 'restore-clipboard'
  if ($hasOriginal) { Set-Clipboard -Value $original } else { Set-Clipboard -Value '' }
  Start-Sleep -Milliseconds 200
  $restored = $null
  try { $restored = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { $restored = $null }
  $out.ok = $true
  $out.hasOriginal = [bool]$hasOriginal
  $out.clipboardRestored = ($restored -eq $original)
  if ($hasOriginal) { $out.originalLength = ([string]$original).Length } else { $out.originalLength = 0 }
  $out.textLength = $text.Length
  $out.stage = 'done'
} catch {
  $out.ok = $false
  $out.errorType = $_.Exception.GetType().FullName
  $out.errorMessage = $_.Exception.Message
}
$out | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding utf8
'@

    $payload = $payloadTemplate.Replace('__RESULT_PATH__', $resultPath.Replace("'", "''")).Replace('__TEXT_B64__', [string]$TextB64).Replace('__SEND_ENTER__', $(if ($SendEnter) { '$true' } else { '$false' }))
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))

    $psExe = ${GUEST_POWERSHELL}
    if (-not (Test-Path -LiteralPath $psExe)) {
      return [ordered]@{
        ok           = $false
        reason       = 'NO_GUEST_POWERSHELL'
        errorMessage = "客机里找不到 Windows PowerShell：$psExe"
      }
    }

    $action = New-ScheduledTaskAction -Execute $psExe -Argument ('-NoProfile -WindowStyle Hidden -STA -ExecutionPolicy Bypass -EncodedCommand ' + $encoded)
    $principal = New-ScheduledTaskPrincipal -UserId $loggedOn -LogonType Interactive
    $null = Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Force

    try {
      $null = Start-ScheduledTask -TaskName $taskName

      # 4. 等任务结束。任务每次只跑 1-2 秒，30 秒足够；超时说明它卡在别处。
      $deadline = (Get-Date).AddSeconds(30)
      $state = ''
      while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if (-not $task) { $state = 'Missing'; break }
        $state = [string]$task.State
        if ($state -ne 'Running') { break }
      }

      $lastTaskResult = $null
      try {
        $info = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue
        if ($info) { $lastTaskResult = [int]$info.LastTaskResult }
      } catch {
        $lastTaskResult = $null
      }

      $payloadResult = $null
      if (Test-Path -LiteralPath $resultPath) {
        try {
          $payloadResult = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
        } catch {
          $payloadResult = $null
        }
      }

      if ($null -eq $payloadResult) {
        return [ordered]@{
          ok             = $false
          reason         = 'PAYLOAD_NOT_RUN'
          user           = $loggedOn
          taskState      = $state
          lastTaskResult = $lastTaskResult
          errorMessage   = "计划任务已启动，但没有产出结果文件（任务状态 $state，LastTaskResult=$lastTaskResult）。"
        }
      }

      return [ordered]@{
        ok                = [bool]$payloadResult.ok
        reason            = $(if ($payloadResult.ok) { '' } else { 'PAYLOAD_FAILED' })
        user              = $loggedOn
        taskState         = $state
        lastTaskResult    = $lastTaskResult
        stage             = [string]$payloadResult.stage
        textLength        = $payloadResult.textLength
        originalLength    = $payloadResult.originalLength
        clipboardRestored = [bool]$payloadResult.clipboardRestored
        errorType         = $payloadResult.errorType
        errorMessage      = $payloadResult.errorMessage
      }
    } finally {
      # 5. 临时任务与临时文件必须删掉：这条路径会创建真实的系统对象，留下就是垃圾。
      try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null } catch {}
      if ($resultPath -and (Test-Path -LiteralPath $resultPath)) {
        try { Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  } catch {
    if ($resultPath -and (Test-Path -LiteralPath $resultPath)) {
      try { Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue } catch {}
    }
    return [ordered]@{
      ok           = $false
      reason       = 'INJECTION_FAILED'
      errorType    = $_.Exception.GetType().FullName
      errorMessage = $_.Exception.Message
    }
  }
}

$res = Invoke-Command -VMName $vmName -Credential $cred -ScriptBlock $runner -ArgumentList $textB64, $sendEnter -ErrorAction Stop

[ordered]@{ ok = $true; clipboard = $res } |
  ConvertTo-Json -Compress -Depth 8 |
  Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}
