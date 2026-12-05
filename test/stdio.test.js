import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { EXPECTED_TOOL_NAMES } from '../src/server/tool-registry.js'

test('stdio 传输在 stdout 上讲 MCP，且 DATA_DIR 生效', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-hyperv-stdio-'))
  const projectRoot = fileURLToPath(new URL('..', import.meta.url))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(projectRoot, 'src', 'index.js')],
    cwd: projectRoot,
    env: { ...getDefaultEnvironment(), DATA_DIR: root },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'stdio-test', version: '1.0.0' })

  try {
    await client.connect(transport)
    const version = client.getServerVersion()
    assert.equal(version.name, 'mcp-ht-better-hyperv')

    const listed = await client.listTools()
    assert.equal(listed.tools.length, EXPECTED_TOOL_NAMES.length)
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [...EXPECTED_TOOL_NAMES].sort())

    const stored = await client.callTool({
      name: 'hyperv_credential_set',
      arguments: { vm: 'StdioVM', username: 'Administrator', password: '' },
    })
    assert.match(stored.content[0].text, /StdioVM/)

    const document = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
    assert.equal(document.vms.StdioVM.username, 'Administrator')
    assert.equal(document.vms.StdioVM.secret, '')
  } finally {
    await client.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})
