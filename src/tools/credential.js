/**
 * `hyperv_credential_set` / `hyperv_credential_clear`。
 *
 * 凭证写进本 server 自己的本地配置文件，并且会把文件位置告诉调用方，这样手工编辑和工具
 * 写入指的是同一个东西。
 *
 * 保存操作从不回显密码。这里“省略 password”或“传空串”都是有意义的值——它表示客机账户
 * 确实没有密码——因此存成空字符串，而不是当成“没提供”。
 */
import { clearCredential, credentialsFile, saveCredential } from '../data/credentials.js'
import { Code, HyperVError } from '../hyperv/errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

export function registerCredentialTools(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_credential_set',
    description:
      'Store the guest administrator username and password for a Hyper-V virtual machine. '
      + 'Omit password (or pass an empty string) when the guest account has no password. '
      + 'The password is never returned or logged by this tool; it is written to this plugin\'s '
      + 'local configuration file under the harness home, so it survives restarts without '
      + 'touching the shared credential store. Ask the user once, store it, and reuse it — '
      + 'do not re-ask on every run.',
    parameters: {
      type: 'object',
      properties: {
        vm: {
          type: 'string',
          description: 'Name of the Hyper-V virtual machine.',
        },
        username: {
          type: 'string',
          description: 'Guest account name. Must be a local administrator inside the guest.',
        },
        password: {
          type: 'string',
          description:
            'Guest account password. Omit or pass an empty string when the account has no password.',
        },
      },
      required: ['vm', 'username'],
    },
    output: TEXT_OUTPUT,
    // 只写本地配置文件，由 local-config 的写入链保证互不覆盖。
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      const username = typeof input.username === 'string' ? input.username.trim() : ''
      if (!vm) throw new HyperVError(Code.GUEST_ERROR, '参数 vm 不能为空。')
      if (!username) throw new HyperVError(Code.GUEST_ERROR, '参数 username 不能为空。')

      // 空字符串在这里是合法输入，不能当成“没提供”丢掉。
      const secret = typeof input.password === 'string' ? input.password : ''
      const file = await saveCredential(ctx, vm, username, secret)

      // 只记录：哪台虚拟机、哪个账户、到底有没有密码——绝不记录密码本身。
      runtime?.logger?.info?.('credential.set', { vm, username, hasPassword: secret.length > 0, file })

      const shape = secret.length > 0 ? '已保存密码' : '空密码'
      return `已为 ${vm} 保存凭证：用户 ${username}（${shape}）。\n写入位置：${file}`
    },
  })

  ctx.tools.register({
    name: 'hyperv_credential_clear',
    description:
      'Delete the stored guest credential for a Hyper-V virtual machine. '
      + 'Use it when rotating credentials or when a stored credential is known to be wrong.',
    parameters: {
      type: 'object',
      properties: {
        vm: {
          type: 'string',
          description: 'Name of the Hyper-V virtual machine.',
        },
      },
      required: ['vm'],
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      if (!vm) throw new HyperVError(Code.GUEST_ERROR, '参数 vm 不能为空。')

      const existed = await clearCredential(ctx, vm)
      runtime?.logger?.info?.('credential.clear', { vm, existed })
      return existed
        ? `已清除 ${vm} 的凭证（${credentialsFile()}）。`
        : `${vm} 本来就没有保存凭证。`
    },
  })
}
