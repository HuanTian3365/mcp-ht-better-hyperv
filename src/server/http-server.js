/**
 * Streamable HTTP 传输与它的安全边界。
 *
 * 默认值取“能用的最窄配置”：只绑回环、只接受回环 `Host` 头、默认拒绝浏览器 `Origin`，
 * 并且非回环绑定必须先有 bearer token。MCP 端点是 stateful Streamable HTTP，因此一个
 * 客户端会话会保留自己的初始化状态，也能使用可选的 SSE 流。
 *
 * 认证刻意保持简单：`MCP_HTTP_AUTH_TOKEN` 里的静态 bearer token。MCP 的 OAuth 流程面向
 * 的是远程多用户部署，而本 server 管理的是本机 Hyper-V，预共享 token 既够用，也更容易
 * 写进客户端配置。
 */
import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createMcpServer } from './mcp-server.js'
import { UnsafeToolQueue } from './tool-registry.js'

/** 默认 HTTP 端口；取高位，避开 Windows 常见服务端口段。 */
export const DEFAULT_HTTP_PORT = 8787

/** 默认端点路径。 */
export const DEFAULT_HTTP_PATH = '/mcp'

/** JSON-RPC 请求体的默认上限（4 MiB）。 */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024

/** 未显式配置时，`Host` 头允许的回环主机名。 */
const DEFAULT_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '::1']

/**
 * 判断一个地址字面量是否属于回环。
 *
 * @param {string} value
 */
function isLoopbackAddress(value) {
  const host = value.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255)
  }
  return false
}

/**
 * 从 `Host` 头里取出主机名，不假定它是个 URL。
 *
 * 需要处理 `example.com:8787`、`127.0.0.1:8787` 和 `[::1]:8787` 三种形态。
 * @param {string|undefined} header
 */
export function hostHeaderName(header) {
  if (typeof header !== 'string') return ''
  const value = header.trim()
  if (value.length === 0) return ''
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end > 0 ? value.slice(1, end).toLowerCase() : ''
  }
  return value.split(':')[0].toLowerCase()
}

/**
 * 从环境解析 HTTP 设置，命令行覆盖项优先。
 *
 * 任何 server 无法遵守的值都在开始监听之前抛出，而不是带着半错配置跑起来。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ host?: string, port?: number }} [overrides]
 */
export function resolveHttpConfig(env = process.env, overrides = {}) {
  const host = String(overrides.host ?? env.MCP_HTTP_HOST ?? '127.0.0.1').trim() || '127.0.0.1'

  const configuredPort = typeof env.MCP_HTTP_PORT === 'string' ? env.MCP_HTTP_PORT.trim() : ''
  const rawPort = overrides.port ?? (configuredPort.length > 0 ? configuredPort : String(DEFAULT_HTTP_PORT))
  const port = typeof rawPort === 'number' ? rawPort : Number(String(rawPort).trim())
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`MCP_HTTP_PORT 必须是 0 到 65535 之间的整数，收到：${String(rawPort)}`)
  }

  const rawPath = typeof env.MCP_HTTP_PATH === 'string' ? env.MCP_HTTP_PATH.trim() : ''
  const path = rawPath.length > 0 ? rawPath : DEFAULT_HTTP_PATH
  if (!path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw new Error(`MCP_HTTP_PATH 必须是以 / 开头、不含查询串的路径，收到：${path}`)
  }

  const authToken = typeof env.MCP_HTTP_AUTH_TOKEN === 'string' ? env.MCP_HTTP_AUTH_TOKEN.trim() : ''

  const configuredHosts = typeof env.MCP_HTTP_ALLOWED_HOSTS === 'string'
    ? env.MCP_HTTP_ALLOWED_HOSTS.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean)
    : []
  const allowedHosts = configuredHosts.length > 0 ? configuredHosts : [...DEFAULT_ALLOWED_HOSTS]

  const corsOrigin = typeof env.MCP_HTTP_CORS_ORIGIN === 'string' ? env.MCP_HTTP_CORS_ORIGIN.trim() : ''
  if (corsOrigin && corsOrigin !== '*' && !/^https?:\/\/[^/\s]+$/i.test(corsOrigin)) {
    throw new Error(`MCP_HTTP_CORS_ORIGIN 必须是一个 http(s) 源，或 *，收到：${corsOrigin}`)
  }

  const rawMax = typeof env.MCP_HTTP_MAX_BODY_BYTES === 'string' ? env.MCP_HTTP_MAX_BODY_BYTES.trim() : ''
  const maxBodyBytes = rawMax.length > 0 ? Number(rawMax) : DEFAULT_MAX_BODY_BYTES
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new Error(`MCP_HTTP_MAX_BODY_BYTES 必须是不小于 1024 的整数，收到：${String(rawMax)}`)
  }

  // 非回环监听等于把本机 Hyper-V 管理能力暴露到网络上，没有 token 一律拒绝启动。
  if (!isLoopbackAddress(host) && authToken.length === 0) {
    throw new Error(
      `拒绝在非回环地址 ${host} 上无认证启动。请设置 MCP_HTTP_AUTH_TOKEN，或改回 127.0.0.1。`,
    )
  }

  return {
    host,
    port,
    path,
    authToken,
    allowedHosts,
    corsOrigin,
    maxBodyBytes,
  }
}

/**
 * 回一个 JSON-RPC 错误响应。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status HTTP 状态码
 * @param {number} code JSON-RPC 错误码
 * @param {string} message
 */
function sendJsonRpcError(res, status, code, message) {
  if (res.headersSent) return
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null })
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 校验 `Authorization: Bearer <token>`，用常量时间比较避免按字节泄漏长度信息。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} token
 */
function hasValidBearer(req, token) {
  const header = req.headers.authorization
  if (typeof header !== 'string') return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const presented = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(token, 'utf8')
  return presented.length === expected.length && timingSafeEqual(presented, expected)
}

/**
 * 启动 HTTP server。
 *
 * 所有会话共享同一个 runtime、tool host，以及同一条非并发安全工具队列——否则两个客户端
 * 同时触发生命周期操作时，工具声明所承诺的串行化就失效了。
 *
 * @param {{ runtime: any, toolHost: ReturnType<import('./tool-registry.js').createToolHost>,
 *   config: ReturnType<typeof resolveHttpConfig>, logger: any }} options
 * @returns {Promise<{ server: import('node:http').Server, port: number, url: string,
 *   close: () => Promise<void> }>}
 */
export async function startHttpServer({ runtime, toolHost, config, logger }) {
  const unsafeQueue = new UnsafeToolQueue()
  /** @type {Map<string, { transport: StreamableHTTPServerTransport, server: any }>} */
  const sessions = new Map()
  // 会话只存在内存里，重启即失效；上限用来挡住无限增长的会话表。
  const MAX_SESSIONS = 64

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handle(req, res) {
    const requestUrl = new URL(req.url ?? '/', 'http://localhost')
    const pathname = requestUrl.pathname

    // Origin 检查放在最前面：默认拒绝任何浏览器源，避免任意网页调用本机 Hyper-V 管理接口。
    if (config.corsOrigin) {
      const origin = req.headers.origin
      if (origin && config.corsOrigin !== '*' && origin !== config.corsOrigin) {
        sendJsonRpcError(res, 403, -32000, 'Origin not allowed')
        return
      }
      res.setHeader('Access-Control-Allow-Origin', config.corsOrigin === '*' ? '*' : config.corsOrigin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
    } else if (req.headers.origin) {
      // 默认不允许任何浏览器源。原生 MCP 客户端和 CLI 工具通常不带 Origin，属正常情况。
      sendJsonRpcError(res, 403, -32000, 'Browser origins are not allowed; set MCP_HTTP_CORS_ORIGIN to allow one')
      return
    }

    // Host 白名单用于防 DNS rebinding。
    const hostName = hostHeaderName(req.headers.host)
    if (!hostName || !config.allowedHosts.includes(hostName)) {
      sendJsonRpcError(res, 403, -32000, 'Host not allowed')
      return
    }

    if (req.method === 'OPTIONS') {
      if (!config.corsOrigin) {
        sendJsonRpcError(res, 405, -32000, 'Method not allowed')
        return
      }
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Max-Age': '600',
      })
      res.end()
      return
    }

    // 健康检查不要求 token，且只返回固定的状态与名称。
    if (pathname === '/healthz' && req.method === 'GET') {
      const body = JSON.stringify({ status: 'ok', name: 'mcp-ht-better-hyperv' })
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      })
      res.end(body)
      return
    }

    if (pathname !== config.path) {
      sendJsonRpcError(res, 404, -32000, 'Not found')
      return
    }

    if (config.authToken.length > 0 && !hasValidBearer(req, config.authToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      sendJsonRpcError(res, 401, -32001, 'Unauthorized')
      return
    }

    const sessionIdHeader = req.headers['mcp-session-id']
    const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader

    if (req.method === 'POST') {
      // 带会话 ID 的请求复用已有会话；会话不存在时明确回 404，让客户端重新初始化。
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        const entry = sessions.get(sessionId)
        if (!entry) {
          sendJsonRpcError(res, 404, -32001, 'Session not found')
          return
        }
        try {
          await entry.transport.handleRequest(req, res)
        } catch (error) {
          logger?.error?.(`MCP HTTP request failed: ${/** @type {Error} */ (error).message}`)
          sendJsonRpcError(res, 500, -32603, 'Internal server error')
        }
        return
      }

      // 新会话：超上限时淘汰最早的一个，避免会话表无限增长。
      if (sessions.size >= MAX_SESSIONS) {
        const [oldestId, oldest] = sessions.entries().next().value ?? []
        if (oldestId && oldest) {
          sessions.delete(oldestId)
          await oldest.server.close().catch(() => {})
        }
      }

      /** @type {StreamableHTTPServerTransport|undefined} */
      let transport
      const server = createMcpServer({ runtime, toolHost, unsafeQueue })
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newId) => {
          sessions.set(newId, { transport: /** @type {StreamableHTTPServerTransport} */ (transport), server })
        },
        onsessionclosed: (closedId) => {
          const closed = sessions.get(closedId)
          sessions.delete(closedId)
          closed?.server.close().catch(() => {})
        },
        maxRequestBodySize: config.maxBodyBytes,
      })

      try {
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch (error) {
        logger?.error?.(`MCP HTTP initialization failed: ${/** @type {Error} */ (error).message}`)
        sendJsonRpcError(res, 500, -32603, 'Internal server error')
        return
      }

      // 没有会话 ID 的非 initialize 请求会被 transport 拒绝，也不会建立会话；
      // 对应的 server 实例不能留在内存里。
      if (!transport.sessionId) {
        await server.close().catch(() => {})
      }
      return
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        sendJsonRpcError(res, 400, -32000, 'Mcp-Session-Id header required')
        return
      }
      const entry = sessions.get(sessionId)
      if (!entry) {
        sendJsonRpcError(res, 404, -32001, 'Session not found')
        return
      }
      try {
        await entry.transport.handleRequest(req, res)
      } catch (error) {
        logger?.error?.(`MCP HTTP session request failed: ${/** @type {Error} */ (error).message}`)
        sendJsonRpcError(res, 500, -32603, 'Internal server error')
      }
      return
    }

    sendJsonRpcError(res, 405, -32000, 'Method not allowed')
  }

  const httpServer = createServer((req, res) => {
    handle(req, res).catch((error) => {
      logger?.error?.(`MCP HTTP handler crashed: ${/** @type {Error} */ (error).message}`)
      sendJsonRpcError(res, 500, -32603, 'Internal server error')
    })
  })

  // 客户端发来畸形请求时回一个最小 400，而不是让 socket 静默断开。
  httpServer.on('clientError', (error, socket) => {
    logger?.warn?.(`HTTP client error: ${error.message}`)
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      httpServer.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      httpServer.off('error', onError)
      resolve(undefined)
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(config.port, config.host)
  })

  // 端口写 0 时由系统分配，这里把真实端口取回来写进日志和返回值。
  const address = httpServer.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  const url = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${port}${config.path}`
  logger?.info?.(
    `MCP Streamable HTTP listening on ${url} `
    + `(auth: ${config.authToken ? 'bearer token' : 'none, loopback only'}; `
    + `allowed Host names: ${config.allowedHosts.join(', ')})`,
  )

  async function close() {
    const entries = [...sessions.values()]
    sessions.clear()
    await Promise.all(entries.map((entry) => entry.server.close().catch(() => {})))
    await new Promise((resolve) => {
      httpServer.close(() => resolve(undefined))
      httpServer.closeAllConnections?.()
    })
  }

  return { server: httpServer, port, url, close }
}
