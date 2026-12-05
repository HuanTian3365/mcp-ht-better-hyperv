#!/usr/bin/env node
/**
 * `hyperv_vm_screenshot` 的真机冒烟：真实 stdio server + 真实 Hyper-V，不做任何打桩。
 *
 *   node dev/screenshot-check.mjs
 *   node dev/screenshot-check.mjs --vm "<vm-name>"
 *   node dev/screenshot-check.mjs --keep        保留 PNG，便于人工看一眼画面
 *
 * 它只读：截一张当前画面、截一张裁剪图、再故意触发三种错误。除了在临时 DATA_DIR 下写
 * PNG（脚本结束即删除，`--keep` 时保留并打印目录），不改变任何虚拟机状态，也不碰用户
 * 已保存的凭证。
 *
 * 打印每一项的真实结果与关键输出，任何一项失败都以非零退出码结束。
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { readPngSize } from '../src/hyperv/png.js'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-shot-live-'))

/** 取结果里的文本块。 */
function textOf(result) {
  return result?.content?.find((item) => item.type === 'text')?.text ?? ''
}

/** 取结果里的图片块。 */
function imageOf(result) {
  return result?.content?.find((item) => item.type === 'image')
}

/** 从结果文本里读 `key=value` 形式的元数据。 */
function meta(text, key) {
  const match = new RegExp(`${key}=(\\S+)`).exec(text)
  return match ? match[1] : ''
}

/** 结果文本第一行是 `[vm] 绝对路径`。 */
function pathOf(text) {
  return text.split(/\r?\n/)[0].replace(/^\[.*?\]\s*/, '')
}

const failures = []
let index = 0

/**
 * 跑一项检查并打印真实结果。
 *
 * @param {string} name
 * @param {() => Promise<string>} run 返回一行摘要
 */
async function check(name, run) {
  index += 1
  try {
    const summary = await run()
    console.log(`PASS ${index}. ${name}\n     ${summary}`)
  } catch (error) {
    failures.push(`${name}: ${error?.message ?? error}`)
    console.log(`FAIL ${index}. ${name}\n     ${error?.message ?? error}`)
  }
}

/** @param {string} condition @param {string} message */
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(projectRoot, 'src', 'index.js')],
  cwd: projectRoot,
  env: { ...getDefaultEnvironment(), DATA_DIR: dataDir },
  stderr: 'inherit',
})
const client = new Client({ name: 'mcp-hyperv-screenshot-check', version: '1.0.0' })

try {
  await client.connect(transport)

  const listed = (await client.listTools()).tools.map((tool) => tool.name).sort()
  console.log(`tools: ${listed.join(', ')}\n`)

  // 用真实 Get-VM 决定测哪台机器，而不是解析列表里的对齐表格。
  // 注意 `State` 是枚举：不转成字符串，ConvertTo-Json 只会写成数字（2/3），看起来像编号。
  const inventory = await client.callTool({
    name: 'hyperv_host_exec',
    arguments: {
      command:
        'Get-VM | ForEach-Object { [ordered]@{ Name = [string]$_.Name; State = [string]$_.State } } '
        + '| ConvertTo-Json -Compress',
      timeoutMs: 60000,
    },
  })
  const inventoryText = textOf(inventory)
  const body = inventoryText.includes('\n\n') ? inventoryText.slice(inventoryText.indexOf('\n\n') + 2) : ''
  const parsed = body.trim() ? JSON.parse(body) : []
  const vms = Array.isArray(parsed) ? parsed : [parsed]
  console.log(`VMs: ${vms.map((vm) => `${vm.Name}(${vm.State})`).join(', ')}\n`)

  const requested = process.argv.includes('--vm') ? process.argv[process.argv.indexOf('--vm') + 1] : ''
  const running = requested ? vms.find((vm) => vm.Name === requested) : vms.find((vm) => vm.State === 'Running')
  const off = vms.find((vm) => vm.State === 'Off')

  await check('工具出现在协议面里', async () => {
    assert(listed.includes('hyperv_vm_screenshot'), 'hyperv_vm_screenshot 未出现在 tools/list 中')
    return `共 ${listed.length} 个工具`
  })

  await check('正常截图：路径存在、PNG 尺寸等于客机当前分辨率、image 块与文件一致', async () => {
    assert(running, '没有可用于测试的 Running 虚拟机')
    const result = await client.callTool({ name: 'hyperv_vm_screenshot', arguments: { vm: running.Name } })
    assert(result.isError !== true, textOf(result))

    const text = textOf(result)
    const file = pathOf(text)
    const resolution = meta(text, 'resolution')
    const image = imageOf(result)
    assert(image, '结果里没有 image 内容块')
    assert(image.mimeType === 'image/png', `mimeType 不是 image/png：${image.mimeType}`)

    const onDisk = await readFile(file)
    const size = readPngSize(onDisk)
    const [width, height] = resolution.split('x').map(Number)
    assert(size.width === width && size.height === height, `PNG 尺寸 ${size.width}x${size.height} 与分辨率 ${resolution} 不一致`)
    assert(Buffer.from(image.data, 'base64').equals(onDisk), 'image 块与磁盘上的 PNG 不一致')
    assert((await stat(file)).isFile(), `路径不存在：${file}`)

    const note = text.includes('note:') ? `；${text.split('\n').find((line) => line.startsWith('note:'))}` : ''
    return `${file}\n     ${text.split('\n')[1]}${note}`
  })

  await check('带 region 的裁剪：输出尺寸等于区域尺寸', async () => {
    assert(running, '没有可用于测试的 Running 虚拟机')
    const probe = await client.callTool({ name: 'hyperv_vm_screenshot', arguments: { vm: running.Name } })
    assert(probe.isError !== true, textOf(probe))
    const [width, height] = meta(textOf(probe), 'resolution').split('x').map(Number)
    const region = {
      x1: Math.floor(width / 4),
      y1: Math.floor(height / 4),
      x2: Math.floor((width * 3) / 4),
      y2: Math.floor((height * 3) / 4),
    }

    const result = await client.callTool({
      name: 'hyperv_vm_screenshot',
      arguments: { vm: running.Name, region },
    })
    assert(result.isError !== true, textOf(result))

    const text = textOf(result)
    const expected = `${region.x2 - region.x1}x${region.y2 - region.y1}`
    assert(meta(text, 'image') === expected, `image=${meta(text, 'image')}，期望 ${expected}`)

    const file = pathOf(text)
    const size = readPngSize(await readFile(file))
    assert(`${size.width}x${size.height}` === expected, `PNG 尺寸 ${size.width}x${size.height}，期望 ${expected}`)
    return `region=${meta(text, 'region')}  image=${expected}  ${file}`
  })

  await check('savePath 指定目录：目录不存在也能自动创建，文件名符合规则', async () => {
    assert(running, '没有可用于测试的 Running 虚拟机')
    const dir = join(dataDir, 'explicit-dir', 'nested')
    const result = await client.callTool({
      name: 'hyperv_vm_screenshot',
      arguments: { vm: running.Name, savePath: dir },
    })
    assert(result.isError !== true, textOf(result))

    const file = pathOf(textOf(result))
    assert(file.startsWith(dir), `文件没有落在指定目录下：${file}`)
    assert(/[\\/][^\\/]+-\d{8}-\d{6}\.png$/.test(file), `文件名不符合规则：${file}`)
    assert((await stat(file)).isFile(), `路径不存在：${file}`)
    return file
  })

  await check('越界 region：返回参数错误而不是自动裁剪', async () => {
    assert(running, '没有可用于测试的 Running 虚拟机')
    const probe = await client.callTool({ name: 'hyperv_vm_screenshot', arguments: { vm: running.Name } })
    const [width, height] = meta(textOf(probe), 'resolution').split('x').map(Number)
    const result = await client.callTool({
      name: 'hyperv_vm_screenshot',
      arguments: { vm: running.Name, region: { x1: 0, y1: 0, x2: width + 1, y2: height } },
    })
    assert(result.isError === true, '越界 region 没有被拒绝')
    const text = textOf(result)
    assert(text.startsWith('[INVALID_ARGUMENT]'), `错误码不是 INVALID_ARGUMENT：${text}`)
    assert(!imageOf(result), '参数错误不应该返回图片')
    return text.split('\n')[0]
  })

  await check('关机虚拟机：返回 VM_NOT_RUNNING', async () => {
    assert(off, '没有处于 Off 的虚拟机可测')
    const result = await client.callTool({ name: 'hyperv_vm_screenshot', arguments: { vm: off.Name } })
    assert(result.isError === true, '关机虚拟机没有被拒绝')
    const text = textOf(result)
    assert(text.startsWith('[VM_NOT_RUNNING]'), `错误码不是 VM_NOT_RUNNING：${text}`)
    return text.split('\n')[0]
  })

  await check('不存在的虚拟机：返回 VM_NOT_FOUND', async () => {
    const result = await client.callTool({
      name: 'hyperv_vm_screenshot',
      arguments: { vm: 'mcp-ht-better-hyperv-does-not-exist' },
    })
    assert(result.isError === true, '不存在的虚拟机没有被拒绝')
    const text = textOf(result)
    assert(text.startsWith('[VM_NOT_FOUND]'), `错误码不是 VM_NOT_FOUND：${text}`)
    return text.split('\n')[0]
  })
} finally {
  await client.close().catch(() => {})
  if (process.argv.includes('--keep')) {
    console.log(`\nPNG 保留在：${dataDir}`)
  } else {
    await rm(dataDir, { recursive: true, force: true })
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败：`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log('\n全部通过。')
}
