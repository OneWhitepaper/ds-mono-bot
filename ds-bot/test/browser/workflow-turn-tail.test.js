import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    contents: "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'",
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: () => ({ createContext: () => ({}) }) })
const { SHELL_CSS, botOwnCss } = module.exports

test('workflow text actions stay on one line with a full click target in both hosts', async t => {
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
    for (const host of ['plugin', 'desktop']) {
      for (const width of [320, 508, 1440]) {
        for (const hasTouch of [false, true]) {
          await t.test(`${host} at ${width}px with ${hasTouch ? 'touch' : 'mouse'}`, async () => {
            const page = await browser.newPage({ viewport: { width, height: 700 }, hasTouch })
            try {
              // Match the shared TurnWorkflow markup under each host's actual shell sheet.
              await page.setContent(`<!doctype html><html><head><style>${host === 'desktop' ? botOwnCss(SHELL_CSS) : SHELL_CSS}</style>
                <style>body{margin:0;font-family:sans-serif}main{padding:16px;min-width:0}</style></head><body><main>
                ${['Save workflow', '保存工作流'].map(label => `<section class="bt-workflow-turn"><button type="button" class="bt-tool bt-workflow-trigger">${label}</button></section>`).join('')}
                </main></body></html>`)
              const controls = await page.locator('.bt-workflow-trigger').evaluateAll(buttons => buttons.map(button => {
                const box = button.getBoundingClientRect()
                const range = document.createRange()
                range.selectNodeContents(button)
                const lines = [...range.getClientRects()]
                const style = getComputedStyle(button)
                button.addEventListener('click', () => { button.dataset.clicked = 'true' })
                return {
                  label: button.textContent, width: box.width, height: box.height,
                  textHeight: range.getBoundingClientRect().height, lineHeight: Number.parseFloat(style.lineHeight),
                  lines: lines.length, overflow: button.scrollWidth > button.clientWidth + 1,
                  textInside: lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1 && line.top >= box.top - 1 && line.bottom <= box.bottom + 1),
                }
              }))
              for (const control of controls) {
                assert.equal(control.lines, 1, JSON.stringify(control))
                assert.ok(control.width >= 28 && control.height >= 28, JSON.stringify(control))
                assert.equal(control.overflow, false, JSON.stringify(control))
                assert.equal(control.textInside, true, JSON.stringify(control))
              }
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
              for (const button of await page.locator('.bt-workflow-trigger').all()) {
                await button.click()
                assert.equal(await button.getAttribute('data-clicked'), 'true')
              }
            } finally { await page.close() }
          })
        }
      }
    }
  } finally { await browser.close() }
})
