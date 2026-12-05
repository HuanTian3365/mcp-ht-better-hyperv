/**
 * `hyperv_sequence` 的自动化测试。
 *
 * 真实序列需要一台运行中的客机；测试里执行器是假的，只负责把“客机侧写出的帧文件”
 * 按脚本里的路径落到磁盘（原始像素 4x2），其余流程（分段、动作编排、现场截图、
 * PNG 编码、失败定位、清理）跑的都是真代码。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createToolHost } from '../src/server/tool-registry.js'
import { saveCredential } from '../src/data/credentials.js'
import { readPngSize } from '../src/hyperv/png.js'
import { fakeRuntime } from './helpers.js'

const WIDTH = 4
const HEIGHT = 2

/** 一帧 RGB565 原始像素（全零 = 全黑，尺寸足够小）。 */
function rawFrame() {
  return Buffer.alloc(WIDTH * HEIGHT * 2)
}

/** 从脚本里取出某个 `$XxxFramePath = '...'` 的值。 */
function framePathFromBody(body, variable) {
  const match = new RegExp(`^\\$${variable} = '(.*)'$`, 'm').exec(body)
  return match ? match[1].replace(/''/g, "'") : ''
}

/** 从动作字面量里取出所有 screenshot 步骤的 framePath。 */
function screenshotPathsFromBody(body) {
  return [...body.matchAll(/framePath = '([^']*)'/g)].map((match) => match[1])
}

/**
 * 假执行器：按脚本里写明的路径落盘原始像素，并返回脚本本该写进结果文件的 JSON。
 *
 * @param {(body: string, callIndex: number) => any} makeData
 */
function frameExecutor(makeData) {
  const calls = []
  return {
    calls,
    executor: {
      async run(body, options) {
        calls.push({ body, options })
        const data = makeData(body, calls.length)
        const finalPath = framePathFromBody(body, 'FinalFramePath')
        if (finalPath && data?.ok !== false) await writeFile(finalPath, rawFrame())
        if (data?.failedStep) {
          const failurePath = framePathFromBody(body, 'FailureFramePath')
          if (failurePath) {
            await writeFile(failurePath, rawFrame())
            data.failureFrame = failurePath
          }
        }
        for (const framePath of screenshotPathsFromBody(body)) await writeFile(framePath, rawFrame())
        return {
          ok: data?.ok !== false,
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

const BASE = {
  ok: true,
  width: WIDTH,
  height: HEIGHT,
  transport: 'VMBus',
  session: 'basic',
  steps: [],
  failedStep: null,
}

async function withDataDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-seq-'))
  const previous = process.env.DATA_DIR
  process.env.DATA_DIR = dataDir
  try {
    await fn(dataDir)
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previous
    await rm(dataDir, { recursive: true, force: true })
  }
}

test('序列工具的参数契约与步骤类型', () => {
  const host = createToolHost(fakeRuntime())
  const definition = host.get('hyperv_sequence')
  assert.ok(definition, 'hyperv_sequence 必须已注册')
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['defaultSettleMs', 'steps', 'vm'])
  assert.deepEqual(definition.parameters.required, ['vm', 'steps'])
  assert.equal(definition.parameters.properties.steps.type, 'array')
  assert.deepEqual(definition.parameters.properties.steps.items.properties.type.enum, [
    'click', 'type', 'key', 'combo', 'scroll', 'drag', 'wait', 'waitForChange', 'screenshot',
  ])
  assert.equal(definition.isConcurrencySafe(), false)
  assert.match(definition.description, /BASIC SESSION ONLY/)
  assert.match(definition.description, /waitForChange/)
  assert.match(definition.description, /500 ms/)
  assert.match(definition.description, /TIMEOUT/)
})

test('整条序列编进同一段脚本：一次执行、按顺序、成功回最后一张截图', async () => {
  await withDataDir(async (dataDir) => {
    const { calls, executor } = frameExecutor(() => ({
      ...BASE,
      steps: [
        { step: 1, kind: 'click', ok: true, elapsedMs: 120, detail: 'x=1,y=1,count=1' },
        { step: 2, kind: 'wait', ok: true, elapsedMs: 300, detail: 'ms=300' },
        { step: 3, kind: 'type', ok: true, elapsedMs: 40, detail: 'chars=5' },
        { step: 4, kind: 'key', ok: true, elapsedMs: 60, detail: 'key=Enter' },
        { step: 5, kind: 'waitForChange', ok: true, elapsedMs: 900, detail: 'ratio=0.0421' },
      ],
    }))
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    const result = await host.get('hyperv_sequence').execute({
      vm: 'VM1',
      steps: [
        { type: 'click', x: 1, y: 1 },
        { type: 'wait', ms: 300 },
        { type: 'type', text: 'hello' },
        { type: 'key', key: 'Enter' },
        { type: 'waitForChange', timeoutMs: 5000, threshold: 0.01 },
      ],
    })

    // 五个动作只有一次提权调用——这正是这个工具存在的理由。
    assert.equal(calls.length, 1)
    const body = calls[0].body
    const order = [
      "kind = 'click'",
      "kind = 'wait'",
      "kind = 'type'",
      "kind = 'key'",
      "kind = 'waitForChange'",
    ].map((needle) => body.indexOf(needle))
    assert.ok(order.every((index) => index > -1), '每个动作都必须出现在脚本里')
    assert.deepEqual([...order].sort((a, b) => a - b), order, '动作顺序必须与 steps 一致')

    // waitForChange 用 C# 逐像素比较；region 缺省时右下角用负值表示“到画面边缘”。
    assert.match(body, /MsvmPixelDiff/)
    assert.match(body, /GetVirtualSystemThumbnailImage/)
    assert.match(body, /rx2 = -1/)
    assert.match(body, /ry2 = -1/)
    assert.match(body, /Start-Sleep -Milliseconds 500/)
    assert.match(body, /\$FinalFramePath = '/)

    const lines = result.split('\n')
    assert.match(lines[0], /^\[VM1\] sequence ok {2}steps=5 {2}resolution=4x2 {2}session=basic\(VMBus\) {2}elapsed=\d+\.\ds/)
    assert.match(lines[1], /^1\. click left x=1 y=1 count=1 {2}ok 120ms/)
    assert.match(lines[5], /^5\. waitForChange timeoutMs=5000 threshold=0\.01 region=full {2}ok 900ms/)
    const path = /^last screenshot: (.+)$/m.exec(result)?.[1] ?? ''
    assert.ok(path.startsWith(join(dataDir, 'screenshots')), `默认目录必须跟随数据目录：${result}`)
    const png = await readFile(path)
    assert.deepEqual(readPngSize(png), { width: WIDTH, height: HEIGHT })
  })
})

test('失败即停：报第几步、动作类型、原因，并附现场截图', async () => {
  await withDataDir(async (dataDir) => {
    const { calls, executor } = frameExecutor(() => ({
      ...BASE,
      steps: [{ step: 1, kind: 'click', ok: true, elapsedMs: 120 }],
      failedStep: {
        step: 2,
        kind: 'waitForChange',
        reason: 'NO_CHANGE:timeoutMs=1000,threshold=0.01,lastRatio=0',
        elapsedMs: 1100,
      },
    }))
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    let caught = null
    try {
      await host.get('hyperv_sequence').execute({
        vm: 'VM1',
        steps: [
          { type: 'click', x: 1, y: 1 },
          { type: 'waitForChange', timeoutMs: 1000 },
          { type: 'key', key: 'Escape' },
        ],
      })
    } catch (error) {
      caught = error
    }

    assert.ok(caught, '失败的序列必须抛错')
    assert.equal(caught.code, 'TIMEOUT')
    assert.match(caught.message, /序列停在第 2 步（waitForChange/)
    assert.match(caught.message, /等待画面变化超时/)
    assert.match(caught.message, /已成功执行 1 步/)
    // 现场截图：路径必须真实存在，且是合法 PNG。
    const path = /现场截图：(.+?)。/.exec(caught.message)?.[1] ?? ''
    assert.ok(path.length > 0, caught.message)
    assert.deepEqual(readPngSize(await readFile(path)), { width: WIDTH, height: HEIGHT })

    // 一次调用就停下：后面的 key 步骤没被执行，也没有第二次提权进程。
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.includes("kind = 'key'"), true, '脚本里可以有后续动作')
    assert.equal(caught.message.includes('last screenshot'), false)
  })
})

test('越界坐标：序列停在该步并返回 INVALID_ARGUMENT', async () => {
  await withDataDir(async (dataDir) => {
    const { executor } = frameExecutor(() => ({
      ...BASE,
      steps: [],
      failedStep: {
        step: 1,
        kind: 'click',
        reason: `OUT_OF_RANGE:x=99,y=1,width=${WIDTH},height=${HEIGHT}`,
        elapsedMs: 5,
      },
    }))
    const host = createToolHost(fakeRuntime({ executor, dataDir }))
    await assert.rejects(
      () => host.get('hyperv_sequence').execute({ vm: 'VM1', steps: [{ type: 'click', x: 99, y: 1 }] }),
      (error) => error.code === 'INVALID_ARGUMENT'
        && /序列停在第 1 步（click/.test(error.message)
        && /0\.\.3/.test(error.message)
        && /0\.\.1/.test(error.message)
        && /现场截图/.test(error.message),
    )
  })
})

test('含非 ASCII 的 type 自动切段走剪贴板注入，其余动作仍在同一段里', async () => {
  await withDataDir(async (dataDir) => {
    await saveCredential({}, 'VM1', 'Administrator', '')

    const { calls, executor } = frameExecutor((body) => {
      if (body.includes('Register-ScheduledTask')) {
        return {
          ok: true,
          clipboard: { ok: true, clipboardRestored: true, originalLength: 3, textLength: 4, taskState: 'Ready', lastTaskResult: 0 },
        }
      }
      if (body.includes("kind = 'click'")) {
        return { ...BASE, steps: [{ step: 1, kind: 'click', ok: true, elapsedMs: 120 }] }
      }
      return { ...BASE, steps: [] }
    })
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    const result = await host.get('hyperv_sequence').execute({
      vm: 'VM1',
      steps: [
        { type: 'click', x: 1, y: 1 },
        { type: 'type', text: '中文测试' },
      ],
    })

    // 段一：click；段二：剪贴板注入；段三：末尾补一张最终画面。
    assert.equal(calls.length, 3)
    assert.match(calls[0].body, /kind = 'click'/)
    assert.match(calls[1].body, /New-ScheduledTaskPrincipal -UserId \$loggedOn -LogonType Interactive/)
    assert.match(calls[1].body, /-NoProfile -WindowStyle Hidden -STA -ExecutionPolicy Bypass -EncodedCommand /)
    assert.match(calls[1].body, /SendKeys\]::SendWait\('\^v'\)/)
    assert.equal(calls[2].body.match(/\$actions = @\(\s*\)/)?.[0].length > 0, true, '最后一段只抓画面')

    assert.match(result, /1\. click left x=1 y=1 count=1 {2}ok 120ms/)
    assert.match(result, /2\. type chars=4 route=clipboard clipboardRestored=true/)
    assert.match(result, /last screenshot: /)
  })
})

test('screenshot 步骤沿用 hyperv_vm_screenshot 的保存规则', async () => {
  await withDataDir(async (dataDir) => {
    const { calls, executor } = frameExecutor(() => ({
      ...BASE,
      steps: [{ step: 1, kind: 'screenshot', ok: true, elapsedMs: 500 }],
    }))
    const host = createToolHost(fakeRuntime({ executor, dataDir }))

    const explicit = join(dataDir, 'shots', 'explicit.png')
    const result = await host.get('hyperv_sequence').execute({
      vm: 'VM1',
      steps: [
        { type: 'screenshot', savePath: explicit },
        { type: 'click', x: 1, y: 1 },
      ],
    })

    assert.match(result, /1\. screenshot savePath=/)
    assert.match(result, /screenshots:/)
    assert.ok(result.includes(explicit))
    assert.deepEqual(readPngSize(await readFile(explicit)), { width: WIDTH, height: HEIGHT })
    // 显式截图 + 最后画面：脚本里出现两个取帧路径。
    assert.equal(screenshotPathsFromBody(calls[0].body).length, 1)
    assert.match(calls[0].body, /\$FinalFramePath = '/)
  })
})

test('序列参数校验：类型、必填字段、阈值、savePath', async () => {
  const host = createToolHost(fakeRuntime())
  const reject = (args, pattern) => assert.rejects(
    () => host.get('hyperv_sequence').execute(args),
    (error) => error.code === 'INVALID_ARGUMENT' && pattern.test(error.message),
  )

  await reject({ vm: 'VM1', steps: [] }, /steps 必须是非空数组/)
  await reject({ vm: 'VM1', steps: 'click' }, /steps 必须是非空数组/)
  await reject({ vm: '', steps: [{ type: 'wait', ms: 1 }] }, /vm 不能为空/)
  await reject({ vm: 'VM1', steps: [{ type: 'tap' }] }, /steps\[0\]\.type 只能是/)
  await reject({ vm: 'VM1', steps: [{ type: 'click', y: 1 }] }, /steps\[0\]\.x 必须是整数/)
  await reject({ vm: 'VM1', steps: [{ type: 'click', x: -1, y: 1 }] }, /不能小于 0/)
  await reject({ vm: 'VM1', steps: [{ type: 'type', text: '' }] }, /steps\[0\]\.text 不能为空/)
  await reject({ vm: 'VM1', steps: [{ type: 'waitForChange', threshold: 2 }] }, /threshold 必须是大于 0/)
  await reject({ vm: 'VM1', steps: [{ type: 'screenshot', savePath: 'relative.png' }] }, /必须是绝对路径/)
  await reject({ vm: 'VM1', steps: [{ type: 'screenshot', savePath: 'C:\\a\\b.jpg' }] }, /扩展名必须是 \.png/)
  await reject({ vm: 'VM1', steps: [{ type: 'waitForChange', region: { x1: 0, y1: 0, x2: 1 } }] }, /必须是整数像素值/)
})

test('脚本级失败（客机没运行）沿用现有错误码，且不写任何截图', async () => {
  await withDataDir(async (dataDir) => {
    const { executor } = frameExecutor(() => ({ ok: false, reason: 'VM_NOT_RUNNING', errorMessage: 'Off' }))
    const host = createToolHost(fakeRuntime({ executor, dataDir }))
    await assert.rejects(
      () => host.get('hyperv_sequence').execute({ vm: 'VM1', steps: [{ type: 'key', key: 'Enter' }] }),
      (error) => error.code === 'VM_NOT_RUNNING',
    )
    await assert.rejects(() => stat(join(dataDir, 'screenshots')), /ENOENT/)
  })
})
