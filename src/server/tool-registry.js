/**
 * 工具注册接口的适配层：收集十二个 Hyper-V 工具定义，并交给 MCP 层。
 *
 * 各工具模块统一暴露 `registerXxx(ctx, runtime)`，通过 `ctx.tools.register(...)` 交出一份
 * 完整定义（名称、描述、JSON Schema、输出格式、并发声明、execute）。本模块只负责提供这
 * 一个注册方法、收集定义、检查重复与缺失，并把它们暴露给协议层。
 *
 * 这样分层的意义在于：工具模块不 import 任何 MCP SDK 类型，协议层也不 import 任何工具
 * 细节，两者通过一份普通对象契约相连。描述、schema、参数校验、输出格式和日志仍然住在
 * `src/tools/*.js` 里。
 */
import { registerCredentialTools } from '../tools/credential.js'
import { registerExecTool } from '../tools/exec.js'
import { registerHostExecTool } from '../tools/host-exec.js'
import { registerKeyboardTool } from '../tools/keyboard.js'
import { registerMouseTool } from '../tools/mouse.js'
import { registerSequenceTool } from '../tools/sequence.js'
import { registerLifecycleTools } from '../tools/vm-lifecycle.js'
import { registerVmListTool } from '../tools/vm-list.js'
import { registerVmScreenshotTool } from '../tools/vm-screenshot.js'

/** 完整的公开工具面。显式列出，任何一次漏注册都会被测试发现。 */
export const EXPECTED_TOOL_NAMES = [
  'hyperv_credential_clear',
  'hyperv_credential_set',
  'hyperv_exec',
  'hyperv_host_exec',
  'hyperv_keyboard',
  'hyperv_mouse',
  'hyperv_sequence',
  'hyperv_vm_list',
  'hyperv_vm_restart',
  'hyperv_vm_screenshot',
  'hyperv_vm_start',
  'hyperv_vm_stop',
]

/**
 * 创建工具宿主：调用各注册函数，返回收集好的定义列表。
 *
 * @param {any} runtime 由 runtime.js 构建的共享运行时
 * @returns {{ definitions: any[], get: (name: string) => any|undefined }}
 */
export function createToolHost(runtime) {
  /** @type {Map<string, any>} */
  const definitions = new Map()

  const ctx = {
    tools: {
      /** @param {any} definition */
      register(definition) {
        // 三处前置检查都对着同一份契约：有名字、不重名、能执行。
        if (!definition || typeof definition.name !== 'string' || definition.name.length === 0) {
          throw new Error('工具定义缺少 name。')
        }
        if (definitions.has(definition.name)) {
          throw new Error(`工具 ${definition.name} 被重复注册。`)
        }
        if (typeof definition.execute !== 'function') {
          throw new Error(`工具 ${definition.name} 缺少 execute。`)
        }
        definitions.set(definition.name, definition)
      },
    },
    logger: runtime?.logger,
  }

  // 注册顺序也是工具列表的展示顺序，按使用路径排列：先看（列表、截图），再开关机，再看
  // 宿主机，然后进客机（命令、鼠标、键盘、编排），最后管凭证。
  registerVmListTool(ctx, runtime)
  registerVmScreenshotTool(ctx, runtime)
  registerLifecycleTools(ctx, runtime)
  registerHostExecTool(ctx, runtime)
  registerExecTool(ctx, runtime)
  registerMouseTool(ctx, runtime)
  registerKeyboardTool(ctx, runtime)
  registerSequenceTool(ctx, runtime)
  registerCredentialTools(ctx, runtime)

  return {
    definitions: [...definitions.values()],
    /** @param {string} name */
    get: (name) => definitions.get(name),
  }
}

/**
 * 把内部工具定义投影到 MCP 工具形状。
 *
 * 只传递协议相关的字段；`render`、`output` 与 `isConcurrencySafe` 留在服务端，
 * 不进入客户端看到的工具清单。
 *
 * @param {any} definition
 */
export function toMcpTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters ?? { type: 'object', properties: {}, required: [] },
  }
}

/**
 * 为声明 `isConcurrencySafe() === false` 的工具提供唯一一条串行链。
 *
 * MCP 本身不承诺顺序，而两个提权生命周期操作或宿主执行同时跑起来，正好会交叉成那条
 * 声明想要避免的样子，所以这个保证在这里实现：一次只放行一个，前一个结束（无论成功
 * 还是失败）才放下一个。
 */
export class UnsafeToolQueue {
  constructor() {
    this.tail = Promise.resolve()
  }

  /** @template T @param {() => Promise<T>} task @returns {Promise<T>} */
  run(task) {
    const result = this.tail.then(task, task)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
