import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { AvatarEditor } from '../src/client/bot-settings.js'

const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(import.meta.dirname, '../dev/harness'), 'package.json'))('jsdom')
const model = { source: 'cloud', model: 'cloud-image' }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const cropped = 'data:image/webp;base64,YXZhdGFy'
const bot = { id: 'bot-sparrow', name: 'Sparrow', role: 'Research', avatar: { shape: 'momo-cat', image: 'data:image/webp;base64,b2xk' } }
const shown = (document, label) => [...document.querySelectorAll('button')].find(button => button.textContent === label)
const click = async (document, label) => {
  const button = shown(document, label)
  assert.ok(button, `missing button ${label}`)
  await act(async () => { button.click() })
}

async function fixture(t, value = bot, extra = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const win = dom.window
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  let crops = 0
  win.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => { crops++ } })
  win.HTMLCanvasElement.prototype.toDataURL = () => cropped
  const browser = { window: win, document: win.document, Element: win.Element, HTMLElement: win.HTMLElement, Node: win.Node,
    getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win), dsBotApp: {}, IS_REACT_ACT_ENVIRONMENT: true,
    createImageBitmap: async blob => { assert.equal(blob.type, 'image/png'); return { width: 1, height: 1, close() {} } } }
  const previous = Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  for (const [key, item] of Object.entries(browser)) Object.defineProperty(globalThis, key, { configurable: true, value: item })
  const root = createRoot(win.document.querySelector('#root'))
  const requests = [], saved = []
  const actions = {
    imageGeneration: async () => ({ enabled: true, selection: model, cloud: { status: 'ready', models: [{ id: model.model, name: 'Cloud image' }] } }),
    generateAvatar: async (body, signal) => { requests.push({ body, signal }); return { mime: 'image/png', data: png } },
    updateBot: async (id, patch) => { saved.push({ id, patch }) },
    ...extra.actions,
  }
  t.after(async () => {
    await act(() => { root.unmount() })
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    win.close()
  })
  await act(() => { root.render(h(AvatarEditor, { bot: value, actions, run: action => action, onClose: () => {}, ...extra.props })) })
  return { document: win.document, requests, saved, crops: () => crops }
}

test('Bot avatar generation shows the selected provider, previews the existing crop, and only saves on explicit use', async t => {
  const f = await fixture(t)
  await click(f.document, 'Generate avatar')
  const dialog = f.document.querySelector('[aria-modal=true]')
  assert.ok(dialog?.textContent.includes('MoMo Cloud · Cloud image'))
  assert.match(dialog.textContent, /may be charged/i)
  assert.equal(f.requests.length, 0)
  assert.equal(f.saved.length, 0)
  await click(f.document, 'Generate one image')
  assert.deepEqual(f.requests.map(({ body }) => body), [{ ...model, botId: bot.id, direction: '', confirmed: true }])
  assert.equal(f.crops(), 1)
  assert.equal(dialog.querySelector('img').getAttribute('src'), cropped)
  assert.equal(f.saved.length, 0)
  await click(f.document, 'Use this avatar')
  assert.deepEqual(f.saved, [{ id: bot.id, patch: { avatar: { shape: 'momo-cat', image: cropped } } }])
})

test('room avatars retain their existing upload and library choices', async t => {
  const f = await fixture(t, null, { props: { room: { id: 'room' } } })
  assert.equal(shown(f.document, 'Generate avatar'), undefined)
  assert.ok(shown(f.document, 'Upload'))
  assert.ok(shown(f.document, 'Library'))
})

test('dismissing the avatar generator aborts a pending request and never applies its late result', async t => {
  let resolve
  let signal
  const response = new Promise(done => { resolve = done })
  const f = await fixture(t, bot, { actions: {
    generateAvatar: async (_request, activeSignal) => { signal = activeSignal; return response },
  } })
  await click(f.document, 'Generate avatar')
  await click(f.document, 'Generate one image')
  assert.equal(shown(f.document, 'Generate one image').disabled, true)
  assert.equal(signal.aborted, false)
  await click(f.document, 'Cancel')
  assert.equal(signal.aborted, true)
  await act(async () => { resolve({ mime: 'image/png', data: png }) })
  assert.equal(f.crops(), 0)
  assert.equal(f.saved.length, 0)
})
