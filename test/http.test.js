import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { resolveHttpConfig, startHttpServer } from '../src/server/http-server.js'
import { createToolHost, EXPECTED_TOOL_NAMES } from '../src/server/tool-registry.js'
import { fakeRuntime, silentLogger } from './helpers.js'

/**
 * @param {string} url
 * @param {Record<string,string>} headers
 * @returns {Promise<{status:number, body:string}>}
 */
function rawRequest(url, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: headers.Host ? 'GET' : 'POST', headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    if (!headers.Host) req.write('{}')
    req.end()
  })
}

test('非回环地址无 token 时拒绝启动', () => {
  assert.throws(
    () => resolveHttpConfig({}, { host: '0.0.0.0', port: 8787 }),
    /MCP_HTTP_AUTH_TOKEN/,
  )
  assert.doesNotThrow(() => resolveHttpConfig({ MCP_HTTP_AUTH_TOKEN: 't' }, { host: '0.0.0.0', port: 8787 }))
  assert.equal(resolveHttpConfig({ MCP_HTTP_PORT: '  ' }, { host: '127.0.0.1' }).port, 8787)
})

test('默认拒绝 CORS，仅放行显式配置的源', { timeout: 60000 }, async () => {
  const config = resolveHttpConfig(
    { MCP_HTTP_CORS_ORIGIN: 'http://allowed.example' },
    { host: '127.0.0.1', port: 0 },
  )
  const runtime = fakeRuntime()
  const http = await startHttpServer({
    runtime,
    toolHost: createToolHost(runtime),
    config,
    logger: silentLogger,
  })
  try {
    const preflight = await fetch(http.url, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://allowed.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://allowed.example')

    const denied = await fetch(http.url, {
      method: 'POST',
      headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(denied.status, 403)
  } finally {
    await http.close()
  }
})

test('Streamable HTTP 以 Bearer 认证提供 MCP，并拒绝未授权与伪造 Host 的请求', { timeout: 60000 }, async () => {
  const config = resolveHttpConfig({ MCP_HTTP_AUTH_TOKEN: 'test-token' }, { host: '127.0.0.1', port: 0 })
  const runtime = fakeRuntime({ env: { hypervAvailable: false, notes: ['无 Hyper-V'] } })
  const http = await startHttpServer({
    runtime,
    toolHost: createToolHost(runtime),
    config,
    logger: silentLogger,
  })

  const unauthorized = await rawRequest(http.url, {})
  assert.equal(unauthorized.status, 401)
  assert.match(unauthorized.body, /Unauthorized/)

  const spoofed = await rawRequest(http.url, { Host: 'evil.example' })
  assert.equal(spoofed.status, 403)
  assert.match(spoofed.body, /Host not allowed/)

  const health = await rawRequest(`${http.url.replace(/\/mcp$/, '')}/healthz`, {
    Host: `127.0.0.1:${http.port}`,
  })
  assert.equal(health.status, 200)
  assert.match(health.body, /"status":"ok"/)

  const transport = new StreamableHTTPClientTransport(new URL(http.url), {
    requestInit: { headers: { Authorization: 'Bearer test-token' } },
  })
  const client = new Client({ name: 'http-test', version: '1.0.0' })
  try {
    await client.connect(transport)
    const listed = await client.listTools()
    assert.equal(listed.tools.length, EXPECTED_TOOL_NAMES.length)

    const failed = await client.callTool({ name: 'hyperv_vm_list', arguments: {} })
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /^\[HYPERV_UNAVAILABLE\]/)
  } finally {
    await client.close().catch(() => {})
    await http.close()
  }
})
