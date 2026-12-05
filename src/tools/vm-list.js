/**
 * `hyperv_vm_list` —— 这台机器上有什么，以及哪些虚拟机已经存了凭证。
 *
 * 在提权会话里跑 `Get-VM`（Hyper-V 管理对过滤令牌不可用），再把结果和本 server 自己维护
 * 的凭证记录拼起来。它从不读取 secret，也从不接触客机。
 */
import { credentialStatuses } from '../data/credentials.js'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const DESCRIPTION =
  'List Hyper-V virtual machines on this machine with their state, generation, CPU, memory, '
  + 'guest heartbeat, and whether a guest credential is already stored for them. Start here: it '
  + 'tells you which VM to target and whether you need to call hyperv_credential_set first. '
  + 'The HEARTBEAT column is what decides whether hyperv_exec can reach the guest at all: a '
  + 'powered-on VM with no operating system installed, or one still booting or crashed, reports '
  + 'NoContact and cannot accept a PowerShell Direct connection, no matter what credential is '
  + 'stored. Listing, start/stop/restart and hyperv_host_exec never need a guest OS.'

// 一次 Get-VM 把所有列都取回来，避免每台虚拟机再单独查询。
const LIST_SCRIPT = String.raw`
$vms = @(Get-VM -ErrorAction Stop | ForEach-Object {
  $v = $_
  $up = ''
  try { if ($v.Uptime) { $up = $v.Uptime.ToString() } } catch { $up = '' }
  [ordered]@{
    name       = [string]$v.Name
    state      = [string]$v.State
    generation = [int]$v.Generation
    cpu        = [int]$v.ProcessorCount
    memoryMb   = [int][math]::Round($v.MemoryAssigned / 1MB)
    uptime     = $up
    heartbeat  = [string]$v.Heartbeat
  }
})
[ordered]@{ ok = $true; vms = $vms } |
  ConvertTo-Json -Depth 6 -Compress |
  Set-Content -LiteralPath $ResultPath -Encoding utf8
`

/**
 * 计算显示宽度：CJK 字符在等宽字体里占两列，否则表格会错位。
 *
 * @param {string} name
 */
function displayWidth(name) {
  let w = 0
  for (const ch of String(name ?? '')) {
    const cp = ch.codePointAt(0) ?? 0
    w += cp > 0x2e80 && cp < 0xffef ? 2 : 1
  }
  return w
}

/** 按显示宽度右侧补空格。 */
function padDisplay(text, width) {
  const value = String(text ?? '')
  return value + ' '.repeat(Math.max(0, width - displayWidth(value)))
}

export function registerVmListTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_vm_list',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    output: TEXT_OUTPUT,
    // 只读，多个调用可以同时跑。
    isConcurrencySafe: () => true,
    async execute() {
      const { env, executor, logger } = runtime

      if (!env.hypervAvailable) {
        const detail = env.notes.length > 0 ? env.notes.join('\n') : '未检测到可用的 Hyper-V。'
        throw new HyperVError(Code.HYPERV_UNAVAILABLE, `本机无法管理 Hyper-V：\n${detail}`)
      }
      if (!env.inAdminGroup && !env.elevated) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前用户不在本地 Administrators 组内，无法取得 Hyper-V 管理权限。请用管理员账户运行本 MCP server 的宿主程序。',
        )
      }

      const outcome = await executor.run(LIST_SCRIPT, { timeoutMs: 20000 })
      const failure = classifyExecutionFailure(outcome, { vm: '(host)' })
      if (failure) throw failure

      const vms = Array.isArray(outcome.data?.vms) ? outcome.data.vms : []
      const creds = await credentialStatuses(ctx)

      logger?.info?.('vm.list', {
        count: vms.length,
        withCredential: creds.size,
        guestReady: vms.filter((vm) => vm.heartbeat === 'Ok').length,
      })

      if (vms.length === 0) return '这台机器上没有任何 Hyper-V 虚拟机。'

      const header = [
        padDisplay('NAME', 20),
        padDisplay('STATE', 10),
        padDisplay('GEN', 4),
        padDisplay('VCPU', 5),
        padDisplay('MEMORY', 9),
        padDisplay('HEARTBEAT', 12),
        'CREDENTIAL',
      ].join('  ')

      const rows = vms.map((vm) => {
        const has = creds.get(vm.name) === true
        return [
          padDisplay(vm.name, 20),
          padDisplay(vm.state, 10),
          padDisplay(vm.generation, 4),
          padDisplay(vm.cpu, 5),
          padDisplay(vm.memoryMb > 0 ? `${vm.memoryMb} MB` : '—', 9),
          padDisplay(vm.heartbeat || '—', 12),
          has ? '已保存' : '未配置',
        ].join('  ')
      })

      // 表格之后附上心跳语义说明，避免调用方把“通电”误读成“客机可用”。
      const notes = []
      notes.push(
        '',
        'HEARTBEAT 是客机操作系统的存活信号，与电源状态不是一回事：',
        '  Ok       客机系统在运行，hyperv_exec 可以连接',
        '  NoContact 没有可响应的客机 —— 未安装系统、仍在开机、崩溃或未引导',
        '  Lost/Error 客机系统失去响应',
        '  Disabled/Unknown 心跳不可判定（例如集成服务被关闭），PowerShell Direct 仍可能可用',
        '只有 heartbeat=Ok 时 hyperv_exec 才可能成功；列表、开关机、hyperv_host_exec 都不需要客机系统。',
      )
      if (env.notes.length > 0) {
        notes.push('', '环境提示：', ...env.notes.map((n) => `  - ${n}`))
      }

      return [`共 ${vms.length} 台虚拟机`, '', header, ...rows, ...notes].join('\n')
    },
  })
}
