import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer } from '../src/server/mcp-server.js'
import { createToolHost, EXPECTED_TOOL_NAMES, toMcpTool, UnsafeToolQueue } from '../src/server/tool-registry.js'
import { fakeRuntime } from './helpers.js'

test('十二个工具全部注册且带 JSON Schema', () => {
  const host = createToolHost(fakeRuntime())
  assert.deepEqual(host.definitions.map((tool) => tool.name).sort(), [...EXPECTED_TOOL_NAMES].sort())

  for (const definition of host.definitions) {
    const tool = toMcpTool(definition)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20, `${tool.name} needs a usable description`)
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.properties !== undefined, true)
    assert.equal(tool.output, undefined)
  }
})

test('工具错误是面向模型的错误码，而不是一律抛异常', async () => {
  const runtime = fakeRuntime({
    env: { hypervAvailable: false, notes: ['vmms 不存在', 'Get-VM 不可用'] },
  })
  const toolHost = createToolHost(runtime)

  await assert.rejects(
    () => toolHost.get('hyperv_vm_list').execute({}),
    (error) => error.code === 'HYPERV_UNAVAILABLE' && /vmms 不存在/.test(error.message),
  )
  await assert.rejects(
    () => toolHost.get('hyperv_credential_set').execute({ vm: '', username: 'x' }),
    (error) => error.code === 'GUEST_ERROR' && /vm/.test(error.message),
  )
})

test('MCP 协议面：列工具、调用凭证工具、收到工具错误', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-hyperv-tools-'))
  const previous = process.env.DATA_DIR
  process.env.DATA_DIR = root
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const runtime = fakeRuntime({ env: { hypervAvailable: false, notes: ['无 Hyper-V'] } })
  const server = createMcpServer({ runtime, toolHost: createToolHost(runtime) })
  const client = new Client({ name: 'test-client', version: '1.0.0' })

  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [...EXPECTED_TOOL_NAMES].sort())
    assert.equal(listed.tools.find((tool) => tool.name === 'hyperv_vm_stop').inputSchema.properties.mode.enum[1], 'turnoff')

    const stored = await client.callTool({
      name: 'hyperv_credential_set',
      arguments: { vm: 'MyVM', username: 'Administrator', password: 'not-echoed' },
    })
    assert.equal(stored.isError, undefined)
    assert.match(stored.content[0].text, /MyVM/)
    assert.doesNotMatch(stored.content[0].text, /not-echoed/)

    const cleared = await client.callTool({
      name: 'hyperv_credential_clear',
      arguments: { vm: 'MyVM' },
    })
    assert.match(cleared.content[0].text, /已清除/)

    const failed = await client.callTool({ name: 'hyperv_vm_list', arguments: {} })
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /^\[HYPERV_UNAVAILABLE\]/)
    assert.match(failed.content[0].text, /无 Hyper-V/)

    await assert.rejects(
      () => client.callTool({ name: 'hyperv_does_not_exist', arguments: {} }),
      /未知工具/,
    )
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    if (previous === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('非并发安全工具共用一条串行队列', async () => {
  const queue = new UnsafeToolQueue()
  const order = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const first = queue.run(async () => {
    order.push('first:start')
    await gate
    order.push('first:end')
  })
  const second = queue.run(async () => {
    order.push('second')
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(order, ['first:start'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first:start', 'first:end', 'second'])
})
