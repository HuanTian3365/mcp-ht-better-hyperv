/**
 * `hyperv_vm_start` / `hyperv_vm_stop` / `hyperv_vm_restart`。
 *
 * “停止”有两种确实不同的含义，且不可互换，因此这里把它做成显式参数而不是靠推断：
 * `shutdown` 请客机自行关闭，`turnoff` 直接断电并丢掉未保存的内容。
 */
import { clearCredential } from '../data/credentials.js'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'
import { buildLifecycleScript } from '../hyperv/guest-script.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const VM_PARAM = {
  type: 'string',
  description: 'Name of the Hyper-V virtual machine.',
}

const TIMEOUT_PARAM = {
  type: 'integer',
  description: 'How long to wait for the target state, in seconds. Default 120.',
}

const MODE_PARAM = {
  type: 'string',
  enum: ['shutdown', 'turnoff'],
  description:
    'stop only. shutdown (default) asks the guest to close down cleanly; '
    + 'turnoff cuts power immediately and loses unsaved work inside the guest.',
}

/**
 * 三个生命周期工具共用一份实现，只有动作和是否暴露 mode 不同。
 *
 * @param {any} ctx
 * @param {any} runtime
 * @param {{ name: string, action: 'start'|'stop'|'restart', description: string, withMode?: boolean }} spec
 */
function registerLifecycle(ctx, runtime, spec) {
  const properties = { vm: VM_PARAM, timeoutSec: TIMEOUT_PARAM }
  if (spec.withMode) properties.mode = MODE_PARAM

  ctx.tools.register({
    name: spec.name,
    description: spec.description,
    parameters: {
      type: 'object',
      properties,
      required: ['vm'],
    },
    output: TEXT_OUTPUT,
    // 会改变机器状态，两次调用不能交叉。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}
      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      if (!vm) throw new HyperVError(Code.GUEST_ERROR, '参数 vm 不能为空。')

      const timeoutSec =
        Number.isFinite(input.timeoutSec) && input.timeoutSec > 0
          ? Math.trunc(input.timeoutSec)
          : 120
      const mode = input.mode === 'turnoff' ? 'turnoff' : 'shutdown'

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

      const script = buildLifecycleScript({ vm, action: spec.action, mode, timeoutSec })
      const startedAt = Date.now()
      // 脚本自己会在 timeoutSec 后放弃轮询，这里额外给 30 秒启动与收尾余量。
      const outcome = await executor.run(script, { timeoutMs: (timeoutSec + 30) * 1000 })

      // 虚拟机不存在时，留下的凭证只会成为噪声，顺手清掉并明确告知。
      if (outcome.data?.reason === 'VM_NOT_FOUND') {
        logger?.warn?.('vm.lifecycle.missing', { vm, action: spec.action })
        await clearCredential(ctx, vm).catch(() => {})
        throw new HyperVError(
          Code.VM_NOT_FOUND,
          `找不到名为 ${vm} 的虚拟机，已清除其凭证。请用 hyperv_vm_list 确认名称。`,
          { credentialCleared: true },
        )
      }

      const failure = classifyExecutionFailure(outcome, { vm })
      if (failure) {
        logger?.error?.('vm.lifecycle.failed', {
          vm,
          action: spec.action,
          code: failure.code,
          elapsedMs: Date.now() - startedAt,
        })
        throw failure
      }

      const state = outcome.data?.state ?? '未知'
      logger?.info?.('vm.lifecycle', {
        vm,
        action: spec.action,
        mode: spec.withMode ? mode : undefined,
        state,
        elapsedMs: Date.now() - startedAt,
      })
      return `${vm} → ${state}`
    },
  })
}

export function registerLifecycleTools(ctx, runtime) {
  registerLifecycle(ctx, runtime, {
    name: 'hyperv_vm_start',
    action: 'start',
    description: 'Start a Hyper-V virtual machine and wait until it is Running.',
  })
  registerLifecycle(ctx, runtime, {
    name: 'hyperv_vm_stop',
    action: 'stop',
    description:
      'Stop a Hyper-V virtual machine and wait until it is Off. '
      + 'mode=shutdown (default) closes down cleanly; mode=turnoff cuts power and loses unsaved guest data.',
    withMode: true,
  })
  registerLifecycle(ctx, runtime, {
    name: 'hyperv_vm_restart',
    action: 'restart',
    description: 'Restart a Hyper-V virtual machine: stop, wait for Off, start, wait for Running.',
    withMode: true,
  })
}
