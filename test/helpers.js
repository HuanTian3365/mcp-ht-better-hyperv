/**
 * 测试共用的夹具。它本身不是测试文件。
 */
import { dataDirectory } from '../src/data/local-config.js'

/** @returns {any} */
export function fakeRuntime(overrides = {}) {
  const env = {
    powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    powershellKind: 'windows-powershell',
    powershellEdition: 'Desktop',
    powershellVersion: '5.1',
    uiCulture: 'zh-CN',
    elevated: false,
    inAdminGroup: true,
    hypervAvailable: true,
    hypervServicePresent: true,
    hasGetVm: true,
    uacConsent: 0,
    uacEnabled: true,
    silentElevationPossible: true,
    sessionId: 1,
    userInteractive: true,
    notes: [],
    ...(overrides.env ?? {}),
  }
  return {
    env,
    executor: {
      async run() {
        throw new Error('executor was not expected to run in this test')
      },
    },
    settings: { elevateTimeoutMs: 90000, keepScripts: false },
    // 真实运行时总带着解析好的数据目录；截图工具的默认落盘位置就跟着它。
    dataDir: dataDirectory(),
    logger: {
      info() {},
      warn() {},
      error() {},
      file() {
        return ''
      },
    },
    ...overrides,
  }
}

/** startHttpServer 接受的静默 logger。 */
export const silentLogger = {
  info() {},
  warn() {},
  error() {},
}
