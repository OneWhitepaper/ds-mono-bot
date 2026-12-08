import assert from 'node:assert/strict'
import { test } from 'node:test'
import { act, createElement as h, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'
import { loadClientModule } from './helpers/client-module.mjs'

const { PopoverMenu } = await loadClientModule(new URL('../../ds-bot/src/client/ui/popover.js', import.meta.url))

test('popover waits for an explicit target and keeps local state across layout changes', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const mount = document.createElement('div')
  const slot = document.createElement('div')
  document.body.appendChild(mount)
  document.body.appendChild(slot)
  const root = createRoot(mount)
  function Detail() {
    const [count, setCount] = useState(0)
    return h('button', { onClick: () => setCount(value => value + 1) }, String(count))
  }
  const render = (target, place = { top: 40 }) => act(async () => root.render(h('div', null,
    h(PopoverMenu, { id: 'default-popover', place: { top: 40 } }, 'Default'),
    h(PopoverMenu, { id: 'targeted-popover', place, portalTarget: target }, h(Detail)))))
  try {
    await render(null)
    assert.equal(document.querySelector('#default-popover').parentNode, document.body)
    assert.equal(document.querySelector('#targeted-popover'), null)
    await render(slot)
    const popover = document.querySelector('#targeted-popover')
    assert.equal(popover.parentNode, slot)
    const button = popover.querySelector('button')
    await act(async () => button.dispatchEvent(new window.Event('click')))
    assert.equal(button.textContent, '1')

    await render(slot, {})
    assert.equal(document.querySelector('#targeted-popover'), popover)
    assert.equal(popover.querySelector('button').textContent, '1')
  } finally {
    await act(async () => root.unmount())
    mount.remove()
    slot.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
