/**
 * 本 MCP server 的操作日志。
 *
 * 每天一个文件，与配置一起放在同一个数据目录下：
 *
 *   <数据目录>/logs/hyperv-YYYY-MM-DD.log
 *
 * 日志存在的意义，是回答那些事后无法从工具结果里看出来的情况：一次花了四秒才失败的提权、
 * 一次被替换掉的凭证、一台心跳应答了但拒绝连接的客机。工具结果是瞬时的，这个文件不是。
 *
 * 两条规则贯穿始终：
 *
 *   - 不记秘密。调用方只传虚拟机名和用户名，绝不传密码，也绝不传命令正文（正文里可能
 *     含密码）。凭证工具记录的是“为谁改了凭证”，不是凭证内容。
 *   - 记日志绝不弄坏一次调用。这里所有失败都被吞掉：磁盘满了也不能把一次成功的虚拟机
 *     操作变成失败。
 *
 * 写入走唯一一条链，因此两次并发调用不会交叉出半行；每行都带本地时间和 UTC 偏移，
 * 几个月后再读也能对上用户当时看到的时间。同一条记录同时镜像到 server 的 stderr 日志
 * ——绝不是 stdout，stdio 模式下那属于 MCP 协议。
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DATA_DIRECTORY_NAME, dataDirectory } from './local-config.js'

/** 数据目录下的日志子目录名。 */
const LOG_DIRECTORY = 'logs'

/** 文件名前缀；加上日期后缀就等于免费实现了按天轮转。 */
const LOG_PREFIX = 'hyperv'

/** @param {number} value */
function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * 日志目录的绝对路径，目录是否存在都返回。
 * @param {NodeJS.ProcessEnv} [env]
 */
export function logDirectory(env = process.env) {
  return join(dataDirectory(env), LOG_DIRECTORY)
}

/**
 * 某一天对应的日志文件绝对路径。
 * @param {Date} [now]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function logFilePath(now = new Date(), env = process.env) {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return join(logDirectory(env), `${LOG_PREFIX}-${day}.log`)
}

/**
 * 带偏移量的本地时间戳，例如 `2026-11-28T18:30:05.123+08:00`。
 * @param {Date} now
 */
function localStamp(now) {
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const hours = pad(Math.floor(Math.abs(offsetMinutes) / 60))
  const minutes = pad(Math.abs(offsetMinutes) % 60)
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    + `.${String(now.getMilliseconds()).padStart(3, '0')}${sign}${hours}:${minutes}`
  )
}

/**
 * 把一行里的 detail 渲染成文本：字符串原样，其他值用紧凑 JSON。
 * @param {unknown} detail
 */
function render(detail) {
  if (detail === undefined || detail === null) return ''
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    // 循环引用等情况退化成字符串，日志本身不该因此丢行。
    return String(detail)
  }
}

/** 串行化追加，保证并发调用不会交叉。 */
let writeChain = Promise.resolve()

/**
 * 构建通过 `runtime` 交给每个工具的操作日志器。
 *
 * 返回的函数是同步的、永不抛错；真正的写入稍后才结算。
 *
 * @param {any} ctx server 上下文，用于把记录镜像到 stderr 日志
 * @param {NodeJS.ProcessEnv} [env]
 */
export function createOperationLogger(ctx, env = process.env) {
  /**
   * @param {'INFO'|'WARN'|'ERROR'} level
   * @param {string} event 简短且稳定的事件名
   * @param {unknown} [detail]
   */
  function write(level, event, detail) {
    const now = new Date()
    const text = render(detail)
    const line = `${localStamp(now)} [${level}] ${event}${text ? ` ${text}` : ''}\n`

    writeChain = writeChain
      .then(async () => {
        await mkdir(logDirectory(env), { recursive: true })
        await appendFile(logFilePath(now, env), line, 'utf8')
      })
      .catch(() => {
        /* 日志绝不能反过来弄坏操作 */
      })

    // 同时镜像到 stderr。没走到工具结果的失败，在 server 运行期间仍然能找到；而 stderr
    // 不会污染 stdio 的 JSON-RPC 流。
    try {
      const sink =
        level === 'ERROR' ? ctx?.logger?.error : level === 'WARN' ? ctx?.logger?.warn : ctx?.logger?.info
      if (typeof sink === 'function') sink.call(ctx.logger, `[${DATA_DIRECTORY_NAME}] ${event}${text ? ` ${text}` : ''}`)
    } catch {
      /* 同上 */
    }

    return writeChain
  }

  return {
    /** @param {string} event @param {unknown} [detail] */
    info: (event, detail) => write('INFO', event, detail),
    /** @param {string} event @param {unknown} [detail] */
    warn: (event, detail) => write('WARN', event, detail),
    /** @param {string} event @param {unknown} [detail] */
    error: (event, detail) => write('ERROR', event, detail),
    /** 下一行将写入的路径；输出和文档里可以直接引用。 */
    file: () => logFilePath(new Date(), env),
  }
}
