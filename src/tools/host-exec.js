/**
 * `hyperv_host_exec` —— 在**宿主机**上以 Hyper-V 管理员权限运行 PowerShell。
 *
 * 这个工具为什么存在：MCP server 可能运行在过滤令牌下，于是普通的 shell 调用在所有需要
 * 提权的 Hyper-V 管理面上都只得到 "Access denied"（退出码 1）——`Get-VMHost*`、GPU 分区
 * （`Get-VMHostPartitionableGpu`、`Get-VMGpuPartitionAdapter`）、
 * `Mount-VHD`/`Optimize-VHD`/`Compare-VHD`、`Import-VM`/`Export-VM`、网卡与处理器设置，
 * 以及任何读取 Hyper-V 配置存储的操作。把这些都接到虚拟机工具已经在用的同一条提权路径上，
 * 那堵墙就变成一次工具调用。
 *
 * 下面四个决定的存在目的，是让某类边界情况不再表现为一个令人费解的失败，而不是为了增加
 * 功能：
 *
 *   - 调用方的源码以 base64 UTF-8 传递，而不是作为包装脚本里的字面量。here-string 遇到
 *     以 `'@` 开头的一行会提前结束，任何引号方案又会破坏中日韩文本或内嵌引号。base64 里
 *     根本没有元字符。
 *   - 工作目录显式设置。`Start-Process -Verb RunAs` 会让提权进程落在
 *     `C:\Windows\System32`，因此在普通 shell 里能用的相对路径在这里会静默落空。解析出的
 *     实际目录会随输出一起返回。
 *   - 当前进程没有交互桌面时（Session 0、会话断开或锁屏）直接拒绝提权：那里显示不出 UAC，
 *     干等到超时也只会得到一个没有信息量的结果。
 *   - 提权失败的解释会对着本机真实的 `ConsentPromptBehaviorAdmin` 取值给出，因为“被拒绝”
 *     在这个值不同的机器上意味着五种不同的情况。
 *
 * 作用范围靠约定而不是靠代码限制在 Hyper-V 及其虚拟机上。工具描述里写明了这条边界并禁止
 * 把它当通用管理员 shell 使用。背后刻意没有 cmdlet 白名单：那种过滤很容易绕过（别名、
 * 函数、splatting、.NET 类型），却仍会误伤合法的边界用法，所以约束放在调用方读得到的地方，
 * 作为一种自觉遵守的约定。
 */
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/**
 * 单次调用保留的输出上限。
 *
 * 对大型虚拟机做一次 CIM 查询可能产生数兆的格式化文本，把它整个塞进工具结果的代价远大于
 * 它提供的信息；因此保留头尾，中间标注为已省略。
 */
const MAX_OUTPUT_CHARS = 200000

const DESCRIPTION =
  'Run a PowerShell script on the HOST machine with Hyper-V administrator rights (elevated). '
  + 'Use this instead of a plain shell tool for any Hyper-V work that needs host administrator '
  + 'access, which a non-elevated shell answers with "Access denied": Get-VMHost*, '
  + 'Get-VMHostPartitionableGpu / Get-VMGpuPartitionAdapter / Add-VMGpuPartitionAdapter, '
  + 'Get-VMProcessor / Set-VMProcessor, Get-VMNetworkAdapter*, Mount-VHD / Dismount-VHD / '
  + 'Optimize-VHD / Resize-VHD / Compare-VHD, Import-VM / Export-VM / Move-VM, '
  + 'Get-VMSnapshot / Checkpoint-VM, Get-VMFirmware / Set-VMFirmware, Get-VMHost*, '
  + 'and reading C:\\ProgramData\\Microsoft\\Windows\\Hyper-V (including .vmcx/.vmrs files). '
  + 'Runs on the host, not inside a guest — use hyperv_exec for commands inside a VM. '
  + 'stdout and stderr are merged and returned verbatim, with the elevated process exit code. '
  + 'Elevation is silent when UAC allows it; otherwise the user sees a UAC prompt, and '
  + 'declining it is reported as an error instead of being retried. '
  + 'SCOPE — this tool is for Hyper-V and its virtual machines only. It is not a general '
  + 'administrator shell: do not use it for unrelated system changes, software installation, '
  + 'service or registry edits, reading or writing files the caller could reach by itself, '
  + 'or any script that has nothing to do with Hyper-V or its VMs. If a command needs no host '
  + 'administrator rights, or is not about Hyper-V and its virtual machines, use the ordinary '
  + 'shell tool instead. This boundary is an agreement with the user, not a technical control: '
  + 'nothing in the code rejects a command outside Hyper-V, so keeping to it is the caller\'s '
  + 'responsibility.'

const PARAMETERS = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description:
        'PowerShell source to run elevated on the host. May be multi-line and may contain '
        + 'pipeline syntax; it behaves as one script block.',
    },
    workingDirectory: {
      type: 'string',
      description:
        'Directory the elevated script starts in. Defaults to the current user\'s profile '
        + 'directory. Set it explicitly when the script uses relative paths.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Overall timeout in milliseconds. Default 120000.',
    },
  },
  required: ['command'],
}

/** @param {string} text */
function toBase64Utf8(text) {
  return Buffer.from(text, 'utf8').toString('base64')
}

/**
 * 包装调用方源码，让两条流合成一个文本值返回。
 *
 * 脚本主体跑在一个嵌套 runspace 里，而不是内联执行。原因在超时：拉起这个提权进程的
 * launcher 运行在过滤令牌下，而中等完整性进程无法终止高完整性进程——那里的 `taskkill`
 * 会以 Access denied 失败，于是一个跑过头的脚本能躲过所有来自外部的停止尝试。把计时器放
 * 在提权进程内部，是唯一真正能停下来的位置，同时还能把超时如实报成超时，而不是一个没头
 * 没脑的退出码。
 *
 * @param {string} command 调用方给出的 PowerShell 源码
 * @param {string} workingDirectory 解析后的起始目录，可能为空
 * @param {number} timeoutMs 脚本自身的时间预算
 */
function buildScript(command, workingDirectory, timeoutMs) {
  return `$__mcpSource = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toBase64Utf8(command)}'))
$__mcpTarget = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toBase64Utf8(workingDirectory)}'))
if ([string]::IsNullOrWhiteSpace($__mcpTarget)) { $__mcpTarget = $env:USERPROFILE }
try {
  $null = [ScriptBlock]::Create($__mcpSource)
} catch {
  [ordered]@{ ok = $false; errorType = 'ParseError'; errorMessage = $_.Exception.Message } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
try {
  Set-Location -LiteralPath $__mcpTarget -ErrorAction Stop
} catch {
  [ordered]@{
    ok = $false
    errorType = 'WorkingDirectoryError'
    errorMessage = "无法切换到工作目录 '$__mcpTarget'：$($_.Exception.Message)"
  } | ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
$__mcpRunner = [PowerShell]::Create()
$null = $__mcpRunner.AddScript('param($source)
$block = [ScriptBlock]::Create($source)
& $block 2>&1 | Out-String')
$null = $__mcpRunner.AddArgument($__mcpSource)
$__mcpAsync = $__mcpRunner.BeginInvoke()
if (-not $__mcpAsync.AsyncWaitHandle.WaitOne(${timeoutMs})) {
  try { $__mcpRunner.Stop() } catch {}
  try { $__mcpRunner.Dispose() } catch {}
  [ordered]@{ ok = $false; errorType = 'Timeout'; errorMessage = '脚本在 ${timeoutMs} ms 内未完成，已终止执行。' } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
$__mcpOutput = ''
try {
  $__mcpOutput = ($__mcpRunner.EndInvoke($__mcpAsync) | Out-String)
} catch {
  # 嵌套 runspace 的异常常被包一层，剥到最内层才是真正的原因。
  $__mcpError = $_.Exception
  while ($null -ne $__mcpError.InnerException) { $__mcpError = $__mcpError.InnerException }
  try { $__mcpRunner.Dispose() } catch {}
  [ordered]@{ ok = $false; errorType = $__mcpError.GetType().FullName; errorMessage = $__mcpError.Message } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
try { $__mcpRunner.Dispose() } catch {}
[ordered]@{ ok = $true; output = $__mcpOutput; cwd = (Get-Location).Path } |
  ConvertTo-Json -Compress -Depth 6 |
  Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * 对着本机实际生效的 UAC 同意策略解释一次提权被拒。
 *
 * 笼统地说“提示被拒绝”在这些取值里有一半是错的，因此逐个值给出对应说法。
 *
 * @param {import('../hyperv/preflight.js').EnvironmentReport} env
 */
function explainElevationFailure(env) {
  const consent = env.uacConsent
  /** @type {Record<number, string>} */
  const byPolicy = {
    0: '本机 UAC 配置为静默提权（ConsentPromptBehaviorAdmin=0），理论上不应出现拒绝；可能是组策略或安全软件拦截了 RunAs。',
    1: '本机 UAC 要求输入管理员凭据（ConsentPromptBehaviorAdmin=1），但没有人能输入。',
    2: '本机 UAC 要求在安全桌面上点击“是”（ConsentPromptBehaviorAdmin=2），提示被拒绝或无人响应。',
    3: '本机 UAC 要求输入管理员凭据（ConsentPromptBehaviorAdmin=3），但没有人能输入。',
    4: '本机 UAC 要求点击“是”（ConsentPromptBehaviorAdmin=4），提示被拒绝或无人响应。',
    5: '本机 UAC 对非 Windows 程序要求点击“是”（ConsentPromptBehaviorAdmin=5，Windows 默认），提示被拒绝或无人响应。',
  }

  const reason =
    typeof consent === 'number' && byPolicy[consent] !== undefined
      ? byPolicy[consent]
      : '提权请求被拒绝或取消，未能取得管理员权限。'

  // 除了“被拒绝”，还有三种环境原因会让提权根本走不到用户面前，一并说清楚。
  const hints = []
  if (env.userInteractive === false) {
    hints.push('当前 MCP server 进程没有交互桌面（Session 0 或会话已断开），UAC 界面无法显示。')
  }
  if (!env.inAdminGroup) {
    hints.push('当前用户不在本地 Administrators 组内，提权需要另一个管理员账户的凭据。')
  }
  if (typeof consent === 'number' && consent !== 0) {
    hints.push('保持 MCP 客户端在前台并留意屏幕上的 UAC 提示，或让本 MCP server 以管理员身份启动，即可免去每次提权。')
  }

  return hints.length > 0 ? `${reason}\n${hints.map((h) => `- ${h}`).join('\n')}` : reason
}

/**
 * 保留超长结果的头尾，并说明丢掉了多少。
 * @param {string} text
 */
function clampOutput(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, omitted: 0 }
  // 头占四分之三、尾占四分之一：错误信息通常在开头，收尾结论通常在结尾。
  const headSize = Math.floor(MAX_OUTPUT_CHARS * 0.75)
  const tailSize = MAX_OUTPUT_CHARS - headSize
  const head = text.slice(0, headSize)
  const tail = text.slice(text.length - tailSize)
  const omitted = text.length - MAX_OUTPUT_CHARS
  return {
    text: `${head}\n\n... [输出过长，已省略中间 ${omitted} 个字符，共 ${text.length} 字符] ...\n\n${tail}`,
    omitted,
  }
}

/**
 * @param {string} value
 * @param {string} field
 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HyperVError(Code.GUEST_ERROR, `参数 ${field} 不能为空。`)
  }
  return value
}

export function registerHostExecTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_host_exec',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // 宿主脚本可能改变机器状态，两次调用不能交叉。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}

      const command = requireText(input.command, 'command')
      const workingDirectory =
        typeof input.workingDirectory === 'string' ? input.workingDirectory.trim() : ''
      const timeoutMs =
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? Math.trunc(input.timeoutMs)
          : 120000

      if (!env.powershellPath) {
        throw new HyperVError(
          Code.HYPERV_UNAVAILABLE,
          '找不到可用的 PowerShell 可执行文件，无法在宿主机上执行命令。',
        )
      }

      // UAC 界面需要桌面。没有桌面时这次调用只能以超时收场，所以立刻说明原因，而不是花光
      // 整个预算去发现这一点。
      if (!env.elevated && env.userInteractive === false) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前 MCP server 进程没有可用的交互桌面（Session 0，或会话已断开/锁屏），UAC 提权界面无法显示，'
          + '因此无法取得宿主机管理员权限。请在已登录的桌面会话中运行 MCP server，或直接以管理员身份启动它。',
        )
      }

      const startedAt = Date.now()
      // 脚本自己在 `timeoutMs` 处停下；launcher 拿到更大的预算，这样内层收尾时它还在等
      // （`innerTimeout` 必须大于内层计时器，否则 launcher 会先触发，而它本来也杀不掉一个
      // 更高完整性的进程）。
      const outcome = await executor.run(buildScript(command, workingDirectory, timeoutMs), {
        timeoutMs: timeoutMs + 30000,
        elevateTimeoutMs: timeoutMs + 120000,
      })
      const elapsedMs = Date.now() - startedAt

      // 这两类要先报，通用分类无法把它们区分开。
      if (outcome.elevateDenied) {
        logger?.warn?.('host.elevation-denied', { elapsedMs, uacConsent: env.uacConsent })
        throw new HyperVError(
          Code.ELEVATION_DENIED,
          `提权失败：${explainElevationFailure(env)}`,
          { detail: outcome.launcherOutput },
        )
      }
      if (outcome.timedOut || outcome.data?.errorType === 'Timeout') {
        logger?.warn?.('host.exec.timeout', { elapsedMs, timeoutMs })
        throw new HyperVError(
          Code.TIMEOUT,
          `在宿主机上执行超时（${timeoutMs} ms），脚本已被终止。注意：脚本内部通过 Start-Process 等启动的外部进程不会被自动结束，可能需要手工清理。`,
        )
      }

      const failure = classifyExecutionFailure(outcome, { vm: '(宿主机)' })
      if (failure) {
        logger?.error?.('host.exec.failed', { code: failure.code, elapsedMs })
        throw failure
      }

      const output = typeof outcome.data?.output === 'string' ? outcome.data.output : ''
      const cwd = typeof outcome.data?.cwd === 'string' ? outcome.data.cwd : ''
      const mode = env.elevated ? 'already-elevated' : 'elevated'
      const header = [
        `[host ${mode}]`,
        `exitCode=${outcome.exitCode}`,
        `${elapsedMs}ms`,
        cwd ? `cwd=${cwd}` : '',
      ]
        .filter(Boolean)
        .join('  ')

      // 去掉尾部空行，避免结果里出现一长串空白。
      const { text, omitted } = clampOutput(output.replace(/\r?\n\s*$/, ''))
      logger?.info?.('host.exec', {
        exitCode: outcome.exitCode,
        elapsedMs,
        elevated: !env.elevated,
        commandChars: command.length,
        outputChars: output.length,
        omittedChars: omitted,
        workingDirectory: cwd || undefined,
      })
      return text.length > 0 ? `${header}\n\n${text}` : `${header}\n\n(无输出)`
    },
  })
}
