/**
 * `hyperv_vm_screenshot` 的自动化测试。
 *
 * 真实截图需要一台通电的 Hyper-V 虚拟机，测试里不碰真机：执行器换成假的，把一段按约定
 * 构造的 RGB565 原始像素写到脚本里给出的 `$PixelPath`，其余流程（解码、裁剪、PNG 编码、
 * 命名、落盘、MCP 内容块）跑的都是真代码。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inflateSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer } from '../src/server/mcp-server.js'
import { createToolHost } from '../src/server/tool-registry.js'
import { encodePng, readPngSize } from '../src/hyperv/png.js'
import {
  checkRegionWithinResolution,
  decodeRgb565,
  parseRegion,
  sanitizeVmName,
  screenshotFileName,
} from '../src/hyperv/screenshot.js'
import { fakeRuntime } from './helpers.js'

/** 造一帧 RGB565 原始数据：小端、从上到下，尾部按真实接口的样子多 4 字节填充。 */
function rawFrame(width, height, paint) {
  const buffer = Buffer.alloc(width * height * 2 + 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = paint(x, y)
      const offset = (y * width + x) * 2
      buffer[offset] = value & 0xff
      buffer[offset + 1] = (value >> 8) & 0xff
    }
  }
  return buffer
}

/**
 * 假执行器：把 `frame` 写到脚本里写明的 `$PixelPath`，再返回脚本本该写进结果文件的 JSON。
 *
 * @param {{ frame?: Buffer, width?: number, height?: number, result?: any }} input
 */
function screenshotExecutor({ frame, width = 0, height = 0, result } = {}) {
  const calls = []
  return {
    calls,
    executor: {
      async run(body, options) {
        calls.push({ body, options })
        const match = /^\$PixelPath = '(.*)'$/m.exec(body)
        if (match && frame) {
          await writeFile(match[1].replace(/''/g, "'"), frame)
        }
        const data = result ?? {
          ok: true,
          width,
          height,
          bytes: frame ? frame.length : 0,
        }
        return {
          ok: data?.ok === true,
          data,
          exitCode: 0,
          timedOut: false,
          elevateDenied: false,
          launcherOutput: '',
        }
      },
    },
  }
}

/** 建一个临时目录并在结束后清掉。 */
async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-shot-test-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** @param {any} host */
async function callTool(host, args) {
  return host.get('hyperv_vm_screenshot').execute(args)
}

test('第九个工具注册，参数契约与描述要点齐全', () => {
  const host = createToolHost(fakeRuntime())
  // 第 10、11、12 个工具（hyperv_mouse / hyperv_keyboard / hyperv_sequence）之后总数是 12；
  // 这里断言的是“新增工具不会挤掉截图工具”，因此跟着工具面一起更新。
  assert.equal(host.definitions.length, 12)

  const definition = host.get('hyperv_vm_screenshot')
  assert.ok(definition, '工具必须已注册')
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['region', 'savePath', 'vm'])
  assert.deepEqual(definition.parameters.required, ['vm'])
  assert.equal(definition.parameters.properties.region.type, 'object')
  assert.deepEqual(
    definition.parameters.properties.region.required,
    ['x1', 'y1', 'x2', 'y2'],
  )
  assert.equal(definition.parameters.properties.savePath.type, 'string')
  assert.equal(definition.isConcurrencySafe(), false)

  // 描述里必须写清楚的三件事：增强会话/无基本会话会得到黑图、分辨率与 RGB565 色阶、
  // 大分辨率更慢。
  assert.match(definition.description, /Enhanced Session Mode/)
  assert.match(definition.description, /black/)
  assert.match(definition.description, /RGB565/)
  assert.match(definition.description, /4K/)
})

test('RGB565 解码：位复制到 255、忽略尾部填充、按 region 裁剪', () => {
  // 红、绿、蓝、白四个像素，坐标 (0,0) (1,0) (0,1) (1,1)
  const frame = rawFrame(2, 2, (x, y) => {
    if (y === 0) return x === 0 ? 0xf800 : 0x07e0
    return x === 0 ? 0x001f : 0xffff
  })

  const full = decodeRgb565(frame, 2, 2)
  assert.equal(full.width, 2)
  assert.equal(full.height, 2)
  assert.deepEqual([...full.rgb], [
    255, 0, 0, 0, 255, 0,
    0, 0, 255, 255, 255, 255,
  ])

  const cropped = decodeRgb565(frame, 2, 2, { x1: 1, y1: 0, x2: 2, y2: 1 })
  assert.equal(cropped.width, 1)
  assert.equal(cropped.height, 1)
  assert.deepEqual([...cropped.rgb], [0, 255, 0])

  // 数据比 宽×高×2 短就是残缺帧，必须报错而不是拿越界的 0 充数。
  assert.throws(() => decodeRgb565(frame.subarray(0, 4), 2, 2), /截图数据不完整/)
})

test('PNG 编码：签名、IHDR 尺寸、scanline filter 与 IEND 都正确', () => {
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255])
  const png = encodePng(3, 1, rgb)

  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.deepEqual(readPngSize(png), { width: 3, height: 1 })
  assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND')

  // IDAT 解压后必须是“每行 1 个 filter 字节 + 3 字节/像素”。
  const idatLength = png.readUInt32BE(33)
  const idat = png.subarray(41, 41 + idatLength)
  assert.deepEqual([...inflateSync(idat)], [0, 255, 0, 0, 0, 255, 0, 0, 0, 255])
})

test('region 越界是参数错误，绝不自动裁剪到边界', () => {
  assert.equal(parseRegion(undefined), null)

  const reject = (region, pattern) => {
    assert.throws(
      () => parseRegion(region),
      (error) => error.code === 'INVALID_ARGUMENT' && pattern.test(error.message),
    )
  }
  reject({ x1: -1, y1: 0, x2: 10, y2: 10 }, /不能为负/)
  reject({ x1: 0, y1: 0, x2: 10, y2: -5 }, /不能为负/)
  reject({ x1: 5, y1: 0, x2: 5, y2: 10 }, /右下角必须大于左上角/)
  reject({ x1: 0, y1: 5, x2: 10, y2: 5 }, /右下角必须大于左上角/)
  reject({ x1: 0, y1: 0, x2: 10 }, /必须是整数像素值/)
  reject({ x1: 0.5, y1: 0, x2: 10, y2: 10 }, /必须是整数像素值/)
  assert.throws(() => parseRegion('0,0,10,10'), /必须是一个对象/)

  // 与分辨率比对：超过宽高都是错误，不做边界收敛。
  assert.throws(
    () => checkRegionWithinResolution({ x1: 0, y1: 0, x2: 11, y2: 10 }, 10, 10),
    (error) => error.code === 'INVALID_ARGUMENT' && /超出客机当前分辨率 10x10/.test(error.message),
  )
  assert.throws(
    () => checkRegionWithinResolution({ x1: 0, y1: 0, x2: 10, y2: 11 }, 10, 10),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  // 刚好等于边界是合法的。
  assert.deepEqual(
    checkRegionWithinResolution({ x1: 0, y1: 0, x2: 10, y2: 10 }, 10, 10),
    { x1: 0, y1: 0, x2: 10, y2: 10 },
  )
})

test('文件名规则：非法字符与空白替换成下划线，时间戳为 yyyyMMdd-HHmmss', () => {
  assert.equal(sanitizeVmName('Windows11 测试'), 'Windows11_测试')
  assert.equal(sanitizeVmName('a\\b/c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j')
  assert.equal(sanitizeVmName('   '), '___')
  assert.equal(sanitizeVmName(''), 'vm')
  assert.equal(
    screenshotFileName('Win 11', new Date(2026, 11, 5, 18, 30, 5)),
    'Win_11-20261205-183005.png',
  )
})

test('通过真实 MCP 客户端调用：返回文本路径 + image 内容块，文件可读且尺寸正确', async () => {
  await withTempDir(async (dataDir) => {
    const width = 8
    const height = 4
    const frame = rawFrame(width, height, (x, y) => ((x * 31 + y * 7) & 0xffff))
    const { executor } = screenshotExecutor({ frame, width, height })
    const runtime = fakeRuntime({ executor, dataDir })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const server = createMcpServer({ runtime, toolHost: createToolHost(runtime) })
    const client = new Client({ name: 'screenshot-test', version: '1.0.0' })

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      const listed = await client.listTools()
      assert.ok(listed.tools.some((tool) => tool.name === 'hyperv_vm_screenshot'))

      const result = await client.callTool({
        name: 'hyperv_vm_screenshot',
        arguments: { vm: 'Windows11 测试' },
      })

      assert.equal(result.isError, undefined)
      assert.equal(result.content.length, 2)
      assert.equal(result.content[0].type, 'text')
      assert.equal(result.content[1].type, 'image')
      assert.equal(result.content[1].mimeType, 'image/png')

      const text = result.content[0].text
      assert.match(text, /\[Windows11 测试\] /)
      assert.match(text, /resolution=8x4/)
      assert.match(text, /region=0,0,8,4 \(full screen\)/)
      assert.match(text, /image=8x4/)
      assert.match(text, /elapsed=\d+ms/)

      // 文本里的路径必须存在，内容必须与 image 块逐字节一致。
      const file = text.split('\n')[0].replace('[Windows11 测试] ', '')
      assert.ok(file.startsWith(join(dataDir, 'screenshots')), `默认目录应跟随数据目录：${file}`)
      assert.match(file, /Windows11_测试-\d{8}-\d{6}\.png$/)

      const onDisk = await readFile(file)
      assert.deepEqual(readPngSize(onDisk), { width, height })
      assert.deepEqual(Buffer.from(result.content[1].data, 'base64'), onDisk)
    } finally {
      await client.close().catch(() => {})
      await server.close().catch(() => {})
    }
  })
})

test('带 region 的裁剪：输出尺寸等于区域尺寸', async () => {
  await withTempDir(async (dataDir) => {
    const width = 16
    const height = 8
    const frame = rawFrame(width, height, () => 0xffff)
    const { executor, calls } = screenshotExecutor({ frame, width, height })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    const result = await callTool(host, {
      vm: 'VM1',
      region: { x1: 4, y1: 2, x2: 10, y2: 6 },
    })

    assert.match(result.text, /region=4,2,10,6/)
    assert.match(result.text, /image=6x4/)
    const png = Buffer.from(result.imageBase64, 'base64')
    assert.deepEqual(readPngSize(png), { width: 6, height: 4 })

    // 脚本本身必须按分辨率取图，并把原始像素写到临时文件，而不是塞进 JSON。
    assert.match(calls[0].body, /GetVirtualSystemThumbnailImage/)
    assert.match(calls[0].body, /Microsoft:Hyper-V:System:Realized/)
    assert.match(calls[0].body, /Msvm_SettingsDefineState/)
    assert.match(calls[0].body, /WriteAllBytes\(\$PixelPath/)
    assert.doesNotMatch(calls[0].body, /ImageData.*ConvertTo-Json/)

    // 裁剪出来的区域全黑不算“整屏黑图”：深色内容本来就是正常的，不该给出增强会话的提示。
    const darkFrame = rawFrame(width, height, () => 0x0000)
    const darkHost = createToolHost(
      fakeRuntime({
        executor: screenshotExecutor({ frame: darkFrame, width, height }).executor,
        dataDir,
      }),
    )
    const dark = await callTool(darkHost, { vm: 'VM1', region: { x1: 0, y1: 0, x2: 4, y2: 4 } })
    assert.doesNotMatch(dark.text, /note:/)
  })
})

test('越界 region 在工具层返回参数错误，且不写文件', async () => {
  await withTempDir(async (dataDir) => {
    const frame = rawFrame(10, 10, () => 0x1234)
    const { executor } = screenshotExecutor({ frame, width: 10, height: 10 })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    await assert.rejects(
      () => callTool(host, { vm: 'VM1', region: { x1: 0, y1: 0, x2: 11, y2: 10 } }),
      (error) => error.code === 'INVALID_ARGUMENT' && /超出客机当前分辨率/.test(error.message),
    )
    await assert.rejects(
      () => callTool(host, { vm: 'VM1', region: { x1: -2, y1: 0, x2: 5, y2: 5 } }),
      (error) => error.code === 'INVALID_ARGUMENT',
    )
    await assert.rejects(
      () => callTool(host, { vm: '', region: null }),
      (error) => error.code === 'INVALID_ARGUMENT' && /vm 不能为空/.test(error.message),
    )

    await assert.rejects(
      () => stat(join(dataDir, 'screenshots')),
      /ENOENT/,
      '参数错误时不应留下任何文件',
    )
  })
})

test('savePath：目录、.png 文件、无扩展名、非法扩展名与相对路径', async () => {
  await withTempDir(async (dataDir) => {
    const frame = rawFrame(4, 2, () => 0x0000)
    const { executor } = screenshotExecutor({ frame, width: 4, height: 2 })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    // 1. 指定目录：在目录下生成文件名，目录不存在要自动创建。
    const targetDir = join(dataDir, 'shots', 'nested')
    const inDir = await callTool(host, { vm: 'VM1', savePath: targetDir })
    const inDirPath = inDir.text.split('\n')[0].replace('[VM1] ', '')
    assert.equal(join(targetDir, inDirPath.split(/[\\/]/).pop()), inDirPath)
    assert.match(inDirPath, /VM1-\d{8}-\d{6}\.png$/)
    assert.ok((await stat(inDirPath)).isFile())

    // 2. 点名 .png：原样使用这个路径。
    const explicit = join(dataDir, 'shots', 'explicit.png')
    const named = await callTool(host, { vm: 'VM1', savePath: explicit })
    assert.match(named.text, /explicit\.png/)
    assert.ok((await stat(explicit)).isFile())

    // 3. 无扩展名且不存在：按目录处理。
    const noExt = join(dataDir, 'noext')
    const inNoExt = await callTool(host, { vm: 'VM1', savePath: noExt })
    assert.match(inNoExt.text, /noext[\\/]VM1-\d{8}-\d{6}\.png/)

    // 4. 其它扩展名与相对路径：参数错误。
    await assert.rejects(
      () => callTool(host, { vm: 'VM1', savePath: join(dataDir, 'shot.jpg') }),
      (error) => error.code === 'INVALID_ARGUMENT' && /扩展名必须是 \.png/.test(error.message),
    )
    await assert.rejects(
      () => callTool(host, { vm: 'VM1', savePath: 'relative\\shot.png' }),
      (error) => error.code === 'INVALID_ARGUMENT' && /必须是绝对路径/.test(error.message),
    )
    await assert.rejects(
      () => callTool(host, { vm: 'VM1', savePath: 123 }),
      (error) => error.code === 'INVALID_ARGUMENT' && /必须是字符串/.test(error.message),
    )
  })
})

test('同名文件已存在时加序号，不覆盖', async () => {
  await withTempDir(async (dataDir) => {
    const frame = rawFrame(2, 2, () => 0xffff)
    const { executor } = screenshotExecutor({ frame, width: 2, height: 2 })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))
    const dir = join(dataDir, 'shots')
    await mkdir(dir, { recursive: true })

    // 时间戳精确到秒：占位文件必须落在工具即将使用的同一秒里，否则这次运行只会正常写新名。
    let numbered = ''
    for (let attempt = 0; attempt < 3 && numbered.length === 0; attempt += 1) {
      const occupied = join(dir, screenshotFileName('VM1', new Date()))
      await writeFile(occupied, 'occupied')

      const result = await callTool(host, { vm: 'VM1', savePath: dir })
      const file = result.text.split('\n')[0].replace('[VM1] ', '')
      if (file.endsWith('-1.png')) numbered = file
      else await rm(occupied, { force: true })
    }

    assert.match(numbered, /-1\.png$/)
    const written = await readFile(numbered)
    assert.deepEqual(readPngSize(written), { width: 2, height: 2 })
    assert.notEqual(written.toString('utf8'), 'occupied')
  })
})

test('失败路径：VM_NOT_FOUND / VM_NOT_RUNNING / 分辨率不可用 / 截图接口返回 32775', async () => {
  await withTempDir(async (dataDir) => {
    const missing = createToolHost(
      fakeRuntime({ executor: screenshotExecutor({ result: { ok: false, reason: 'VM_NOT_FOUND' } }).executor, dataDir }),
    )
    await assert.rejects(
      () => callTool(missing, { vm: 'Nope' }),
      (error) => error.code === 'VM_NOT_FOUND' && /hyperv_vm_list/.test(error.message),
    )

    const off = createToolHost(
      fakeRuntime({
        executor: screenshotExecutor({ result: { ok: false, reason: 'VM_NOT_RUNNING', state: 'Off' } }).executor,
        dataDir,
      }),
    )
    await assert.rejects(
      () => callTool(off, { vm: 'OffVM' }),
      (error) => error.code === 'VM_NOT_RUNNING' && /Off/.test(error.message),
    )

    const noResolution = createToolHost(
      fakeRuntime({
        executor: screenshotExecutor({
          result: { ok: false, reason: 'HYPERV_UNAVAILABLE', errorMessage: '客机当前分辨率不可用（0 x 0）。' },
        }).executor,
        dataDir,
      }),
    )
    await assert.rejects(
      () => callTool(noResolution, { vm: 'VM1' }),
      (error) => error.code === 'HYPERV_UNAVAILABLE' && /0 x 0/.test(error.message),
    )

    const invalidState = createToolHost(
      fakeRuntime({
        executor: screenshotExecutor({
          result: { ok: false, reason: 'THUMBNAIL_FAILED', returnValue: 32775, width: 3840, height: 2160 },
        }).executor,
        dataDir,
      }),
    )
    await assert.rejects(
      () => callTool(invalidState, { vm: 'VM1' }),
      (error) => error.code === 'GUEST_ERROR'
        && /32775/.test(error.message)
        && /Invalid state for this operation/.test(error.message),
    )

    // 没有 Hyper-V 时和其他工具一样先报环境问题，不启动脚本。
    const noHyperV = createToolHost(
      fakeRuntime({ env: { hypervAvailable: false, notes: ['vmms 不存在'] }, dataDir }),
    )
    await assert.rejects(
      () => callTool(noHyperV, { vm: 'VM1' }),
      (error) => error.code === 'HYPERV_UNAVAILABLE' && /vmms 不存在/.test(error.message),
    )
  })
})

test('截图沿用执行器与数据目录：脚本走提权执行器，默认目录跟随 DATA_DIR', async () => {
  await withTempDir(async (dataDir) => {
    const frame = rawFrame(2, 2, () => 0x0000)
    const { executor, calls } = screenshotExecutor({ frame, width: 2, height: 2 })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    const result = await callTool(host, { vm: 'VM1' })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.timeoutMs, 60000)
    assert.match(calls[0].body, /Get-VM -Name \$vmName/)
    assert.match(calls[0].body, /Msvm_VideoHead/)
    assert.match(calls[0].body, /CurrentHorizontalResolution/)
    // 全黑画面必须给出提示：这是增强会话或无基本会话时的正常现象。
    assert.match(result.text, /增强会话/)
    const file = result.text.split('\n')[0].replace('[VM1] ', '')
    assert.equal(file.startsWith(join(dataDir, 'screenshots')), true)
  })
})
