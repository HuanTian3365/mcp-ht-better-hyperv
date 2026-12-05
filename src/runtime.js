/**
 * 构建所有工具处理器共享的运行时对象。
 *
 * 环境探测代价不低（要启动一个 PowerShell 进程），而 Hyper-V 状态属于这台机器、
 * 而不属于某个 MCP 客户端会话，因此只在 server 启动时探测一次。执行器除自身的设置外
 * 不保存状态；声明为非并发安全的工具由 MCP 层串行排队。
 */
import { hostname } from 'node:os'
import { configFilePath, dataDirectory } from './data/local-config.js'
import { createOperationLogger, logFilePath } from './data/local-log.js'
import { detectEnvironment } from './hyperv/preflight.js'
import { OneShotExecutor } from './hyperv/executor.js'
import { loadSettings } from './settings.js'

/**
 * 补回精简客户端环境里缺失的两个 Windows 变量。
 *
 * MCP 客户端只会传递一份很小的环境变量白名单。其中缺少的两个变量对下层代码是必要的，
 * 两者都不是新增校验：
 *
 *   - `COMPUTERNAME`：`Get-VM` 靠它解析宿主机，缺失时报 "Value cannot be null. Parameter
 *     name: name"，于是所有 Hyper-V 调用都会失败。
 *   - `PATHEXT`：环境自检用 `whoami /groups` 判断账户是否属于本地管理员组；没有 PATHEXT，
 *     PowerShell 无法把 `whoami` 解析成 `whoami.exe`，这条探测会静默返回空，成员资格被
 *     读成 false。
 *
 * 两个值都是 Windows 为交互式 shell 自己设置的值，这里只是还原，不是发明，也没有补别的。
 */
export function restoreClientEnvironment() {
  if (!process.env.COMPUTERNAME) process.env.COMPUTERNAME = hostname()
  if (!process.env.PATHEXT) {
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
  }
}

/**
 * 只写 stderr 的日志器。
 *
 * stdio 模式下 stdout 就是 MCP 协议流，server 自身和任何依赖都不得往那里打印。
 * stderr 会被每个客户端收集，是安全的。
 *
 * @param {string} [scope] 日志前缀，便于在混合日志里认出本 server
 */
export function createStderrLogger(scope = 'mcp-ht-better-hyperv') {
  const write = (level, message) => {
    try {
      process.stderr.write(`${new Date().toISOString()} [${level}] [${scope}] ${message}\n`)
    } catch {
      /* 记日志绝不能反过来把 server 弄挂 */
    }
  }
  return {
    /** @param {unknown} message */
    info: (message) => write('INFO', String(message)),
    /** @param {unknown} message */
    warn: (message) => write('WARN', String(message)),
    /** @param {unknown} message */
    error: (message) => write('ERROR', String(message)),
  }
}

/**
 * 组装运行时：补环境变量、建日志器、加载设置、探测环境、建执行器。
 *
 * 返回值同时记录数据目录、配置文件与日志文件的绝对路径，工具输出里可以直接引用，
 * 用户不必再去猜文件在哪。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ env: import('./hyperv/preflight.js').EnvironmentReport, executor: OneShotExecutor,
 *   settings: { elevateTimeoutMs: number, keepScripts: boolean }, logger: any,
 *   dataDir: string, configFile: string, logFile: string }}
 */
export function createRuntime(env = process.env) {
  restoreClientEnvironment()
  const serverLogger = createStderrLogger()
  const logger = createOperationLogger({ logger: serverLogger }, env)
  const settings = loadSettings(logger, env)
  const environment = detectEnvironment()
  const executor = new OneShotExecutor(environment, {
    elevateTimeoutMs: settings.elevateTimeoutMs,
    keepScripts: settings.keepScripts,
  })

  const runtime = {
    env: environment,
    executor,
    settings,
    logger,
    dataDir: dataDirectory(env),
    configFile: configFilePath(env),
    logFile: logFilePath(new Date(), env),
  }

  logger.info('server.activated', {
    powershell: environment.powershellKind,
    powershellVersion: environment.powershellVersion,
    elevated: environment.elevated,
    inAdminGroup: environment.inAdminGroup,
    hypervAvailable: environment.hypervAvailable,
    sessionId: environment.sessionId,
    userInteractive: environment.userInteractive,
    uacConsent: environment.uacConsent,
    dataDir: runtime.dataDir,
    configFile: runtime.configFile,
    logFile: runtime.logFile,
    elevateTimeoutMs: settings.elevateTimeoutMs,
    keepScripts: settings.keepScripts,
  })

  // 本机没有 Hyper-V 时服务照常启动：8 个工具仍然可见，调用时返回带原因的错误。
  if (!environment.hypervAvailable) {
    logger.warn('hyperv.unavailable', { notes: environment.notes })
  }

  return runtime
}
