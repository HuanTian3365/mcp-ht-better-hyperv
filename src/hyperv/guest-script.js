/**
 * 生成在“已提权的宿主会话”里运行、并由它去够到客机的 PowerShell 脚本。
 *
 * 这里必须同时成立三件事：
 *
 *   1. 空密码分支必须用 `[PSCredential]::new()` 配一个新建的 `[SecureString]`。
 *      `ConvertTo-SecureString ''` 会直接拒绝空字符串，`New-Object PSCredential` 也拒绝
 *      空密码——任一处写错都会让 `$cred` 变成 null，而 `-Credential $null` 会让
 *      PowerShell 弹出 GUI 提示，然后永远不返回。
 *   2. 用户的命令以 UTF-8 base64 传递，引号、换行和非 ASCII 文本都能原样抵达。它在客机内
 *      由一个 scriptblock 解码，而不是重新解析。
 *   3. 每个结果都写进结果文件。提权进程的 stdout 不是可靠通道，文件才是唯一可信的那个。
 */

/** 把一个值转义成 PowerShell 单引号字面量。 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 生成凭据准备代码。
 *
 * @param {{ username: string, secret: string }} credential
 * @returns {string} 运行后把凭据留在 `$cred` 的 PowerShell 代码
 */
export function credentialBlock({ username, secret }) {
  if (typeof secret === 'string' && secret.length > 0) {
    return `$sec = ConvertTo-SecureString ${psQuote(secret)} -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential(${psQuote(username)}, $sec)`
  }
  // 空密码：只能走这条路径，见文件头第 1 条。
  return `$ss = New-Object System.Security.SecureString
$cred = [System.Management.Automation.PSCredential]::new(${psQuote(username)}, $ss)`
}

/**
 * 客机执行前的公共闸门：查虚拟机、必要时自动开机、并给 Node 侧留下一份结构化的 reason。
 *
 * 闸门本身不做客机连接，只保证“VM 存在且已通电”，以及“客机里有活着的系统”这两个前提。
 *
 * 导出是为了让剪贴板注入复用同一套前置条件与同一份结构化 reason（见 `clipboard.js`），
 * 而不是复制一份会各自漂移的副本。
 *
 * @param {string} vm
 */
export function vmGate(vm) {
  return String.raw`
$vmName = ${psQuote(vm)}
$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) {
  [ordered]@{ ok = $false; reason = 'VM_NOT_FOUND' } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}
if ($vm.State -ne 'Running') {
  try {
    if ($vm.State -ne 'Off') { Stop-VM -Name $vmName -TurnOff -Force -ErrorAction SilentlyContinue }
    Start-VM -Name $vmName -ErrorAction Stop
  } catch {
    [ordered]@{ ok = $false; reason = 'VM_NOT_RUNNING'; errorType = $_.Exception.GetType().FullName; errorMessage = $_.Exception.Message } |
      ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
    exit 0
  }
  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Milliseconds 500
    $vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
  } while ($vm -and $vm.State -ne 'Running' -and (Get-Date) -lt $deadline)
  if (-not $vm -or $vm.State -ne 'Running') {
    [ordered]@{ ok = $false; reason = 'VM_NOT_RUNNING' } |
      ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
    exit 0
  }
}

# 虚拟机在运行，不等于里面有一个运行中的操作系统。没有装客机系统、还在开机、系统崩了，
# 或者缺少 Hyper-V 集成服务的虚拟机，永远无法接受 PowerShell Direct 连接——而它抛出的
# 异常和“密码错了”完全无法区分。心跳是 Hyper-V 暴露的、唯一能说明“里面有活系统”的信号，
# 所以连接之前先等心跳，并把“没有客机”如实报成“没有客机”。
#
# 只有能确定表示“里面什么都没跑”的状态才算致命：Disabled 或 Unknown 说明不了
# PowerShell Direct 的情况，这两种仍然去尝试连接。
$guestLost = @('NoContact', 'Lost', 'Error')
$beat = [string]$vm.Heartbeat
if ($guestLost -contains $beat) {
  $beatDeadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
    if ($vm) { $beat = [string]$vm.Heartbeat }
  } while ($vm -and ($guestLost -contains $beat) -and (Get-Date) -lt $beatDeadline)
}
if (-not $vm -or ($guestLost -contains $beat)) {
  [ordered]@{
    ok        = $false
    reason    = 'GUEST_UNAVAILABLE'
    heartbeat = $beat
    state     = $(if ($vm) { [string]$vm.State } else { 'Unknown' })
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}
`
}

/**
 * 在客机内以管理员身份运行一段 PowerShell 的脚本。
 *
 * 工作目录是在客机里解析的，不是在这边：PowerShell Direct 会落在远程会话继承的目录下，
 * 那个目录稳定但并不显然，调用方脚本里的相对路径会静默落空。解析出的实际目录会随输出
 * 一起返回，调用方能看到命令究竟在哪里跑过。
 *
 * @param {{ vm: string, credential: { username: string, secret: string }, command: string,
 *           workingDirectory?: string }} input
 */
export function buildExecScript({ vm, credential, command, workingDirectory = '' }) {
  const commandB64 = Buffer.from(command, 'utf8').toString('base64')
  const workingDirectoryB64 = Buffer.from(workingDirectory ?? '', 'utf8').toString('base64')
  return String.raw`
$ErrorActionPreference = 'Stop'
${vmGate(vm)}
${credentialBlock(credential)}

$userCode = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${commandB64}'))
$workDir  = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${workingDirectoryB64}'))

$runner = {
  param($code, $dir)
  $ErrorActionPreference = 'Continue'
  $lastExit = 0
  if (-not [string]::IsNullOrWhiteSpace($dir)) {
    try {
      Set-Location -LiteralPath $dir -ErrorAction Stop
    } catch {
      return [ordered]@{
        output   = "无法切换到工作目录 '$dir'：$($_.Exception.Message)"
        exitCode = 1
        cwd      = ''
      }
    }
  }
  try {
    $text = & ([ScriptBlock]::Create($code)) 2>&1 | Out-String
  } catch {
    $text = ($_ | Out-String)
    $lastExit = 1
  }
  if ($null -ne $LASTEXITCODE) { $lastExit = [int]$LASTEXITCODE }
  [ordered]@{ output = [string]$text; exitCode = [int]$lastExit; cwd = [string](Get-Location).Path }
}

$res = Invoke-Command -VMName $vmName -Credential $cred -ScriptBlock $runner -ArgumentList $userCode, $workDir -ErrorAction Stop

[ordered]@{
  ok            = $true
  output        = [string]$res.output
  guestExitCode = [int]$res.exitCode
  cwd           = [string]$res.cwd
} | ConvertTo-Json -Compress -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * 启动 / 停止 / 重启用的脚本。
 *
 * 停止有两种完全不同的语义，且不可互换，所以由参数显式选择而不是靠推断：`shutdown`
 * 请客机自行关闭，`turnoff` 直接断电并丢掉未保存的内容。
 *
 * @param {{ vm: string, action: 'start'|'stop'|'restart', mode?: 'shutdown'|'turnoff', timeoutSec?: number }} input
 */
export function buildLifecycleScript({ vm, action, mode = 'shutdown', timeoutSec = 120 }) {
  const stopCall =
    mode === 'turnoff'
      ? `Stop-VM -Name $vmName -TurnOff -Force -ErrorAction Stop`
      : `Stop-VM -Name $vmName -Force -ErrorAction Stop`

  let verb
  if (action === 'start') verb = `Start-VM -Name $vmName -ErrorAction Stop`
  else if (action === 'stop') verb = stopCall
  // 重启要先等电源状态真的到 Off，否则 Start-VM 会撞上还没停完的机器。
  else verb = `${stopCall}
$waitOff = (Get-Date).AddSeconds(${timeoutSec})
do { Start-Sleep -Milliseconds 500; $cur = Get-VM -Name $vmName -ErrorAction SilentlyContinue } while ($cur -and $cur.State -ne 'Off' -and (Get-Date) -lt $waitOff)
Start-VM -Name $vmName -ErrorAction Stop`

  const targetState = action === 'stop' ? 'Off' : 'Running'

  return String.raw`
$ErrorActionPreference = 'Stop'
$vmName = ${psQuote(vm)}
$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) {
  [ordered]@{ ok = $false; reason = 'VM_NOT_FOUND' } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

${verb}

$deadline = (Get-Date).AddSeconds(${timeoutSec})
do {
  Start-Sleep -Milliseconds 500
  $cur = Get-VM -Name $vmName -ErrorAction SilentlyContinue
} while ($cur -and [string]$cur.State -ne '${targetState}' -and (Get-Date) -lt $deadline)

$final = Get-VM -Name $vmName -ErrorAction SilentlyContinue
[ordered]@{ ok = $true; state = [string]$final.State; name = [string]$final.Name } |
  ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}
