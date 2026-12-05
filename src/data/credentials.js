/**
 * 凭证存取。
 *
 * 客机凭证保存在本 server 自己的配置文件里——`<数据目录>/config.json`，默认即
 * `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv\config.json`——而不是任何 MCP 客户端的
 * 凭据库。两个性质决定了这个选择，其中只有一个与方便有关：
 *
 *   - 虚拟机名由用户自选。共享凭据库经常限制记录键（小写段、不允许中日韩字符、不允许
 *     空格）；`MyVM` 和 `Win11-测试` 都是普通的 Hyper-V 名字，这类方案却会拒绝。
 *   - 空密码必须能存下来：客机账户没有密码是合法且常见的配置，而把 secret 建模成必填值
 *     的存储会直接拒绝它。
 *
 * 文件是所有者可以打开并编辑的纯文本。这是刻意的：这些是这台机器上虚拟机的凭据，由运行
 * 它们的人自己掌握。
 *
 * 虚拟机存储时使用的名字，就是 `hyperv_vm_list` 报告的那个名字，因此不需要任何归一化；
 * 用户重命名一台虚拟机后，那条记录只是不再匹配——和任何键查询落空的结果一样，而不是变成
 * 一个读不出来的文件。
 */
import { HyperVError, Code } from '../hyperv/errors.js'
import { configFilePath, modifyConfig, readConfig } from './local-config.js'

/**
 * 存放客机凭证的文件的绝对路径。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function credentialsFile(env = process.env) {
  return configFilePath(env)
}

/**
 * 读取文档，并把“读不出来”转成面向模型的失败。
 *
 * 这里不能沉默：把一个损坏的凭证文件报告成“没有存过凭证”，会让调用方去存一份本来就在
 * 那里的凭证，同时把所有者需要修的文件藏起来。
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
async function loadDocument(env = process.env) {
  try {
    const { document } = await readConfig(env)
    return document
  } catch (error) {
    throw new HyperVError(
      Code.CREDENTIAL_UNAVAILABLE,
      `无法读取本地凭据文件 ${configFilePath(env)}：${/** @type {Error} */ (error).message}`,
    )
  }
}

/**
 * 一台客机的凭据。
 * @typedef {{ username: string, secret: string }} GuestCredential
 */

/**
 * 读取某台虚拟机的凭证。
 *
 * @param {any} _ctx 未使用；保留是为了让所有工具调用点传同一份参数形状
 * @param {string} vm
 * @returns {Promise<GuestCredential|null>}
 */
export async function readCredential(_ctx, vm) {
  const name = typeof vm === 'string' ? vm.trim() : ''
  if (name.length === 0) return null

  const document = await loadDocument()
  const entry = document.vms[name]
  if (!entry || typeof entry.username !== 'string' || entry.username.length === 0) return null

  return {
    username: entry.username,
    secret: typeof entry.secret === 'string' ? entry.secret : '',
  }
}

/**
 * 保存一份凭证。空的 `secret` 是合法值，含义是“这个账户没有密码”。
 *
 * @param {any} _ctx 未使用；保留是为了让所有工具调用点传同一份参数形状
 * @param {string} vm
 * @param {string} username
 * @param {string} secret
 * @returns {Promise<string>} 实际写入的文件
 */
export async function saveCredential(_ctx, vm, username, secret) {
  const name = vm.trim()
  await modifyConfig((document) => {
    document.vms[name] = {
      username,
      secret: typeof secret === 'string' ? secret : '',
    }
    return document
  })
  return configFilePath()
}

/**
 * 删除某台虚拟机的凭证。
 *
 * @param {any} _ctx 未使用；保留是为了让所有工具调用点传同一份参数形状
 * @param {string} vm
 * @returns {Promise<boolean>} 真的删掉了一条记录时返回 true
 */
export async function clearCredential(_ctx, vm) {
  const name = typeof vm === 'string' ? vm.trim() : ''
  if (name.length === 0) return false

  let existed = false
  await modifyConfig((document) => {
    existed = Object.prototype.hasOwnProperty.call(document.vms, name)
    delete document.vms[name]
    return document
  })
  return existed
}

/**
 * 返回“哪些虚拟机已存凭证”的映射（VM 名 -> true）。
 *
 * 只读用户名，从不读 secret。文件损坏时返回空映射而不是报错：列虚拟机必须继续可用，让
 * 调用方仍能看到机器状态；错误应该属于真正需要那份凭证的那次操作。
 *
 * @param {any} _ctx 未使用；保留是为了让所有工具调用点传同一份参数形状
 * @returns {Promise<Map<string, boolean>>}
 */
export async function credentialStatuses(_ctx) {
  const result = new Map()
  let document
  try {
    document = (await readConfig()).document
  } catch {
    return result
  }
  for (const name of Object.keys(document.vms)) result.set(name, true)
  return result
}
