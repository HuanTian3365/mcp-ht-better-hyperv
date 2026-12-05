/**
 * 失败分类。
 *
 * 按层排除，绝不匹配错误消息文本。Windows 的错误文本是本地化的——同一个故障在一台机器
 * 上显示“凭据无效”，在另一台上显示“Invalid credentials”——所以只使用稳定的信号：
 * .NET 类型名、枚举值、SID、退出码，以及本模块自己写进结果文件的标记。
 */

export const Code = {
  NEED_CREDENTIAL: 'NEED_CREDENTIAL',
  CREDENTIAL_UNAVAILABLE: 'CREDENTIAL_UNAVAILABLE',
  HYPERV_UNAVAILABLE: 'HYPERV_UNAVAILABLE',
  ELEVATION_UNAVAILABLE: 'ELEVATION_UNAVAILABLE',
  ELEVATION_DENIED: 'ELEVATION_DENIED',
  VM_NOT_FOUND: 'VM_NOT_FOUND',
  VM_NOT_RUNNING: 'VM_NOT_RUNNING',
  GUEST_UNAVAILABLE: 'GUEST_UNAVAILABLE',
  AUTH_FAILED: 'AUTH_FAILED',
  TIMEOUT: 'TIMEOUT',
  GUEST_ERROR: 'GUEST_ERROR',
  // 参数本身不合法（类型不对、键名无法识别、坐标/区域越界、路径形态不支持）。
  // 截图、鼠标、键盘、编排都用它；前 8 个工具沿用的那套参数行为不做改动。
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
}

export class HyperVError extends Error {
  /**
   * @param {string} code 取 {@link Code} 中的一个值
   * @param {string} message 面向模型的解释文本
   * @param {{ detail?: string, credentialCleared?: boolean }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'HyperVError'
    this.code = code
    this.detail = extra.detail
    this.credentialCleared = extra.credentialCleared === true
  }
}

/**
 * 认证形态的失败全部归并成一个错误码。
 *
 * `PSDirectException` 只能说明通过 PowerShell Direct 没能连上客机，无法区分是密码错、
 * 账户不在客机管理员组内，还是客机仍然禁止空密码。这三种情况对调用方而言补救路径相同
 * ——清掉已存凭据、重新提供——按消息文本再细分只会增加脆弱性而不增加信息。
 */
const AUTH_ERROR_TYPES = new Set([
  'System.Management.Automation.Remoting.PSDirectException',
])

/**
 * 把一次执行结果映射成 HyperVError。
 *
 * 判定顺序就是排除顺序：先看超时，再看提权被拒，再看异常类型，最后才退化成通用失败。
 *
 * @param {Awaited<ReturnType<import('./executor.js').OneShotExecutor['run']>>} outcome
 * @param {{ vm: string }} context
 * @returns {HyperVError|null} 成功时返回 null
 */
export function classifyExecutionFailure(outcome, context) {
  if (outcome.ok) return null

  if (outcome.timedOut) {
    return new HyperVError(Code.TIMEOUT, `在 ${context.vm} 上执行超时，输出可能不完整。`)
  }
  if (outcome.elevateDenied) {
    return new HyperVError(
      Code.ELEVATION_DENIED,
      '提权被拒绝或取消，无法访问 Hyper-V。请在弹出的 UAC 提示中点击“是”。',
      { detail: outcome.launcherOutput },
    )
  }

  const errorType = outcome.data?.errorType
  const errorMessage = outcome.data?.errorMessage

  if (typeof errorType === 'string' && AUTH_ERROR_TYPES.has(errorType)) {
    return new HyperVError(
      Code.AUTH_FAILED,
      `无法登录虚拟机 ${context.vm}。可能是：密码错误、该账户不在 Guest 的 Administrators 组内、或 Guest 为空密码但未放开 LimitBlankPasswordUse。凭证已清除，请重新提供。`,
      { detail: errorMessage },
    )
  }

  // 结果文件缺失：提权进程没有走到写结果那一步，只能靠退出码和 launcher 输出解释。
  if (!outcome.data) {
    return new HyperVError(
      Code.GUEST_ERROR,
      `提权进程未返回结果（退出码 ${outcome.exitCode ?? '未知'}）。${outcome.launcherOutput || ''}`.trim(),
      { detail: outcome.launcherOutput },
    )
  }

  return new HyperVError(
    Code.GUEST_ERROR,
    errorMessage ? `${errorType ?? 'Error'}: ${errorMessage}` : '执行失败，未获得错误详情。',
    { detail: errorType },
  )
}

/**
 * 判断一个 .NET 类型名是否表示“客机拒绝了我们的凭据”。
 * @param {string|undefined} errorType
 */
export function isAuthErrorType(errorType) {
  return typeof errorType === 'string' && AUTH_ERROR_TYPES.has(errorType)
}
