/**
 * 以不提权的方式运行一段 PowerShell 脚本。
 *
 * 脚本以 -EncodedCommand（UTF-16LE base64）传入，因此引号、换行和非 ASCII 文本永远不会
 * 出现在命令行上。`-NonInteractive` 是必须的：少了它，一段意外要求输入凭据的脚本会弹出
 * GUI 对话框并一直卡在那里。
 *
 * @param {string} powershellPath powershell.exe 或 pwsh.exe 的绝对路径
 * @param {string} script         PowerShell 源码
 * @param {{ timeoutMs?: number }} [options]
 * @returns {{ stdout: string, stderr: string, code: number|null, timedOut: boolean, spawnError?: string }}
 */
import { spawnSync } from 'node:child_process'

// 环境自检的 JSON 很小，但宿主查询可能返回较长文本，给足缓冲区避免截断成假错误。
const MAX_BUFFER = 32 * 1024 * 1024

export function runPowerShell(powershellPath, script, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30000
  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  const result = spawnSync(
    powershellPath,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
    },
  )

  // spawnSync 超时时 status 为 null，只能靠 error.code 判断，不能用退出码猜。
  const timedOut = result.error?.code === 'ETIMEDOUT'
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    code: result.status ?? null,
    timedOut,
    spawnError: result.error && !timedOut ? String(result.error.message ?? result.error) : undefined,
  }
}

/**
 * 与 runPowerShell 相同，但返回去掉首尾空白的 stdout，并在非零退出时抛错。
 *
 * @param {string} powershellPath
 * @param {string} script
 * @param {{ timeoutMs?: number }} [options]
 */
export function runPowerShellOrThrow(powershellPath, script, options = {}) {
  const r = runPowerShell(powershellPath, script, options)
  if (r.timedOut) throw new Error(`PowerShell timed out after ${options.timeoutMs ?? 30000}ms`)
  if (r.spawnError) throw new Error(`PowerShell failed to start: ${r.spawnError}`)
  if (r.code !== 0) {
    throw new Error(`PowerShell exited with ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 800)}`)
  }
  return r.stdout.trim()
}
