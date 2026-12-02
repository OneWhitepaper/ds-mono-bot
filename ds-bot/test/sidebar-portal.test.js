import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React, { act, createElement as h, useState } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')
const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function sidebarFixture({ platform = 'macos', titlebar = true, initialPref = 'open' } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><main data-bt-center></main></body>', { url: 'http://localhost', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  if (titlebar) document.documentElement.setAttribute('data-windows-titlebar', '')
  document.body.dataset.btOs = platform
  document.body.dataset.btEffects = 'off'
  const globals = {
    window, document, Element: window.Element, Node: window.Node,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const module = { exports: {} }
  const primitives = new Proxy({}, { get: () => () => null })
  runInNewContext(outputFiles[0].text, {
    ...globals, module, exports: module.exports, performance, setTimeout, clearTimeout,
    require: name => name === 'react' ? React : name === 'react-dom' ? { createPortal } : primitives,
  })
  const { TeamSidebar } = module.exports
  const roster = { bots: [], rooms: [], agents: [], sections: [], byId: {}, roomsById: {}, ready: true }
  const ui = { unread: {} }
  const sessions = { ids: [], byId: {} }
  function Harness() {
    const [pref, setPref] = useState(initialPref)
    return h(TeamSidebar, {
      wide: pref === 'open',
      useRoster: pick => pick(roster), useUi: pick => pick(ui), useRegistry: pick => pick({}),
      useSessions: pick => pick(sessions), useUpdate: pick => pick({}),
      useSidebarPref: pick => pick(pref),
      actions: { toggleLeftHidden: () => setPref(value => value === 'hidden' ? 'open' : 'hidden') },
    })
  }
  const root = createRoot(document.querySelector('#root'))
  act(() => root.render(h(Harness)))
  return {
    document,
    click(node) { act(() => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))) },
    dispose() {
      act(() => root.unmount())
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
      window.close()
    },
  }
}

function assertColumnBeforeToggle(document) {
  const column = document.querySelector('.bt-leftcol')
  const toggle = document.querySelector('.bt-title-toggle')
  assert.ok(column, 'the expanded sidebar exists')
  assert.ok(toggle, 'the caption toggle exists')
  assert.equal(column.parentElement, document.body, 'the column has no extra portal wrapper')
  assert.equal(toggle.parentElement, document.body, 'the caption toggle has no extra portal wrapper')
  // Electron collects app-region rectangles in DOM order; the caption no-drag
  // control must follow the sidebar's drag band, even after the column remounts.
  assert.ok(column.compareDocumentPosition(toggle) & document.defaultView.Node.DOCUMENT_POSITION_FOLLOWING,
    'the caption no-drag toggle must follow the sidebar drag region in the actual DOM')
  assert.equal(toggle.getAttribute('aria-label'), 'Collapse sidebar')
  return toggle
}

for (const platform of ['macos', 'windows']) {
  for (const initialPref of ['open', 'hidden']) {
    test(`caption toggle follows the sidebar drag region across repeated remounts (${platform}, starts ${initialPref})`, () => {
      const fixture = sidebarFixture({ platform, initialPref })
      const { document } = fixture
      try {
        if (initialPref === 'hidden') {
          assert.equal(document.querySelector('.bt-leftcol'), null)
          const opener = document.querySelector('.bt-title-toggle')
          assert.equal(opener.getAttribute('aria-label'), 'Expand sidebar')
          fixture.click(opener)
        }
        for (let cycle = 0; cycle < 2; cycle += 1) {
          const toggle = assertColumnBeforeToggle(document)
          fixture.click(toggle)
          assert.equal(document.querySelector('.bt-leftcol'), null, 'the exit finishes and unmounts the sidebar')
          const opener = document.querySelector('.bt-title-toggle')
          assert.equal(opener, toggle, 'the caption control remains mounted while the sidebar is hidden')
          assert.equal(opener.getAttribute('aria-label'), 'Expand sidebar')
          assert.equal(opener.getAttribute('data-left'), 'hidden')
          fixture.click(opener)
        }
        assertColumnBeforeToggle(document)
      } finally { fixture.dispose() }
    })
  }
}

test('without a caption band the sidebar hides and exposes an accessible floating opener', () => {
  const fixture = sidebarFixture({ titlebar: false })
  const { document } = fixture
  try {
    for (let cycle = 0; cycle < 2; cycle += 1) {
      assert.equal(document.querySelector('.bt-title-toggle'), null)
      const collapse = document.querySelector('.bt-side-collapse')
      assert.equal(collapse.getAttribute('aria-label'), 'Collapse sidebar')
      fixture.click(collapse)
      assert.equal(document.querySelector('.bt-leftcol'), null)
      const opener = document.querySelector('.bt-title-toggle')
      assert.equal(opener.getAttribute('aria-label'), 'Expand sidebar')
      assert.equal(opener.parentElement, document.body)
      fixture.click(opener)
      assert.equal(document.querySelector('.bt-leftcol').parentElement, document.body)
    }
  } finally { fixture.dispose() }
})
