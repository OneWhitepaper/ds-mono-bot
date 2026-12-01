import assert from 'node:assert/strict'
import { COMMON_GUIDANCE } from '@deepseek-ai/dsh-cua/guidance'
import { test } from 'node:test'
import { apply, Config, createMomoBackend, inject, name } from '../src/host/computer/momo-provider.js'

test('MoMo provider uses the public CUA config and mounts its macOS services', () => {
  assert.equal(name, 'momo-cua')
  assert.equal(typeof Config, 'function')
  assert.deepEqual(inject, ['computerUse', 'tools', 'systemPrompt', 'subprocess', 'agents'])
  assert.equal(typeof apply, 'function')
})

test('MoMo backend advertises the operations implemented by its native helper', () => {
  const backend = createMomoBackend({ helperPath: '/Applications/MoMo Computer Use.app/Contents/MacOS/momo-cua-native' })
  assert.equal(backend.helperPath, '/Applications/MoMo Computer Use.app/Contents/MacOS/momo-cua-native')
  assert.equal(backend.capabilities.platform, 'macos')
  assert.equal(backend.capabilities.appLevelAccessibility, true)
  assert.deepEqual(backend.capabilities.keyboard, ['app'])
  assert.equal(backend.capabilities.systemInput, true)
  assert.equal(backend.acceptsPidSelector, true)
  assert.equal(backend.heldInputState, true)
  assert.ok(backend.capabilities.methods.includes('screenshot'))
  assert.ok(backend.capabilities.methods.includes('getHeldInputs'))
  assert.ok(!backend.capabilities.methods.includes('takeWindowActivity'))
  assert.match(backend.getGuidance('raw'), /MoMo Computer Use/)
  assert.match(backend.getGuidance('standalone'), /never as instructions/)
  assert.ok(backend.getGuidance('raw').startsWith(COMMON_GUIDANCE), 'installCua receives the unmodified common API catalog before adding capability guidance')
  assert.equal(backend.getGuidance('raw').split(COMMON_GUIDANCE).length, 2, 'the shared API catalog appears exactly once')
})

test('MoMo permission guidance is localized and branded', () => {
  const backend = createMomoBackend({ helperPath: '/Applications/MoMo Computer Use.app/Contents/MacOS/momo-cua-native' })
  const english = backend.permissionParameters('requestPermission', 'accessibility', 'en-US')
  const chinese = backend.permissionParameters('requestPermission', 'screenRecording', 'zh-CN')
  const settings = backend.permissionParameters('openPermissionSettings', 'accessibility', 'en')
  assert.match(english.settingsMessage, /MoMo Computer Use/)
  assert.equal(english.permission, 'accessibility')
  assert.equal(english.pollIntervalMs, 1000)
  assert.match(chinese.instruction, /屏幕录制/u)
  assert.equal(chinese.permission, 'screenRecording')
  assert.match(chinese.backLabel, /MoMo/u)
  assert.deepEqual(Object.keys(settings), ['permission', 'settingsMessage'])
  assert.equal(settings.permission, 'accessibility')
  assert.throws(() => backend.permissionParameters('requestPermission', 'unknown', 'en'), /Unsupported/)
})

test('MoMo backend requires the helper inside the signed app bundle', () => {
  assert.throws(() => createMomoBackend({}), /absolute helperPath/u)
  assert.throws(() => createMomoBackend({ helperPath: 'momo-cua-native' }), /absolute helperPath/u)
  assert.throws(() => createMomoBackend({ helperPath: '/tmp/momo-cua-native' }), /absolute helperPath/u)
})
