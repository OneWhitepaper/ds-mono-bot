import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserReferenceUrl, isLocalDevPage, previewBounds } from '../src/shared/browser-preview.js'

test('preview toolbar auto-expands for local browsers without broadening remote navigation', () => {
  for (const address of ['http://localhost/', 'http://project.localhost:5173/', 'http://127.1/', 'http://[::1]/', 'http://0.0.0.0:3000/', 'http://192.168.1.1:8000/']) {
    assert.equal(isLocalDevPage(address), true, address)
  }
  for (const address of ['http://192.168.1.1/', 'https://127.example.com/', 'http://localhost.example.com/', 'http://user:pass@localhost/', 'file:/localhost/', 'http://169.254.169.254:8080/']) {
    assert.equal(isLocalDevPage(address), false, address)
  }
  assert.equal(browserReferenceUrl('https://user:pass@localhost:3000/view?state=private#account'), 'https://localhost:3000/view')
})

test('viewport presets center narrower pages without growing beyond the available pane', () => {
  const original = { left: 100, top: 60, width: 520, height: 300 }
  assert.deepEqual(previewBounds(original, 'phone'), { left: 165, top: 60, width: 390, height: 300 })
  assert.deepEqual(previewBounds(original, 'tablet'), original)
  assert.deepEqual(previewBounds({ ...original, width: 1400 }, 'desktop'), { left: 160, top: 60, width: 1280, height: 300 })
})
