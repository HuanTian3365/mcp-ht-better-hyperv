#!/usr/bin/env node
/**
 * 针对本机 Hyper-V 的只读冒烟测试，走真实的 stdio server。
 *
 * 它从不改变虚拟机状态，也不使用真实凭证文件：DATA_DIR 指向一个全新的临时目录，因此这次
 * 检查产生的操作日志是隔离的，用户已保存的凭证不会被碰到。
 *
 *   node dev/live-check.mjs
 *   node dev/live-check.mjs --host-exec
 *
 * `--host-exec` 会额外通过 hyperv_host_exec 跑几个只读的宿主查询：
 * `Get-VMHostPartitionableGpu` 和一个 `Get-VM` 投影。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-live-'))
// stderr 直通到终端：环境自检和提权诊断都写在那里。
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(projectRoot, 'src', 'index.js')],
  cwd: projectRoot,
  env: { ...getDefaultEnvironment(), DATA_DIR: dataDir },
  stderr: 'inherit',
})
const client = new Client({ name: 'mcp-hyperv-live-check', version: '1.0.0' })

try {
  await client.connect(transport)
  // 先列出工具名，确认 12 个工具都在协议面里可见。
  console.log('tools:', (await client.listTools()).tools.map((tool) => tool.name).sort().join(', '))

  const listed = await client.callTool({ name: 'hyperv_vm_list', arguments: {} })
  console.log('\n=== hyperv_vm_list ===')
  console.log(listed.content?.[0]?.text ?? listed)

  if (process.argv.includes('--host-exec')) {
    const host = await client.callTool({
      name: 'hyperv_host_exec',
      arguments: {
        command: 'Get-VMHostPartitionableGpu | Select-Object Name, TotalPartitionableVRAM | Format-Table -AutoSize | Out-String',
        timeoutMs: 60000,
      },
    })
    console.log('\n=== hyperv_host_exec ===')
    console.log(host.content?.[0]?.text ?? host)
  }
} finally {
  await client.close().catch(() => {})
  await rm(dataDir, { recursive: true, force: true })
}
