/**
 * 具备提权能力的 PowerShell 执行器。
 *
 * 两条路径共用一个接口：
 *
 *   - 已经提权：直接运行脚本，不经过 shell 转手。
 *   - 尚未提权：拉起一个 launcher，由它调用 Start-Process -Verb RunAs 并等待结果。
 *
 * 目前只有 `OneShotExecutor` 一个实现。`PersistentExecutor`（常驻提权助手，走命名管道）
 * 是预留的后续版本，因此 `Executor` 的接口刻意做得小，上层永远不需要知道当前用的是哪个。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * 杀掉一个进程以及它派生出来的整棵进程树。
 *
 * `child.kill()` 只给直接子进程发信号。一个正在执行 `Mount-VHD` 或 `Optimize-VHD` 的
 * PowerShell 下面还有工作进程，而在 Windows 上子进程不会随父进程一起死——这恰好就是
 * 超时机制要清理的场景。`taskkill /T` 会走完整棵进程树；普通 kill 留作 spawn 本身已经
 * 失败时的兜底。
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function killTree(child) {
  const pid = child?.pid
  if (process.platform === 'win32' && typeof pid === 'number') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {
        try {
          child.kill()
        } catch {
          /* 进程已经不在了 */
        }
      })
    } catch {
      try {
        child.kill()
      } catch {
        /* 进程已经不在了 */
      }
    }
    return
  }
  try {
    child.kill()
  } catch {
    /* 进程已经不在了 */
  }
}

/**
 * 运行一个进程并收集它的输出，不阻塞事件循环。
 *
 * 超时后先杀进程树，再由 close 事件结算结果——这样即使杀不干净也不会永远挂着。
 *
 * @param {string} exe
 * @param {string[]} args
 * @param {{ timeoutMs: number, windowsHide?: boolean }} options
 */
function runProcess(exe, args, { timeoutMs, windowsHide = true }) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    let child
    try {
      child = spawn(exe, args, { windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve({ stdout: '', stderr: '', code: null, timedOut: false, spawnError: String(err?.message ?? err) })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)

    const settle = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(payload)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      settle({ stdout, stderr, code: null, timedOut, spawnError: String(err?.message ?? err) })
    })
    child.on('close', (code) => {
      settle({ stdout, stderr, code, timedOut })
    })
  })
}

/** 去掉 Windows PowerShell 用 -Encoding utf8 写出时附带的 UTF-8 BOM。 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 把调用方的脚本包一层，保证执行结果一定落到结果文件里。
 *
 * 脚本不能把异常抛给调用方：提权进程的 stdout 从这里并不总能可靠地读到，结果文件是唯一
 * 可信的通道，因此任何异常都要被抓成 JSON 写进去。
 *
 * @param {string} body 调用方脚本，必须自己写 `$ResultPath`
 * @param {string} resultPath 结果文件绝对路径
 */
function wrapScript(body, resultPath) {
  const escaped = resultPath.replace(/'/g, "''")
  return `$ErrorActionPreference = 'Stop'
$ResultPath = '${escaped}'
try {
${body}
} catch {
  $e = $_.Exception
  [ordered]@{ ok = $false; errorType = $e.GetType().FullName; errorMessage = $e.Message } |
    ConvertTo-Json -Compress -Depth 8 |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
`
}

/**
 * 一次执行的完整结果。
 *
 * @typedef {{
 *   ok: boolean,
 *   data: any,
 *   exitCode: number|null,
 *   timedOut: boolean,
 *   elevateDenied: boolean,
 *   launcherOutput: string,
 * }} ExecutionOutcome
 */

export class OneShotExecutor {
  /**
   * @param {import('./preflight.js').EnvironmentReport} env
   * @param {{ elevateTimeoutMs?: number, keepScripts?: boolean }} [options]
   */
  constructor(env, options = {}) {
    this.env = env
    this.elevateTimeoutMs = options.elevateTimeoutMs ?? 90000
    this.keepScripts = options.keepScripts ?? false
  }

  /**
   * 在提权的 Windows PowerShell 里执行 `body`，返回脚本写进结果文件的内容。
   *
   * @param {string} body PowerShell 源码，必须写入 `$ResultPath`
   * @param {{ timeoutMs?: number, elevateTimeoutMs?: number }} [options] `elevateTimeoutMs`
   *   只抬高本次调用的启动上限，用于确实会比实例默认预算更久的脚本（导入虚拟机、
   *   镜像优化），而不改变其他调用方拿到的预算。
   * @returns {Promise<ExecutionOutcome>}
   */
  async run(body, options = {}) {
    const timeoutMs = options.timeoutMs ?? 60000
    // 启动上限不能低于脚本自身预算，否则 launcher 会先于脚本被判定超时。
    const ceiling = Math.max(
      timeoutMs,
      options.elevateTimeoutMs ?? this.elevateTimeoutMs,
    )
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-hyperv-'))
    const scriptPath = path.join(dir, 'inner.ps1')
    const resultPath = path.join(dir, 'result.json')

    try {
      // Windows PowerShell 5.1 解析没有 BOM 的 .ps1 时会用系统 ANSI 代码页，非 ASCII
      // 文本会被破坏。这里的 BOM 是必需的，不是装饰。
      await writeFile(scriptPath, '\uFEFF' + wrapScript(body, resultPath), 'utf8')

      const ps = this.env.powershellPath
      let launch

      if (this.env.elevated) {
        launch = await runProcess(
          ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          { timeoutMs },
        )
      } else {
        // launcher 自身也要有上限，且必须比内层脚本的预算更大，才能等到内层先结束。
        const innerTimeout = Math.max(5000, Math.min(timeoutMs, ceiling - 5000))
        const launcher = `$ErrorActionPreference = 'Stop'
try {
  $p = Start-Process -FilePath '${ps.replace(/'/g, "''")}' \`
       -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}') \`
       -Verb RunAs -PassThru -WindowStyle Hidden
} catch {
  Write-Output 'ELEVATE_FAILED'
  exit 3
}
$null = $p.WaitForExit(${innerTimeout})
if (-not $p.HasExited) {
  # 用 /T，因为提权后的 PowerShell 自己也可能在等它的工作进程。
  try { & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null } catch {}
  try { if (-not $p.HasExited) { $p.Kill() } } catch {}
  exit 99
}
exit $p.ExitCode
`
        launch = await runProcess(
          ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(launcher, 'utf16le').toString('base64')],
          { timeoutMs: ceiling },
        )
      }

      // 退出码 3 与 ELEVATE_FAILED 标记是 launcher 自己的约定：Start-Process 被拒绝。
      const elevateDenied =
        !this.env.elevated && (launch.code === 3 || (launch.stdout ?? '').includes('ELEVATE_FAILED'))

      let data = null
      try {
        const text = stripBom(await readFile(resultPath, 'utf8'))
        data = text.trim() ? JSON.parse(text) : null
      } catch {
        // 结果文件不存在或不是 JSON：data 保持 null，由上层按“没有结果”分类。
        data = null
      }

      return {
        ok: data?.ok === true,
        data,
        exitCode: launch.code ?? null,
        // 退出码 99 是本模块 launcher 自己的约定：“提权子进程超出预算后被终止”。
        // 此时 launcher 本身是立刻退出的，但语义上仍是一次超时，不能当成普通失败。
        timedOut: launch.timedOut === true || launch.code === 99,
        elevateDenied,
        launcherOutput: `${launch.stdout ?? ''}${launch.stderr ?? ''}`.trim(),
      }
    } finally {
      // 临时目录里有明文凭据，除显式要求保留外一律删除。
      if (!this.keepScripts) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
}

/**
 * 执行器接口。上层只依赖这个形状，具体实现可以替换。
 *
 * @typedef {{
 *   run(body: string, options?: { timeoutMs?: number }): Promise<ExecutionOutcome>,
 *   dispose(): Promise<void>,
 * }} Executor
 */
