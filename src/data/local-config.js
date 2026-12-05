/**
 * 本 MCP server 的本地数据。
 *
 * server 为自己写的一切都落在一个数据目录下：
 *
 *   <数据目录>/
 *     config.json           客机凭证（本模块负责）
 *     logs/                 操作日志，每天一个文件（见 local-log.js）
 *
 * 数据目录每次调用时从环境解析：
 *
 *   - `DATA_DIR` 设为非空白值时优先，该目录**就是**数据目录，因此
 *     `DATA_DIR=D:\McpData` 会把凭证放到 `D:\McpData\config.json`，日志放到
 *     `D:\McpData\logs\`。
 *   - 否则默认是 Windows 上的 `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv`
 *     （其他平台为 `~/.mcp/data/dsh-ht-better-hyperv`），沿用其他 `mcp-*` server 共享的
 *     约定。
 *
 * 客机凭证存在本 server 自己的文件里，而不是某个客户端的共享凭据库，这是有意的：
 * Hyper-V 虚拟机名由用户自选，经常含大写字母或中日韩字符（`MyVM`、`Win11-测试`），
 * 许多记录键方案不接受这些字符；而空密码是一个合法取值，更严格的存储会直接拒绝它。
 * 这个文件是普通 JSON，所有者可以自己查看和编辑；写入是原子的，并在平台支持时使用
 * 0600 权限。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 数据目录的默认目录名，也是本 server 在数据目录约定里的标识。 */
export const DATA_DIRECTORY_NAME = 'dsh-ht-better-hyperv'

/** 数据目录内的文件名。 */
const CONFIG_FILENAME = 'config.json'

/** 文档的布局版本；只有形状发生不兼容变化时才递增。 */
const DOCUMENT_VERSION = 1

/**
 * 展开数据目录覆盖值接受的 `~`、`~/` 与 `~\` 前缀。
 * @param {string} path
 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * 解析存放凭证与日志的目录。
 *
 * 非空白的 `DATA_DIR` 会被原样使用（展开 `~` 并解析为绝对路径），运维可以把数据放到
 * 独立卷上，例如 `D:\McpData`。空白值等同于未设置：空白永远不是合法的目录名。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径形式的数据目录
 */
export function dataDirectory(env = process.env) {
  const configured = typeof env?.DATA_DIR === 'string' ? env.DATA_DIR.trim() : ''
  return resolve(expandHome(configured.length > 0 ? configured : join(homedir(), '.mcp', 'data', DATA_DIRECTORY_NAME)))
}

/**
 * 本地配置文件的绝对路径，文件是否存在都返回。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function configFilePath(env = process.env) {
  return join(dataDirectory(env), CONFIG_FILENAME)
}

/** @returns {{ version: number, vms: Record<string, { username: string, secret: string }> }} */
function emptyDocument() {
  return { version: DOCUMENT_VERSION, vms: {} }
}

/**
 * 按原样接受文档，只丢掉无法使用的条目。
 *
 * 只有 `username` 是非空字符串的条目才会被保留；`secret` 缺省为 `""`，对没有密码的账户
 * 这正是有意义的取值。未知的顶层字段原样保留，因此后续版本新增的字段、或者用户手写的
 * 字段，都能在一次重写后活下来。顶层不是对象、或 `vms` 不是对象的文档会被拒绝而不是静默
 * 清空：一个存在但读不懂的凭证文件，绝不能表现得像“什么都没存”。
 *
 * @param {unknown} raw 已解析的 JSON
 * @param {string} file 出错信息里引用的文件路径
 */
function normalizeDocument(raw, file) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`配置文件 ${file} 的顶层必须是一个对象。`)
  }
  const source = /** @type {Record<string, unknown>} */ (raw)
  const rawVms = source.vms === undefined ? {} : source.vms
  if (rawVms === null || typeof rawVms !== 'object' || Array.isArray(rawVms)) {
    throw new Error(`配置文件 ${file} 的 vms 字段必须是一个对象。`)
  }

  /** @type {Record<string, { username: string, secret: string }>} */
  const vms = {}
  for (const [name, value] of Object.entries(/** @type {Record<string, unknown>} */ (rawVms))) {
    if (name.trim().length === 0) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = /** @type {Record<string, unknown>} */ (value)
    const username = typeof entry.username === 'string' ? entry.username : ''
    if (username.length === 0) continue
    vms[name] = {
      username,
      secret: typeof entry.secret === 'string' ? entry.secret : '',
    }
  }

  return { ...source, version: DOCUMENT_VERSION, vms }
}

/**
 * 序列化时按虚拟机名排序，让文件两次读写读起来一样：手工编辑和工具写入产生的是最小、
 * 可复核的差异。
 *
 * @param {{ version: number, vms: Record<string, { username: string, secret: string }> }} document
 */
function serialize(document) {
  const sorted = {}
  for (const name of Object.keys(document.vms).sort((a, b) => a.localeCompare(b))) {
    sorted[name] = document.vms[name]
  }
  return `${JSON.stringify({ ...document, vms: sorted }, null, 2)}\n`
}

/**
 * 读取文档。文件不存在视为空配置而不是错误：在存下第一条凭证之前，server 本来就应该
 * 能在没有凭据的情况下工作。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ file: string, document: ReturnType<typeof emptyDocument> }>}
 */
export async function readConfig(env = process.env) {
  const file = configFilePath(env)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { file, document: emptyDocument() }
    }
    throw error
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `配置文件 ${file} 不是合法 JSON：${/** @type {Error} */ (error).message}`,
    )
  }
  return { file, document: /** @type {any} */ (normalizeDocument(parsed, file)) }
}

/**
 * 原子替换文档：先写同目录的临时文件，再 rename 覆盖目标，这样写到一半崩溃也不会留下
 * 半截的凭证文件。
 *
 * @param {{ version: number, vms: Record<string, { username: string, secret: string }> }} document
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>} 实际写入的文件
 */
export async function writeConfig(document, env = process.env) {
  const file = configFilePath(env)
  await mkdir(dirname(file), { recursive: true })
  const text = serialize(normalizeDocument(document, file))
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, file)
  return file
}

/**
 * 本进程内的唯一写入链。
 *
 * 从调用方视角看工具调用是并发安全的，因此两次写入不能各自读到同一份文档、再互相覆盖
 * 对方的条目。
 */
let writeChain = Promise.resolve()

/**
 * 把“读取 → 修改 → 写回”当成一个串行步骤完成。
 *
 * @param {(document: ReturnType<typeof emptyDocument>) => any} mutate
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>} 实际写入的文件
 */
export async function modifyConfig(mutate, env = process.env) {
  const run = writeChain.then(async () => {
    const { document } = await readConfig(env)
    const next = await mutate(document)
    return writeConfig(next ?? document, env)
  })
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
