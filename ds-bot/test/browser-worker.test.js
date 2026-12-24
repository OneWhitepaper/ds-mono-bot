import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { buildBrowserWorkerEnv, openIsolatedBotBrowser } from '../src/host/browser/worker-client.js'

class BrowserChild extends EventEmitter {
  connected = true
  exitCode = null
  signalCode = null
  requestedUrl = ''

  send(message, callback) {
    queueMicrotask(() => {
      callback?.()
      if (message.type === 'open') {
        this.emit('message', { type: 'opened', id: message.id, result: { botId: 'bot', url: 'about:blank' } })
      }
      if (message.type === 'cb-reply' && !message.ok) {
        this.emit('message', { type: 'reply', id: this.approvalFor, ok: false, error: message.error })
      }
      if (message.type !== 'call') return
      if (message.method === 'open') {
        this.requestedUrl = message.args[0]
        this.emit('message', { type: 'reply', id: message.id, ok: true, url: this.requestedUrl, value: 'opened' })
      }
      if (message.method === 'click') {
        assert.equal(message.hasGate, true)
        this.approvalFor = message.id
        this.emit('message', { type: 'cb', cbId: 'approval', callId: message.id, name: 'gate', args: [{ kind: 'post' }] })
        this.emit('approval')
      }
      if (message.method === 'close') {
        this.emit('message', { type: 'reply', id: message.id, ok: true })
        this.stop(0)
      }
    })
    return true
  }

  disconnect() { this.stop(0) }

  stop(code) {
    if (!this.connected) return
    this.connected = false
    this.exitCode = code
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }

  fail() {
    this.emit('message', { type: 'fatal', kind: 'uncaughtException' })
    this.stop(1)
  }
}

test('browser worker receives a filtered environment', () => {
  const source = {
    PATH: 'fixture-bin', SYSTEMROOT: 'fixture-system', PLAYWRIGHT_BROWSERS_PATH: 'fixture-cache',
    DEEPSEEK_API_KEY: 'fixture-value', DSH_HOME: 'fixture-state', DS_BOT_BROWSER_SECRET: 'fixture-value',
  }
  assert.deepEqual(buildBrowserWorkerEnv(source, {}), {
    PATH: 'fixture-bin', SYSTEMROOT: 'fixture-system', PLAYWRIGHT_BROWSERS_PATH: 'fixture-cache',
  })
  assert.equal(buildBrowserWorkerEnv({}, { electron: '44' }).ELECTRON_RUN_AS_NODE, '1')
})

test('worker failure cancels the active approval and a later call opens a fresh mounted worker', async () => {
  const tools = new Map()
  const warnings = []
  const children = []
  let approvalStarted
  const approval = new Promise(resolve => { approvalStarted = resolve })
  let approvalCanceled
  const canceled = new Promise(resolve => { approvalCanceled = resolve })
  let dispose
  mountBrowserPlugin({
    tools: { register: tool => tools.set(tool.name, tool) },
    effect: fn => { dispose = fn() },
    logger: { warn: (_format, value) => warnings.push(value) },
  }, {
    toolDefs: [
      { name: 'browser_open', needsBrowser: true, execute: (args, { session }) => session.open(args.url) },
      { name: 'browser_click', needsBrowser: true, execute: (_args, { session }) => session.click('e1') },
    ],
    defineTool: spec => spec,
    keyOf: async () => 'bot',
    profileRoot: 'fake-profile',
    authorize: async ({ signal }) => {
      approvalStarted()
      await new Promise((_, reject) => signal.addEventListener('abort', () => {
        approvalCanceled()
        reject(signal.reason)
      }, { once: true }))
    },
    openSession: options => openIsolatedBotBrowser({
      ...options,
      forkImpl: () => {
        const child = new BrowserChild()
        children.push(child)
        return child
      },
    }),
  })
  try {
    const open = url => tools.get('browser_open').execute({ url }, {})
    await open('https://user:fixture@example.test/private-path?token=fixture#private-fragment')
    const failed = assert.rejects(tools.get('browser_click').execute({}, {}), /worker stopped unexpectedly/)
    await approval
    children[0].fail()
    await Promise.all([failed, canceled])
    assert.match(warnings[0], /https:\/\/example\.test/)
    assert.doesNotMatch(warnings[0], /fixture|private-path|private-fragment/)
    assert.equal(await open('https://example.test/fresh'), 'opened')
    assert.equal(children.length, 2)
    assert.equal(children[1].requestedUrl, 'https://example.test/fresh')
    const turn = new AbortController()
    const asked = once(children[1], 'approval')
    const stopped = assert.rejects(tools.get('browser_click').execute({}, { signal: turn.signal }), /Stopped turn/)
    await asked
    turn.abort(new Error('Stopped turn'))
    await stopped
    assert.equal(children[1].connected, true)
  } finally {
    await dispose()
  }
  assert.equal(children[1].exitCode, 0)
})
