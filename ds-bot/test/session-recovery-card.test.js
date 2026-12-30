import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'

const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(import.meta.dirname, '../dev/harness'), 'package.json'))('jsdom')
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === './dsh-primitives.js' && context.parentURL?.endsWith('/session-recovery-card.js')) {
      const clipboard = 'export async function writeClipboard(text) { await navigator.clipboard.writeText(text); return true }'
      return { url: `data:text/javascript,${encodeURIComponent(clipboard)}`, shortCircuit: true }
    }
    return next(name, context)
  },
})
const { SessionRecoveryDock } = await import('../src/client/session-recovery-card.js')
hook.deregister()

test('the plugin shows recovery only for a corrupt session and starts a separate chat for the same Bot', async t => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const document = dom.window.document
  const requests = []
  const opened = []
  const copied = []
  const props = {
    sessionId: 'broken',
    useRoster: select => select({ byId: { broken: { id: 'bot' } } }),
    actions: { recoverCorruptConversation: async (...args) => { opened.push(args) } },
  }
  const browser = {
    window: dom.window,
    document,
    navigator: { clipboard: { writeText: async command => { copied.push(command) } } },
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, options) => {
      assert.equal(url, 'api/bot')
      requests.push(JSON.parse(options.body))
      return Response.json({ ok: true, value: { record: {
        sessionId: 'broken', repairable: true, shell: 'PowerShell', violationSummary: '1x tool-lifecycle',
        checkCommand: 'ds-bot repair-session --check example.jsonl.zstd',
        recoveryCommand: 'ds-bot repair-session example.jsonl.zstd example.jsonl.zstd.repaired',
      } } })
    },
  }
  const previous = Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  for (const [key, value] of Object.entries(browser)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(document.querySelector('#root'))
  t.after(async () => {
    await act(() => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    dom.window.close()
  })
  const renderSession = session => act(() => { root.render(h(SessionRecoveryDock, { ...props, session })) })
  await renderSession({ openState: 'open', openError: null })
  assert.equal(document.querySelector('[data-session-recovery]'), null)
  assert.deepEqual(requests, [])
  await renderSession({ openState: 'error', openError: { code: 'session/not-found' } })
  assert.equal(document.querySelector('[data-session-recovery]'), null)
  await renderSession({ openState: 'error', openError: { code: 'session/log_unreadable' } })
  const card = document.querySelector('[data-session-recovery]')
  assert.ok(card)
  assert.equal(card.dataset.expanded, 'false')
  assert.deepEqual(requests, [{ endpoint: 'session-recovery', payload: { sessionId: 'broken' } }])
  await act(async () => { card.querySelector('[data-sr-toggle]').click() })
  assert.equal(card.dataset.expanded, 'true')
  const click = label => act(async () => {
    [...card.querySelectorAll('button')].find(button => button.textContent === label).click()
  })
  await click('Copy repair command')
  assert.deepEqual(copied, ['ds-bot repair-session example.jsonl.zstd example.jsonl.zstd.repaired'])
  await click('Start a new chat')
  assert.deepEqual(opened, [['bot', 'broken']])
  await renderSession({ openState: 'open', openError: null })
  assert.equal(document.querySelector('[data-session-recovery]'), null)
  await renderSession({ openState: 'open', promptError: { error: { code: 'session/log_unreadable' } } })
  assert.ok(document.querySelector('[data-session-recovery]'))
})
