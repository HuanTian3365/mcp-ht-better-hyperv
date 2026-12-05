import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createToolHost } from '../src/server/tool-registry.js'
import { Code } from '../src/hyperv/errors.js'
import { clearCredential, readCredential, saveCredential } from '../src/data/credentials.js'
import { buildExecScript } from '../src/hyperv/guest-script.js'
import { fakeRuntime } from './helpers.js'

/** 直接执行一个工具定义，与 MCP 适配层的做法一致。 */
async function callTool(toolHost, name, args) {
  return toolHost.get(name).execute(args)
}

/** @returns {{ calls: Array<{ body: string, options: any }>, executor: any }} */
function capturingExecutor(result) {
  const calls = []
  return {
    calls,
    executor: {
      async run(body, options) {
        calls.push({ body, options })
        return {
          ok: result?.ok !== false,
          data: result?.data ?? { ok: true },
          exitCode: 0,
          timedOut: result?.timedOut === true,
          elevateDenied: result?.elevateDenied === true,
          launcherOutput: '',
        }
      },
    },
  }
}

/** @param {(dataDir: string) => Promise<void>} fn */
async function withDataDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mcp-hyperv-contract-'))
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

test('原有八个工具的参数契约保持不变', () => {
  const host = createToolHost(fakeRuntime())
  const schema = (name) => host.get(name).parameters

  assert.deepEqual(schema('hyperv_vm_list').properties, {})
  assert.deepEqual(schema('hyperv_vm_list').required, [])

  for (const name of ['hyperv_vm_start', 'hyperv_vm_stop', 'hyperv_vm_restart']) {
    const expected = name === 'hyperv_vm_start' ? ['timeoutSec', 'vm'] : ['mode', 'timeoutSec', 'vm']
    assert.deepEqual(Object.keys(schema(name).properties).sort(), expected)
    assert.deepEqual(schema(name).required, ['vm'])
    assert.equal(schema(name).properties.timeoutSec.type, 'integer')
  }
  assert.equal(schema('hyperv_vm_start').properties.mode, undefined)
  assert.deepEqual(schema('hyperv_vm_stop').properties.mode.enum, ['shutdown', 'turnoff'])
  assert.deepEqual(schema('hyperv_vm_restart').properties.mode.enum, ['shutdown', 'turnoff'])

  assert.deepEqual(Object.keys(schema('hyperv_host_exec').properties).sort(), ['command', 'timeoutMs', 'workingDirectory'])
  assert.deepEqual(schema('hyperv_host_exec').required, ['command'])
  assert.equal(schema('hyperv_host_exec').properties.timeoutMs.type, 'integer')

  assert.deepEqual(Object.keys(schema('hyperv_exec').properties).sort(), ['command', 'timeoutMs', 'vm', 'workingDirectory'])
  assert.deepEqual(schema('hyperv_exec').required, ['vm', 'command'])

  assert.deepEqual(Object.keys(schema('hyperv_credential_set').properties).sort(), ['password', 'username', 'vm'])
  assert.deepEqual(schema('hyperv_credential_set').required, ['vm', 'username'])
  assert.deepEqual(schema('hyperv_credential_clear').properties.vm.type, 'string')
  assert.deepEqual(schema('hyperv_credential_clear').required, ['vm'])

  // 第九个工具是新增的，这里只锁它自己的形状；上面八份契约一个字都没动。
  assert.deepEqual(Object.keys(schema('hyperv_vm_screenshot').properties).sort(), ['region', 'savePath', 'vm'])
  assert.deepEqual(schema('hyperv_vm_screenshot').required, ['vm'])
  assert.deepEqual(schema('hyperv_vm_screenshot').properties.region.required, ['x1', 'y1', 'x2', 'y2'])
})

test('错误码集合完整且稳定', () => {
  assert.deepEqual(Object.values(Code).sort(), [
    'AUTH_FAILED',
    'CREDENTIAL_UNAVAILABLE',
    'ELEVATION_DENIED',
    'ELEVATION_UNAVAILABLE',
    'GUEST_ERROR',
    'GUEST_UNAVAILABLE',
    'HYPERV_UNAVAILABLE',
    'INVALID_ARGUMENT',
    'NEED_CREDENTIAL',
    'TIMEOUT',
    'VM_NOT_FOUND',
    'VM_NOT_RUNNING',
  ])
})

test('hyperv_exec 的默认值与客机输出语义保持不变', async () => {
  await withDataDir(async () => {
    await saveCredential({}, 'GuestVM', 'Administrator', '')
    const output = 'x'.repeat(250000)
    const { executor, calls } = capturingExecutor({
      data: { ok: true, output, guestExitCode: 7, cwd: 'C:\\Work' },
    })
    const runtime = fakeRuntime({ executor })
    const result = await callTool(createToolHost(runtime), 'hyperv_exec', {
      vm: 'GuestVM',
      command: 'Get-Date',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.timeoutMs, 60000)
    assert.match(calls[0].body, /Invoke-Command -VMName \$vmName/)
    assert.match(result, /^\[GuestVM\] exitCode=7 {2}\d+ms {2}cwd=C:\\Work/)
    assert.ok(result.includes(output), '客机输出不能被截断')
  })
})

test('凭证清理策略：仅 VM_NOT_FOUND 与 AUTH_FAILED 会清除', async () => {
  await withDataDir(async () => {
    await saveCredential({}, 'KeepVM', 'Administrator', '')
    const runtime = fakeRuntime({
      executor: capturingExecutor({
        ok: false,
        data: { ok: false, reason: 'GUEST_UNAVAILABLE', heartbeat: 'NoContact', state: 'Running' },
      }).executor,
    })
    const guestHost = createToolHost(runtime)
    await assert.rejects(
      () => callTool(guestHost, 'hyperv_exec', { vm: 'KeepVM', command: 'Get-Date' }),
      (error) => error.code === 'GUEST_UNAVAILABLE',
    )
    assert.deepEqual(await readCredential({}, 'KeepVM'), { username: 'Administrator', secret: '' })

    const notRunning = fakeRuntime({
      executor: capturingExecutor({ ok: false, data: { ok: false, reason: 'VM_NOT_RUNNING' } }).executor,
    })
    await assert.rejects(
      () => callTool(createToolHost(notRunning), 'hyperv_exec', { vm: 'KeepVM', command: 'Get-Date' }),
      (error) => error.code === 'VM_NOT_RUNNING',
    )
    assert.ok(await readCredential({}, 'KeepVM'))

    const missing = fakeRuntime({
      executor: capturingExecutor({ ok: false, data: { ok: false, reason: 'VM_NOT_FOUND' } }).executor,
    })
    await assert.rejects(
      () => callTool(createToolHost(missing), 'hyperv_exec', { vm: 'KeepVM', command: 'Get-Date' }),
      (error) => error.code === 'VM_NOT_FOUND' && error.credentialCleared === true,
    )
    assert.equal(await readCredential({}, 'KeepVM'), null)

    await saveCredential({}, 'AuthVM', 'Administrator', '')
    const auth = fakeRuntime({
      executor: capturingExecutor({
        ok: false,
        data: {
          ok: false,
          errorType: 'System.Management.Automation.Remoting.PSDirectException',
          errorMessage: 'denied',
        },
      }).executor,
    })
    await assert.rejects(
      () => callTool(createToolHost(auth), 'hyperv_exec', { vm: 'AuthVM', command: 'Get-Date' }),
      (error) => error.code === 'AUTH_FAILED' && error.credentialCleared === true,
    )
    assert.equal(await readCredential({}, 'AuthVM'), null)
    assert.equal(await clearCredential({}, 'KeepVM'), false)
  })
})

test('hyperv_exec 超时后保留凭证', async () => {
  await withDataDir(async () => {
    await saveCredential({}, 'SlowVM', 'Administrator', '')
    const { executor } = capturingExecutor({ ok: false, timedOut: true, data: null })
    await assert.rejects(
      () => callTool(createToolHost(fakeRuntime({ executor })), 'hyperv_exec', { vm: 'SlowVM', command: 'Start-Sleep 100' }),
      (error) => error.code === 'TIMEOUT',
    )
    assert.ok(await readCredential({}, 'SlowVM'))
  })
})

test('hyperv_host_exec 的默认值、超时预算与 20 万字符截断保持不变', async () => {
  const output = 'y'.repeat(300000)
  const { executor, calls } = capturingExecutor({ data: { ok: true, output, cwd: 'C:\\Users\\Test' } })
  const runtime = fakeRuntime({ executor })
  const result = await callTool(createToolHost(runtime), 'hyperv_host_exec', { command: 'Get-VM' })

  assert.equal(calls[0].options.timeoutMs, 150000)
  assert.equal(calls[0].options.elevateTimeoutMs, 240000)
  assert.match(calls[0].body, /WaitOne\(120000\)/)
  assert.match(result, /^\[host elevated\] {2}exitCode=0 {2}\d+ms {2}cwd=C:\\Users\\Test/)
  assert.ok(result.length < output.length)
  assert.match(result, /输出过长，已省略中间 100000 个字符，共 300000 字符/)
})

test('生命周期工具的默认值与停止模式保持不变', async () => {
  const start = capturingExecutor({ data: { ok: true, state: 'Running', name: 'VM1' } })
  await callTool(createToolHost(fakeRuntime({ executor: start.executor })), 'hyperv_vm_start', { vm: 'VM1' })
  assert.equal(start.calls[0].options.timeoutMs, 150000)
  assert.match(start.calls[0].body, /AddSeconds\(120\)/)
  assert.match(start.calls[0].body, /Start-VM -Name \$vmName/)

  const stop = capturingExecutor({ data: { ok: true, state: 'Off', name: 'VM1' } })
  await callTool(createToolHost(fakeRuntime({ executor: stop.executor })), 'hyperv_vm_stop', { vm: 'VM1' })
  assert.match(stop.calls[0].body, /Stop-VM -Name \$vmName -Force -ErrorAction Stop/)
  assert.doesNotMatch(stop.calls[0].body, /-TurnOff/)

  const turnoff = capturingExecutor({ data: { ok: true, state: 'Off', name: 'VM1' } })
  await callTool(createToolHost(fakeRuntime({ executor: turnoff.executor })), 'hyperv_vm_stop', {
    vm: 'VM1',
    mode: 'turnoff',
    timeoutSec: 30,
  })
  assert.match(turnoff.calls[0].body, /Stop-VM -Name \$vmName -TurnOff -Force/)
  assert.equal(turnoff.calls[0].options.timeoutMs, 60000)

  const restart = capturingExecutor({ data: { ok: true, state: 'Running', name: 'VM1' } })
  await callTool(createToolHost(fakeRuntime({ executor: restart.executor })), 'hyperv_vm_restart', { vm: 'VM1' })
  assert.match(restart.calls[0].body, /Stop-VM -Name \$vmName -Force/)
  assert.match(restart.calls[0].body, /Start-VM -Name \$vmName/)
  assert.equal(restart.calls[0].options.timeoutMs, 150000)
})

test('客机闸门保留自动开机、90 秒心跳等待与致命心跳集合', () => {
  const script = buildExecScript({
    vm: 'Win11-测试',
    credential: { username: 'Administrator', secret: '' },
    command: 'Get-Date',
  })
  assert.match(script, /Start-VM -Name \$vmName -ErrorAction Stop/)
  assert.match(script, /AddSeconds\(90\)/)
  assert.match(script, /\$guestLost = @\('NoContact', 'Lost', 'Error'\)/)
  assert.match(script, /Invoke-Command -VMName \$vmName -Credential \$cred/)
  assert.match(script, /\[System\.Management\.Automation\.PSCredential\]::new/)
})

test('hyperv_vm_list 沿用 20 秒预算', async () => {
  await withDataDir(async () => {
    const { executor, calls } = capturingExecutor({ data: { ok: true, vms: [] } })
    const result = await callTool(createToolHost(fakeRuntime({ executor })), 'hyperv_vm_list', {})
    assert.equal(calls[0].options.timeoutMs, 20000)
    assert.equal(result, '这台机器上没有任何 Hyper-V 虚拟机。')
  })
})
