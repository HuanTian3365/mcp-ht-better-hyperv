/**
 * Server 设置及其校验。
 *
 * 本 server 只有两个可调设置，全部来自启动它的进程环境：
 *
 *   HYPERV_ELEVATE_TIMEOUT_MS   默认 90000，必须是 >= 5000 的数值
 *   HYPERV_KEEP_SCRIPTS         默认 false；接受 true/1/yes/on 与 false/0/no/off
 *
 * 行为刻意保持宽松：非法值回落到默认值并记录告警，而不是拒绝启动。理由是这两个设置
 * 只影响单次调用的预算与调试行为，为一个写错的变量让整个 server 起不来并不划算。
 */

/** 一次提权进程的默认时间预算，单位毫秒。 */
export const DEFAULT_ELEVATE_TIMEOUT_MS = 90000

/** 本 server 实际读取的设置项。 */
export const SUPPORTED_SETTINGS = ['HYPERV_ELEVATE_TIMEOUT_MS', 'HYPERV_KEEP_SCRIPTS']

/**
 * 解析布尔型环境变量。
 * @param {string} raw
 * @returns {boolean|null} 无法识别为布尔值时返回 null
 */
function parseBoolean(raw) {
  const value = raw.trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(value)) return true
  if (['false', '0', 'no', 'off'].includes(value)) return false
  return null
}

/**
 * 读取并校验设置。空白值等同于未设置，不产生告警。
 *
 * @param {{ warn: (event: string, detail?: unknown) => void }} logger
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ elevateTimeoutMs: number, keepScripts: boolean }}
 */
export function loadSettings(logger, env = process.env) {
  let elevateTimeoutMs = DEFAULT_ELEVATE_TIMEOUT_MS
  const rawTimeout = typeof env?.HYPERV_ELEVATE_TIMEOUT_MS === 'string'
    ? env.HYPERV_ELEVATE_TIMEOUT_MS.trim()
    : ''
  if (rawTimeout.length > 0) {
    const timeout = Number(rawTimeout)
    if (Number.isFinite(timeout) && timeout >= 5000) {
      elevateTimeoutMs = Math.trunc(timeout)
    } else {
      logger.warn('config.invalid-elevateTimeoutMs', {
        received: rawTimeout,
        using: DEFAULT_ELEVATE_TIMEOUT_MS,
        requirement: '数值，且不小于 5000（毫秒）',
      })
    }
  }

  let keepScripts = false
  const rawKeep = typeof env?.HYPERV_KEEP_SCRIPTS === 'string' ? env.HYPERV_KEEP_SCRIPTS.trim() : ''
  if (rawKeep.length > 0) {
    const parsed = parseBoolean(rawKeep)
    if (parsed === null) {
      logger.warn('config.invalid-keepScripts', {
        received: rawKeep,
        using: false,
        requirement: '布尔值（true/false、1/0、yes/no、on/off）',
      })
    } else {
      keepScripts = parsed
    }
  }

  // 保留临时脚本意味着明文凭据会留在系统临时目录，启动时就把风险说出来。
  if (keepScripts) {
    logger.warn(
      'config.keepScripts-enabled',
      '临时提权脚本将保留在系统临时目录中；脚本内包含明文凭据，仅应在排查问题时临时开启。',
    )
  }

  return { elevateTimeoutMs, keepScripts }
}
