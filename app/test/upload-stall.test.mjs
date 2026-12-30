import assert from 'node:assert/strict'
import test from 'node:test'
import { uploadAttachment } from '../ui/src/upload.js'

class Request {
  static latest
  upload = {}

  constructor() { Request.latest = this }
  open() {}
  setRequestHeader() {}
  send() {}
  abort() { this.onabort() }
}

test('a stalled upload or response rejects with a network error', async (t) => {
  globalThis.XMLHttpRequest = Request
  t.after(() => { delete globalThis.XMLHttpRequest })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const file = new Blob(['file'])
  const stalled = uploadAttachment(file, { stallTimeoutMs: 10 })
  t.mock.timers.tick(10)
  await assert.rejects(stalled, { code: 'bot/network', timeout: true, transport: true, message: 'Lost connection while waiting for a response.' })
  const waiting = uploadAttachment(file, { stallTimeoutMs: 10, responseTimeoutMs: 20 })
  Request.latest.upload.onload()
  t.mock.timers.tick(10)
  Request.latest.responseText = JSON.stringify({ ok: true, value: { id: 'attachment-1' } })
  Request.latest.status = 200
  Request.latest.onload()
  assert.deepEqual(await waiting, { id: 'attachment-1' })
})

test('caller abort and unexpected upload termination are distinguishable', async (t) => {
  globalThis.XMLHttpRequest = Request
  t.after(() => { delete globalThis.XMLHttpRequest })
  const controller = new AbortController()
  const canceled = uploadAttachment(new Blob(), { signal: controller.signal })
  controller.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  const interrupted = uploadAttachment(new Blob())
  Request.latest.onabort()
  await assert.rejects(interrupted, { code: 'bot/network', message: 'Upload failed' })
})
