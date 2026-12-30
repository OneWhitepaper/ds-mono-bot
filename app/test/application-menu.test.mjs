import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applicationMenus, popupApplicationMenu } from '../src/application-menu.mjs'

const text = { menuClose: 'Close', menuReload: 'Reload', quit: 'Quit' }

test('title bar menus reuse close and reload surface handlers and retain native edit commands', () => {
  const calls = []
  const window = {}
  const menus = applicationMenus({
    text, platform: 'win32',
    close: win => calls.push(['close', win]),
    reload: win => calls.push(['reload', win]),
    quit: () => calls.push(['quit']),
  })
  menus.file.submenu[0].click(null, window)
  menus.view.submenu[0].click(null, window)
  menus.file.submenu.at(-1).click()
  assert.deepEqual(calls, [['close', window], ['reload', window], ['quit']])
  assert.equal(menus.edit.role, 'editMenu')
  assert.ok(menus.view.submenu.some(item => item.role === 'togglefullscreen'))
  assert.ok(menus.view.submenu.some(item => item.role === 'resetZoom'))
  assert.equal(menus.help.submenu[0].role, 'about')
  const mac = applicationMenus({ text, platform: 'darwin' })
  assert.equal(mac.file.submenu.length, 1)
})

test('native menu positioning follows renderer zoom and resolves after the menu closes', async () => {
  const file = { role: 'fileMenu' }
  const window = { getContentSize: () => [800, 600], webContents: { getZoomFactor: () => 1.25 } }
  let popup
  const Menu = {
    buildFromTemplate(template) {
      assert.deepEqual(template, [file])
      return { items: [{ submenu: { popup: options => { popup = options } } }] }
    },
  }
  let closed = false
  const done = popupApplicationMenu({ Menu, window, menus: { file }, id: 'file', rect: { x: 32, y: 36 } })
    .then(() => { closed = true })
  assert.equal(popup.window, window)
  assert.equal(popup.x, 40)
  assert.equal(popup.y, 45)
  await Promise.resolve()
  assert.equal(closed, false)
  popup.callback()
  await done
  assert.equal(closed, true)
  const edge = popupApplicationMenu({ Menu, window, menus: { file }, id: 'file', rect: { x: -20, y: 900 } })
  assert.equal(popup.x, 0)
  assert.equal(popup.y, 600)
  popup.callback()
  await edge
})

test('menu requests reject missing menus and invalid coordinates before opening a native popup', () => {
  const menus = { file: {} }
  for (const request of [
    { id: 'missing', rect: { x: 0, y: 36 } },
    { id: '__proto__', rect: { x: 0, y: 36 } },
    { id: 'file', rect: null },
    { id: 'file', rect: { x: NaN, y: 36 } },
    { id: 'file', rect: { x: 0, y: Infinity } },
    { id: 'file', rect: { x: '0', y: 36 } },
  ]) {
    assert.throws(() => popupApplicationMenu({ menus, ...request }), /Invalid application menu/u)
  }
})
