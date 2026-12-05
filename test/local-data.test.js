import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  configFilePath,
  dataDirectory,
  readConfig,
  writeConfig,
} from '../src/data/local-config.js'
import { clearCredential, readCredential, saveCredential } from '../src/data/credentials.js'
import { createOperationLogger, logDirectory, logFilePath } from '../src/data/local-log.js'

test('默认数据目录是文档写明的 .mcp 路径', () => {
  const env = {}
  assert.equal(
    dataDirectory(env),
    join(homedir(), '.mcp', 'data', 'dsh-ht-better-hyperv'),
  )
  assert.equal(configFilePath(env), join(dataDirectory(env), 'config.json'))
  assert.equal(logDirectory(env), join(dataDirectory(env), 'logs'))
  assert.equal(dataDirectory({ DATA_DIR: '   ' }), join(homedir(), '.mcp', 'data', 'dsh-ht-better-hyperv'))
})

test('DATA_DIR 原样生效，凭证与日志都在其下', () => {
  const root = join(tmpdir(), 'McpData')
  assert.equal(dataDirectory({ DATA_DIR: root }), root)
  assert.equal(configFilePath({ DATA_DIR: root }), join(root, 'config.json'))
  assert.equal(logDirectory({ DATA_DIR: root }), join(root, 'logs'))
})

test('凭证与日志写入都在 DATA_DIR 下，且从不回显 secret', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-hyperv-data-'))
  const previous = process.env.DATA_DIR
  process.env.DATA_DIR = root
  try {
    const saved = await saveCredential({}, 'Win11-测试', 'Administrator', '')
    assert.equal(saved, join(root, 'config.json'))

    const credential = await readCredential({}, 'Win11-测试')
    assert.deepEqual(credential, { username: 'Administrator', secret: '' })

    const document = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
    assert.equal(document.version, 1)
    assert.equal(document.vms['Win11-测试'].username, 'Administrator')
    assert.equal(document.vms['Win11-测试'].secret, '')

    const logger = createOperationLogger(
      { logger: { info() {}, warn() {}, error() {} } },
      { DATA_DIR: root },
    )
    await logger.info('credential.set', { vm: 'Win11-测试', username: 'Administrator', hasPassword: false })
    const logText = await readFile(logFilePath(new Date(), { DATA_DIR: root }), 'utf8')
    assert.match(logText, /credential\.set/)
    assert.match(logText, /Win11-测试/)
    assert.doesNotMatch(logText, /password=/)

    assert.equal(await clearCredential({}, 'Win11-测试'), true)
    assert.equal(await readCredential({}, 'Win11-测试'), null)
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('配置缺失视为空，vms 形状错误则被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-hyperv-config-'))
  const env = { DATA_DIR: root }
  try {
    const absent = await readConfig(env)
    assert.deepEqual(absent.document, { version: 1, vms: {} })

    await writeConfig({ version: 1, vms: { MyVM: { username: 'Admin', secret: 'x' } } }, env)
    const read = await readConfig(env)
    assert.equal(read.document.vms.MyVM.username, 'Admin')

    await writeFile(join(root, 'config.json'), JSON.stringify({ version: 1, vms: [] }), 'utf8')
    await assert.rejects(() => readConfig(env), /vms 字段必须是一个对象/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
