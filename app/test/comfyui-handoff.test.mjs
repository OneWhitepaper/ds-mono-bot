import assert from 'node:assert/strict'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { test } from 'node:test'
import { installMiniDom } from './mini-dom.mjs'
import { loadClientModule } from './helpers/client-module.mjs'

const { ComfyHandoffDialog, handoffDestinations, handoffWorkflows } = await loadClientModule(new URL('../ui/src/comfyui-handoff.js', import.meta.url))

const destinations = [
  { id: 'agent-1', kind: 'agent', label: 'Catalog Agent' },
  { id: 'bot-1', kind: 'bot', label: 'Image Bot' },
  { id: 'agent-2', kind: 'agent', label: 'Finance Agent' },
  { id: '["room-1","bot-1"]', kind: 'room', label: 'Creative Team', description: 'Image Bot' },
]

const workflows = [
  { id: 'product-shot', name: 'Product shot', published: true, destinationIds: ['agent-1', 'bot-1', '["room-1","bot-1"]'] },
  { id: 'portrait', name: 'Portrait', published: true, destinationIds: ['agent-2'] },
  { id: 'draft', name: 'Draft', published: false, destinationIds: ['agent-1'] },
  { id: 'unavailable', name: 'Unavailable', published: true, destinationIds: ['missing'] },
]

test('handoff lists only published workflows that have an authorized destination', () => {
  assert.deepEqual(handoffWorkflows(workflows, destinations).map(workflow => workflow.id), ['product-shot', 'portrait'])
  assert.deepEqual(handoffWorkflows(workflows, [{ id: 'bot-1' }]).map(workflow => workflow.id), ['product-shot'])
  assert.deepEqual(handoffWorkflows([{ ...workflows[0], id: null }], destinations), [])
})

test('handoff restricts destination choices to the selected workflow permissions', () => {
  assert.deepEqual(handoffDestinations(workflows[0], destinations).map(destination => destination.id), ['agent-1', 'bot-1', '["room-1","bot-1"]'])
  assert.deepEqual(handoffDestinations(workflows[1], destinations).map(destination => destination.id), ['agent-2'])
  assert.deepEqual(handoffDestinations(null, destinations), [])
})

test('dialog selects the matching workflow and continues only to its selected authorized conversation', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.appendChild(node)
  const root = createRoot(node)
  const handoffs = []
  const workflow = { ...workflows[0], sourcePath: '/workflows/Product shot.json' }
  const render = () => act(async () => root.render(h(ComfyHandoffDialog, {
    workflowPath: workflow.sourcePath,
    workflows: [workflow],
    destinations: destinations.filter(destination => ['agent-1', 'bot-1', '["room-1","bot-1"]'].includes(destination.id)),
    currentStatus: 'ready',
    onClose() {},
    onContinue: handoff => handoffs.push(handoff),
  })))
  const click = element => act(async () => element.dispatchEvent(new window.Event('click')))
  try {
    await render()
    await act(async () => {})
    const dialog = document.querySelector('[data-comfy-handoff-dialog]')
    assert.ok(dialog)
    const radios = [...dialog.querySelectorAll('[role="radio"]')]
    assert.equal(radios.find(row => row.getAttribute('aria-checked') === 'true')?.textContent.includes('Product shot'), true)
    assert.equal(radios.find(row => row.textContent.includes('Creative Team'))?.textContent.includes('Group chat'), true)
    const destination = radios.find(row => row.textContent.includes('Image Bot'))
    assert.ok(destination)
    const continueButton = [...dialog.querySelectorAll('button')].find(button => button.textContent.includes('Continue in chat'))
    assert.equal(continueButton.disabled, true)

    await click(destination)
    assert.equal(continueButton.disabled, false)
    await click(continueButton)
    assert.equal(handoffs.length, 1)
    assert.equal(handoffs[0].workflow.id, workflow.id)
    assert.equal(handoffs[0].destination.id, 'bot-1')
    assert.equal(handoffs[0].request, '')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
