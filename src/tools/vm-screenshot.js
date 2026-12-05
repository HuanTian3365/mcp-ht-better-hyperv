/**
 * `hyperv_vm_screenshot` —— 截取虚拟机当前屏幕，存成 PNG，并把图片本身一起交给调用方。
 *
 * 这个工具和其余 8 个的差别只有一处：它返回的不只是文本，还有一张图。文本给人看路径与
 * 元数据，`image` 内容块让支持多模态的客户端直接把画面显示出来，不必再读一次文件。
 *
 * 三件事刻意没有做：
 *
 *   - 不自动裁剪越界的 region。静默改小区域会得到一张“看起来正常、其实不是要的范围”的图，
 *     比直接报错更难发现。
 *   - 不让 PowerShell 把像素塞进 JSON。4K 的 RGB565 是三十多兆，塞进结果文件等于让提权进程
 *     和 Node 各付一次几十兆的解析开销；像素直接落盘，Node 只读一次二进制。
 *   - 不清理凭证。截图根本不用凭证，一次截图失败不该让客机凭据消失。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'
import { encodePng } from '../hyperv/png.js'
import {
  SCREENSHOT_TIMEOUT_MS,
  buildScreenshotScript,
  checkRegionWithinResolution,
  decodeRgb565,
  describeThumbnailReturnValue,
  looksBlack,
  parseRegion,
  resolveScreenshotTarget,
} from '../hyperv/screenshot.js'

const DESCRIPTION =
  'Capture the current screen of a running Hyper-V virtual machine, save it as a PNG, and return '
  + 'both the absolute file path and the image itself. '
  + 'The frame comes from the hypervisor\'s synthetic video device (GetVirtualSystemThumbnailImage), '
  + 'so it is exactly the guest\'s current resolution and is decoded from an RGB565 buffer: expect '
  + 'slight color banding compared with a real screenshot, and expect large resolutions (4K) to be '
  + 'noticeably slower to capture and convert. No guest OS, credential or PowerShell Direct is '
  + 'involved; the VM only has to be Running. '
  + 'A NEARLY BLACK IMAGE IS USUALLY NOT A FAILURE: while an Enhanced Session Mode connection is '
  + 'active, or when no basic session is connected at all, the framebuffer the hypervisor exposes is '
  + 'simply empty and the PNG comes out black. A guest whose display has gone to sleep looks the '
  + 'same until something wakes it, and the result text says so when it happens. '
  + 'region is an optional crop rectangle in guest pixels with the origin at the top-left; it must '
  + 'fit inside the current resolution, and an out-of-range region is rejected as INVALID_ARGUMENT '
  + 'instead of being silently clamped. '
  + 'savePath takes any absolute path: an existing directory, or a path with no extension, receives '
  + 'the generated name <vm>-<yyyyMMdd-HHmmss>.png, while a path ending in .png is used verbatim and '
  + 'overwritten. Any other extension, or a relative path, is rejected as INVALID_ARGUMENT. '
  + 'Without savePath the file goes to <dataDir>/screenshots/, where dataDir is DATA_DIR or the '
  + 'default ~/.mcp/data/dsh-ht-better-hyperv. An existing generated name gets a numeric suffix '
  + 'instead of being overwritten. '
  + 'Errors: VM_NOT_FOUND for an unknown name, VM_NOT_RUNNING when the VM is not Running, '
  + 'HYPERV_UNAVAILABLE when no resolution can be read, and GUEST_ERROR when the capture API returns '
  + 'a non-zero code — the code and its meaning are in the message, and 32775 (Invalid state for '
  + 'this operation) most often means the requested size is larger than the guest\'s current '
  + 'resolution.'

const PARAMETERS = {
  type: 'object',
  properties: {
    vm: {
      type: 'string',
      description: 'Name of the Hyper-V virtual machine, as shown by hyperv_vm_list.',
    },
    region: {
      type: 'object',
      description:
        'Optional crop rectangle in guest pixels, origin at the top-left of the guest\'s current '
        + 'resolution. It must fit inside that resolution: x2 > x1, y2 > y1, x2 <= width, '
        + 'y2 <= height. Out-of-range values are an error, never clamped.',
      properties: {
        x1: { type: 'integer', description: 'Left edge, inclusive.' },
        y1: { type: 'integer', description: 'Top edge, inclusive.' },
        x2: { type: 'integer', description: 'Right edge, exclusive.' },
        y2: { type: 'integer', description: 'Bottom edge, exclusive.' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
    savePath: {
      type: 'string',
      description:
        'Where to write the PNG. Absolute path only, no directory restriction. A directory (or a '
        + 'path without an extension) gets the generated file name <vm>-<yyyyMMdd-HHmmss>.png; a '
        + 'path ending in .png is used as-is and overwritten. Any other extension is an error. '
        + 'Defaults to <dataDir>/screenshots/.',
    },
  },
  required: ['vm'],
}

/**
 * 输出契约：文本（路径与元数据）+ 一张 PNG。
 *
 * `render` 是工具定义与协议层之间的约定，MCP 层只负责把它返回的内容块原样交出去。前 8 个
 * 工具的 `render` 只返回一个 text 块，因此它们的返回结构没有任何变化。
 */
const SCREENSHOT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string' },
      imageBase64: { type: 'string' },
    },
    required: ['text', 'imageBase64'],
  },
  render: (_args, value) => {
    const text = typeof value?.text === 'string' ? value.text : String(value ?? '')
    const image = typeof value?.imageBase64 === 'string' ? value.imageBase64 : ''
    return image.length > 0
      ? [{ type: 'text', text }, { type: 'image', data: image, mimeType: 'image/png' }]
      : [{ type: 'text', text }]
  },
}

export function registerVmScreenshotTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_vm_screenshot',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: SCREENSHOT_OUTPUT,
    // 取一帧要走 Hyper-V 管理服务，4K 还要额外几十兆内存；和开关机等操作串起来执行，
    // 既避免与电源状态变化交叉，也避免两次大图转换同时抢内存。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}

      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      if (vm.length === 0) {
        throw new HyperVError(Code.INVALID_ARGUMENT, '参数 vm 不能为空。')
      }
      if (input.savePath !== undefined && input.savePath !== null && typeof input.savePath !== 'string') {
        throw new HyperVError(Code.INVALID_ARGUMENT, '参数 savePath 必须是字符串。')
      }
      const savePath = typeof input.savePath === 'string' ? input.savePath.trim() : ''

      // region 自身的合法性（整数、非负、右下角大于左上角）不需要分辨率，先查掉；是否越界
      // 要等脚本报回客机当前分辨率才知道。
      const region = parseRegion(input.region)

      if (!env.hypervAvailable) {
        const detail = env.notes.length > 0 ? env.notes.join('\n') : '未检测到可用的 Hyper-V。'
        throw new HyperVError(Code.HYPERV_UNAVAILABLE, `本机无法管理 Hyper-V：\n${detail}`)
      }
      if (!env.inAdminGroup && !env.elevated) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前用户不在本地 Administrators 组内，无法访问 Hyper-V 的截图接口。',
        )
      }

      const startedAt = Date.now()
      // 像素落在本进程自己的临时目录里，执行器结束后会连同它自己的脚本目录一起被清掉，
      // 所以这里不能借用执行器的临时目录。
      const workDir = await mkdtemp(path.join(tmpdir(), 'mcp-hyperv-shot-'))

      try {
        const pixelPath = path.join(workDir, 'pixels.raw')
        const outcome = await executor.run(buildScreenshotScript({ vm, pixelPath }), {
          timeoutMs: SCREENSHOT_TIMEOUT_MS,
        })

        // 脚本把“做不到”的原因写成结构化的 reason，它比任何异常文本都更具体。
        const reason = outcome.data?.reason
        if (reason === 'VM_NOT_FOUND') {
          logger?.warn?.('vm.screenshot.missing', { vm })
          throw new HyperVError(
            Code.VM_NOT_FOUND,
            `找不到名为 ${vm} 的虚拟机。请用 hyperv_vm_list 确认名称。`,
          )
        }
        if (reason === 'VM_NOT_RUNNING') {
          const state = outcome.data?.state ?? '未知'
          throw new HyperVError(
            Code.VM_NOT_RUNNING,
            `虚拟机 ${vm} 当前状态是 ${state}，只有 Running 的虚拟机才有可截取的屏幕。`,
          )
        }
        if (reason === 'HYPERV_UNAVAILABLE') {
          throw new HyperVError(
            Code.HYPERV_UNAVAILABLE,
            `无法读取 ${vm} 的屏幕：${outcome.data?.errorMessage ?? 'Hyper-V 没有返回可用的分辨率。'}`,
          )
        }
        if (reason === 'THUMBNAIL_FAILED') {
          logger?.warn?.('vm.screenshot.thumbnail-failed', {
            vm,
            returnValue: outcome.data?.returnValue,
          })
          const extra = typeof outcome.data?.errorMessage === 'string' ? `\n${outcome.data.errorMessage}` : ''
          throw new HyperVError(
            Code.GUEST_ERROR,
            `截图失败：${describeThumbnailReturnValue(outcome.data?.returnValue)}${extra}`,
          )
        }

        const failure = classifyExecutionFailure(outcome, { vm })
        if (failure) {
          logger?.error?.('vm.screenshot.failed', { vm, code: failure.code })
          throw failure
        }

        const width = Number(outcome.data?.width)
        const height = Number(outcome.data?.height)
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
          throw new HyperVError(
            Code.HYPERV_UNAVAILABLE,
            `无法读取 ${vm} 的客机当前分辨率（得到 ${outcome.data?.width}x${outcome.data?.height}）。`,
          )
        }

        // 越界在这里才判得了：分辨率为 0 或读不到时，先按上一条报 HYPERV_UNAVAILABLE。
        const crop = region ? checkRegionWithinResolution(region, width, height) : null

        const raw = await readFile(pixelPath)
        const decoded = decodeRgb565(raw, width, height, crop)
        const png = encodePng(decoded.width, decoded.height, decoded.rgb)

        const now = new Date()
        const file = await resolveScreenshotTarget({ savePath, dataDir: runtime.dataDir, vm, now })
        // 目录不存在要自动建：默认的 <dataDir>/screenshots/ 第一次使用时并不存在。
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, png)

        const elapsedMs = Date.now() - startedAt
        const black = looksBlack(decoded.rgb)

        const regionText = crop
          ? `${crop.x1},${crop.y1},${crop.x2},${crop.y2}`
          : `0,0,${width},${height} (full screen)`
        const lines = [
          `[${vm}] ${file}`,
          `resolution=${width}x${height}  region=${regionText}  image=${decoded.width}x${decoded.height}`
            + `  png=${png.length}B  elapsed=${elapsedMs}ms`,
        ]
        if (black && !crop) {
          // 只有整屏接近全黑才值得提示。裁剪出来的一块黑色可能就是正常内容（深色窗口、
          // 空白区域），拿增强会话去解释它只会误导。
          lines.push(
            'note: 画面接近全黑。增强会话（Enhanced Session Mode）连接期间、或没有任何基本会话连接时，'
            + 'Hyper-V 暴露出来的帧缓冲本来就是空的，这不是工具故障；客机息屏时也会得到同样的结果。',
          )
        }

        logger?.info?.('vm.screenshot', {
          vm,
          width,
          height,
          region: crop ?? undefined,
          imageBytes: png.length,
          black,
          elapsedMs,
          savePath: file,
        })

        return { text: lines.join('\n'), imageBase64: png.toString('base64') }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {})
      }
    },
  })
}
