// Run on Windows after refreshing the local plugin and building the desktop renderer.
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DICTIONARY } from '../../ds-bot/src/client/i18n.js'
import { themesOf } from '../../ds-bot/src/client/themes.js'
import { MOMO_DESKTOP_THEME } from '../src/desktop-theme.mjs'
import { materialOf } from '../src/window-frame.mjs'
import '../../ds-bot/src/client/locales/all.js'

assert.equal(process.platform, 'win32', 'Run this check on Windows')
const appDir = join(import.meta.dirname, '..')
const pluginDir = join(appDir, '..', 'ds-bot')
const electron = createRequire(import.meta.url)('electron')
const { _electron } = createRequire(join(pluginDir, 'package.json'))('playwright-core')
const work = await mkdtemp(join(tmpdir(), 'momo-window-check-'))
const env = {
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.SystemRoot,
  PATH: process.env.PATH,
  HOME: join(work, 'home'),
  USERPROFILE: join(work, 'home'),
  APPDATA: join(work, 'appdata'),
  LOCALAPPDATA: join(work, 'appdata'),
  TEMP: join(work, 'tmp'),
  TMP: join(work, 'tmp'),
  DSH_HOME: join(work, 'source'),
  DS_BOT_HOME: join(work, 'data'),
  DS_BOT_SHELL_DATA: join(work, 'shell'),
  DS_BOT_WORKSPACE: join(work, 'workspace'),
  DS_BOT_TELEMETRY_DISABLED: '1',
  DSH_TELEMETRY_DISABLED: '1',
  DEEPSEEK_API_KEY: 'mock-key',
  MOCK_PORT: '0',
  MOCK_LOG: join(work, 'mock.jsonl'),
}

function localizedLabel(key) {
  const names = new Set([key, ...Object.values(DICTIONARY).map(dict => dict[key]).filter(Boolean)])
  return new RegExp(`^(?:${Array.from(names, RegExp.escape).join('|')})$`, 'u')
}

function within(operation, ms, message) {
  return Promise.race([
    operation,
    sleep(ms, undefined, { ref: false }).then(() => { throw new Error(message) }),
  ])
}

const running = child => child?.exitCode === null && child.signalCode === null

async function stop(child, label, tree = false) {
  if (!running(child)) return
  const exited = once(child, 'exit')
  try {
    if (tree) {
      const taskkill = join(env.SystemRoot, 'System32', 'taskkill.exe')
      const result = spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], {
        env, stdio: 'ignore', timeout: 5_000, windowsHide: true,
      })
      if (result.status !== 0) child.kill()
    } else {
      child.kill()
    }
    await within(exited, 5_000, `${label} did not exit`)
  } finally {
    if (child.connected) child.disconnect()
    for (const stream of child.stdio) stream?.destroy()
    child.unref()
  }
}

let mock
let app
let child
let closing
const closeElectron = () => (closing ??= within(app.close(), 10_000, 'Electron did not shut down in time'))
try {
  await Promise.all(['home', 'appdata', 'tmp', 'source', 'data', 'shell', 'workspace'].map(dir => mkdir(join(work, dir))))
  mock = fork(join(pluginDir, 'dev', 'mock-llm.mjs'), { cwd: work, env, silent: true, execArgv: [] })
  mock.stderr.resume()
  const mockReady = new Promise((resolve, reject) => {
    let pending = ''
    mock.stdout.setEncoding('utf8')
    mock.stdout.on('data', function read(chunk) {
      pending += chunk
      const match = pending.match(/127\.0\.0\.1:(\d+)\/v1/u)
      if (match) {
        mock.stdout.off('data', read)
        mock.stdout.resume()
        resolve(Number(match[1]))
      }
    })
    mock.once('error', reject)
    mock.once('exit', () => reject(new Error('Mock model stopped before listening')))
  })
  const mockPort = await within(mockReady, 10_000, 'Mock model did not listen')
  env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${mockPort}/v1`
  app = await _electron.launch({ executablePath: electron, args: [appDir], cwd: appDir, env })
  child = app.process()

  const startPageName = localizedLabel('Start page')
  const deadline = Date.now() + 85_000
  let page
  while (Date.now() < deadline && !page) {
    page = app.windows().find(candidate => /^http:\/\/127\.0\.0\.1:\d+\//u.test(candidate.url()))
    if (!page) await sleep(300)
  }
  assert.ok(page, 'MoMo desktop document was unavailable')
  page.setDefaultTimeout(10_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  await page.locator('.dsb-frame[data-surface="bot"]').waitFor()
  await page.waitForFunction(() => navigator.windowControlsOverlay?.visible === true)

  const window = await app.browserWindow(page)
  await within((async () => {
    while (!await window.evaluate(win => win.isVisible())) await sleep(100)
  })(), 10_000, 'Main window did not become visible')
  await app.evaluate(({ ipcMain }) => {
    globalThis.captionColorChecks = []
    ipcMain.on('ds-bot:caption-colors', (_event, color, symbolColor) => {
      globalThis.captionColorChecks.push({ color, symbolColor })
    })
  })
  await window.evaluate(win => { win.setSize(1320, 860) })
  await page.keyboard.press('Control+,')
  await page.locator('.bt-tour-skip').click()
  await page.locator('.bt-settings-nav').getByRole('button', { name: localizedLabel('Appearance') }).click()
  await page.locator('.bt-look-themes').waitFor()
  const colorMode = page.getByRole('group', { name: localizedLabel('Color mode') })
  const themes = { ...themesOf({}), deepseek: MOMO_DESKTOP_THEME }
  async function checkCaptionSymbols(hex) {
    const expected = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16))
    await within((async () => {
      while (true) {
        const caption = await app.evaluate(() => globalThis.captionColorChecks.at(-1))
        const rgb = caption?.symbolColor.match(/\d+/gu)?.map(Number)
        if (caption?.color === '#00000000' && rgb?.every((value, index) => Math.abs(value - expected[index]) <= 1)) return
        await sleep(50)
      }
    })(), 5_000, `Native title bar should show the page background and use ${hex} symbols`)
  }
  for (const id of ['paper', 'mono', 'moonlight', 'fei', 'deepseek']) {
    const theme = themes[id]
    await page.locator('.bt-look-themes').getByRole('button', { name: localizedLabel(theme.label) }).click()
    for (const [mode, label] of [['light', 'Light mode'], ['dark', 'Dark mode']]) {
      await colorMode.getByRole('button', { name: localizedLabel(label) }).click()
      await page.waitForFunction(({ id, dark }) => document.body.dataset.btTheme === id && document.body.hasAttribute('data-ds-dark-theme') === dark, { id, dark: mode === 'dark' })
      await checkCaptionSymbols(theme[mode].text)
    }
  }
  await colorMode.getByRole('button', { name: localizedLabel('System') }).click()
  for (const mode of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: mode })
    await page.waitForFunction(dark => document.body.hasAttribute('data-ds-dark-theme') === dark, mode === 'dark')
    await checkCaptionSymbols(themes.deepseek[mode].text)
  }
  await page.emulateMedia({ colorScheme: null })
  const materialToggle = page.getByRole('switch', { name: localizedLabel('Window material') })
  await materialToggle.click()
  await page.locator('body[data-bt-material="off"]').waitFor({ state: 'attached' })
  assert.notEqual(await page.locator('.dsb-titlebar').evaluate(bar => getComputedStyle(bar).backgroundColor), 'rgba(0, 0, 0, 0)', 'Disabling window material should restore the title bar theme fill')
  await materialToggle.click()
  await page.locator('body[data-bt-material="on"]').waitFor({ state: 'attached' })
  if (materialOf(process.platform, release())) {
    assert.equal(await page.locator('.dsb-titlebar').evaluate(bar => getComputedStyle(bar).backgroundColor), 'rgba(0, 0, 0, 0)', 'Title bar and sidebar should share the window material')
  }
  const stylesheet = page.getByRole('textbox', { name: localizedLabel('Your stylesheet') })
  await stylesheet.fill('.dsb-titlebar { color: rgb(100, 150, 200) }')
  await stylesheet.press('Tab')
  await checkCaptionSymbols('#6496c8')
  await stylesheet.fill('')
  await stylesheet.press('Tab')
  await page.locator('.bt-look-kind[data-kind="gradient"]').click()
  await page.locator('body[data-bt-bg]').waitFor({ state: 'attached' })
  await page.keyboard.press('Escape')
  await page.locator('.bt-settings').waitFor({ state: 'hidden' })
  const seam = await app.evaluate(async ({ BrowserWindow, desktopCapturer }) => {
    const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('http://127.0.0.1:'))
    const source = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1320, height: 860 } })).find(source => source.id === win.getMediaSourceId())
    const image = source.thumbnail
    const pixels = image.toBitmap()
    const width = image.getSize().width
    const color = x => [...pixels.subarray((8 * width + x) * 4, (8 * width + x) * 4 + 3)]
    return [color(width - 142), color(width - 134)]
  })
  assert.ok(seam[0].every((value, index) => Math.abs(value - seam[1][index]) <= 4), `Native caption area should continue the title bar gradient, got ${JSON.stringify(seam)}`)
  await page.locator('.dsb-nav-settings .bt-account').click()
  await page.getByRole('menuitem', { name: localizedLabel('Settings') }).click()
  await page.locator('.bt-settings-nav').getByRole('button', { name: localizedLabel('Appearance') }).click()
  await page.locator('.bt-look-kind[data-kind="none"]').click()
  await colorMode.getByRole('button', { name: localizedLabel('Light mode') }).click()
  await page.keyboard.press('Escape')
  await page.locator('.bt-settings').waitFor({ state: 'hidden' })
  await window.evaluate(win => {
    win.unmaximize()
    win.setSize(640, 590)
  })
  await page.waitForFunction(() => window.innerWidth === 640 && navigator.windowControlsOverlay.visible)
  await page.locator('.bt-head button.bt-pill[aria-expanded="false"]').click()
  await page.locator('.bt-panel').getByRole('button', { name: localizedLabel('New tab') }).click()
  await page.getByRole('menuitem', { name: startPageName }).click()
  await page.getByRole('navigation', { name: startPageName }).getByRole('button', { name: localizedLabel('Files') }).click()
  await page.locator('.dsb-ft').waitFor()

  await page.keyboard.press('Escape')
  const history = page.locator('.dsb-history-buttons')
  const back = history.getByRole('button', { name: localizedLabel('Back in history') })
  const forward = history.getByRole('button', { name: localizedLabel('Forward in history') })
  const inbox = page.locator('.dsb-inbox-page')
  async function checkHistoryPosition() {
    const toggle = page.locator('.dsb-titlebar-sidebar')
    await toggle.waitFor()
    const button = await toggle.boundingBox()
    const nav = await history.boundingBox()
    assert.ok(button && nav, 'Sidebar toggle and history buttons should be visible')
    const gap = nav.x - button.x - button.width
    assert.ok(gap >= 3.5 && gap <= 12, `History buttons should follow the sidebar toggle, got ${gap}px`)
    assert.ok(Math.abs(nav.y + nav.height / 2 - button.y - button.height / 2) <= 1, 'Navigation controls should share a center line')
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.dsb-titlebar')
      const rect = bar.getBoundingClientRect()
      const menu = bar.querySelector('.dsb-titlebar-menus').getBoundingClientRect()
      const overlay = navigator.windowControlsOverlay
      const fullscreen = document.documentElement.hasAttribute('data-fullscreen')
      return {
        top: rect.top, bottom: rect.bottom,
        mainTop: document.querySelector('.dsb-main').getBoundingClientRect().top,
        menuRight: menu.right,
        captionHeight: overlay.visible && !fullscreen ? overlay.getTitlebarAreaRect().height : null,
        safeRight: overlay.visible && !fullscreen ? overlay.getTitlebarAreaRect().right : innerWidth,
        region: getComputedStyle(bar).getPropertyValue('app-region'),
        buttons: Array.from(bar.querySelectorAll('button'), button => getComputedStyle(button).getPropertyValue('app-region')),
      }
    })
    assert.equal(layout.top, 0, 'Global title bar should start at the top of the window')
    assert.ok(layout.mainTop >= layout.bottom - 1, `Page content should begin below the title bar, got ${JSON.stringify(layout)}`)
    assert.ok(layout.menuRight <= layout.safeRight - 8, 'Application menus should clear native caption buttons')
    assert.equal(layout.region, 'drag')
    assert.ok(layout.buttons.every(region => region === 'no-drag'), 'Title bar controls should accept native pointer clicks')
    if (layout.captionHeight !== null) {
      assert.ok(Math.abs(layout.bottom - layout.captionHeight) <= 1, `Native and renderer title bar heights should match, got ${JSON.stringify(layout)}`)
    }
  }
  await checkHistoryPosition()
  await app.evaluate(({ Menu }) => {
    globalThis.titlebarMenuChecks = []
    const popup = Menu.prototype.popup
    Menu.prototype.popup = function (options) {
      globalThis.titlebarMenuChecks.push({ x: options.x, y: options.y, count: this.items.length })
      this.once('menu-will-show', () => { setTimeout(() => this.closePopup(options.window), 120) })
      return popup.call(this, options)
    }
  })
  for (const menu of await page.locator('.dsb-titlebar-menu').all()) {
    await menu.click()
    await page.waitForFunction(() => !document.querySelector('.dsb-titlebar-menu[aria-expanded="true"]'))
  }
  const openedMenus = await app.evaluate(() => globalThis.titlebarMenuChecks)
  assert.equal(openedMenus.length, 4)
  assert.ok(openedMenus.every(menu => menu.count > 0 && menu.y >= 28), 'All four menus should open native commands below their title bar buttons')
  assert.equal(await back.isDisabled(), true)
  assert.equal(await forward.isDisabled(), true)
  await page.locator('.dsb-navigation-rail [data-tool="inbox"]').click()
  await inbox.waitFor()
  await back.click()
  await inbox.waitFor({ state: 'hidden' })
  assert.equal(await back.isDisabled(), true)
  await forward.click()
  await inbox.waitFor()
  assert.equal(await forward.isDisabled(), true)

  await window.evaluate(win => { win.setSize(1320, 860) })
  await page.waitForFunction(() => window.innerWidth === 1320)
  await checkHistoryPosition()
  const rail = page.locator('.dsb-navigation-rail')
  const library = page.locator('.dsb-library')
  const plugins = page.locator('.dsb-frame[data-plugin-center-open]')
  await rail.locator('[data-tool="library"]').click()
  await library.waitFor()
  await back.click()
  await inbox.waitFor()
  await forward.click()
  await library.waitFor()
  await rail.locator('[data-tool="plugins"]').click()
  await plugins.waitFor()
  await back.click()
  await library.waitFor()
  await back.click()
  await inbox.waitFor()
  await forward.click()
  await library.waitFor()
  await forward.click()
  await plugins.waitFor()
  await rail.locator('[data-tool="inbox"]').click()
  await inbox.waitFor()
  await page.keyboard.press('Control+Shift+M')
  const agent = page.locator('.dsb-frame[data-surface="agent"]')
  const toolbar = agent.locator('.dsb-head-classic .dsb-classic-bar-tools')
  const files = toolbar.getByRole('button', { name: localizedLabel('Toggle right panel') })
  await files.waitFor()
  await back.click()
  await inbox.waitFor()
  await forward.click()
  await files.waitFor()
  await rail.locator('[data-tool="automations"]').click()
  const automations = rail.locator('[data-tool="automations"][aria-current="page"]')
  await automations.waitFor()
  await rail.locator('[data-tool="library"]').click()
  await library.waitFor()
  await back.click()
  await automations.waitFor()
  await back.click()
  await files.waitFor()
  await forward.click()
  await automations.waitFor()
  await rail.locator('[data-tool="conversations"]').click()
  await files.waitFor()
  assert.equal(await forward.isDisabled(), true)

  async function checkAgentToolbar() {
    await checkHistoryPosition()
    const { gap, spacing, border } = await history.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const column = document.querySelector('.dsb-main')
      const titlebar = node.closest('.dsb-titlebar').getBoundingClientRect()
      const bar = column.querySelector('.dsb-head-classic .dsb-classic-bar')
      const toolbarRect = bar.querySelector('.dsb-classic-bar-tools').getBoundingClientRect()
      return {
        gap: column.getBoundingClientRect().right - toolbarRect.right,
        spacing: bar.getBoundingClientRect().top - titlebar.bottom,
        border: getComputedStyle(bar).borderBottomWidth,
      }
    })
    assert.ok(gap >= 8 && gap <= 24, `Agent toolbar should clear the panel edge by one gutter, got ${gap}px`)
    assert.ok(spacing >= 0, `Agent heading should begin below the title bar, got ${spacing}px`)
    assert.equal(border, '0px', 'Agent toolbar should have no bottom separator')
  }

  await checkAgentToolbar()
  const sidebarToggle = page.locator('.dsb-titlebar-sidebar')
  await sidebarToggle.click()
  await page.waitForFunction(() => document.querySelector('.dsb-main').getBoundingClientRect().left === document.querySelector('.dsb-navigation-rail').getBoundingClientRect().right)
  await checkAgentToolbar()
  await sidebarToggle.click()
  await agent.locator('.dsb-side').waitFor()
  await checkAgentToolbar()
  await files.click()
  await page.locator('.bt-panel .dsb-ft').waitFor()
  await page.waitForFunction(() => document.querySelector('.dsb-main').getBoundingClientRect().right < navigator.windowControlsOverlay.getTitlebarAreaRect().right)
  await checkAgentToolbar()
  await files.click()
  await page.waitForFunction(() => document.querySelector('.dsb-main').getBoundingClientRect().right === innerWidth)
  await checkAgentToolbar()

  const summary = toolbar.locator('.dsb-agent-summary-button')
  await summary.click()
  await toolbar.locator('.dsb-agent-summary-button[aria-expanded="true"]').waitFor()
  await summary.click()
  const browser = toolbar.getByRole('button', { name: localizedLabel('Toggle Bot browser') })
  await browser.click()
  await toolbar.locator('button.dsb-classic-bar-tool[aria-pressed="true"]').waitFor()
  await browser.click()
  await page.locator('.bt-panel').waitFor({ state: 'hidden' })

  await window.evaluate(win => { win.maximize() })
  await checkAgentToolbar()
  await window.evaluate(win => { win.setFullScreen(true) })
  await page.locator('html[data-fullscreen]').waitFor({ state: 'attached' })
  await checkAgentToolbar()
  await window.evaluate(win => { win.setFullScreen(false) })
  await page.locator('html[data-fullscreen]').waitFor({ state: 'detached' })
  await window.evaluate(win => { win.unmaximize() })

  for (const zoom of [0.8, 1.25, 1]) {
    await window.evaluate((win, factor) => { win.webContents.setZoomFactor(factor) }, zoom)
    await checkAgentToolbar()
  }

  await window.evaluate(win => { win.setSize(640, 590) })
  await page.waitForFunction(() => window.innerWidth === 640)
  await checkAgentToolbar()
  assert.equal(await agent.locator('.dsb-side').isVisible(), false, 'Closed Agent drawer should stay hidden behind the tool rail')
  await sidebarToggle.click()
  await agent.locator('.dsb-side').waitFor()
  await page.waitForFunction(() => document.querySelector('.dsb-side').getBoundingClientRect().top >= document.querySelector('.dsb-titlebar').getBoundingClientRect().bottom - 1)
  await sidebarToggle.click()
  await agent.locator('.dsb-side').waitFor({ state: 'hidden' })
  await files.click()
  await page.locator('.bt-panel .dsb-ft').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.bt-panel').waitFor({ state: 'hidden' })
  await window.evaluate(win => { win.setSize(508, 590) })
  await page.waitForFunction(() => window.innerWidth === 508)
  await checkAgentToolbar()
  assert.deepEqual(errors, [])
  await closeElectron()
  assert.equal(child.exitCode, 0, 'Electron did not shut down normally')
  console.log('Windows title bar appearance, five themes, light/dark/system modes, material, custom CSS, gradient, native menus, history and borderless Agent toolbar passed with Files open and closed, narrow, maximized, fullscreen and zoomed')
} finally {
  try {
    const results = await Promise.allSettled([
      running(child) && closeElectron().catch(() => stop(child, 'Electron', true)),
      stop(mock, 'Mock model'),
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}
