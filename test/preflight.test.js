import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { detectEnvironment } from '../src/hyperv/preflight.js'

const SOURCE_URL = new URL('../src/hyperv/preflight.js', import.meta.url)

/**
 * deny-only Administrators 令牌的回归护栏。
 *
 * UAC 过滤后的令牌把 BUILTIN\Administrators 作为 deny-only 组携带，此时
 * `WindowsIdentity.Groups` 不包含 S-1-5-32-544，而 `whoami /groups` 仍然列出该 SID。
 * 因此 `inAdminGroup` 必须由 whoami 的输出来决定：若改成读令牌组，普通未提权会话上的
 * 三处前置检查会生效，把每个工具都拒掉。
 */
test('环境自检用 whoami /groups 判定管理员组成员资格', async () => {
  const source = await readFile(SOURCE_URL, 'utf8')
  assert.match(
    source,
    /\$groups = \(whoami \/groups\) -join \[Environment\]::NewLine/,
    '基于 whoami 的组探测必须留在探测脚本里',
  )
  assert.match(
    source,
    /\$o\.inAdminGroup = \[bool\]\(\$groups -match 'S-1-5-32-544'\)/,
    'inAdminGroup 必须由 whoami 输出中的 SID 匹配决定',
  )
  assert.doesNotMatch(
    source,
    /\$id\.Groups/,
    '读 WindowsIdentity.Groups 会丢掉 deny-only 的 Administrators 成员资格，重新引入该回归',
  )
})

test('detectEnvironment 与 whoami /groups 的判定一致', { skip: process.platform !== 'win32' }, (t) => {
  const whoami = spawnSync('whoami.exe', ['/groups'], { encoding: 'utf8', windowsHide: true })
  if (whoami.status !== 0 || typeof whoami.stdout !== 'string') {
    t.skip('whoami /groups is unavailable here')
    return
  }

  const env = detectEnvironment()
  if (!env.powershellPath) {
    t.skip('no PowerShell executable is available to run the detect script')
    return
  }

  const listed = whoami.stdout.includes('S-1-5-32-544')
  assert.equal(
    env.inAdminGroup,
    listed,
    `whoami lists S-1-5-32-544: ${listed}, but preflight reported inAdminGroup=${env.inAdminGroup}`,
  )
})
