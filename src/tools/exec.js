/**
 * `hyperv_exec` —— 在客机内以管理员身份运行 PowerShell。
 *
 * 输出原样返回：不截断、不摘要。出错时真正能指出问题的通常就是那段原文，而被裁剪过的
 * 结果只会诱使人去猜。
 */
import { clearCredential, readCredential } from '../data/credentials.js'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'
import { buildExecScript } from '../hyperv/guest-script.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const DESCRIPTION =
  'Run a PowerShell command inside a Hyper-V guest as its administrator, over PowerShell Direct. '
  + 'Returns the guest output verbatim plus the guest exit code. '
  + 'Requires a stored credential (hyperv_credential_set). '
  + 'REQUIRES A LIVE GUEST OPERATING SYSTEM — a powered-on VM is not enough: PowerShell Direct '
  + 'has no channel into a guest that has not booted a Windows OS with the Hyper-V integration '
  + 'services running. If the VM is off it is started automatically and waited for, and then '
  + 'the guest heartbeat is waited on; when no guest ever answers, the tool reports '
  + 'GUEST_UNAVAILABLE and KEEPS the stored credential, because that failure is not a password '
  + 'problem. Use hyperv_vm_list to see each VM\'s heartbeat, and hyperv_host_exec for '
  + 'host-side work that needs no guest at all. '
  + 'The working directory defaults to whatever the remote session inherits, which is stable '
  + 'but not obvious; set workingDirectory when the script uses relative paths, and the resolved '
  + 'directory is reported back with the output. '
  + 'timeoutMs bounds only the host-side wait: a command already running inside the guest keeps '
  + 'running after this call times out, because the guest is a separate machine. hyperv_host_exec '
  + 'behaves differently — it owns a timer inside the elevated process and does stop its script. '
  + 'It is a Session 0 background session: commands run, but GUI windows it opens are not visible to the user.'

const PARAMETERS = {
  type: 'object',
  properties: {
    vm: {
      type: 'string',
      description: 'Name of the Hyper-V virtual machine, as shown by hyperv_vm_list.',
    },
    command: {
      type: 'string',
      description: 'PowerShell source to run inside the guest. May be multi-line. Runs as the guest administrator.',
    },
    workingDirectory: {
      type: 'string',
      description:
        'Directory the guest script starts in. Defaults to the directory the remote session '
        + 'inherits. Set it explicitly when the script uses relative paths.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Host-side wait limit in milliseconds. Default 60000.',
    },
  },
  required: ['vm', 'command'],
}

/** @param {unknown} value */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HyperVError(Code.GUEST_ERROR, `参数 ${field} 不能为空。`)
  }
  return value
}

export function registerExecTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_exec',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // 客机里跑的命令可能改状态，两次调用不能交叉。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}

      const vm = requireText(input.vm, 'vm')
      const command = requireText(input.command, 'command')
      const workingDirectory =
        typeof input.workingDirectory === 'string' ? input.workingDirectory.trim() : ''
      const timeoutMs =
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.trunc(input.timeoutMs) : 60000

      if (!env.hypervAvailable) {
        throw new HyperVError(
          Code.HYPERV_UNAVAILABLE,
          `本机无法管理 Hyper-V：\n${env.notes.join('\n') || '未检测到可用的 Hyper-V。'}`,
        )
      }
      if (!env.inAdminGroup && !env.elevated) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前用户不在本地 Administrators 组内，无法访问 Hyper-V。',
        )
      }

      const credential = await readCredential(ctx, vm)
      if (!credential) {
        throw new HyperVError(
          Code.NEED_CREDENTIAL,
          `虚拟机 ${vm} 还没有保存凭证。请先调用 hyperv_credential_set 保存该 VM 的管理员用户名和密码（密码可以为空）。`,
        )
      }

      const script = buildExecScript({ vm, credential, command, workingDirectory })
      const startedAt = Date.now()
      const outcome = await executor.run(script, { timeoutMs })
      const elapsedMs = Date.now() - startedAt

      // 闸门自己写了结构化的 reason，它比任何异常文本都更具体。
      const reason = outcome.data?.reason
      if (reason === 'VM_NOT_FOUND') {
        // 删除凭证对用户来说是破坏性且静默的动作，因此是少数即使在失败路径上也必须
        // 留痕的行为之一。
        logger?.warn?.('guest.vm-missing', { vm, credentialCleared: true })
        await clearCredential(ctx, vm).catch(() => {})
        throw new HyperVError(
          Code.VM_NOT_FOUND,
          `找不到名为 ${vm} 的虚拟机，已清除其凭证。请用 hyperv_vm_list 确认名称。`,
          { credentialCleared: true },
        )
      }
      if (reason === 'VM_NOT_RUNNING') {
        throw new HyperVError(
          Code.VM_NOT_RUNNING,
          `虚拟机 ${vm} 未能进入运行状态，无法执行命令。`,
          { detail: outcome.data?.errorMessage },
        )
      }
      if (reason === 'GUEST_UNAVAILABLE') {
        const beat = outcome.data?.heartbeat ?? 'Unknown'
        const state = outcome.data?.state ?? 'Unknown'
        logger?.warn?.('guest.unavailable', { vm, heartbeat: beat, state, elapsedMs })
        throw new HyperVError(
          Code.GUEST_UNAVAILABLE,
          `虚拟机 ${vm} 已通电（State=${state}），但客机中没有可响应的操作系统（Heartbeat=${beat}），`
          + 'PowerShell Direct 无法连接。\n'
          + '常见原因：尚未安装操作系统、仍在开机过程中、客机崩溃或引导失败、'
          + '客机未安装或未启用 Hyper-V 集成服务、或客机是非 Windows 系统。\n'
          + '凭据已保留——这不是密码问题。请先用交互方式（vmconnect / 远程桌面）确认客机能正常启动并登录，再重试；'
          + '若只想查看或修改虚拟机配置，改用 hyperv_host_exec。',
        )
      }

      const failure = classifyExecutionFailure(outcome, { vm })
      if (failure) {
        // 认证失败说明凭据已经不可用，清掉并标记，让调用方知道需要重新提供。
        if (failure.code === Code.AUTH_FAILED) {
          logger?.warn?.('guest.auth-failed', { vm, elapsedMs, credentialCleared: true })
          await clearCredential(ctx, vm).catch(() => {})
          failure.credentialCleared = true
        } else {
          logger?.error?.('guest.exec.failed', { vm, code: failure.code, elapsedMs })
        }
        throw failure
      }

      const output = typeof outcome.data?.output === 'string' ? outcome.data.output : ''
      const guestExitCode = Number.isFinite(outcome.data?.guestExitCode)
        ? outcome.data.guestExitCode
        : 0
      const cwd = typeof outcome.data?.cwd === 'string' ? outcome.data.cwd : ''

      logger?.info?.('guest.exec', {
        vm,
        guestExitCode,
        elapsedMs,
        outputChars: output.length,
        requestedWorkingDirectory: workingDirectory || undefined,
        resolvedWorkingDirectory: cwd || undefined,
      })

      // 头部三要素：哪台机器、客机退出码、耗时；能解析出工作目录时一并给出。
      const header = [`[${vm}] exitCode=${guestExitCode}`, `${elapsedMs}ms`, cwd ? `cwd=${cwd}` : '']
        .filter(Boolean)
        .join('  ')
      return output.length > 0 ? `${header}\n\n${output}` : `${header}\n\n(无输出)`
    },
  })
}
