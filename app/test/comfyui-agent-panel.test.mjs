import assert from 'node:assert/strict'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { test } from 'node:test'
import { loadClientModule } from './helpers/client-module.mjs'
import { installMiniDom } from './mini-dom.mjs'

const { ComfyAgentPanel } = await loadClientModule(new URL('../ui/src/comfyui-agent-panel.js', import.meta.url))
const snapshot = {
  name: 'Product photos',
  tabId: 'tab-1',
  revision: 'graph-1',
  nodes: [
    { id: '2', title: 'Positive prompt', type: 'CLIPTextEncode', widgets: [{ name: 'text', type: 'text', value: 'A red shirt' }] },
    { id: '5', title: 'Sampler', type: 'KSampler', widgets: [{ name: 'steps', type: 'number', value: 20 }] },
  ],
}
const changes = [{ nodeId: '2', widget: 'text', value: 'A blue shirt' }, { nodeId: '5', widget: 'steps', value: 24 }]

async function fixture(t, supplied = {}) {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.appendChild(node)
  const root = createRoot(node)
  let props = { open: true, readCanvas: async () => snapshot, onClose() {}, ...supplied }

  t.after(async () => {
    await act(async () => root.unmount())
    node.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  const render = updates => act(async () => {
    props = { ...props, ...updates }
    root.render(h(ComfyAgentPanel, props))
  })
  await render()

  const panel = () => node.querySelector('[data-comfy-agent-panel]')
  const button = label => [...panel().querySelectorAll('button')].find(item =>
    item.getAttribute('aria-label') === label || item.textContent === label)
  const click = element => act(async () => element.dispatchEvent(new window.Event('click')))
  const type = message => act(async () => {
    const field = panel().querySelector('textarea')
    field.value = message
    field.dispatchEvent(new window.Event('input'))
  })
  const send = async message => {
    await type(message)
    await act(async () => panel().querySelector('form').dispatchEvent(new window.Event('submit')))
  }

  return { panel, button, click, send, render }
}

test('plain conversation stays in the transcript and a follow-up edit previews the visible parameter label', async t => {
  const resolution = { name: 'resolution', label: '清晰度', type: 'string', value: '2K', choices: ['2K', '4K'] }
  const node = { id: '21', title: '精修', type: 'APIMAXAnatomySourceEdit', widgets: [resolution] }
  const requests = []
  const { panel, button, send } = await fixture(t, {
    readCanvas: async () => ({ ...snapshot, nodes: [node] }),
    sendMessage: async request => {
      requests.push(request)
      if (requests.length === 1) return { reply: '你好！', changes: [] }
      return { reply: '请确认。', changes: [{ nodeId: '21', widget: 'resolution', value: '4K' }] }
    },
    applyChanges: () => assert.fail('Sending a message must not write to the canvas.'),
  })
  await send('你好')
  assert.match(panel().textContent, /你好！/u)
  assert.equal(button('Apply changes'), undefined)
  assert.equal(panel().querySelector('textarea').value, '')
  await send('把清晰度改成 4K')
  assert.deepEqual(requests[1].history, [{ role: 'user', text: '你好' }, { role: 'assistant', text: '你好！' }])
  assert.match(panel().textContent, /精修 · 清晰度/u)
  assert.match(panel().textContent, /2K → 4K/u)
  assert.ok(button('Apply changes'))
})

test('opens a right-hand conversation and applies only explicitly selected edits', async t => {
  const requests = []
  const applications = []
  let closes = 0
  const { panel, button, click, send, render } = await fixture(t, {
    sendMessage: async request => { requests.push(request); return { reply: 'Review these changes.', changes } },
    applyChanges: async request => { applications.push(request); return { applied: request.changes.length } },
    onClose: () => { closes += 1 },
  })
  assert.equal(panel().hidden, false)
  assert.match(panel().textContent, /Product photos/)
  assert.equal(button('Send message').disabled, true)

  await send('Make the shirt blue')
  assert.deepEqual(requests[0].canvas, snapshot)
  assert.equal(requests[0].message, 'Make the shirt blue')
  assert.deepEqual(requests[0].history, [])
  assert.match(panel().textContent, /Review these changes/)
  assert.match(panel().textContent, /A red shirt → A blue shirt/)
  assert.equal(applications.length, 0)

  const steps = [...panel().querySelectorAll('[aria-pressed=true]')].find(item => item.textContent.includes('steps'))
  await click(steps)
  assert.equal(steps.getAttribute('aria-pressed'), 'false')
  await click(button('Apply changes'))
  assert.deepEqual(applications, [{ revision: snapshot.revision, changes: [changes[0]] }])
  assert.match(panel().textContent, /Changes applied/)
  assert.equal(button('Apply changes'), undefined)

  await click(button('Close workflow agent'))
  assert.equal(closes, 1)
  await render({ open: false })
  assert.equal(panel().hidden, true)
  await render({ open: true })
  assert.match(panel().textContent, /Make the shirt blue/)

  await send('What is the sampler setting now?')
  assert.deepEqual(requests[1].history, [
    { role: 'user', text: 'Make the shirt blue' },
    { role: 'assistant', text: 'Review these changes.' },
    { role: 'assistant', text: 'Changes applied. Save in ComfyUI to keep them.' },
  ])

})

test('checks the current canvas before applying and omits history from another tab', async t => {
  let active = snapshot
  const requests = []
  const applications = []
  const { panel, button, click, send } = await fixture(t, {
    readCanvas: async () => active,
    sendMessage: async request => { requests.push(request); return { reply: 'Review these changes.', changes } },
    applyChanges: async request => { applications.push(request); return { applied: 1 } },
  })
  await send('Change the prompt')
  active = { ...snapshot, tabId: 'tab-2', revision: 'graph-1', name: 'Another workflow' }
  await click(button('Apply changes'))
  assert.deepEqual(applications, [])
  assert.match(panel().textContent, /The canvas changed/)
  assert.doesNotMatch(panel().textContent, /A blue shirt/)
  assert.match(panel().textContent, /Another workflow/)

  await send('Change this prompt instead')
  assert.deepEqual(requests[1].history, [])
  assert.equal(requests[1].canvas.tabId, 'tab-2')

})

test('stopping a response restores the draft and discards late results', async t => {
  const answer = Promise.withResolvers()
  const requests = []
  const { panel, button, click, send } = await fixture(t, {
    sendMessage: request => { requests.push(request); return answer.promise },
    applyChanges: async () => ({ applied: 1 }),
  })
  await send('Are these connected?')
  assert.equal(requests[0].signal.aborted, false)
  await click(button('Stop response'))
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(panel().querySelector('textarea').value, 'Are these connected?')
  await act(async () => answer.resolve({ reply: 'Late response', changes }))
  assert.doesNotMatch(panel().textContent, /Late response/)
  assert.equal(button('Apply changes'), undefined)
})
