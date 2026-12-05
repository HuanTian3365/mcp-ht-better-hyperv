/**
 * `hyperv_mouse` 与 `hyperv_keyboard` 的自动化测试。
 *
 * 真机输入需要一台正在运行、已登录基本会话的客机，测试里不碰真机：执行器换成假的，
 * 只断言脚本里被要求出现/不允许出现的东西（按 VM 关联合成设备、越界判定、按键成对、
 * 计划任务 + EncodedCommand 而绝不是 -File、清理逻辑），以及工具层的输出与错误码。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createToolHost } from '../src/server/tool-registry.js'
import { saveCredential } from '../src/data/credentials.js'
import {
  estimateInputTimeoutMs,
  isAsciiText,
  parseCombo,
  parseKeyName,
  splitAsciiText,
} from '../src/hyperv/input.js'
import { fakeRuntime } from './helpers.js'

/** 记录脚本、返回固定结果的假执行器。 */
function scriptedExecutor(resultFactory) {
  const calls = []
  return {
    calls,
    executor: {
      async run(body, options) {
        calls.push({ body, options })
        const data = typeof resultFactory === 'function' ? resultFactory(body, calls.length) : resultFactory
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

const OK_MOUSE = {
  ok: true,
  width: 1920,
  height: 1080,
  transport: 'VMBus',
  session: 'basic',
  steps: [{ step: 1, kind: 'click', ok: true, elapsedMs: 120, detail: 'x=100,y=200,count=1' }],
  failedStep: null,
}

async function withDataDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-input-'))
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

test('鼠标与键盘工具的参数契约', () => {
  const host = createToolHost(fakeRuntime())

  const mouse = host.get('hyperv_mouse')
  assert.deepEqual(
    Object.keys(mouse.parameters.properties).sort(),
    ['action', 'button', 'count', 'delta', 'settleMs', 'toX', 'toY', 'vm', 'x', 'y'],
  )
  assert.deepEqual(mouse.parameters.required, ['vm', 'action'])
  assert.deepEqual(mouse.parameters.properties.action.enum, ['move', 'click', 'drag', 'scroll'])
  assert.deepEqual(mouse.parameters.properties.button.enum, ['left', 'right', 'middle'])
  assert.equal(mouse.parameters.properties.x.type, 'integer')
  assert.equal(mouse.isConcurrencySafe(), false)

  const keyboard = host.get('hyperv_keyboard')
  assert.deepEqual(
    Object.keys(keyboard.parameters.properties).sort(),
    ['combo', 'key', 'settleMs', 'submit', 'text', 'vm'],
  )
  assert.deepEqual(keyboard.parameters.required, ['vm'])
  assert.equal(keyboard.parameters.properties.submit.type, 'boolean')
  assert.equal(keyboard.isConcurrencySafe(), false)

  // 两条限制必须在描述里写明：增强会话无效、坐标是客机当前分辨率。
  for (const tool of [mouse, keyboard]) {
    assert.match(tool.description, /BASIC SESSION ONLY/)
    assert.match(tool.description, /Enhanced Session/)
    assert.match(tool.description, /HvSocket/)
  }
  assert.match(mouse.description, /0\.\.width-1/)
  assert.match(mouse.description, /-120/)
  assert.match(keyboard.description, /EncodedCommand/)
  assert.match(keyboard.description, /never -File/)
  assert.match(keyboard.description, /NEED_CREDENTIAL/)
})

test('键名、组合键与文本拆分', () => {
  assert.deepEqual(parseKeyName('Enter'), { code: 0x0d, name: 'Enter' })
  assert.deepEqual(parseKeyName('esc'), { code: 0x1b, name: 'Esc' })
  assert.deepEqual(parseKeyName('F12'), { code: 0x7b, name: 'F12' })
  assert.deepEqual(parseKeyName('a'), { code: 0x41, name: 'A' })
  assert.deepEqual(parseKeyName('7'), { code: 0x37, name: '7' })
  assert.deepEqual(parseKeyName('PageUp'), { code: 0x21, name: 'PageUp' })
  assert.throws(() => parseKeyName('Hyper'), (error) => error.code === 'INVALID_ARGUMENT')
  assert.throws(() => parseKeyName(''), (error) => error.code === 'INVALID_ARGUMENT')

  const combo = parseCombo('Ctrl+Shift+Esc')
  assert.equal(combo.keyCode, 0x1b)
  assert.deepEqual(combo.modifiers, [0x11, 0x10])
  assert.equal(combo.text, 'Ctrl+Shift+Esc')
  // 重复修饰键只按一次，顺序按书写顺序。
  assert.deepEqual(parseCombo('shift+ctrl+shift+v').modifiers, [0x10, 0x11])
  assert.throws(() => parseCombo('V'), (error) => error.code === 'INVALID_ARGUMENT')
  assert.throws(() => parseCombo('Hyper+V'), (error) => error.code === 'INVALID_ARGUMENT')
  assert.throws(() => parseCombo('Ctrl+Shift'), (error) => error.code === 'INVALID_ARGUMENT')

  assert.equal(isAsciiText('abc 123 !@#'), true)
  assert.equal(isAsciiText('中文'), false)
  assert.equal(isAsciiText('abc中'), false)

  // 换行与制表符变成显式按键，而不是塞进 TypeText。
  const segments = splitAsciiText('a\r\nb\nc\td')
  assert.deepEqual(segments.map((segment) => segment.kind), ['type', 'key', 'type', 'key', 'type', 'key', 'type'])
  assert.deepEqual(segments.filter((segment) => segment.kind === 'key').map((segment) => segment.keyCode), [0x0d, 0x0d, 0x09])
})

test('鼠标脚本：绝对定位 + ClickButton，双击两次，按钮下标正确', async () => {
  const ok = scriptedExecutor(OK_MOUSE)
  const host = createToolHost(fakeRuntime({ executor: ok.executor }))

  const clicked = await host.get('hyperv_mouse').execute({ vm: 'VM1', action: 'click', x: 100, y: 200, count: 2 })
  assert.equal(ok.calls.length, 1)
  const body = ok.calls[0].body
  assert.match(body, /SetAbsolutePosition/)
  assert.match(body, /MethodName ClickButton/)
  assert.match(body, /ButtonIndex = \[uint32\]\$action\.button/)
  assert.match(body, /for \(\$n = 1; \$n -le \[int\]\$action\.count; \$n\+\+\)/)
  assert.match(body, /Start-Sleep -Milliseconds 100/)
  // 默认左键 = 1
  assert.match(body, /button = 1/)
  assert.match(body, /count = 2/)
  const summary = clicked.split('\n')[0]
  assert.match(summary, /^\[VM1\] click left x=100 y=200 count=2 {2}resolution=1920x1080/)
  assert.match(summary, /session=basic\(VMBus\)/)
  assert.match(summary, /elapsed=\d+ms/)
})

test('鼠标脚本：设备按 VM 关联合成取得，绝不取全局第一条', async () => {
  const ok = scriptedExecutor(OK_MOUSE)
  const host = createToolHost(fakeRuntime({ executor: ok.executor }))
  await host.get('hyperv_mouse').execute({ vm: 'VM1', action: 'move', x: 10, y: 10 })
  const body = ok.calls[0].body

  // 关联路径必须在：Msvm_ComputerSystem → Msvm_SystemDevice → 具体设备类。
  assert.match(body, /Get-CimAssociatedInstance -InputObject \$script:cimVm -Association Msvm_SystemDevice -ResultClassName \$ClassName/)
  // 兜底也必须按 SystemName（VM GUID）过滤，而且这台机器上 InstanceID 是空字符串。
  assert.match(body, /SystemName -eq \$script:vmId/)
  assert.match(body, /InstanceID/)
  // 全局取第一条的写法必须不存在。
  assert.doesNotMatch(body, /Msvm_SyntheticMouse \| Select-Object -First 1/)
  assert.doesNotMatch(body, /Get-CimInstance -Namespace \$ns -ClassName Msvm_SyntheticMouse[^\n]*Select-Object -First 1/)
  assert.match(body, /Get-VmDevice 'Msvm_Keyboard'/)
  assert.match(body, /Get-VmDevice 'Msvm_SyntheticMouse'/)
  assert.match(body, /Get-VmDevice 'Msvm_VideoHead'/)
})

test('鼠标脚本：拖拽按下→5 个中间点→停在终点再松开；滚轮用 SetScrollPosition', async () => {
  const ok = scriptedExecutor({ ...OK_MOUSE, steps: [{ step: 1, kind: 'drag', ok: true, elapsedMs: 800 }] })
  const host = createToolHost(fakeRuntime({ executor: ok.executor }))

  await host.get('hyperv_mouse').execute({
    vm: 'VM1',
    action: 'drag',
    x: 100,
    y: 100,
    toX: 400,
    toY: 300,
    button: 'right',
  })
  const dragBody = ok.calls[0].body
  assert.match(dragBody, /MethodName SetButtonState[\s\S]{0,200}IsDown {6}= \$true/)
  assert.match(dragBody, /IsDown {6}= \$false/)
  // 5 个插值点，最后一步就在终点。
  assert.match(dragBody, /for \(\$i = 1; \$i -le 5; \$i\+\+\)/)
  assert.match(dragBody, /\$action\.x \+ \(\$action\.toX - \$action\.x\) \* \$i \/ 5/)
  // 松开前在终点停留。
  assert.match(dragBody, /Start-Sleep -Milliseconds 120[\s\S]{0,200}IsDown {6}= \$false/)
  assert.match(dragBody, /button = 2/)

  const scroll = scriptedExecutor({ ...OK_MOUSE, steps: [{ step: 1, kind: 'scroll', ok: true, elapsedMs: 90 }] })
  const scrollHost = createToolHost(fakeRuntime({ executor: scroll.executor }))
  await scrollHost.get('hyperv_mouse').execute({ vm: 'VM1', action: 'scroll', x: 800, y: 500, delta: -360 })
  const scrollBody = scroll.calls[0].body
  assert.match(scrollBody, /SetAbsolutePosition/)
  assert.match(scrollBody, /MethodName SetScrollPosition/)
  assert.match(scrollBody, /ScrollPositionDelta = \[int32\]\$action\.delta/)
})

test('鼠标：越界坐标返回 INVALID_ARGUMENT 并带上分辨率范围', async () => {
  const outOfRange = scriptedExecutor({
    ok: false,
    width: 1920,
    height: 1080,
    session: 'basic',
    transport: 'VMBus',
    steps: [],
    failedStep: { step: 1, kind: 'click', reason: 'OUT_OF_RANGE:x=2000,y=100,width=1920,height=1080', elapsedMs: 10 },
  })
  const host = createToolHost(fakeRuntime({ executor: outOfRange.executor }))

  await assert.rejects(
    () => host.get('hyperv_mouse').execute({ vm: 'VM1', action: 'click', x: 2000, y: 100 }),
    (error) => error.code === 'INVALID_ARGUMENT'
      && /x=2000/.test(error.message)
      && /0\.\.1919/.test(error.message)
      && /0\.\.1079/.test(error.message),
  )
})

test('鼠标：增强会话明确报错，不返回一个没有效果的成功', async () => {
  const enhanced = scriptedExecutor({
    ok: false,
    reason: 'ENHANCED_SESSION',
    errorMessage: '虚拟机 VM1 当前处于增强会话（EnhancedSessionTransportType=HvSocket）。',
  })
  const host = createToolHost(fakeRuntime({ executor: enhanced.executor }))
  await assert.rejects(
    () => host.get('hyperv_mouse').execute({ vm: 'VM1', action: 'click', x: 1, y: 1 }),
    (error) => error.code === 'GUEST_ERROR' && /增强会话/.test(error.message) && /HvSocket/.test(error.message),
  )

  const suspected = scriptedExecutor({
    ok: false,
    reason: 'ENHANCED_SESSION_SUSPECT',
    errorMessage: '虚拟机 VM1 的分辨率是 1920x1080，但整屏接近全黑。',
  })
  await assert.rejects(
    () => createToolHost(fakeRuntime({ executor: suspected.executor }))
      .get('hyperv_mouse').execute({ vm: 'VM1', action: 'click', x: 1, y: 1 }),
    (error) => error.code === 'GUEST_ERROR' && /接近全黑/.test(error.message),
  )
})

test('鼠标：参数校验', async () => {
  const host = createToolHost(fakeRuntime())
  const reject = (args, pattern) => assert.rejects(
    () => host.get('hyperv_mouse').execute(args),
    (error) => error.code === 'INVALID_ARGUMENT' && pattern.test(error.message),
  )
  await reject({ vm: '', action: 'click', x: 1, y: 1 }, /vm 不能为空/)
  await reject({ vm: 'VM1', action: 'tap', x: 1, y: 1 }, /action 只能是/)
  await reject({ vm: 'VM1', action: 'click', y: 1 }, /参数 x 必须是整数/)
  await reject({ vm: 'VM1', action: 'click', x: -1, y: 1 }, /不能小于 0/)
  await reject({ vm: 'VM1', action: 'drag', x: 1, y: 1 }, /参数 toX 必须是整数/)
  await reject({ vm: 'VM1', action: 'scroll', x: 1, y: 1, delta: 0 }, /delta 不能为 0/)
  await reject({ vm: 'VM1', action: 'click', x: 1, y: 1, button: 'thumb' }, /button 只能是/)
  await reject({ vm: 'VM1', action: 'click', x: 1, y: 1, count: 0 }, /count 不能小于 1/)
})

test('键盘：ASCII 走 TypeText，换行变 Enter，submit 最后按回车', async () => {
  const ok = scriptedExecutor({
    ok: true,
    width: 1920,
    height: 1080,
    transport: 'VMBus',
    session: 'basic',
    steps: [
      { step: 1, kind: 'type', ok: true, elapsedMs: 40 },
      { step: 2, kind: 'key', ok: true, elapsedMs: 60 },
      { step: 3, kind: 'type', ok: true, elapsedMs: 30 },
      { step: 4, kind: 'key', ok: true, elapsedMs: 60 },
    ],
    failedStep: null,
  })
  const host = createToolHost(fakeRuntime({ executor: ok.executor }))

  const result = await host.get('hyperv_keyboard').execute({
    vm: 'VM1',
    text: 'line1\nline2',
    submit: true,
  })

  const body = ok.calls[0].body
  assert.match(body, /MethodName TypeText/)
  // 两段文本分别是 line1 与 line2 的 base64。
  assert.ok(body.includes(Buffer.from('line1', 'utf8').toString('base64')))
  assert.ok(body.includes(Buffer.from('line2', 'utf8').toString('base64')))
  assert.match(body, /MethodName PressKey/)
  assert.match(body, /MethodName ReleaseKey/)
  assert.match(body, /keyCode = 13/)
  assert.match(result.split('\n')[0], /^\[VM1\] text route=TypeText chars=11/)
  assert.match(result.split('\n')[0], /key=- combo=- submit=true/)
  assert.match(result.split('\n')[0], /resolution=1920x1080/)
})

test('键盘：键名与组合键组成动作，修饰键先按后松', async () => {
  const ok = scriptedExecutor({ ...OK_MOUSE, steps: [{ step: 1, kind: 'combo', ok: true, elapsedMs: 120 }] })
  const host = createToolHost(fakeRuntime({ executor: ok.executor }))

  await host.get('hyperv_keyboard').execute({ vm: 'VM1', key: 'Tab', combo: 'Ctrl+V' })
  const body = ok.calls[0].body
  assert.match(body, /keyName = 'Tab'/)
  assert.match(body, /comboText = 'Ctrl\+V'/)
  // 修饰键按下、按键、再逆序松开：脚本里就是 PressKey → PressKey → ReleaseKey → ReleaseKey。
  assert.match(body, /foreach \(\$modifier in \$action\.modifiers\)/)
  assert.match(body, /for \(\$i = \$action\.modifiers\.Count - 1; \$i -ge 0; \$i--\)/)
})

test('键盘：非 ASCII 自动走剪贴板注入（计划任务 + EncodedCommand，绝不用 -File）', async () => {
  await withDataDir(async (dataDir) => {
    await saveCredential({}, 'VM1', 'Administrator', '')

    const ok = scriptedExecutor({
      ok: true,
      clipboard: {
        ok: true,
        reason: '',
        user: 'HOST\\Administrator',
        taskState: 'Ready',
        lastTaskResult: 0,
        stage: 'done',
        textLength: 4,
        originalLength: 6,
        clipboardRestored: true,
      },
    })
    const host = createToolHost(fakeRuntime({ executor: ok.executor, dataDir }))

    const result = await host.get('hyperv_keyboard').execute({ vm: 'VM1', text: '中文测试', submit: true })
    assert.equal(ok.calls.length, 1)
    const body = ok.calls[0].body

    // 计划任务：Interactive 主体、EncodedCommand、-STA；-File 一次都不能出现。
    assert.match(body, /New-ScheduledTaskPrincipal -UserId \$loggedOn -LogonType Interactive/)
    assert.match(body, /-NoProfile -WindowStyle Hidden -STA -ExecutionPolicy Bypass -EncodedCommand /)
    // 控制台窗口必须先藏起来，否则 SendKeys 的 Ctrl+V 会粘到计划任务自己身上。
    assert.match(body, /GetConsoleWindow/)
    assert.match(body, /ShowWindow\(\$consoleWindow, 0\)/)
    // Windows 11 的控制台由 Windows Terminal 托管，必须等终端类进程让出前台再发 Ctrl+V；
    // 等不到就明确失败，而不是把文本粘到注入脚本自己身上。
    assert.match(body, /WindowsTerminal/)
    assert.match(body, /NO_FOREGROUND_TARGET/)
    assert.match(body, /Register-ScheduledTask/)
    assert.match(body, /Start-ScheduledTask/)
    assert.match(body, /Unregister-ScheduledTask/)
    // 任务动作里绝不能出现 -File：真机上它返回 -196608 且脚本一行都不执行。
    assert.doesNotMatch(body, /-Argument \('-NoProfile[^']*-File/)
    assert.doesNotMatch(body, /-Argument '-NoProfile[^']*-File/)
    // PowerShell 路径必须用 Join-Path 拼：`$env:SystemRoot\System32\...` 在真机上会被
    // PowerShell 解析成 UnexpectedToken，整个提权脚本一行都不执行。
    assert.match(body, /Join-Path \$env:SystemRoot 'System32\\WindowsPowerShell\\v1\.0\\powershell\.exe'/)
    assert.doesNotMatch(body, /\$env:SystemRoot\\System32/)
    // 剪贴板：先备份、再设置、Ctrl+V、然后还原。
    assert.match(body, /Get-Clipboard -Raw/)
    assert.match(body, /Set-Clipboard -Value \$text/)
    assert.match(body, /SendKeys\]::SendWait\('\^v'\)/)
    assert.match(body, /Set-Clipboard -Value \$original/)
    // 没有登录会话时要有结构化 reason，而不是静默失败。
    assert.match(body, /NO_INTERACTIVE_SESSION/)
    // 文本以 base64 传递，非 ASCII 不会在引号上炸掉。
    assert.ok(body.includes(Buffer.from('中文测试', 'utf8').toString('base64')))
    // submit 由载荷打回车，省一次宿主往返。
    assert.match(body, /\$sendEnter = \$true/)

    assert.match(result.split('\n')[0], /route=clipboard chars=4/)
    assert.match(result.split('\n')[0], /clipboardRestored=true/)
    assert.match(result.split('\n')[0], /originalLength=6/)
  })
})

test('键盘：没有凭证时非 ASCII 返回 NEED_CREDENTIAL，且不启动脚本', async () => {
  await withDataDir(async () => {
    const ok = scriptedExecutor({ ok: true, clipboard: { ok: true, clipboardRestored: true } })
    const host = createToolHost(fakeRuntime({ executor: ok.executor }))
    await assert.rejects(
      () => host.get('hyperv_keyboard').execute({ vm: 'NoCredVM', text: '你好' }),
      (error) => error.code === 'NEED_CREDENTIAL' && /hyperv_credential_set/.test(error.message),
    )
    assert.equal(ok.calls.length, 0)
  })
})

test('键盘：客机没有登录会话时给出明确错误', async () => {
  await withDataDir(async (dataDir) => {
    await saveCredential({}, 'VM1', 'Administrator', '')
    const ok = scriptedExecutor({
      ok: true,
      clipboard: { ok: false, reason: 'NO_INTERACTIVE_SESSION', user: '', taskState: '', lastTaskResult: null },
    })
    const host = createToolHost(fakeRuntime({ executor: ok.executor, dataDir }))
    await assert.rejects(
      () => host.get('hyperv_keyboard').execute({ vm: 'VM1', text: '你好' }),
      (error) => error.code === 'GUEST_ERROR'
        && /没有已登录的交互会话/.test(error.message)
        && /LogonType=Interactive/.test(error.message),
    )
  })
})

test('键盘：前台仍是终端类进程时明确失败，不把文本粘给自己', async () => {
  await withDataDir(async (dataDir) => {
    await saveCredential({}, 'VM1', 'Administrator', '')
    const ok = scriptedExecutor({
      ok: true,
      clipboard: { ok: false, reason: 'NO_FOREGROUND_TARGET', stage: 'start' },
    })
    const host = createToolHost(fakeRuntime({ executor: ok.executor, dataDir }))
    await assert.rejects(
      () => host.get('hyperv_keyboard').execute({ vm: 'VM1', text: '你好' }),
      (error) => error.code === 'GUEST_ERROR' && /终端类进程/.test(error.message),
    )
  })
})

test('键盘：参数校验', async () => {
  const host = createToolHost(fakeRuntime())
  const reject = (args, pattern) => assert.rejects(
    () => host.get('hyperv_keyboard').execute(args),
    (error) => error.code === 'INVALID_ARGUMENT' && pattern.test(error.message),
  )
  await reject({ vm: 'VM1' }, /至少要提供一个/)
  await reject({ vm: '', text: 'a' }, /vm 不能为空/)
  await reject({ vm: 'VM1', key: 'Hyper' }, /key 无法识别/)
  await reject({ vm: 'VM1', combo: 'Ctrl' }, /至少需要一个修饰键/)
  await reject({ vm: 'VM1', text: 5 }, /text 必须是字符串/)
})

test('超时预算随等待与截图增长，并有上下限', () => {
  assert.equal(estimateInputTimeoutMs([]), 20000)
  const short = estimateInputTimeoutMs([{ kind: 'click', settleMs: 250 }])
  assert.ok(short >= 20000 && short < 30000)
  const long = estimateInputTimeoutMs([
    { kind: 'waitForChange', timeoutMs: 8000, settleMs: 250 },
    { kind: 'screenshot', settleMs: 250 },
  ])
  assert.ok(long > 20000 && long < 600000)
})
