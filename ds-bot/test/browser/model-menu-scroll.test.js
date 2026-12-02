import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { CreateBot } from './src/client/create-bot.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'
      import { MODEL_CSS } from './src/client/model-menu.js'
      import { AGENT_CARDS_CSS } from './src/client/agent-cards.js'
      const route = 'local-claude-code'
      const models = [
        { id: 'default', name: 'CLI default' },
        { id: 'opus', name: 'Opus', resolvedModel: 'claude-opus-5-5' },
        { id: 'sonnet', name: 'Sonnet' },
        { id: 'haiku', name: 'Haiku' },
        { id: 'claude-fable-5-2', name: 'Fable 5.2' },
      ]
      window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: {
        detected: [
          { route, name: 'Claude Code', signedIn: true },
          { route: 'local-codex-cli', name: 'Codex CLI', signedIn: true },
          { route: 'local-gemini-cli', name: 'Gemini CLI', signedIn: true },
          { route: 'local-cursor-cli', name: 'Cursor CLI', signedIn: true },
          { route: 'local-copilot-cli', name: 'Copilot CLI', signedIn: true },
        ], profiles: [], custom: [],
      } }) })
      const actions = { agentModels: async () => ({ items: models }) }
      const style = document.createElement('style')
      style.textContent = [botOwnCss(SHELL_CSS), MODEL_CSS, AGENT_CARDS_CSS,
        'body{margin:0} .bt-pane{left:260px}',
      ].join('\\n')
      document.head.appendChild(style)
      createRoot(document.getElementById('root')).render(h('div', { className: 'bt-pane' },
        h(CreateBot, { roster: { bots: [], rooms: [], prefs: {}, models: [] }, actions, onBack() {}, onCreated() {} })))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('a bottom-of-form model picker stays open for search and selection without scrolling its form', async t => {
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) })
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch {
      if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return }
      throw error
    }
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await page.setContent('<!doctype html><title>MoMo model menu fixture</title><div id="root"></div>')
      await page.addScriptTag({ content: outputFiles[0].text })
      await page.getByRole('button', { name: 'Local agent', exact: true }).click()
      await page.locator('.bt-cli-pick').filter({ hasText: 'Claude Code' }).click()
      const trigger = page.locator('.bt-create .bt-model-trigger')
      await trigger.click()
      const fable = page.locator('[role="menuitemradio"][aria-description="local-claude-code/claude-fable-5-2"]')
      await fable.focus({ timeout: 3000 })
      await page.keyboard.press('Enter')
      assert.match(await trigger.innerText(), /Fable 5.2/)
      await trigger.click()
      const formTop = await page.locator('.bt-create-body').evaluate(node => node.scrollTop)
      const search = page.getByRole('searchbox', { name: 'Search models' })
      await search.fill('fable', { timeout: 3000 })
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
      assert.equal(await page.locator('.bt-create-body').evaluate(node => node.scrollTop), formTop)
      assert.equal(await fable.getAttribute('aria-checked'), 'true')
      const box = await page.locator('.bt-create-body').boundingBox()
      await page.mouse.move(box.x + box.width - 24, box.y + 80)
      await page.mouse.wheel(0, -80)
      await page.waitForFunction(before => document.querySelector('.bt-create-body').scrollTop !== before, formTop, { timeout: 3000 })
      await page.waitForFunction(() => document.querySelector('.bt-model-trigger').getAttribute('aria-expanded') === 'false', null, { timeout: 3000 })
      assert.deepEqual(errors, [])
    } catch (error) {
      const report = await page.evaluate(() => ({ boxes: [...document.querySelectorAll('.bt-pane,.bt-create,.bt-create-body,.bt-create-card')].map(node => ({
        className: node.className, height: node.getBoundingClientRect().height, clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight, scrollTop: node.scrollTop, minHeight: getComputedStyle(node).minHeight,
      })) }))
      t.diagnostic(JSON.stringify(report))
      throw error
    } finally { await page.close() }
  } finally { await browser.close() }
})
