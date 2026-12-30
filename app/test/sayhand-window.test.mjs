import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSayHandWindow } from '../src/sayhand-window.mjs'

const box = { x: 80, y: 40, width: 440, height: 672 }

function fixture() {
  const handle = Buffer.alloc(8)
  handle.writeBigUInt64LE(12n)
  const window = {
    isDestroyed: () => false,
    getNativeWindowHandle: () => handle,
    webContents: { getZoomFactor: () => 1.2 },
  }
  const state = { pid: 99, parent: null, settings: 42n, style: 0x10ca0000, moves: [], posts: [] }
  const api = {
    find(parent, after, name) {
      if (name === 'sayhand tray') return 27n
      if (name === 'sayhand settings' && parent === state.parent) return state.settings
    },
    owner(hwnd, id) { id[0] = state.pid; return true },
    post(hwnd, message) { state.posts.push([hwnd, message]); return true },
    style: () => state.style,
    setStyle(hwnd, key, value) {
      const previous = state.style
      state.style = value
      return previous
    },
    parent: () => state.parent,
    setParent(hwnd, parent) { state.parent = parent },
    dpi: () => 120,
    bounds(hwnd, rect) { rect.set([150, 50, 720, 915]); return true },
    client(hwnd, rect) { rect.set([0, 0, 1100, 900]); return true },
    position(hwnd, after, x, y, width, height) {
      state.moves.push([x, y, width, height])
      state.style |= 0x10000000
      return true
    },
    show(hwnd, command) { if (!command) state.style &= ~0x10000000 },
    region: (...rect) => rect,
    clip(hwnd, region) { state.crop = region; return true },
  }
  const panel = createSayHandWindow({ pid: state.pid, window: () => window }, api)
  return { panel, api, state }
}

test('SayHand leaves an independent tray and any subsequently reused window handle alone', () => {
  const { state, panel } = fixture()
  state.pid = 101
  assert.equal(panel.ready(), false)
  assert.equal(panel.open(), false)
  assert.equal(panel.quit(), false)
  assert.equal(panel.place(box), 'waiting')
  assert.equal(state.parent, null)
  state.pid = 99
  assert.equal(panel.place(box), 'embedded')
  state.pid = 101
  panel.hide()
  panel.dismiss()
  assert.deepEqual(state.posts, [])
  assert.ok(state.style & 0x10000000)
})

test('SayHand maps CSS coordinates through zoom and DPI and clips to both scrollport and window', () => {
  const { state, panel } = fixture()
  assert.equal(panel.ready(), true)
  assert.equal(panel.open(), true)
  assert.equal(panel.place(box), 'embedded')
  assert.equal(state.parent, 12n)
  assert.equal(state.style, 0x50000000)
  assert.deepEqual(state.moves[0], [120, 60, 660, 1008])
  assert.deepEqual(state.crop, [0, 0, 660, 840])
  const scrolled = { ...box, y: -160, clip: { ...box, height: 380 } }
  panel.place(scrolled)
  panel.place(scrolled)
  assert.deepEqual(state.crop, [0, 300, 660, 870])
  assert.equal(state.moves.length, 2)
  panel.hide()
  assert.equal(state.style & 0x10000000, 0)
  panel.place(scrolled)
  assert.ok(state.style & 0x10000000)
  panel.dismiss()
  assert.equal(panel.quit(), true)
  assert.deepEqual(state.posts, [[27n, 0x8002], [42n, 6], [42n, 16], [27n, 0x8004]])
})

test('SayHand detects completion of the native settings wizard and restores the standalone frame on failure', () => {
  const { state, panel, api } = fixture()
  state.style = 0xca0000
  assert.equal(panel.place(box), 'waiting')
  state.style = 0x10ca0000
  assert.equal(panel.place(box), 'embedded')
  state.settings = null
  assert.equal(panel.place(box), 'closed')
  state.settings = 57n
  state.parent = null
  state.style = 0x10ca0000
  api.region = () => null
  assert.equal(panel.place(box), 'external')
  assert.equal(state.parent, null)
  assert.equal(state.style, 0x10ca0000)
  assert.deepEqual(state.moves.at(-1), [150, 50, 570, 865])
})
