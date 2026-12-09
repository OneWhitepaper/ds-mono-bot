import assert from 'node:assert/strict'
import { access, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const workflow = {
  version: 1, summary: 'Prepare report', args: {},
  steps: [
    { id: 'read', kind: 'app', label: 'Read project', app: 'momo-harness', tool: 'read', args: { file_path: 'project.json' } },
    { id: 'read_write', kind: 'file', label: 'Save configuration copy', path: 'project.copy.json', content: { $step: 'read', path: 'text' } },
    { id: 'report', kind: 'file', label: 'Write report', path: 'report.md', content: { $step: 'read', path: 'text' } },
    { id: 'notes', kind: 'file', label: 'Write notes', path: 'notes.md', content: 'Notes' },
  ],
}
const extraSteps = Array.from({ length: 11 }, (_, index) => ({
  id: 'appendix' + (index + 1), kind: 'file', label: 'Write appendix ' + (index + 1),
  path: 'appendix-' + (index + 1) + '.md', content: 'Appendix',
}))

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `import { createElement as h } from 'react';
      import { createRoot } from 'react-dom/client';
      import { WorkflowActivityDock } from './src/client/workflows/activity.js';
      import { WorkflowTurnTail } from './src/client/workflows/turn-tail.js';
      import { indexRoster } from './src/client/sources.js';
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js';
      const sheet = document.createElement('style');
      sheet.textContent = window.qaSession === 'agent-chat' ? botOwnCss(SHELL_CSS) : SHELL_CSS;
      document.head.append(sheet);
      const roster = indexRoster({ bots: [{ id: 'writer', name: 'Writer', sessionId: 'bot-chat' }], agents: [{ id: 'project', sessions: ['agent-chat'] }] });
      const tool = (name, args) => ({ kind: 'tool-result', name, argsRaw: JSON.stringify(args) });
      const complete = (turn, workflowTools) => ({ turn, workflowTools, status: 'closed', start: { seq: turn * 10 }, end: { seq: turn * 10 + 5, data: { reason: { kind: 'completed' } } } });
      const task = complete(1, [tool('read', { file_path: 'project.json' }), tool('write', { file_path: 'report.md', content: 'Report' }), tool('write', { file_path: 'notes.md', content: 'Notes' })]);
      const greeting = complete(2, []);
      const desktop = window.qaSession === 'agent-chat';
      const firstTurn = desktop ? { ...task, workflowTools: undefined } : task;
      let facts = { turns: new Map([[task.turn, firstTurn]]), workflowCaptureTurn: desktop ? task.turn : undefined };
      const listeners = new Set();
      const actions = { turnFacts: () => facts, watchTurns: (_sessionId, notify) => { listeners.add(notify); return () => listeners.delete(notify) } };
      const useRoster = select => select(roster), sessionId = window.qaSession;
      const useTurnTools = desktop ? undefined : turn => facts.turns.get(Number(turn))?.workflowTools?.map(root => ({ root }));
      window.qaTurn = status => {
        facts = { turns: new Map([[task.turn, firstTurn], [greeting.turn, { ...greeting, status }]]), openTurn: status === 'open' ? greeting.turn : undefined };
        for (const notify of listeners) notify();
      };
      const root = createRoot(document.querySelector('#root'));
      window.qaShowSession = show => root.render(show ? h('div', null,
        h('article', { 'aria-label': 'Conversation' }, h(WorkflowTurnTail, { sessionId, turn: task, useRoster, actions, useTurnTools })),
        h('aside', { 'aria-label': 'Composer cards' }, h(WorkflowActivityDock, { sessionId, useRoster, actions, useTurnTools })),
        h('textarea', { 'aria-label': 'Message MoMo' })) : null);
      window.qaShowSession(true);`,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('desktop ComposerArea positions the capture card inside the conversation at desktop and narrow widths', async t => {
  const appDir = fileURLToPath(new URL('../../../app/', import.meta.url))
  try { await access(join(appDir, 'node_modules/react/package.json')) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    t.skip('Install desktop dependencies to verify the layout of ComposerArea')
    return
  }
  const { outputFiles: desktopBundle } = await build({
    stdin: {
      resolveDir: appDir,
      contents: `import { createElement as h, useRef } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ComposerArea } from './ui/src/composer-area.js';
        import { SHELL_CSS, botOwnCss } from '../ds-bot/src/client/styles.js';
        import { WORKFLOW_CSS } from '../ds-bot/src/client/workflows/styles.js';
        const sheet = document.createElement('style');
        sheet.textContent = botOwnCss(SHELL_CSS) + WORKFLOW_CSS;
        document.head.append(sheet);
        const sessionId = 'desktop-workflow-qa';
        const roster = { ready: true, speech: false, bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {}, agentOf: { [sessionId]: 'owner' }, agentsById: { owner: { name: 'MoMo Agent' } } };
        const actions = { speech: () => undefined, noteSent() {}, noteLive() {}, clearQuote() {}, canReferenceChat: () => false, turnFacts: () => ({ turns: new Map([[1, { turn: 1, status: 'closed' }]]), workflowCaptureTurn: 1 }), watchTurns: () => () => {} };
        const hooks = { useRoster: select => select(roster), useUi: select => select({}), useSessions: select => select({ ids: [], byId: {} }), useSessionStatus: select => select(new Map()) };
        function Demo() {
          const composerRootRef = useRef(null), addFilesRef = useRef(null), withdrawRef = useRef(null);
          const insertQuoteRef = useRef(null), insertTextRef = useRef(null), runningRef = useRef(null);
          return h(ComposerArea, { activeSessionId: sessionId, viewedSessionId: sessionId, isClassic: true, name: 'MoMo Agent', actions, hooks, feed: { on: () => () => {} }, composerRootRef, addFilesRef, withdrawRef, insertQuoteRef, insertTextRef, runningRef, onSend() {}, onStop() {}, onWithdraw() {} });
        }
        createRoot(document.querySelector('#composer-root')).render(h(Demo));`,
    },
    alias: { react: join(appDir, 'node_modules/react'), 'react-dom': join(appDir, 'node_modules/react-dom') },
    nodePaths: [join(appDir, 'node_modules')],
    plugins: [{ name: 'desktop-primitives', setup(builder) {
      builder.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: join(appDir, 'ui/src/primitives.js') }))
    } }],
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  })
  const styles = await Promise.all(['app.css', 'composer.css', 'composer-classic.css', 'agent-session-layout.css']
    .map(name => readFile(join(appDir, 'ui/src', name), 'utf8')))
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }) }
  catch (error) {
    if (executablePath) throw error
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const draft = { ...workflow, steps: [...workflow.steps, ...extraSteps] }
  const screenshotDirectory = process.env.WORKFLOW_QA_DIR
  try {
    if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true })
    for (const [width, dark] of [[1100, true], [320, false]]) {
      await t.test(`${width}px ${dark ? 'dark' : 'light'}`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme: dark ? 'dark' : 'light', reducedMotion: 'reduce' })
        const errors = []
        page.on('pageerror', error => errors.push(error.message))
        await page.route('http://momo-desktop-workflow.test/**', async route => {
          if (!route.request().url().endsWith('/api/bot')) {
            const sidebarWidth = width <= 760 ? 58 : 236
            return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${styles.join('\n')}</style></head><body ${dark ? 'data-ds-dark-theme' : ''} style="margin:0"><div class="dsb-frame bt-shell" data-surface="agent" style="height:100vh;display:flex"><aside style="width:${sidebarWidth}px;flex:none"></aside><main class="dsb-main" data-classic style="flex:1"><div class="dsb-chat dsb-classic-chat" style="height:100%;display:flex;flex-direction:column"><div style="flex:1"></div><div id="composer-root"></div></div></main></div></body></html>` })
          }
          const { endpoint } = route.request().postDataJSON()
          const value = endpoint === 'workflow-preview'
            ? { draftId: 'desktop-draft', source: { sessionId: 'desktop-workflow-qa', turn: 1 }, workflow: draft, steps: [] }
            : endpoint === 'workflow-runs' ? { runs: [], changes: [] } : {}
          await route.fulfill({ json: { ok: true, value } })
        })
        try {
          await page.goto('http://momo-desktop-workflow.test/')
          await page.addScriptTag({ content: desktopBundle[0].text })
          const pill = page.locator('.bt-workflow-capture-pill')
          await pill.waitFor()
          await pill.click()
          const card = page.locator('.bt-workflow-capture-card')
          await card.locator('.bt-workflow-capture-steps li').first().waitFor()
          const [cardBox, pillBox, mainBox, composerBox] = await Promise.all([
            card.boundingBox(), pill.boundingBox(), page.locator('.dsb-main').boundingBox(),
            page.locator('.dsb-composer-wrap').boundingBox(),
          ])
          assert.ok(cardBox.x >= mainBox.x && cardBox.x + cardBox.width <= mainBox.x + mainBox.width)
          assert.ok(cardBox.y >= 0 && cardBox.y + cardBox.height <= pillBox.y)
          assert.ok(pillBox.y + pillBox.height <= composerBox.y)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          assert.deepEqual(errors, [])
          if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, `desktop-composer-${width}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' })
          const reveal = card.locator('.bt-workflow-step-reveal').first()
          const detail = card.locator('.bt-workflow-step-detail').first()
          await reveal.click()
          assert.equal(await reveal.getAttribute('aria-expanded'), 'true')
          assert.equal(await detail.getAttribute('aria-hidden'), null)
          assert.ok(await detail.isVisible())
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, `desktop-composer-${width}-${dark ? 'dark' : 'light'}-expanded.png`), animations: 'disabled' })
          await reveal.click()
          assert.equal(await reveal.getAttribute('aria-expanded'), 'false')
          assert.equal(await detail.getAttribute('aria-hidden'), 'true')
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('capture panel animates upward when opened and closes from the same anchor', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }) }
  catch (error) {
    if (executablePath) throw error
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 }, reducedMotion: 'no-preference' })
  page.setDefaultTimeout(5000)
  const draft = { ...workflow, steps: [...workflow.steps, ...extraSteps.slice(0, 10)] }
  const refinementReady = Promise.withResolvers()
  try {
    await page.route('http://momo-workflow-animation.test/**', async route => {
      if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><main class="bt-shell" style="padding:12px;padding-top:558px"><div id="root"></div></main></body></html>' })
      const { endpoint, payload } = route.request().postDataJSON()
      if (endpoint === 'workflow-preview' && !payload.localOnly) {
        await refinementReady.promise
      }
      const value = endpoint === 'workflow-preview'
        ? { draftId: 'animation-draft', source: { sessionId: 'agent-chat', turn: 1 }, workflow: draft, steps: [], decisionStatus: payload.localOnly ? 'pending' : 'none' }
        : { runs: [], changes: [] }
      return route.fulfill({ json: { ok: true, value } })
    })
    await page.goto('http://momo-workflow-animation.test/')
    await page.evaluate(() => { window.qaSession = 'agent-chat' })
    await page.addScriptTag({ content: outputFiles[0].text })
    const pill = page.locator('.bt-workflow-capture-pill')
    await pill.getByText('13 steps', { exact: true }).waitFor()
    const panel = page.locator('.bt-workflow-capture-pop')
    const clip = panel.locator('.bt-workflow-capture-clip')
    const steps = panel.locator('.bt-workflow-capture-steps > li')
    assert.equal(await panel.getAttribute('aria-hidden'), 'true')
    assert.equal(await steps.count(), 13, 'the local draft is rendered before opening')
    assert.equal(await pill.locator('svg:visible').count(), 2)
    const refinement = page.waitForRequest(request => request.url().endsWith('/api/bot') && request.postDataJSON()?.endpoint === 'workflow-preview')
    await pill.click()
    const samples = await panel.evaluate(element => {
      const animations = element.getAnimations().filter(animation => animation.transitionProperty)
      for (const animation of animations) animation.pause()
      const sample = time => {
        for (const animation of animations) animation.currentTime = time
        const style = getComputedStyle(element)
        return { height: element.firstElementChild.getBoundingClientRect().height, opacity: Number(style.opacity), transform: style.transform }
      }
      return {
        transitions: Object.fromEntries(animations.map(animation => [animation.transitionProperty, animation.effect.getTiming().duration])),
        easing: Object.fromEntries(animations.map(animation => [animation.transitionProperty, animation.effect.getTiming().easing])),
        rows: element.querySelectorAll('.bt-workflow-capture-steps > li').length,
        start: sample(0), middle: sample(130), end: sample(260),
      }
    })
    await refinement
    assert.equal(samples.rows, 13, 'the first frame contains the local draft while refinement is pending')
    for (const property of ['grid-template-rows', 'transform', 'margin-bottom']) {
      assert.equal(samples.transitions[property], 260)
      assert.equal(samples.easing[property], 'ease-out')
    }
    assert.equal(samples.transitions.opacity, 180)
    assert.equal(samples.easing.opacity, 'ease-out')
    assert.equal(await pill.locator('svg:visible').count(), 2, 'terminal and check marks are visible in the expanded pill')
    assert.ok(samples.start.height < samples.middle.height && samples.middle.height < samples.end.height, JSON.stringify(samples))
    assert.ok(samples.start.opacity < samples.middle.opacity && samples.middle.opacity <= samples.end.opacity)
    assert.notEqual(samples.start.transform, samples.end.transform)
    await panel.evaluate(element => element.getAnimations().forEach(animation => animation.finish()))
    const openHeight = await clip.evaluate(element => element.getBoundingClientRect().height)
    const response = page.waitForResponse(response => response.url().endsWith('/api/bot') && response.request().postDataJSON()?.endpoint === 'workflow-preview')
    refinementReady.resolve()
    await response
    for (const label of ['Write report', 'Write notes', 'Write appendix 1', 'Write appendix 2']) {
      await panel.getByRole('checkbox', { name: `Include step: ${label}`, exact: true }).uncheck()
    }
    await pill.getByText('9 steps', { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('.bt-workflow-capture-pill').getAnimations().some(animation => animation.transitionProperty === 'width'))
    const width = await pill.evaluate(element => {
      const transition = element.getAnimations().find(animation => animation.transitionProperty === 'width')
      if (!transition) return null
      transition.pause()
      const sample = value => {
        transition.currentTime = value
        return Number.parseFloat(getComputedStyle(element).width)
      }
      const result = { duration: transition.effect.getTiming().duration, easing: transition.effect.getTiming().easing, start: sample(0), middle: sample(100), end: sample(200) }
      transition.finish()
      return result
    })
    assert.ok(width, 'the pill has an active width transition after its count changes')
    assert.equal(width.duration, 200)
    assert.equal(width.easing, 'ease')
    assert.ok(Math.min(width.start, width.end) < width.middle && width.middle < Math.max(width.start, width.end), JSON.stringify(width))
    await pill.click()
    assert.equal(await panel.getAttribute('aria-hidden'), 'true')
    const closing = await panel.evaluate(element => {
      const animations = element.getAnimations().filter(animation => animation.transitionProperty)
      for (const animation of animations) animation.pause()
      for (const animation of animations) animation.currentTime = 130
      return { height: element.firstElementChild.getBoundingClientRect().height, opacity: Number(getComputedStyle(element).opacity) }
    })
    assert.ok(closing.height > 0 && closing.height < openHeight, JSON.stringify(closing))
    assert.ok(closing.opacity > 0 && closing.opacity < 1)
    await panel.evaluate(element => element.getAnimations().forEach(animation => animation.finish()))
    assert.ok(await clip.evaluate(element => element.getBoundingClientRect().height) <= 2, 'closed card collapses to its border')
  } finally {
    refinementReady.resolve()
    await page.close()
    await browser.close()
  }
})

test('the latest eligible task can be reviewed, saved and undone from the composer', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  } catch (error) {
    if (executablePath) throw error
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const screenshotDirectory = process.env.WORKFLOW_QA_DIR
  try {
    if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true })
    for (const [sessionId, width, reducedMotion] of [['bot-chat', 320, 'reduce'], ['agent-chat', 1100, 'no-preference']]) {
      await t.test(`${sessionId} at ${width}px`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 720 }, reducedMotion })
        const dark = sessionId === 'agent-chat'
        const draft = dark ? { ...workflow, steps: [...workflow.steps, ...extraSteps] } : workflow
        const stepCount = draft.steps.length - 1
        let previewFailures = 2
        let failSave = true
        let renewed = false
        page.setDefaultTimeout(5000)
        const calls = [], errors = []
        page.on('pageerror', error => errors.push(error.message))
        page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()) })
        await page.route('http://momo-workflow-capture.test/**', async route => {
          if (!route.request().url().endsWith('/api/bot')) {
            return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><body' + (dark ? ' data-ds-dark-theme' : '') + ' style="margin:0"><main class="bt-shell" style="display:block;box-sizing:border-box;padding:12px;padding-top:558px;min-height:100vh;color:var(--bt-ink);background:var(--bt-main)"><div id="root"></div></main></body></html>' })
          }
          const { endpoint, payload } = route.request().postDataJSON()
          calls.push({ endpoint, payload })
          if (endpoint === 'workflow-preview' && previewFailures > 0) {
            previewFailures -= 1
            return route.fulfill({ json: { ok: false, error: { code: 'bot/refused', message: 'Preview temporarily unavailable.' } } })
          }
          if (endpoint === 'workflow-save' && failSave) {
            failSave = false
            return route.fulfill({ json: { ok: false, error: { code: 'bot/refused', message: 'Could not save this workflow.' } } })
          }
          if (endpoint === 'workflow-undo') renewed = true
          const results = {
            'workflow-preview': { draftId: renewed ? 'renewed-draft' : 'report-draft', source: { sessionId, turn: 1 }, workflow: draft, steps: [{ id: 'read', detail: 'Read the project configuration' }] },
            'workflow-save': { id: 'report', undo: { token: 'report-undo' } },
            'workflow-undo': { id: 'report' },
            'workflow-runs': { runs: [], changes: [] },
          }
          assert.ok(Object.hasOwn(results, endpoint), `Unexpected endpoint ${endpoint}`)
          await route.fulfill({ json: { ok: true, value: results[endpoint] } })
        })
        try {
          await page.goto('http://momo-workflow-capture.test/')
          await page.evaluate(session => { window.qaSession = session }, sessionId)
          const initialPreview = page.waitForResponse(response => response.url().endsWith('/api/bot') && response.request().postDataJSON()?.endpoint === 'workflow-preview')
          await page.addScriptTag({ content: outputFiles[0].text })
          await initialPreview
          const dock = page.getByRole('complementary', { name: 'Composer cards' })
          const pill = dock.locator('.bt-workflow-capture-pill')
          await pill.waitFor()
          assert.equal(await pill.innerText(), 'Review steps')
          assert.equal(await pill.getAttribute('aria-expanded'), 'false')
          assert.equal(await page.getByRole('article').locator('button').count(), 0)
          const panelId = await pill.getAttribute('aria-controls')
          const panel = dock.locator('.bt-workflow-capture-pop')
          assert.equal(await panel.getAttribute('id'), panelId)
          await pill.focus()
          await page.keyboard.press('Enter')
          const add = panel.getByRole('button', { name: 'Add to Workflows', exact: true })
          await panel.getByRole('alert').filter({ hasText: 'Preview temporarily unavailable.' }).waitFor()
          assert.equal(await pill.getAttribute('aria-expanded'), 'true')
          assert.equal(await panel.getByRole('button', { name: 'Collapse steps', exact: true }).evaluate(button => button === document.activeElement), true)
          await panel.getByRole('button', { name: 'Retry', exact: true }).click()
          await add.waitFor()
          const [cardBox, pillBox] = await Promise.all([panel.boundingBox(), pill.boundingBox()])
          assert.ok(cardBox.y < pillBox.y, 'the card expands upward from the pill')
          assert.ok(pillBox.height >= 28 && cardBox.x >= 0 && cardBox.x + cardBox.width <= width)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          const card = panel.locator('.bt-workflow-capture-card')
          assert.notEqual(await card.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)')
          if (dark) {
            const list = panel.locator('.bt-workflow-capture-scroll')
            const footerTop = () => add.evaluate(button => button.offsetTop)
            const footerBeforeScroll = await footerTop()
            assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight))
            await panel.getByRole('checkbox', { name: 'Include step: Write appendix 11', exact: true }).scrollIntoViewIfNeeded()
            assert.ok(await list.evaluate(element => element.scrollTop > 0))
            assert.equal(await footerTop(), footerBeforeScroll)
            await list.evaluate(element => { element.scrollTop = 0 })
          }
          if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, dark ? 'desktop-1100-dark.png' : 'bot-320-light.png'), animations: 'disabled' })
          const read = panel.getByRole('checkbox', { name: 'Include step: Read project' })
          const report = panel.getByRole('checkbox', { name: 'Include step: Write report' })
          const notes = panel.getByRole('checkbox', { name: 'Include step: Write notes' })
          const details = panel.getByRole('button', { name: /details.*Read project/i })
          await details.click()
          await panel.getByText('Read the project configuration', { exact: true }).waitFor()
          await details.click()
          assert.equal(await report.isChecked(), true)
          const readTarget = read.locator('..')
          const readBox = await readTarget.boundingBox()
          assert.ok(readBox.width >= 28 && readBox.height >= 28)
          await readTarget.click({ position: { x: 2, y: 2 } })
          assert.equal(await read.isChecked(), false)
          assert.equal(await report.isChecked(), false)
          assert.equal(await notes.isChecked(), true)
          await report.check()
          assert.equal(await read.isChecked(), true)
          await pill.getByText(stepCount + ' steps', { exact: true }).waitFor()
          await page.keyboard.press('Escape')
          await add.waitFor({ state: 'hidden' })
          assert.equal(await pill.getAttribute('aria-expanded'), 'false')
          assert.equal(await pill.evaluate(button => button === document.activeElement), true)
          await pill.click()
          await notes.uncheck()
          await pill.getByText((stepCount - 1) + ' steps', { exact: true }).waitFor()
          await panel.getByText('Workflow settings', { exact: true }).click()
          const name = panel.getByRole('textbox', { name: 'Workflow name', exact: true })
          await name.fill('')
          await page.keyboard.press('Escape')
          await add.waitFor({ state: 'hidden' })
          const externalAdd = dock.getByRole('button', { name: 'Add to Workflows', exact: true })
          for (const control of [pill, externalAdd]) {
            assert.ok(await control.evaluate(button => button.offsetHeight >= 28 && button.scrollWidth <= button.clientWidth + 1 && getComputedStyle(button).whiteSpace === 'nowrap'))
          }
          assert.equal(await pill.getAttribute('aria-expanded'), 'false')
          await externalAdd.click()
          await panel.getByRole('alert').filter({ hasText: 'Enter a workflow name.' }).waitFor()
          assert.equal(await pill.getAttribute('aria-expanded'), 'true')
          assert.equal(calls.some(call => call.endpoint === 'workflow-save'), false)
          await name.fill('Prepare report')
          await page.keyboard.press('Escape')
          await add.waitFor({ state: 'hidden' })
          await externalAdd.click()
          await panel.getByRole('alert').filter({ hasText: 'Could not save this workflow.' }).waitFor()
          assert.equal(await pill.getAttribute('aria-expanded'), 'true')
          assert.equal(await notes.isChecked(), false)
          await page.keyboard.press('Escape')
          await add.waitFor({ state: 'hidden' })
          await externalAdd.click()
          await dock.getByRole('button', { name: 'Undo', exact: true }).waitFor()
          const notice = dock.getByRole('status').filter({ hasText: 'Workflow saved. You can find it in Workflows.' })
          await notice.waitFor()
          assert.equal(await notice.getAttribute('data-visible'), 'true')
          await add.waitFor({ state: 'hidden' })
          assert.equal(await pill.locator('svg:visible').count(), 2)
          const savedIcon = pill.locator('.bt-workflow-capture-check')
          assert.ok(await savedIcon.isVisible())
          assert.equal(await savedIcon.evaluate(icon => getComputedStyle(icon).color), await pill.evaluate(button => {
            const swatch = document.createElement('span')
            swatch.style.color = 'var(--bt-capture-green)'
            button.append(swatch)
            const color = getComputedStyle(swatch).color
            swatch.remove()
            return color
          }))
          assert.equal(await externalAdd.count(), 0)
          const saves = calls.filter(call => call.endpoint === 'workflow-save')
          assert.equal(saves.length, 2)
          const save = saves[1]
          assert.equal(save.payload.sessionId, sessionId)
          assert.equal(save.payload.draftId, 'report-draft')
          assert.deepEqual(save.payload.workflow.steps.map(({ id }) => id), draft.steps.filter(({ id }) => id !== 'notes').map(({ id }) => id))
          assert.deepEqual(saves[0].payload, save.payload)
          const previews = calls.filter(call => call.endpoint === 'workflow-preview')
          assert.deepEqual(previews[0].payload, { sessionId, turn: 1, localOnly: true })
          assert.deepEqual(previews[1].payload, { sessionId, turn: 1 })
          assert.deepEqual(previews[2].payload, { sessionId, turn: 1 })
          await page.evaluate(() => window.qaShowSession(false))
          await dock.waitFor({ state: 'detached' })
          await page.evaluate(() => window.qaShowSession(true))
          await dock.getByRole('button', { name: 'Undo', exact: true }).click()
          const removed = dock.getByRole('status').filter({ hasText: 'Removed from Workflows' })
          await removed.waitFor()
          assert.equal(await removed.getAttribute('data-visible'), 'true')
          await pill.waitFor()
          assert.deepEqual(calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId, token: 'report-undo' })
          await pill.click()
          await add.waitFor()
          assert.equal(await notes.isChecked(), false)
          await add.click()
          await dock.getByRole('button', { name: 'Undo', exact: true }).waitFor()
          const savedAgain = calls.filter(call => call.endpoint === 'workflow-save').at(-1)
          assert.equal(savedAgain.payload.draftId, 'renewed-draft')
          assert.deepEqual(savedAgain.payload.workflow.steps.map(({ id }) => id), save.payload.workflow.steps.map(({ id }) => id))
          const previewsBeforeGreeting = calls.filter(call => call.endpoint === 'workflow-preview').length
          await page.evaluate(() => window.qaTurn('open'))
          await panel.waitFor({ state: 'hidden' })
          await page.evaluate(() => window.qaTurn('closed'))
          await pill.waitFor({ state: 'hidden' })
          assert.equal(calls.filter(call => call.endpoint === 'workflow-preview').length, previewsBeforeGreeting)
          assert.deepEqual(errors, [])
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})
