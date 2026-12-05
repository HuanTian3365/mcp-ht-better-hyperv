/**
 * `hyperv_sequence` —— 一次调用执行一串动作，减少 agent 与工具之间的往返。
 *
 * 设计取舍：**同一段里的动作在客机侧一口气跑完**。
 *
 *   - 每次提权调用都要拉起一个 PowerShell 进程（2–6 秒），把“点击 → 等待 → 输入 →
 *     回车 → 等画面变化”拆成五次工具调用，光进程启动就要十几秒；序列把它们编进同一段
 *     脚本，中间只有真正的动作耗时。
 *   - 唯一的例外是含非 ASCII 文本的 `type`：它必须走客机交互会话里的计划任务（剪贴板
 *     注入），宿主脚本没法代劳。序列在这种情况下把动作切成若干段，断点只出现在那里。
 *   - `waitForChange` 也在客机侧轮询：每 500ms 重新取一帧，用 C# 逐像素比较 RGB565，
 *     差异比例超过阈值就算变化。把这一步搬到 Node 侧意味着每轮都要重启一次提权进程，
 *     轮询间隔会变成好几秒。
 *
 * 失败语义是“立刻停”：任何一步失败就停止后续动作，返回停在第几步、动作类型、原因，
 * 并附一张这个时刻的现场截图（原始像素落在宿主的临时目录里，由 Node 编码成 PNG）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'
import { encodePng } from '../hyperv/png.js'
import {
  MAX_CLICK_COUNT,
  MAX_SETTLE_MS,
  buildInputScript,
  classifyActionFailure,
  describeOutOfRange,
  estimateInputTimeoutMs,
  isAsciiText,
  parseButton,
  parseCombo,
  parseKeyName,
  readInteger,
  readSettleMs,
  requireInteger,
  requireVm,
  splitAsciiText,
  throwInputScriptFailure,
} from '../hyperv/input.js'
import { decodeRgb565, parseRegion, resolveScreenshotTarget } from '../hyperv/screenshot.js'
import { pasteViaClipboard } from './keyboard.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const DESCRIPTION =
  'Run a whole sequence of mouse and keyboard actions in one call, to save the round trips between '
  + 'the agent and this tool. Each elevated call costs several seconds of process startup, so '
  + 'consecutive actions are compiled into a single guest-side script and executed there; only a '
  + 'text step containing non-ASCII characters breaks the sequence into another segment, because '
  + 'that step has to go through the guest clipboard (see hyperv_keyboard). '
  + 'Step types and their fields: '
  + 'click {x, y, button?, count?}; '
  + 'type {text} — routed exactly like hyperv_keyboard (ASCII via TypeText, non-ASCII via clipboard '
  + 'paste, which needs a credential and a logged-on interactive guest session); '
  + 'key {key}; combo {combo}; '
  + 'scroll {x, y, delta}; drag {x, y, toX, toY, button?}; '
  + 'wait {ms}; '
  + 'waitForChange {timeoutMs = 5000, threshold = 0.01, region?} — captures a baseline frame, then '
  + 're-captures every 500 ms (plus capture time) and succeeds as soon as the ratio of differing '
  + 'pixels exceeds threshold; on timeout the whole sequence fails; region limits the comparison to '
  + 'a rectangle {x1,y1,x2,y2} in guest pixels; '
  + 'screenshot {savePath?} — saves a PNG using the same naming rules and default directory as '
  + 'hyperv_vm_screenshot. '
  + 'Each step is followed by defaultSettleMs (default 250), which a step can override with its own '
  + 'settleMs; a wait step sleeps ms and then the usual settle applies as well. '
  + 'BASIC SESSION ONLY, like hyperv_mouse and hyperv_keyboard: an Enhanced Session Mode '
  + '(RDP / HvSocket) connection receives no synthetic input, so the sequence refuses to run when '
  + 'that transport is detected instead of silently doing nothing. '
  + 'FAILURE: the first failing step stops everything. The error names the step number, the step '
  + 'type and the reason, and a screenshot of that moment is saved; a waitForChange timeout is '
  + 'reported as TIMEOUT, out-of-range coordinates as INVALID_ARGUMENT. '
  + 'SUCCESS: the result lists how many steps ran, a summary line per step and the path of the last '
  + 'PNG. Coordinates are guest pixels of the current resolution with the origin at the top-left and '
  + 'are validated against Msvm_VideoHead after it is read. '
  + 'This tool is not concurrency safe: it is serialized with other guest input, screenshots and '
  + 'lifecycle calls.'

const STEP_TYPES = new Set([
  'click',
  'type',
  'key',
  'combo',
  'scroll',
  'drag',
  'wait',
  'waitForChange',
  'screenshot',
])

const PARAMETERS = {
  type: 'object',
  properties: {
    vm: {
      type: 'string',
      description: 'Name of the Hyper-V virtual machine, as shown by hyperv_vm_list.',
    },
    steps: {
      type: 'array',
      description:
        'Ordered steps. Each is an object with a type field: click {x,y,button?,count?}, '
        + 'type {text}, key {key}, combo {combo}, scroll {x,y,delta}, drag {x,y,toX,toY,button?}, '
        + 'wait {ms}, waitForChange {timeoutMs?,threshold?,region?}, screenshot {savePath?}.',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: [...STEP_TYPES] },
          x: { type: 'integer' },
          y: { type: 'integer' },
          toX: { type: 'integer' },
          toY: { type: 'integer' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          count: { type: 'integer' },
          delta: { type: 'integer' },
          text: { type: 'string' },
          key: { type: 'string' },
          combo: { type: 'string' },
          ms: { type: 'integer' },
          timeoutMs: { type: 'integer' },
          threshold: { type: 'number' },
          settleMs: { type: 'integer' },
          region: {
            type: 'object',
            properties: {
              x1: { type: 'integer' },
              y1: { type: 'integer' },
              x2: { type: 'integer' },
              y2: { type: 'integer' },
            },
            required: ['x1', 'y1', 'x2', 'y2'],
            additionalProperties: false,
          },
          savePath: { type: 'string' },
        },
        required: ['type'],
        additionalProperties: false,
      },
    },
    defaultSettleMs: {
      type: 'integer',
      description: 'Default pause in milliseconds after each step. Default 250.',
    },
  },
  required: ['vm', 'steps'],
}

/**
 * 取 `steps[i].<field>` 的错误前缀，让参数错误能定位到具体哪一步。
 *
 * @param {number} index 0 基下标
 * @param {string} field
 */
function fieldName(index, field) {
  return `steps[${index}].${field}`
}

/**
 * `savePath` 的轻量预校验。
 *
 * 完整规则在 `resolveScreenshotTarget` 里（目录、无扩展名、点名 .png、已存在文件），
 * 但它要读磁盘、而且会占一个文件名。这里只挡住明显错误，避免一串动作跑完之后才因为
 * 一个相对路径失败。
 *
 * @param {unknown} value
 * @param {number} index
 */
function checkSavePathShape(value, index) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new HyperVError(Code.INVALID_ARGUMENT, `参数 ${fieldName(index, 'savePath')} 必须是字符串。`)
  }
  const text = value.trim()
  if (text.length === 0) return ''
  if (!path.isAbsolute(text)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 ${fieldName(index, 'savePath')} 必须是绝对路径，收到：${text}。`,
    )
  }
  const extension = path.extname(text).toLowerCase()
  if (extension !== '' && extension !== '.png' && !/[\\/]$/.test(text)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 ${fieldName(index, 'savePath')} 的扩展名必须是 .png（或指向目录），收到：${extension}。`,
    )
  }
  return text
}

/**
 * 把一个原始步骤规范化成“动作 + 摘要 + 截图信息”。
 *
 * @param {any} raw
 * @param {number} zeroIndex
 * @param {number} defaultSettleMs
 * @param {string} workDir
 */
function parseStep(raw, zeroIndex, defaultSettleMs, workDir) {
  const stepNumber = zeroIndex + 1
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HyperVError(Code.INVALID_ARGUMENT, `参数 steps[${zeroIndex}] 必须是一个对象。`)
  }
  const type = typeof raw.type === 'string' ? raw.type.trim() : ''
  if (!STEP_TYPES.has(type)) {
    throw new HyperVError(
      Code.INVALID_ARGUMENT,
      `参数 ${fieldName(zeroIndex, 'type')} 只能是 ${[...STEP_TYPES].join(' / ')}，收到：${JSON.stringify(raw.type)}。`,
    )
  }

  const settleMs = raw.settleMs === undefined || raw.settleMs === null
    ? defaultSettleMs
    : requireInteger(raw.settleMs, fieldName(zeroIndex, 'settleMs'), { min: 0, max: MAX_SETTLE_MS })

  /** @type {Array<Record<string, any>>} */
  const actions = []
  /** @type {{ framePath: string, savePath: string } | null} */
  let screenshot = null
  /** @type {'TypeText'|'clipboard'|null} */
  let route = null
  let summary = ''

  if (type === 'click') {
    const x = requireInteger(raw.x, fieldName(zeroIndex, 'x'), { min: 0 })
    const y = requireInteger(raw.y, fieldName(zeroIndex, 'y'), { min: 0 })
    const button = parseButton(raw.button)
    const count = readInteger(raw.count, fieldName(zeroIndex, 'count'), {
      fallback: 1,
      min: 1,
      max: MAX_CLICK_COUNT,
    })
    actions.push({ kind: 'click', x, y, button: button.index, count, settleMs })
    summary = `click ${button.name} x=${x} y=${y} count=${count}`
  } else if (type === 'type') {
    if (typeof raw.text !== 'string') {
      throw new HyperVError(Code.INVALID_ARGUMENT, `参数 ${fieldName(zeroIndex, 'text')} 必须是字符串。`)
    }
    if (raw.text.length === 0) {
      throw new HyperVError(Code.INVALID_ARGUMENT, `参数 ${fieldName(zeroIndex, 'text')} 不能为空。`)
    }
    if (isAsciiText(raw.text)) {
      route = 'TypeText'
      for (const segment of splitAsciiText(raw.text)) {
        actions.push(segment.kind === 'type'
          ? { kind: 'type', textB64: Buffer.from(segment.text, 'utf8').toString('base64'), settleMs }
          : { kind: 'key', keyCode: segment.keyCode, keyName: segment.keyName, settleMs })
      }
      summary = `type chars=${raw.text.length} route=TypeText`
    } else {
      route = 'clipboard'
      summary = `type chars=${raw.text.length} route=clipboard`
    }
  } else if (type === 'key') {
    const key = parseKeyName(raw.key)
    actions.push({ kind: 'key', keyCode: key.code, keyName: key.name, settleMs })
    summary = `key ${key.name}`
  } else if (type === 'combo') {
    const combo = parseCombo(raw.combo)
    actions.push({
      kind: 'combo',
      keyCode: combo.keyCode,
      modifiers: combo.modifiers,
      comboText: combo.text,
      settleMs,
    })
    summary = `combo ${combo.text}`
  } else if (type === 'scroll') {
    const x = requireInteger(raw.x, fieldName(zeroIndex, 'x'), { min: 0 })
    const y = requireInteger(raw.y, fieldName(zeroIndex, 'y'), { min: 0 })
    const delta = requireInteger(raw.delta, fieldName(zeroIndex, 'delta'), { min: -100000, max: 100000 })
    if (delta === 0) {
      throw new HyperVError(
        Code.INVALID_ARGUMENT,
        `参数 ${fieldName(zeroIndex, 'delta')} 不能为 0：滚轮量 0 不会产生任何效果。`,
      )
    }
    actions.push({ kind: 'scroll', x, y, delta, settleMs })
    summary = `scroll x=${x} y=${y} delta=${delta}`
  } else if (type === 'drag') {
    const x = requireInteger(raw.x, fieldName(zeroIndex, 'x'), { min: 0 })
    const y = requireInteger(raw.y, fieldName(zeroIndex, 'y'), { min: 0 })
    const toX = requireInteger(raw.toX, fieldName(zeroIndex, 'toX'), { min: 0 })
    const toY = requireInteger(raw.toY, fieldName(zeroIndex, 'toY'), { min: 0 })
    const button = parseButton(raw.button)
    actions.push({ kind: 'drag', x, y, toX, toY, button: button.index, settleMs })
    summary = `drag ${button.name} from=${x},${y} to=${toX},${toY}`
  } else if (type === 'wait') {
    const ms = requireInteger(raw.ms, fieldName(zeroIndex, 'ms'), { min: 0, max: 600000 })
    actions.push({ kind: 'wait', ms, settleMs })
    summary = `wait ms=${ms}`
  } else if (type === 'waitForChange') {
    const timeoutMs = readInteger(raw.timeoutMs, fieldName(zeroIndex, 'timeoutMs'), {
      fallback: 5000,
      min: 100,
      max: 600000,
    })
    const threshold = raw.threshold === undefined || raw.threshold === null
      ? 0.01
      : raw.threshold
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new HyperVError(
        Code.INVALID_ARGUMENT,
        `参数 ${fieldName(zeroIndex, 'threshold')} 必须是大于 0 且不超过 1 的小数，收到：${JSON.stringify(raw.threshold)}。`,
      )
    }
    const region = parseRegion(raw.region)
    actions.push({
      kind: 'waitForChange',
      timeoutMs,
      threshold,
      // 右下角用负数表示“到画面边缘”：Node 侧还不知道分辨率，脚本里读回后再补。
      rx1: region ? region.x1 : 0,
      ry1: region ? region.y1 : 0,
      rx2: region ? region.x2 : -1,
      ry2: region ? region.y2 : -1,
      settleMs,
    })
    summary = `waitForChange timeoutMs=${timeoutMs} threshold=${threshold}`
      + `${region ? ` region=${region.x1},${region.y1},${region.x2},${region.y2}` : ' region=full'}`
  } else {
    // screenshot
    const savePath = checkSavePathShape(raw.savePath, zeroIndex)
    const framePath = path.join(workDir, `shot-${stepNumber}.raw`)
    actions.push({ kind: 'screenshot', framePath, settleMs })
    screenshot = { framePath, savePath }
    summary = `screenshot${savePath ? ` savePath=${savePath}` : ''}`
  }

  return { index: stepNumber, type, settleMs, actions, screenshot, route, summary, text: raw.text }
}

/**
 * 把一帧原始 RGB565 像素写成 PNG，落盘规则与 `hyperv_vm_screenshot` 完全一致。
 *
 * @param {{ framePath: string, width: number, height: number, savePath: string,
 *           dataDir: string, vm: string }} input
 * @returns {Promise<string>} PNG 绝对路径
 */
async function frameToPng({ framePath, width, height, savePath, dataDir, vm }) {
  const raw = await readFile(framePath)
  const decoded = decodeRgb565(raw, width, height)
  const png = encodePng(decoded.width, decoded.height, decoded.rgb)
  const file = await resolveScreenshotTarget({ savePath, dataDir, vm, now: new Date() })
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, png)
  return file
}

export function registerSequenceTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_sequence',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // 序列会连续改变客机桌面，必须与其它输入、截图、生命周期操作串行。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}
      const vm = requireVm(input.vm)

      if (!Array.isArray(input.steps) || input.steps.length === 0) {
        throw new HyperVError(Code.INVALID_ARGUMENT, '参数 steps 必须是非空数组。')
      }
      const defaultSettleMs = readSettleMs(input.defaultSettleMs)

      if (!env.hypervAvailable) {
        const detail = env.notes.length > 0 ? env.notes.join('\n') : '未检测到可用的 Hyper-V。'
        throw new HyperVError(Code.HYPERV_UNAVAILABLE, `本机无法管理 Hyper-V：\n${detail}`)
      }
      if (!env.inAdminGroup && !env.elevated) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前用户不在本地 Administrators 组内，无法向客机注入输入。',
        )
      }

      const startedAt = Date.now()
      const workDir = await mkdtemp(path.join(tmpdir(), 'mcp-hyperv-seq-'))

      try {
        const steps = input.steps.map((raw, index) => parseStep(raw, index, defaultSettleMs, workDir))

        // 分段：含非 ASCII 的 type 必须走客机剪贴板注入，宿主脚本没法代劳。
        /** @type {Array<{ kind: 'script', actions: any[], steps: any[], finalFramePath?: string, index: number }
         *        | { kind: 'clipboard', step: any, index: number }>} */
        const units = []
        let chunk = null
        const flushChunk = () => {
          if (chunk) {
            units.push(chunk)
            chunk = null
          }
        }

        for (const step of steps) {
          if (step.route === 'clipboard') {
            flushChunk()
            units.push({ kind: 'clipboard', step, index: units.length })
            continue
          }
          if (!chunk) chunk = { kind: 'script', actions: [], steps: [], index: units.length }
          chunk.actions.push(...step.actions.map((action) => ({ ...action, step: step.index })))
          chunk.steps.push(step)
        }
        flushChunk()

        // 成功要回一张“最后画面”。最后一段本身就是 screenshot 时直接复用它，不重复抓图。
        const lastUnit = units[units.length - 1]
        let finalFrameSource = ''
        let finalFrameStep = 0
        if (lastUnit.kind === 'script') {
          const lastAction = lastUnit.actions[lastUnit.actions.length - 1]
          if (lastAction?.kind === 'screenshot') {
            finalFrameSource = lastAction.framePath
            finalFrameStep = lastAction.step
          } else {
            finalFrameSource = path.join(workDir, 'final.raw')
            lastUnit.finalFramePath = finalFrameSource
          }
        } else {
          // 最后一段是剪贴板注入：补一段只抓最终画面的脚本。
          finalFrameSource = path.join(workDir, 'final.raw')
          units.push({ kind: 'script', actions: [], steps: [], index: units.length, finalFramePath: finalFrameSource })
        }

        /** @type {Array<string>} 按步骤下标的摘要，剪贴板步骤另行填写 */
        const samples = []
        const screenshotPngs = []
        let width = 0
        let height = 0
        let session = 'unknown'
        let transport = ''
        let lastPng = ''

        for (const unit of units) {
          if (unit.kind === 'clipboard') {
            const step = unit.step
            let clipboard
            try {
              const pasted = await pasteViaClipboard(runtime, { vm, text: step.text, sendEnter: false })
              clipboard = pasted.clipboard
            } catch (error) {
              // 剪贴板注入的失败也要带上“停在第几步”，否则调用方只看到一条孤儿错误。
              throw new HyperVError(
                error?.code === Code.NEED_CREDENTIAL ? Code.NEED_CREDENTIAL : (error?.code ?? Code.GUEST_ERROR),
                `序列停在第 ${step.index} 步（type：${step.summary}）：${String(error?.message ?? error)}`,
                { credentialCleared: error?.credentialCleared === true },
              )
            }
            samples[step.index] = `${step.index}. ${step.summary} clipboardRestored=${clipboard.clipboardRestored === true}`
            continue
          }

          const failureFramePath = path.join(workDir, `failure-${unit.index}.raw`)
          const outcome = await executor.run(
            buildInputScript({
              vm,
              actions: unit.actions,
              finalFramePath: unit.finalFramePath ?? '',
              failureFramePath,
            }),
            { timeoutMs: estimateInputTimeoutMs(unit.actions) },
          )

          // 闸门写下的结构化 reason（VM 不存在/没运行/增强会话）比异常文本具体。
          if (outcome.data?.reason) throwInputScriptFailure(outcome.data, vm)
          width = Number(outcome.data?.width) || width
          height = Number(outcome.data?.height) || height
          session = String(outcome.data?.session ?? session)
          transport = String(outcome.data?.transport ?? transport)

          for (const result of Array.isArray(outcome.data?.steps) ? outcome.data.steps : []) {
            const step = steps.find((item) => item.index === result.step)
            samples[result.step] = `${result.step}. ${step?.summary ?? result.kind}`
              + `  ok ${result.elapsedMs ?? 0}ms${result.detail ? `  ${result.detail}` : ''}`
          }

          const failed = outcome.data?.failedStep
          if (failed) {
            const step = steps.find((item) => item.index === failed.step)
            let png = ''
            let pngError = ''
            if (outcome.data?.failureFrame) {
              try {
                png = await frameToPng({
                  framePath: failureFramePath,
                  width,
                  height,
                  savePath: '',
                  dataDir: runtime.dataDir,
                  vm,
                })
              } catch (error) {
                pngError = String(error?.message ?? error)
              }
            } else {
              pngError = String(outcome.data?.failureFrameError ?? '脚本没有返回现场画面')
            }

            const code = classifyActionFailure(failed.reason)
            const reasonText = code === Code.INVALID_ARGUMENT
              ? `坐标或区域越界：${describeOutOfRange(failed.reason)}（客机分辨率 ${width}x${height}，`
                + `原点在左上角，x 取值 0..${width - 1}、y 取值 0..${height - 1}）`
              : code === Code.TIMEOUT
                ? `等待画面变化超时：${String(failed.reason).replace(/^NO_CHANGE:/, '')}`
                : String(failed.reason)

            logger?.warn?.('guest.sequence.failed', {
              vm,
              step: failed.step,
              type: failed.kind,
              code,
              elapsedMs: Date.now() - startedAt,
            })

            const done = samples.filter(Boolean).length
            const shot = png
              ? `现场截图：${png}。`
              : `现场截图失败：${pngError}。`
            throw new HyperVError(
              code,
              `序列停在第 ${failed.step} 步（${failed.kind}${step ? `：${step.summary}` : ''}）：${reasonText}。`
              + `已成功执行 ${done} 步。${shot}`,
            )
          }

          const failure = classifyExecutionFailure(outcome, { vm })
          if (failure) throw failure

          // 显式 screenshot 步骤：原始像素已在客机侧落盘，这里编码成 PNG。
          for (const step of unit.steps) {
            if (!step.screenshot) continue
            const png = await frameToPng({
              framePath: step.screenshot.framePath,
              width,
              height,
              savePath: step.screenshot.savePath,
              dataDir: runtime.dataDir,
              vm,
            })
            screenshotPngs.push({ step: step.index, png })
          }
        }

        // 成功：把“最后画面”编码成 PNG。最后一步本身就是 screenshot 的话已经写过了。
        if (finalFrameSource) {
          const existing = finalFrameStep > 0
            ? screenshotPngs.find((item) => item.step === finalFrameStep)
            : null
          if (existing) {
            lastPng = existing.png
          } else {
            try {
              lastPng = await frameToPng({
                framePath: finalFrameSource,
                width,
                height,
                savePath: '',
                dataDir: runtime.dataDir,
                vm,
              })
            } catch (error) {
              logger?.warn?.('guest.sequence.final-frame-failed', {
                vm,
                error: String(error?.message ?? error),
              })
            }
          }
        }
        if (!lastPng && screenshotPngs.length > 0) lastPng = screenshotPngs[screenshotPngs.length - 1].png

        const elapsedMs = Date.now() - startedAt
        logger?.info?.('guest.sequence', {
          vm,
          steps: steps.length,
          segments: units.length,
          width,
          height,
          session,
          elapsedMs,
          savePath: lastPng || undefined,
        })

        const lines = [
          `[${vm}] sequence ok  steps=${steps.length}  resolution=${width}x${height}`
          + `  session=${session}${transport ? `(${transport})` : ''}  elapsed=${(elapsedMs / 1000).toFixed(1)}s`,
          ...samples.filter(Boolean),
        ]
        if (screenshotPngs.length > 0) {
          lines.push('screenshots:', ...screenshotPngs.map((item) => `  ${item.step}. ${item.png}`))
        }
        if (lastPng) {
          lines.push(`last screenshot: ${lastPng}`)
        } else {
          lines.push('last screenshot: （没有取到，可能是截图接口在序列结束时失败；'
            + '各步骤本身都已成功）')
        }
        return lines.join('\n')
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {})
      }
    },
  })
}
