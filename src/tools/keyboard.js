/**
 * `hyperv_keyboard` —— 在客机桌面里输入文本、按单个键、按组合键。
 *
 * 两条完全不同的输入路径，由文本内容自动选择：
 *
 *   - 纯 ASCII 文本走 `Msvm_Keyboard.TypeText`，一次调用打完，快且不依赖客机里的任何东西；
 *   - 含任何非 ASCII 字符时走剪贴板注入：宿主机通过 PowerShell Direct 在客机里建一个
 *     `LogonType = Interactive` 的临时计划任务，由它在该登录会话里设置剪贴板、`Ctrl+V`、
 *     再还原原剪贴板（细节见 `hyperv/clipboard.js`）。这条路径需要客机凭据，也需要客机上
 *     确实有一个已登录的交互会话。
 *
 * 和鼠标一样，键盘事件只对**基本会话**有效：增强会话期间 `Msvm_Keyboard` 的按键到不了
 * 那个 RDP 会话，工具会明确报错。剪贴板注入走的是客机内部的计划任务，不受这个限制。
 */
import { clearCredential, readCredential } from '../data/credentials.js'
import {
  INPUT_TIMEOUT_MS,
  isAsciiText,
  parseCombo,
  parseKeyName,
  readSettleMs,
  requireVm,
  runInputScript,
  splitAsciiText,
} from '../hyperv/input.js'
import { buildClipboardPasteScript } from '../hyperv/clipboard.js'
import { Code, HyperVError, classifyExecutionFailure } from '../hyperv/errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const DESCRIPTION =
  'Type text, press a single key or press a key combination inside a running Hyper-V guest. '
  + 'BASIC SESSION ONLY: Msvm_Keyboard events reach a basic session, but not an Enhanced Session '
  + 'Mode (RDP / HvSocket) connection, where they are silently dropped. The tool refuses to run '
  + 'when Get-VM reports EnhancedSessionTransportType = HvSocket, and when that property cannot be '
  + 'read it falls back to a black-frame probe (non-zero Msvm_VideoHead resolution but a near-black '
  + 'screen) and refuses with the same explanation. The clipboard route described below runs '
  + 'entirely inside the guest and is not affected. '
  + 'ROUTING: text that is pure ASCII is typed with Msvm_Keyboard.TypeText; tabs and line breaks in '
  + 'it become real Tab and Enter key presses. text containing ANY non-ASCII character is pasted: '
  + 'the host backs up the guest clipboard with Get-Clipboard, sets the new text, sends Ctrl+V and '
  + 'then restores the original clipboard. That route needs a stored credential '
  + '(hyperv_credential_set; otherwise NEED_CREDENTIAL) and a logged-on interactive desktop session '
  + 'in the guest (otherwise a clear GUEST_ERROR), and it uses a temporary scheduled task with '
  + 'LogonType = Interactive running powershell.exe -NoProfile -WindowStyle Hidden -STA '
  + '-EncodedCommand (never -File, '
  + 'which returns -196608 on this guest without executing anything). The temporary task and temp '
  + 'files are always removed. Only TEXT on the clipboard is backed up and restored: if the '
  + 'original clipboard held an image or files, that content is not preserved. SendKeys targets the '
  + 'foreground window, so a higher-integrity foreground window blocks the paste via UIPI. '
  + 'key accepts Enter, Esc, Tab, Backspace, Delete, Insert, Home, End, PageUp, PageDown, arrows '
  + '(Left/Up/Right/Down), Space, F1-F12, Shift/Ctrl/Alt/Win on their own (useful to wake a blank '
  + 'guest display), a single letter or digit, and common punctuation on a US layout. combo is a '
  + 'modifier combination such as Ctrl+V or Ctrl+Shift+Esc; modifiers are pressed in order and '
  + 'released in reverse. '
  + 'provide at least one of text, key, combo (otherwise INVALID_ARGUMENT). Actions run in the order '
  + 'text, key, combo, and submit presses Enter last when true (default false). settleMs (default '
  + '250) is the pause after each action. '
  + 'Errors: VM_NOT_FOUND, VM_NOT_RUNNING, NEED_CREDENTIAL, GUEST_ERROR (enhanced session or no '
  + 'interactive session), INVALID_ARGUMENT for bad arguments. This tool is not concurrency safe: '
  + 'it is serialized with other guest input, screenshots and lifecycle calls.'

const PARAMETERS = {
  type: 'object',
  properties: {
    vm: {
      type: 'string',
      description: 'Name of the Hyper-V virtual machine, as shown by hyperv_vm_list.',
    },
    text: {
      type: 'string',
      description:
        'Text to type. Pure ASCII is typed with TypeText; any non-ASCII character switches the '
        + 'whole string to the clipboard-paste route, which needs a credential and an interactive '
        + 'guest session.',
    },
    key: {
      type: 'string',
      description:
        'A single key name: Enter, Esc, Tab, Backspace, Delete, Insert, Home, End, PageUp, '
        + 'PageDown, Left/Up/Right/Down, Space, F1-F12, Shift/Ctrl/Alt/Win on their own, a letter '
        + 'or digit, or common punctuation.',
    },
    combo: {
      type: 'string',
      description: 'Key combination such as Ctrl+V or Ctrl+Shift+Esc.',
    },
    submit: {
      type: 'boolean',
      description: 'Press Enter after the text. Default false.',
    },
    settleMs: {
      type: 'integer',
      description: 'Pause in milliseconds after each action. Default 250.',
    },
  },
  required: ['vm'],
}

/**
 * 把客机返回的剪贴板注入结果翻成面向调用方的错误。
 *
 * @param {any} clipboard `data.clipboard`
 * @param {string} vm
 * @returns {never}
 */
function throwClipboardFailure(clipboard, vm) {
  const reason = String(clipboard?.reason ?? '')
  const detail = typeof clipboard?.errorMessage === 'string' && clipboard.errorMessage.length > 0
    ? `\n${clipboard.errorMessage}`
    : ''

  if (reason === 'NO_INTERACTIVE_SESSION') {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `无法向 ${vm} 粘贴文本：客机里没有已登录的交互会话（Win32_ComputerSystem.UserName 为空，`
      + '或者没有 explorer.exe 进程）。剪贴板注入依赖 LogonType=Interactive 的计划任务，'
      + '请先在客机上登录桌面（并确保不是锁屏/登录界面）后重试。'
      + detail,
    )
  }
  if (reason === 'PAYLOAD_NOT_RUN') {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `无法向 ${vm} 粘贴文本：临时计划任务已启动，但没有写出结果文件`
      + `（任务状态 ${clipboard?.taskState ?? '未知'}，LastTaskResult=${clipboard?.lastTaskResult ?? '未知'}）。`
      + '可能是任务计划服务被策略限制，或客机与宿主时间差异过大导致任务未能运行。'
      + detail,
    )
  }
  if (reason === 'NO_FOREGROUND_TARGET') {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `无法向 ${vm} 粘贴文本：隐藏注入脚本自己的控制台后，前台窗口仍然是终端类进程，`
      + '此时发送 Ctrl+V 只会粘到注入脚本自己身上。请把目标窗口切到前台（或先点击目标输入框）后重试。'
      + detail,
    )
  }
  if (reason === 'PAYLOAD_FAILED') {
    throw new HyperVError(
      Code.GUEST_ERROR,
      `无法向 ${vm} 粘贴文本：交互会话里的注入脚本在 ${clipboard?.stage ?? '未知'} 阶段失败`
      + `（${clipboard?.errorType ?? 'Error'}: ${clipboard?.errorMessage ?? '没有更多信息'}）。`
      + '常见原因：会话已锁屏、剪贴板被其他程序占用、或前台窗口以更高完整性级别运行。',
    )
  }
  if (reason === 'NO_GUEST_POWERSHELL') {
    throw new HyperVError(Code.GUEST_ERROR, `无法向 ${vm} 粘贴文本：客机里找不到 Windows PowerShell。${detail}`)
  }
  if (reason === 'NO_USER_TEMP') {
    throw new HyperVError(Code.GUEST_ERROR, `无法向 ${vm} 粘贴文本：${detail}`)
  }
  throw new HyperVError(
    Code.GUEST_ERROR,
    `无法向 ${vm} 粘贴文本：${clipboard?.errorType ?? 'Error'}: ${clipboard?.errorMessage ?? '注入失败'}。`,
  )
}

/**
 * 用脚本在客机里把剪贴板文本粘贴到前台窗口。
 *
 * `hyperv_sequence` 的 `type` 步骤走同一条路径，因此这个函数是导出的：两条入口的
 * 前置条件（凭据、交互会话）与失败解释必须完全一致。
 *
 * @param {{ executor: any, logger?: any }} runtime
 * @param {{ vm: string, text: string, sendEnter: boolean }} input
 */
export async function pasteViaClipboard(runtime, { vm, text, sendEnter }) {
  const { executor, logger } = runtime

  const credential = await readCredential({}, vm)
  if (!credential) {
    throw new HyperVError(
      Code.NEED_CREDENTIAL,
      `虚拟机 ${vm} 还没有保存凭证，无法用剪贴板注入非 ASCII 文本。`
      + '请先调用 hyperv_credential_set 保存该 VM 的管理员用户名和密码（密码可以为空）。',
    )
  }

  const startedAt = Date.now()
  const outcome = await executor.run(
    buildClipboardPasteScript({ vm, credential, text, sendEnter }),
    { timeoutMs: 120000 },
  )
  const elapsedMs = Date.now() - startedAt

  const reason = outcome.data?.reason
  if (reason === 'VM_NOT_FOUND') {
    logger?.warn?.('guest.vm-missing', { vm, credentialCleared: true })
    await clearCredential({}, vm).catch(() => {})
    throw new HyperVError(
      Code.VM_NOT_FOUND,
      `找不到名为 ${vm} 的虚拟机，已清除其凭证。请用 hyperv_vm_list 确认名称。`,
      { credentialCleared: true },
    )
  }
  if (reason === 'VM_NOT_RUNNING') {
    throw new HyperVError(Code.VM_NOT_RUNNING, `虚拟机 ${vm} 未能进入运行状态，无法粘贴文本。`)
  }
  if (reason === 'GUEST_UNAVAILABLE') {
    throw new HyperVError(
      Code.GUEST_UNAVAILABLE,
      `虚拟机 ${vm} 已通电，但客机中没有可响应的操作系统（Heartbeat=${outcome.data?.heartbeat ?? 'Unknown'}），`
      + 'PowerShell Direct 无法连接，因此不能使用剪贴板注入。凭据已保留——这不是密码问题。',
    )
  }

  const failure = classifyExecutionFailure(outcome, { vm })
  if (failure) {
    if (failure.code === Code.AUTH_FAILED) {
      logger?.warn?.('guest.auth-failed', { vm, elapsedMs, credentialCleared: true })
      await clearCredential({}, vm).catch(() => {})
      failure.credentialCleared = true
    }
    throw failure
  }

  const clipboard = outcome.data?.clipboard
  if (!clipboard || clipboard.ok !== true) {
    logger?.warn?.('guest.keyboard.clipboard-failed', {
      vm,
      reason: clipboard?.reason,
      stage: clipboard?.stage,
      taskState: clipboard?.taskState,
      lastTaskResult: clipboard?.lastTaskResult,
      elapsedMs,
    })
    throwClipboardFailure(clipboard, vm)
  }

  logger?.info?.('guest.keyboard.clipboard', {
    vm,
    chars: text.length,
    clipboardRestored: clipboard.clipboardRestored === true,
    taskState: clipboard.taskState,
    elapsedMs,
  })

  return { clipboard, elapsedMs }
}

export function registerKeyboardTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_keyboard',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // 按键会改变客机桌面状态，必须与其他输入/截图串行。
    isConcurrencySafe: () => false,
    async execute(args) {
      const { logger } = runtime
      const input = args && typeof args === 'object' ? args : {}
      const vm = requireVm(input.vm)

      if (input.text !== undefined && input.text !== null && typeof input.text !== 'string') {
        throw new HyperVError(Code.INVALID_ARGUMENT, '参数 text 必须是字符串。')
      }
      const text = typeof input.text === 'string' ? input.text : ''
      const hasKey = input.key !== undefined && input.key !== null
      const hasCombo = input.combo !== undefined && input.combo !== null
      if (text.length === 0 && !hasKey && !hasCombo) {
        throw new HyperVError(
          Code.INVALID_ARGUMENT,
          '参数 text、key、combo 至少要提供一个：没有要输入的内容。',
        )
      }

      const settleMs = readSettleMs(input.settleMs)
      const key = hasKey ? parseKeyName(input.key) : null
      const combo = hasCombo ? parseCombo(input.combo) : null
      const submit = input.submit === true

      /** @type {Array<Record<string, any>>} */
      const actions = []
      /** @type {string[]} */
      const summary = []

      const ascii = text.length === 0 ? true : isAsciiText(text)

      if (text.length > 0 && ascii) {
        for (const segment of splitAsciiText(text)) {
          actions.push(segment.kind === 'type'
            ? { kind: 'type', textB64: Buffer.from(segment.text, 'utf8').toString('base64'), settleMs }
            : { kind: 'key', keyCode: segment.keyCode, keyName: segment.keyName, settleMs })
        }
        summary.push(`text route=TypeText chars=${text.length}`)
      }

      if (key) actions.push({ kind: 'key', keyCode: key.code, keyName: key.name, settleMs })
      if (combo) {
        actions.push({
          kind: 'combo',
          keyCode: combo.keyCode,
          modifiers: combo.modifiers,
          comboText: combo.text,
          settleMs,
        })
      }

      if (text.length > 0 && !ascii) {
        // 非 ASCII：先粘贴，再按键；submit 只有在没有别的按键时才直接由载荷打回车，
        // 免得为了一个 Enter 多起一次提权进程。
        const enterInPayload = submit && actions.length === 0
        const { clipboard, elapsedMs } = await pasteViaClipboard(runtime, {
          vm,
          text,
          sendEnter: enterInPayload,
        })

        let tailElapsed = 0
        if (actions.length > 0) {
          if (submit) actions.push({ kind: 'key', keyCode: 0x0d, keyName: 'Enter', settleMs })
          const tailStarted = Date.now()
          const data = await runInputScript(runtime.executor, {
            vm,
            actions: actions.map((action, index) => ({ ...action, step: index + 1 })),
            timeoutMs: INPUT_TIMEOUT_MS,
          })
          tailElapsed = Date.now() - tailStarted
          summary.push(`resolution=${data?.width}x${data?.height} session=${data?.session ?? 'unknown'}`)
        }

        const restored = clipboard.clipboardRestored === true
        const lines = [
          `[${vm}] text route=clipboard chars=${text.length}`
          + ` clipboardRestored=${restored} originalLength=${clipboard.originalLength ?? 0}`
          + ` submit=${submit}${enterInPayload ? '(in-payload)' : ''}`
          + ` elapsed=${elapsedMs + tailElapsed}ms`,
        ]
        if (key) lines[0] += ` key=${key.name}`
        if (combo) lines[0] += ` combo=${combo.text}`
        if (!restored) {
          lines.push(
            'note: 原剪贴板内容没有按预期还原。Get-Clipboard 只能读文本，如果原来放的是图片或文件，'
            + '这部分内容已经丢失；锁屏或剪贴板被占用时也可能出现同样的结果。',
          )
        }
        logger?.info?.('guest.keyboard', {
          vm,
          route: 'clipboard',
          chars: text.length,
          submit,
          clipboardRestored: restored,
          elapsedMs: elapsedMs + tailElapsed,
        })
        return lines.join('\n')
      }

      if (submit) {
        actions.push({ kind: 'key', keyCode: 0x0d, keyName: 'Enter', settleMs })
      }
      summary.push(`key=${key ? key.name : '-'} combo=${combo ? combo.text : '-'} submit=${submit}`)

      const startedAt = Date.now()
      const data = await runInputScript(runtime.executor, {
        vm,
        actions: actions.map((action, index) => ({ ...action, step: index + 1 })),
        timeoutMs: INPUT_TIMEOUT_MS,
      })
      const elapsedMs = Date.now() - startedAt

      logger?.info?.('guest.keyboard', {
        vm,
        route: 'TypeText',
        chars: text.length,
        key: key?.name,
        combo: combo?.text,
        submit,
        session: data?.session,
        elapsedMs,
      })

      const lines = [
        `[${vm}] ${summary.join('  ')}  resolution=${data?.width}x${data?.height}`
        + `  session=${data?.session ?? 'unknown'}${data?.transport ? `(${data.transport})` : ''}`
        + `  elapsed=${elapsedMs}ms`,
      ]
      if (String(data?.session ?? '') === 'unknown') {
        lines.push(
          'note: 无法读取 EnhancedSessionTransportType，已用“分辨率非 0 且画面接近全黑”的嗅探确认'
          + '不是增强会话；如果这次按键看起来没有生效，请先用 hyperv_vm_screenshot 看画面。',
        )
      }
      return lines.join('\n')
    },
  })
}
