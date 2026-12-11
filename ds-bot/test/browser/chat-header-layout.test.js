import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { MODEL_CSS } from '../../src/client/model-menu.js'
import { SHELL_CSS } from '../../src/client/styles.js'

test('the model and capabilities controls fit beside the title when a right pane narrows chat', async t => {
  const options = { headless: true, executablePath: process.env.BROWSER_EXECUTABLE_PATH }
  let browser
  try {
    browser = await chromium.launch(options)
  } catch (error) {
    if (options.executablePath) throw error
    try {
      browser = await chromium.launch({ channel: 'chrome', headless: true })
    } catch {
      if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
        t.skip('Chromium or Chrome is required')
        return
      }
      throw error
    }
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1414, height: 900 } })
    await page.setContent(`<!doctype html><style>${SHELL_CSS}${MODEL_CSS}body{margin:0}</style>
      <main style="margin-left:280px">
        <div class="bt-head" data-model>
          <div class="bt-head-title"><div class="bt-island">Chief · 资料库</div></div>
          <div class="bt-head-tools">
            <button class="bt-icon-btn" aria-label="Current capabilities">▦</button>
            <button class="bt-model-trigger" data-compact aria-label="Model">
              <span class="bt-model-mark">M</span>
              <span class="bt-model-copy"><span class="bt-model-name">Model with a long name</span></span>
              <span class="bt-model-effort-current">思考强度设置得非常高</span>
              <svg class="bt-model-caret" width="12" height="12"></svg>
            </button>
          </div>
        </div>
      </main>`)

    for (const { reserve, open } of [{ reserve: 0, open: false }, { reserve: 400, open: false }, { reserve: 714, open: true }, { reserve: 0, open: true }]) {
      const layout = await page.evaluate(({ reserve, open }) => {
        document.querySelector('main').style.marginRight = reserve + 'px'
        document.querySelector('.bt-island').toggleAttribute('data-open', open)
        const box = selector => document.querySelector(selector).getBoundingClientRect()
        const capability = box('.bt-icon-btn')
        const model = box('.bt-model-trigger')
        const mark = box('.bt-model-mark')
        const effort = box('.bt-model-effort-current')
        return {
          capabilityWidth: capability.width, modelWidth: model.width,
          separatesControls: capability.right < model.left,
          clearsTitle: box('.bt-head-title').right < capability.left,
          containsLabel: effort.width > 0 && mark.left >= model.left && effort.right <= model.right,
          showsModelName: getComputedStyle(document.querySelector('.bt-model-copy')).display !== 'none',
        }
      }, { reserve, open })
      assert.equal(layout.capabilityWidth, 28)
      assert.ok(layout.modelWidth >= 36)
      assert.ok(layout.separatesControls && layout.clearsTitle && layout.containsLabel)
      assert.equal(layout.showsModelName, reserve === 0 && !open)
    }
  } finally {
    await browser.close()
  }
})
