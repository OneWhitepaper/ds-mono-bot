// Run on Windows after refreshing the local plugin and building the desktop renderer.
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DICTIONARY } from '../../ds-bot/src/client/i18n.js'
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
  await window.evaluate(win => {
    win.unmaximize()
    win.setSize(640, 590)
  })
  await page.waitForFunction(() => window.innerWidth === 640 && navigator.windowControlsOverlay.visible)
  await page.locator('.bt-head button.bt-pill[aria-expanded="false"]').click()
  await page.locator('.bt-drawer-top [data-info-row="more"]').getByRole('button').click()
  await page.getByRole('menuitem', { name: startPageName }).click()
  await page.getByRole('navigation', { name: startPageName }).getByRole('button', { name: localizedLabel('Files') }).click()
  await page.locator('.dsb-ft').waitFor()

  await page.keyboard.press('Escape')
  const history = page.locator('.dsb-history-buttons')
  const back = history.getByRole('button', { name: localizedLabel('Back in history') })
  const forward = history.getByRole('button', { name: localizedLabel('Forward in history') })
  const inbox = page.locator('.dsb-inbox-page')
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
  await page.keyboard.press('Control+Shift+M')
  const agent = page.locator('.dsb-frame[data-surface="agent"]')
  const toolbar = agent.locator('.dsb-head-classic .dsb-classic-bar-tools')
  const files = toolbar.getByRole('button', { name: localizedLabel('Toggle right panel') })
  await files.waitFor()
  await back.click()
  await inbox.waitFor()
  await forward.click()
  await files.waitFor()

  async function checkAgentToolbar() {
    const { gap, spacing } = await history.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const overlay = navigator.windowControlsOverlay
      const fullscreen = document.documentElement.hasAttribute('data-fullscreen')
      const safeRight = overlay.visible && !fullscreen ? overlay.getTitlebarAreaRect().right : innerWidth
      const column = node.closest('.dsb-main')
      const nav = node.getBoundingClientRect()
      const toolbarRect = column.querySelector('.dsb-classic-bar-tools').getBoundingClientRect()
      return {
        gap: Math.min(safeRight, column.getBoundingClientRect().right) - nav.right,
        spacing: nav.left - toolbarRect.right,
      }
    })
    assert.ok(gap >= 8 && gap <= 24, `History buttons should clear the caption or panel edge by one gutter, got ${gap}px`)
    assert.ok(spacing >= 6, `Agent toolbar should clear the history buttons, got ${spacing}px`)
  }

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

  await window.evaluate(win => { win.setSize(640, 590) })
  await page.waitForFunction(() => window.innerWidth === 640)
  await checkAgentToolbar()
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
  console.log('Windows Back and Forward, Bot navigation and Agent toolbar passed with Files open and closed, narrow, maximized and fullscreen')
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
