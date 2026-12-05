/**
 * 精简的 MCP 客户端环境会漏掉两个 Windows 变量，这里锁定它们会被补回。
 *
 * 这两处失败都是在真实客户端上观察到的，不是推测：
 *
 *   - 缺 COMPUTERNAME 时 `Get-VM` 抛 "Value cannot be null. Parameter name: name"，
 *     hyperv_vm_list 以 GUEST_ERROR 失败；
 *   - 缺 PATHEXT 时环境自检里的 `whoami /groups` 返回空，账户被读成不在 Administrators
 *     组内，于是每个 Hyper-V 工具在真正执行之前就以 ELEVATION_UNAVAILABLE 短路。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { restoreClientEnvironment } from '../src/runtime.js'

test('客户端精简环境下补回 COMPUTERNAME 与 PATHEXT', () => {
  const savedComputerName = process.env.COMPUTERNAME
  const savedPathExt = process.env.PATHEXT

  try {
    delete process.env.COMPUTERNAME
    delete process.env.PATHEXT

    restoreClientEnvironment()

    assert.ok(process.env.COMPUTERNAME, 'COMPUTERNAME must be restored')
    assert.ok(process.env.PATHEXT, 'PATHEXT must be restored')
    assert.match(process.env.PATHEXT, /\.EXE/i, 'PATHEXT must let PowerShell resolve whoami.exe')
  } finally {
    if (savedComputerName === undefined) delete process.env.COMPUTERNAME
    else process.env.COMPUTERNAME = savedComputerName
    if (savedPathExt === undefined) delete process.env.PATHEXT
    else process.env.PATHEXT = savedPathExt
  }
})

test('已存在的变量不被覆盖', () => {
  const savedComputerName = process.env.COMPUTERNAME
  const savedPathExt = process.env.PATHEXT

  try {
    process.env.COMPUTERNAME = 'KEEP-ME'
    process.env.PATHEXT = '.CUSTOM'

    restoreClientEnvironment()

    assert.equal(process.env.COMPUTERNAME, 'KEEP-ME')
    assert.equal(process.env.PATHEXT, '.CUSTOM')
  } finally {
    if (savedComputerName === undefined) delete process.env.COMPUTERNAME
    else process.env.COMPUTERNAME = savedComputerName
    if (savedPathExt === undefined) delete process.env.PATHEXT
    else process.env.PATHEXT = savedPathExt
  }
})
