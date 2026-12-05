#!/usr/bin/env node
/**
 * mcp-ht-better-hyperv 入口。
 *
 * 两种传输方式，同一套工具面：
 *
 *   node src/index.js                     MCP over stdio（stdout 只承载协议）
 *   node src/index.js --transport http    MCP Streamable HTTP
 *
 * 两种模式下所有诊断信息都写到 stderr。本地操作日志落在数据目录下，因此即使客户端把
 * stderr 完全丢弃，仍然留有可追溯的审计记录。
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server/mcp-server.js'
import { createRuntime, createStderrLogger } from './runtime.js'
import { createToolHost } from './server/tool-registry.js'
import { resolveHttpConfig, startHttpServer } from './server/http-server.js'

const HELP = `${SERVER_NAME} ${SERVER_VERSION}

Usage:
  node src/index.js [--transport stdio|http] [--host <host>] [--port <port>]

Options:
  --transport <stdio|http>  Transport to serve. Default: stdio, or MCP_TRANSPORT.
  --http                    Shorthand for --transport http.
  --host <host>             HTTP bind address. Overrides MCP_HTTP_HOST.
  --port <port>             HTTP port, 0 picks a free port. Overrides MCP_HTTP_PORT.
  --help                    Show this help.
  --version                 Show the version.

Environment:
  DATA_DIR                  Data directory for config.json and logs/.
                            Default: %USERPROFILE%\\.mcp\\data\\dsh-ht-better-hyperv
  HYPERV_ELEVATE_TIMEOUT_MS Elevation budget in milliseconds. Default 90000.
  HYPERV_KEEP_SCRIPTS       Keep temporary elevated scripts (contains plaintext
                            credentials). Default false.
  MCP_TRANSPORT             stdio or http.
  MCP_HTTP_HOST             HTTP bind address. Default 127.0.0.1.
  MCP_HTTP_PORT             HTTP port. Default 8787.
  MCP_HTTP_PATH             HTTP endpoint path. Default /mcp.
  MCP_HTTP_AUTH_TOKEN       Bearer token required for MCP requests. Mandatory for a
                            non-loopback bind.
  MCP_HTTP_ALLOWED_HOSTS    Comma-separated Host header names. Default loopback names.
  MCP_HTTP_CORS_ORIGIN      Allow one browser origin, or * (not recommended).
  MCP_HTTP_MAX_BODY_BYTES   JSON-RPC body limit. Default 4194304.
`

/**
 * 解析命令行参数。
 *
 * 只识别传输方式和 HTTP 绑定覆盖项；其余设置一律来自环境变量。参数错误直接抛出，
 * 由 main() 统一写 stderr 并以退出码 2 结束，不启动 server。
 *
 * @param {string[]} argv
 * @returns {{ transport: 'stdio'|'http', host?: string, port?: number, action?: 'help'|'version' }}
 */
export function parseArgs(argv) {
  let transport = ''
  let host
  let port
  let action

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    // 同时接受 `--flag value` 与 `--flag=value` 两种写法。
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]

    /** @param {string} name */
    const value = (name) => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`${name} 缺少值。`)
      }
      index += 1
      return next
    }

    if (flag === '--help' || flag === '-h') action = 'help'
    else if (flag === '--version' || flag === '-v') action = 'version'
    else if (flag === '--http') transport = 'http'
    else if (flag === '--transport') transport = value('--transport')
    else if (flag === '--host') host = value('--host')
    else if (flag === '--port') {
      const raw = value('--port')
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`--port 必须是 0 到 65535 之间的整数，收到：${raw}`)
      }
      port = parsed
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }

  // --help / --version 是一次性输出，解析完就不再关心传输方式。
  if (action) return { transport: 'stdio', action }
  const resolved = (transport || process.env.MCP_TRANSPORT || 'stdio').trim().toLowerCase()
  if (resolved !== 'stdio' && resolved !== 'http') {
    throw new Error(`传输方式必须是 stdio 或 http，收到：${resolved}`)
  }
  return { transport: /** @type {'stdio'|'http'} */ (resolved), host, port }
}

/**
 * 启动 stdio server，并保持进程存活直到客户端关闭数据流。
 *
 * stdio 模式下客户端就是父进程，进程退出即意味着服务结束；这里只接管 SIGINT/SIGTERM，
 * 让 MCP 会话有机会正常关闭。
 */
async function serveStdio() {
  const runtime = createRuntime()
  const toolHost = createToolHost(runtime)
  const server = createMcpServer({ runtime, toolHost })
  const transport = new StdioServerTransport()
  await server.connect(transport)

  const shutdown = async () => {
    await server.close().catch(() => {})
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

/**
 * 启动 HTTP server，并在 Ctrl+C / 终止信号时干净关闭。
 *
 * @param {{ host?: string, port?: number }} overrides 命令行给出的绑定覆盖项
 */
async function serveHttp(overrides) {
  const logger = createStderrLogger()
  const config = resolveHttpConfig(process.env, overrides)
  const runtime = createRuntime()
  const toolHost = createToolHost(runtime)
  const http = await startHttpServer({ runtime, toolHost, config, logger })

  const shutdown = async () => {
    logger.info('shutting down HTTP server')
    await http.close().catch(() => {})
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    createStderrLogger().error(/** @type {Error} */ (error).message)
    process.exitCode = 2
    return
  }

  if (args.action === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (args.action === 'version') {
    process.stdout.write(`${SERVER_VERSION}\n`)
    return
  }

  try {
    if (args.transport === 'http') {
      await serveHttp({ host: args.host, port: args.port })
    } else {
      await serveStdio()
    }
  } catch (error) {
    createStderrLogger().error(`启动失败：${/** @type {Error} */ (error).message}`)
    process.exitCode = 1
  }
}

/**
 * 只有被当作程序直接执行时才启动 server，测试才能放心 import parseArgs 等导出。
 * 两侧都做 realpath，这样经 npm 的 bin 包装脚本或符号链接启动时判断依然成立。
 */
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  main()
}
