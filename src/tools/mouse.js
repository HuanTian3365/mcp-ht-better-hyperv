/**
 * `hyperv_mouse` —— 在客机桌面里移动、单击、拖拽、滚轮。
 *
 * 事件注入走 Hyper-V 的合成鼠标（`Msvm_SyntheticMouse`），因此：
 *
 *   - 只对**基本会话**有效。增强会话（Enhanced Session Mode）期间画面走 RDP/HvSocket，
 *     合成鼠标的事件到不了那个会话；工具在检测到增强会话时明确报错，而不是返回一个
 *     没有效果的成功。
 *   - 不需要客机系统里的任何进程配合，也不需要凭证；虚拟机只要处于 Running。
 *   - 坐标是客机当前分辨率的像素坐标，左上角原点，越界一律 `INVALID_ARGUMENT`。
 */
import {
  INPUT_TIMEOUT_MS,
  MAX_CLICK_COUNT,
  parseButton,
  readInteger,
  readSettleMs,
  requireInteger,
  requireVm,
  runInputScript,
} from '../hyperv/input.js'
import { Code, HyperVError } from '../hyperv/errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const DESCRIPTION =
  'Move, click, drag or scroll the mouse inside a running Hyper-V guest, using the hypervisor\'s '
  + 'synthetic mouse (Msvm_SyntheticMouse). No guest OS cooperation and no credential are needed; '
  + 'the VM only has to be Running. '
  + 'BASIC SESSION ONLY: synthetic mouse events reach a basic session, but not an Enhanced Session '
  + 'Mode (RDP / HvSocket) connection — the click is silently dropped there. The tool therefore '
  + 'refuses to run when Get-VM reports EnhancedSessionTransportType = HvSocket, and when that '
  + 'property cannot be read it falls back to a black-frame probe (non-zero Msvm_VideoHead '
  + 'resolution but a near-black screen) and refuses with the same explanation. Disconnect the '
  + 'enhanced session (switch vmconnect back to a basic session) and retry. '
  + 'Coordinates are guest pixels of the guest\'s CURRENT resolution with the origin at the top-left '
  + '(read from Msvm_VideoHead). Valid x is 0..width-1 and y is 0..height-1; out-of-range values are '
  + 'rejected as INVALID_ARGUMENT after the resolution is read, never clamped. '
  + 'action=click moves the pointer first, then calls ClickButton; count=2 is a double click '
  + '(two ClickButton calls about 100 ms apart). action=drag presses the button at x,y, moves through '
  + 'five interpolated points and releases at toX,toY, pausing briefly on the end point before '
  + 'release. action=scroll moves to x,y and calls SetScrollPosition with delta; -120 is '
  + 'approximately two lines, so delta is approximate and its exact effect is guest- and '
  + 'application-specific. '
  + 'settleMs (default 250) is the pause after the action, before the call returns. '
  + 'The result text states what was done, the target coordinates, the guest resolution, the '
  + 'detected session type and the observed elapsed time. '
  + 'Errors: VM_NOT_FOUND, VM_NOT_RUNNING — the VM must be Running; HYPERV_UNAVAILABLE when the '
  + 'per-VM mouse device or the resolution cannot be resolved; INVALID_ARGUMENT for bad arguments '
  + 'or out-of-range coordinates; GUEST_ERROR when an enhanced session (or a suspected one) was '
  + 'detected. This tool is not concurrency safe: it is serialized with other guest input, '
  + 'screenshots and lifecycle calls.'

const PARAMETERS = {
  type: 'object',
  properties: {
    vm: {
      type: 'string',
      description: 'Name of the Hyper-V virtual machine, as shown by hyperv_vm_list.',
    },
    action: {
      type: 'string',
      enum: ['move', 'click', 'drag', 'scroll'],
      description:
        'move = position the pointer; click = click count times with button; '
        + 'drag = press at x,y and release at toX,toY; scroll = wheel delta at x,y.',
    },
    x: {
      type: 'integer',
      description:
        'Target horizontal guest pixel (origin top-left). For drag this is the start point. '
        + 'Must be 0..width-1 of the guest\'s current resolution.',
    },
    y: {
      type: 'integer',
      description:
        'Target vertical guest pixel (origin top-left). For drag this is the start point. '
        + 'Must be 0..height-1 of the guest\'s current resolution.',
    },
    button: {
      type: 'string',
      enum: ['left', 'right', 'middle'],
      description: 'Mouse button for click and drag. Default left.',
    },
    count: {
      type: 'integer',
      description: 'Number of clicks for action=click. Default 1; 2 means double click.',
    },
    toX: {
      type: 'integer',
      description: 'Drag end horizontal pixel. Required when action=drag.',
    },
    toY: {
      type: 'integer',
      description: 'Drag end vertical pixel. Required when action=drag.',
    },
    delta: {
      type: 'integer',
      description:
        'Scroll delta for action=scroll; negative scrolls down. -120 is about two lines, so the '
        + 'value is an approximation.',
    },
    settleMs: {
      type: 'integer',
      description: 'Pause in milliseconds after the action. Default 250.',
    },
  },
  required: ['vm', 'action'],
}

/** 需要 x/y 的动作。 */
const POINT_ACTIONS = new Set(['move', 'click', 'drag', 'scroll'])

/**
 * 校验并组装一个动作描述。
 *
 * @param {Record<string, unknown>} input
 */
function buildAction(input) {
  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
  if (!['move', 'click', 'drag', 'scroll'].includes(action)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 action 只能是 move / click / drag / scroll，收到：${JSON.stringify(input.action)}。`,
    )
  }

  const settleMs = readSettleMs(input.settleMs)
  const base = { kind: action, step: 1, settleMs }

  if (POINT_ACTIONS.has(action)) {
    base.x = requireInteger(input.x, 'x', { min: 0 })
    base.y = requireInteger(input.y, 'y', { min: 0 })
  }

  if (action === 'click') {
    const button = parseButton(input.button)
    const count = readInteger(input.count, 'count', {
      fallback: 1,
      min: 1,
      max: MAX_CLICK_COUNT,
    })
    base.button = button.index
    base.count = count
    return {
      action: base,
      summary: `click ${button.name} x=${base.x} y=${base.y} count=${count}`,
    }
  }

  if (action === 'drag') {
    const button = parseButton(input.button)
    base.toX = requireInteger(input.toX, 'toX', { min: 0 })
    base.toY = requireInteger(input.toY, 'toY', { min: 0 })
    base.button = button.index
    return {
      action: base,
      summary: `drag ${button.name} from=${base.x},${base.y} to=${base.toX},${base.toY}`,
    }
  }

  if (action === 'scroll') {
    const delta = requireInteger(input.delta, 'delta', { min: -100000, max: 100000 })
    if (delta === 0) {
      throw new HyperVError(Code.INVALID_ARGUMENT, '参数 delta 不能为 0：滚轮量 0 不会产生任何效果。')
    }
    base.delta = delta
    return {
      action: base,
      summary: `scroll x=${base.x} y=${base.y} delta=${delta}`,
    }
  }

  return { action: base, summary: `move x=${base.x} y=${base.y}` }
}

export function registerMouseTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_mouse',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // 输入会改变客机桌面状态，且必须与截图、其他输入保持先后顺序。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}
      const vm = requireVm(input.vm)
      const { action, summary } = buildAction(input)

      const startedAt = Date.now()
      const data = await runInputScript(executor, {
        vm,
        actions: [action],
        // 单击/双击/拖拽这类动作不额外抓图：抓一帧要一秒上下，而调用方可以用
        // hyperv_vm_screenshot 或 hyperv_sequence 明确要求画面。
        timeoutMs: INPUT_TIMEOUT_MS + Number(action.settleMs ?? 0),
      })
      const elapsedMs = Date.now() - startedAt

      const width = Number(data?.width)
      const height = Number(data?.height)
      const session = String(data?.session ?? 'unknown')
      const transport = String(data?.transport ?? '')

      logger?.info?.('guest.mouse', {
        vm,
        action: action.kind,
        x: action.x,
        y: action.y,
        toX: action.toX,
        toY: action.toY,
        delta: action.delta,
        button: action.button,
        count: action.count,
        width,
        height,
        session,
        transport,
        elapsedMs,
      })

      const lines = [
        `[${vm}] ${summary}  resolution=${width}x${height}`
        + `  session=${session}${transport ? `(${transport})` : ''}  elapsed=${elapsedMs}ms`,
      ]
      if (session === 'unknown') {
        lines.push(
          'note: 无法读取 EnhancedSessionTransportType，已用“分辨率非 0 且画面接近全黑”的嗅探确认'
          + '不是增强会话；如果这次动作看起来没有生效，请先用 hyperv_vm_screenshot 看画面。',
        )
      }
      return lines.join('\n')
    },
  })
}
