/**
 * Hyper-V 工具的 MCP 协议面。
 *
 * 这里用低层 `Server`，而不是高层 `McpServer` 构建器，原因是工具定义本来就带着手写的
 * 普通 JSON Schema。`McpServer.registerTool` 只接受 Zod raw shape，把九份手写 schema 经
 * Zod 转一遍，客户端看到的东西会变而没有任何收益；低层处理器可以原样返回原始 schema。
 */
import { readFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { HyperVError } from '../hyperv/errors.js'
import { UnsafeToolQueue, toMcpTool } from './tool-registry.js'

/** 读取包元数据，保证 MCP server 的名称/版本不会与 package.json 脱节。 */
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

/**
 * MCP 协议里报告的 server 名称。
 *
 * 取自 `package.json` 的 `name`，但去掉 npm scope 前缀：包名是
 * `@huantian/mcp-ht-better-hyperv`，客户端里显示的仍是短名
 * `mcp-ht-better-hyperv`，与 `bin` 命令名一致。
 */
const PACKAGE_NAME = typeof PACKAGE.name === 'string' ? PACKAGE.name : 'mcp-ht-better-hyperv'

export const SERVER_NAME = PACKAGE_NAME.includes('/')
  ? PACKAGE_NAME.slice(PACKAGE_NAME.lastIndexOf('/') + 1)
  : PACKAGE_NAME
export const SERVER_VERSION = typeof PACKAGE.version === 'string' ? PACKAGE.version : '0.0.0'

const INSTRUCTIONS =
  'Operate Hyper-V virtual machines on this Windows host. Start with hyperv_vm_list: it '
  + 'reports each VM\'s power state, generation, CPU, memory, guest heartbeat and whether a '
  + 'credential is stored. Guest commands via hyperv_exec need a live guest OS and a stored '
  + 'credential; listing, lifecycle and hyperv_host_exec do not. A powered-on VM whose '
  + 'heartbeat is NoContact cannot accept PowerShell Direct, and that failure keeps the '
  + 'credential because it is not a password problem. hyperv_vm_screenshot captures the '
  + 'guest\'s current screen as a PNG without needing a guest OS or a credential; a black '
  + 'image usually means an enhanced session is active or the guest display is asleep.'

/**
 * 把一个工具结果投影成 MCP 内容块。
 *
 * 工具定义可以自带 `output.render(args, value)`，返回任意多个内容块——截图工具就是靠它
 * 在文本之外多交一张 `image`。没有 render 的工具保持原来的行为：一个 text 块，内容就是
 * 返回值本身，因此其余 8 个工具的返回结构不受影响。
 *
 * @param {any} definition
 * @param {Record<string, unknown>} args
 * @param {unknown} value
 */
function renderContent(definition, args, value) {
  const render = definition?.output?.render
  if (typeof render === 'function') {
    const blocks = render(args, value)
    if (Array.isArray(blocks) && blocks.length > 0) return blocks
  }
  return [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }]
}

/**
 * 把抛出的值转成面向模型的工具结果。
 *
 * MCP 区分协议错误与工具错误：未知工具名属于 JSON-RPC 错误，而一次失败的虚拟机操作
 * 是带 `isError: true` 的正常结果，模型才能读到错误码和解释。
 *
 * @param {unknown} error
 */
export function formatToolError(error) {
  if (error instanceof HyperVError) {
    return `[${error.code}] ${error.message}`
  }
  if (error instanceof Error) {
    return `[INTERNAL_ERROR] ${error.message}`
  }
  return `[INTERNAL_ERROR] ${String(error)}`
}

/**
 * 创建 MCP server 实例。
 *
 * @param {{ runtime: any, toolHost: ReturnType<import('./tool-registry.js').createToolHost>,
 *   name?: string, version?: string, unsafeQueue?: UnsafeToolQueue }} options
 */
export function createMcpServer({
  runtime,
  toolHost,
  name = SERVER_NAME,
  version = SERVER_VERSION,
  unsafeQueue = new UnsafeToolQueue(),
}) {
  const server = new Server(
    { name, version },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: INSTRUCTIONS,
    },
  )

  // 工具清单在启动时已固定，不做动态增删，因此 listChanged 恒为 false。
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolHost.definitions.map(toMcpTool),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name
    const definition = toolHost.get(toolName)
    if (!definition) {
      throw new McpError(ErrorCode.InvalidParams, `未知工具：${toolName}`)
    }

    const args = request.params.arguments ?? {}
    const invoke = async () => {
      try {
        const value = await definition.execute(args)
        return { content: renderContent(definition, args, value) }
      } catch (error) {
        const code = error instanceof HyperVError ? error.code : 'INTERNAL_ERROR'
        runtime?.logger?.error?.('mcp.tool.failed', { tool: toolName, code })
        return {
          content: [{ type: 'text', text: formatToolError(error) }],
          isError: true,
        }
      }
    }

    // `isConcurrencySafe` 是工具定义的一部分。安全工具直接并发执行；其余全部走同一条
    // 串行队列，保持声明本身所承诺的顺序。
    let safe = false
    try {
      safe = definition.isConcurrencySafe?.() === true
    } catch {
      safe = false
    }
    return safe ? invoke() : unsafeQueue.run(invoke)
  })

  return server
}
