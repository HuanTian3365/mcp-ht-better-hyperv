import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_ELEVATE_TIMEOUT_MS, loadSettings } from '../src/settings.js'

/** @returns {{ events: string[], logger: { warn: (event: string) => void } }} */
function captureWarnings() {
  const events = []
  return {
    events,
    logger: {
      warn(event) {
        events.push(event)
      },
    },
  }
}

test('非法设置回落到默认值并记录告警', () => {
  const { events, logger } = captureWarnings()
  const settings = loadSettings(logger, {
    HYPERV_ELEVATE_TIMEOUT_MS: '4999',
    HYPERV_KEEP_SCRIPTS: 'perhaps',
  })
  assert.equal(settings.elevateTimeoutMs, DEFAULT_ELEVATE_TIMEOUT_MS)
  assert.equal(settings.keepScripts, false)
  assert.deepEqual(events, ['config.invalid-elevateTimeoutMs', 'config.invalid-keepScripts'])
})

test('合法设置正常解析，keepScripts 会提示明文凭据风险', () => {
  const { events, logger } = captureWarnings()
  const settings = loadSettings(logger, {
    HYPERV_ELEVATE_TIMEOUT_MS: '60000',
    HYPERV_KEEP_SCRIPTS: 'TRUE',
  })
  assert.deepEqual(settings, { elevateTimeoutMs: 60000, keepScripts: true })
  assert.deepEqual(events, ['config.keepScripts-enabled'])
})

test('空白设置视为未设置，不算非法', () => {
  const { events, logger } = captureWarnings()
  assert.deepEqual(loadSettings(logger, {
    HYPERV_ELEVATE_TIMEOUT_MS: '  ',
    HYPERV_KEEP_SCRIPTS: '',
  }), { elevateTimeoutMs: DEFAULT_ELEVATE_TIMEOUT_MS, keepScripts: false })
  assert.deepEqual(events, [])
})
