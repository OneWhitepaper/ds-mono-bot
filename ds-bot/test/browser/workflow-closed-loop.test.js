import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `import {createElement as h} from 'react';
      import {createRoot} from 'react-dom/client';
      import {WorkflowActivity} from './src/client/workflows/activity.js';
      import {indexRoster} from './src/client/sources.js';
      import {SHELL_CSS} from './src/client/styles.js';
      import {WORKFLOW_CSS} from './src/client/workflows/styles.js';
      const sheet = document.createElement('style'); sheet.textContent = SHELL_CSS + WORKFLOW_CSS; document.head.append(sheet);
      const roster=indexRoster({bots:[{id:'writer',name:'Writer',sessionId:'bot-chat'}],agents:[{id:'project',sessions:['agent-chat']}]});
      createRoot(document.getElementById('root')).render(h(WorkflowActivity,{sessionId:window.qaSession,turn:9,roster}));`,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

const placementBundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `import {createElement as h} from 'react';
      import {createRoot} from 'react-dom/client';
      import {WorkflowActivityDock} from './src/client/workflows/activity.js';
      import {WorkflowTurnTail} from './src/client/workflows/turn-tail.js';
      import {indexRoster} from './src/client/sources.js';
      import {SHELL_CSS} from './src/client/styles.js';
      import {WORKFLOW_CSS} from './src/client/workflows/styles.js';
      const sheet=document.createElement('style');sheet.textContent=SHELL_CSS+WORKFLOW_CSS;document.head.append(sheet);
      const roster=indexRoster({bots:[{id:'writer',name:'Writer',sessionId:'bot-chat'}],agents:[{id:'project',sessions:['agent-chat']}]});
      const closed=turn=>({turn,status:'closed',start:{seq:turn*10},end:{seq:turn*10+5,data:{reason:{kind:'completed'}}},workflowTools:[]});
      const turns=new Map([[1,closed(1)],[2,closed(2)]]),listeners=new Set();let facts={turns,openTurn:undefined};
      const actions={turnFacts:()=>facts,watchTurns:(_session,listener)=>{listeners.add(listener);return()=>listeners.delete(listener)}};
      const useRoster=select=>select(roster),sessionId=window.qaSession;
      window.qaGreeting=open=>{facts={turns:new Map([...turns,[3,{...closed(3),status:open?'open':'closed'}]]),openTurn:open?3:undefined};for(const notify of listeners)notify()};
      createRoot(document.getElementById('root')).render(h('div',null,
        h('article',{'data-chat-turn':1},h('h3',null,'Earlier task'),h('p',null,'The report was prepared yesterday.'),h(WorkflowTurnTail,{sessionId,turn:closed(1),useRoster,actions})),
        h('article',{'data-chat-turn':2},h('h3',null,'Today'),h('p',null,'You: Hello'),h('p',null,'MoMo: Good morning!'),h(WorkflowTurnTail,{sessionId,turn:closed(2),useRoster,actions})),
        h('aside',{'aria-label':'Current tasks'},h(WorkflowActivityDock,{sessionId,useRoster,actions})),
        h('div',{className:'bt-set-card',style:{marginTop:'20px',padding:'16px',borderRadius:'20px',color:'var(--bt-ink-3)'}},'Message MoMo…')));`,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('Add skill routes an executable workflow into the existing editor and keeps instruction creation', async t => {
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `import {createElement as h} from 'react';
        import {createRoot} from 'react-dom/client';
        import {CapabilityCenter} from './src/client/capability-center.js';
        import {indexRoster} from './src/client/sources.js';
        import {SHELL_CSS} from './src/client/styles.js';
        import {WORKFLOW_CSS} from './src/client/workflows/styles.js';
        import {DIALOG_CSS} from './src/client/ui/dialog.js';
        const style=document.createElement('style');style.textContent=SHELL_CSS+WORKFLOW_CSS+DIALOG_CSS;document.head.append(style);
        const roster=indexRoster({bots:[{id:'writer',name:'Writer',sessionId:'bot-chat'}]});
        createRoot(document.getElementById('root')).render(h(CapabilityCenter,{sessionId:'bot-chat',roster,actions:{}}));`,
    },
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  })
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(7000)
    const errors = [], calls = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()) })
    await page.route('http://momo-skill-choice.test/**', async route => {
      if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><title>MoMo skill choice</title></head><body><main class="bt-shell" style="display:block;padding:16px;box-sizing:border-box;color:var(--bt-ink);background:var(--bt-main);min-height:100vh"><div id="root"></div></main></body></html>' })
      const { endpoint } = route.request().postDataJSON()
      calls.push(endpoint)
      const value = endpoint === 'workflow-list' ? { items: [] } : { items: [], contexts: [], currentContext: { sessionId: 'bot-chat', kind: 'bot', botId: 'writer' }, complete: true }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
    })
    try {
      await page.goto('http://momo-skill-choice.test/')
      assert.equal(await page.title(), 'MoMo skill choice')
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      await page.getByRole('button', { name: 'Add skill', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Add skill', exact: true })
      await dialog.waitFor()
      if (process.env.WORKFLOW_QA_DIR) {
        await mkdir(process.env.WORKFLOW_QA_DIR, { recursive: true })
        await page.screenshot({ path: join(process.env.WORKFLOW_QA_DIR, 'skill-choice-360.png'), fullPage: true })
      }
      await dialog.getByRole('button', { name: 'Executable workflow', exact: true }).click()
      await page.getByRole('textbox', { name: 'Script source', exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Workflows', exact: true }).getAttribute('aria-pressed'), 'true')
      assert.equal(calls.filter(endpoint => endpoint === 'workflow-list').length, 1)
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await page.getByRole('button', { name: 'Skills', exact: true }).click()
      await page.getByRole('button', { name: 'Add skill', exact: true }).click()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'Add skill', exact: true }).click()
      await dialog.getByRole('button', { name: 'Instruction skill', exact: true }).click()
      await page.getByRole('textbox', { name: 'Skill instructions', exact: true }).waitFor()
      assert.equal(await page.getByRole('textbox', { name: 'Script source', exact: true }).count(), 0)
      assert.equal(calls.some(endpoint => endpoint.includes('save')), false)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.deepEqual(errors, [])
    } finally { await page.close() }
  } finally { await browser.close() }
})

test('script recovery, local waits, stopped-task confirmation and full records work in the shared run view', async t => {
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `import {createElement as h,useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import {WorkflowRun} from './src/client/workflows/run.js';
        import {installLocale} from './src/client/i18n.js';
        import {SHELL_CSS} from './src/client/styles.js';
        import {WORKFLOW_CSS} from './src/client/workflows/styles.js';
        const dictionaries=new Map();
        installLocale({register:(_ns,lang,dict)=>dictionaries.set(lang,dict),getLocale:()=>({active:window.qaLocale}),subscribe:()=>()=>{},bind:()=>key=>dictionaries.get(window.qaLocale)?.[key]??key});
        const sheet=document.createElement('style');sheet.textContent=SHELL_CSS+WORKFLOW_CSS;document.head.append(sheet);
        function App(){const [run,setRun]=useState(window.qaRun);return h(WorkflowRun,{run,readOnly:false,onChange:setRun})}
        createRoot(document.getElementById('root')).render(h(App));`,
    },
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  })
  const directory = process.env.WORKFLOW_QA_DIR
  if (directory) await mkdir(directory, { recursive: true })
  try {
    for (const setup of [
      { sessionId: 'bot-chat', width: 360, locale: 'en' },
      { sessionId: 'agent-chat', width: 1440, locale: 'zh' },
    ]) await t.test(`${setup.sessionId} ${setup.locale} ${setup.width}px`, async () => {
      const page = await browser.newPage({ viewport: { width: setup.width, height: 900 }, reducedMotion: 'reduce' })
      page.setDefaultTimeout(7000)
      const calls = [], errors = []
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()) })
      const run = { id: 'script-recovery', sessionId: setup.sessionId, title: 'Prepare report', kind: 'script', revision: 2, status: 'needs_verification', steps: [], requiresInput: { type: 'verification', step: 'save#1' }, error: { message: 'Verify the saved report.', canRetry: true } }
      const words = setup.locale === 'en' ? {
        verify: 'I checked whether the step completed', use: 'Use verified result', response: 'Response', check: 'Check run status',
        stopped: 'I verified that the tasks have stopped', confirm: 'Confirm stopped', details: 'Execution details', more: 'Load more events',
      } : {
        verify: '我已检查该步骤是否完成', use: '使用已核实的结果', response: '回复', check: '检查运行状态',
        stopped: '我已核实任务已经停止', confirm: '确认已经停止', details: '执行明细', more: '加载更多记录',
      }
      await page.route('http://momo-workflow.test/**', async route => {
        if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><title>MoMo workflow run</title></head><body><main class="bt-shell" style="display:block;box-sizing:border-box;min-height:100vh;padding:16px;font:13px/1.5 var(--bt-font);background:var(--bt-main);color:var(--bt-ink)"><div id="root"></div></main></body></html>' })
        const { endpoint, payload } = route.request().postDataJSON()
        calls.push({ endpoint, payload })
        let value
        if (endpoint === 'workflow-resume') value = { ...run, status: 'waiting', error: undefined, requiresInput: { type: 'job', label: 'Build report', prompt: 'Waiting for the local task.' } }
        else if (endpoint === 'workflow-run-status') value = { ...run, status: 'cancelled', error: undefined, requiresInput: undefined, cleanupPending: true }
        else if (endpoint === 'workflow-cancel') value = { ...run, status: 'cancelled', error: undefined, requiresInput: undefined, cleanupPending: false }
        else if (endpoint === 'workflow-run-events') value = payload.cursor === 1
          ? { events: [{ sequence: 2, event: 'result', slot: 'save#1', ok: true, value: 'verified output '.repeat(100) }] }
          : { events: [{ sequence: 1, event: 'intent', slot: 'save#1', kind: 'step.file', input: { path: 'report.txt', content: '<img src=x onerror=alert(1)>' } }], nextCursor: 1 }
        else throw new Error(`Unexpected endpoint: ${endpoint}`)
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
      })
      try {
        await page.goto('http://momo-workflow.test/')
        assert.equal(await page.title(), 'MoMo workflow run')
        await page.evaluate(({ run, locale }) => { window.qaRun = run; window.qaLocale = locale }, { run, locale: setup.locale })
        if (setup.locale === 'zh') await page.locator('body').evaluate(body => body.setAttribute('data-ds-dark-theme', ''))
        await page.addScriptTag({ content: bundle.outputFiles[0].text })
        await page.getByRole('button', { name: words.use, exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: words.use, exact: true }).isDisabled(), true)
        await page.getByRole('checkbox', { name: words.verify, exact: true }).focus()
        await page.keyboard.press('Space')
        assert.equal(await page.getByRole('button', { name: words.use, exact: true }).isDisabled(), true)
        await page.getByRole('textbox', { name: words.response, exact: true }).fill('{"path":"report.txt"}')
        await page.getByRole('button', { name: words.use, exact: true }).click()
        await page.getByText('Build report', { exact: true }).waitFor()
        assert.equal(await page.getByRole('textbox', { name: words.response, exact: true }).count(), 0)
        assert.equal(calls.find(call => call.endpoint === 'workflow-resume').payload.response, '{"path":"report.txt"}')
        await page.getByRole('button', { name: words.check, exact: true }).click()
        await page.getByRole('checkbox', { name: words.stopped, exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: words.confirm, exact: true }).isDisabled(), true)
        await page.getByRole('checkbox', { name: words.stopped, exact: true }).check()
        await page.getByRole('button', { name: words.confirm, exact: true }).click()
        await page.getByRole('button', { name: words.confirm, exact: true }).waitFor({ state: 'detached' })
        assert.equal(calls.find(call => call.endpoint === 'workflow-cancel').payload.verified, true)
        await page.locator('summary').filter({ hasText: words.details }).click()
        await page.getByRole('button', { name: words.more, exact: true }).click()
        await page.locator('[data-workflow-event="2"]').waitFor()
        await page.locator('[data-workflow-event="1"] > summary').click()
        await page.locator('[data-workflow-event="2"] > summary').click()
        assert.equal(await page.locator('[data-workflow-event="2"] pre').textContent(), JSON.stringify({ sequence: 2, event: 'result', slot: 'save#1', ok: true, value: 'verified output '.repeat(100) }, null, 2))
        assert.equal(await page.locator('img').count(), 0)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        assert.deepEqual(errors, [])
        if (directory) await page.screenshot({ path: join(directory, `${setup.sessionId}-${setup.width}-script-run-details.png`), fullPage: true })
      } finally { await page.close() }
    })
  } finally { await browser.close() }
})

test('shared chat cards preview a real correction contract, apply it and offer Undo in both modes', async t => {
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const directory = process.env.WORKFLOW_QA_DIR
  if (directory) await mkdir(directory, { recursive: true })
  try {
    for (const sessionId of ['bot-chat', 'agent-chat']) {
      for (const width of [360, 1100]) {
        await t.test(`${sessionId} at ${width}px`, async () => {
          const page = await browser.newPage({ viewport: { width, height: 900 } })
          const calls = []
          const errors = []
          page.on('pageerror', error => errors.push(error.message))
          const run = { id: 'run-1', workflowId: 'flow-1', revision: 2, title: 'Prepare report', sessionId, anchorTurn: 9, turn: 9, status: 'done', learning: { fix: { step: 'write' } }, steps: [{ id: 'write', label: 'Write report', state: 'done' }] }
          const workflow = { version: 1, summary: 'Prepare report', args: {}, steps: [{ id: 'setup', kind: 'file', label: 'Create missing report folder', path: 'reports/config.txt', content: 'ready' }] }
          let changed = false
          await page.route('http://momo-workflow.test/**', async route => {
            if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><body><main class="bt-shell" style="display:block;box-sizing:border-box;min-height:100vh;padding:24px;font:13px/1.5 var(--bt-font);background:var(--bt-main);color:var(--bt-ink)"><h2>MoMo workflows</h2><div id="root"></div></main></body></html>' })
            const { endpoint, payload } = route.request().postDataJSON()
            calls.push({ endpoint, payload })
            let value
            if (endpoint === 'workflow-runs') value = { runs: [run], changes: changed ? [{ id: 'flow-1', title: 'Prepare report', revision: 3, undo: { token: 'updated-undo' }, turn: 9, at: 1 }] : [] }
            else if (endpoint === 'workflow-fix-preview') value = { draftId: 'fix-draft', kind: 'fix', workflow, draft: { steps: [] }, lockedInputs: [] }
            else if (endpoint === 'workflow-keep-fix') { changed = true; value = { id: 'flow-1', revision: 3, undo: { token: 'updated-undo' } } }
            else if (endpoint === 'workflow-undo') value = { id: 'flow-1', revision: 4 }
            else throw new Error(`Unexpected endpoint: ${endpoint}`)
            await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
          })
          try {
            await page.goto('http://momo-workflow.test/')
            if (sessionId === 'agent-chat') await page.locator('body').evaluate(body => body.setAttribute('data-ds-dark-theme', ''))
            await page.evaluate(session => { window.qaSession = session }, sessionId)
            await page.addScriptTag({ content: outputFiles[0].text })
            const card = page.locator('[data-workflow-chat-card=run]')
            await card.waitFor()
            assert.equal(await card.getByRole('button', { expanded: false }).count(), 1)
            assert.deepEqual(calls.map(call => call.endpoint), ['workflow-runs'])
            await card.getByRole('button', { expanded: false }).click()
            await page.getByRole('button', { name: 'Preview fix', exact: true }).click()
            await page.getByRole('button', { name: 'Keep fix', exact: true }).waitFor()
            assert.equal(await page.getByRole('textbox', { name: 'Workflow name', exact: true }).count(), 0)
            assert.deepEqual(calls.find(call => call.endpoint === 'workflow-fix-preview').payload, { sessionId, id: 'flow-1', revision: 2, runId: 'run-1', step: 'write' })
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
            if (directory) await page.screenshot({ path: join(directory, `${sessionId}-${width}-fix-preview.png`), fullPage: true })
            await page.getByRole('button', { name: 'Keep fix', exact: true }).click()
            await page.getByRole('button', { name: 'Undo', exact: true }).last().waitFor()
            const apply = calls.find(call => call.endpoint === 'workflow-keep-fix')
            assert.equal(apply.payload.draftId, 'fix-draft')
            assert.equal(Object.hasOwn(apply.payload, 'workflow'), false)
            await page.getByRole('button', { name: 'Undo', exact: true }).last().click()
            await page.getByRole('status').filter({ hasText: 'Change undone' }).waitFor()
            assert.deepEqual(calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId, token: 'updated-undo' })
            assert.deepEqual(errors, [])
          } finally { await page.close() }
        })
      }
    }
  } finally { await browser.close() }
})

test('Bot and Agent histories keep old workflows with their task and idle verification beside the composer', async t => {
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  const directory = process.env.WORKFLOW_QA_DIR
  if (directory) await mkdir(directory, { recursive: true })
  try {
    for (const sessionId of ['bot-chat', 'agent-chat']) {
      for (const width of [360, 1100]) {
        await t.test(`${sessionId} placement at ${width}px`, async () => {
          const page = await browser.newPage({ viewport: { width, height: 900 } })
          const calls = [], errors = []
          page.on('pageerror', error => errors.push(error.message))
          let paused = { id: 'paused', title: 'Review report export', sessionId, workflowId: 'flow', revision: 1, anchorTurn: 1, turn: 1, status: 'needs_verification', steps: [{ id: 'export', label: 'Export report', state: 'waiting' }] }
          const terminal = [
            { id: 'done', title: 'Prepare report', sessionId, anchorTurn: 1, turn: 1, status: 'done', steps: [] },
            { id: 'cancelled', title: 'Previous export', sessionId, anchorTurn: 1, turn: 1, status: 'cancelled', steps: [] },
            { id: 'unanchored', title: 'Unknown legacy run', sessionId, status: 'done', steps: [] },
          ]
          await page.route('http://momo-workflow.test/**', async route => {
            if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><body><main class="bt-shell" style="display:block;box-sizing:border-box;min-height:100vh;padding:24px;font:14px/1.5 var(--bt-font);background:var(--bt-main);color:var(--bt-ink)"><h2>MoMo workflow activity</h2><div id="root"></div></main></body></html>' })
            const { endpoint, payload } = route.request().postDataJSON()
            calls.push({ endpoint, payload })
            let value
            if (endpoint === 'workflow-runs') value = { runs: [...terminal, paused], changes: [] }
            else if (endpoint === 'workflow-cancel') { paused = { ...paused, status: 'cancelled' }; value = paused }
            else throw new Error(`Unexpected endpoint: ${endpoint}`)
            await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
          })
          try {
            await page.goto('http://momo-workflow.test/')
            if (sessionId === 'agent-chat') await page.locator('body').evaluate(body => body.setAttribute('data-ds-dark-theme', ''))
            await page.evaluate(session => { window.qaSession = session }, sessionId)
            await page.addScriptTag({ content: placementBundle.outputFiles[0].text })
            const dock = page.locator('[data-workflow-placement=dock]')
            await dock.locator('[data-workflow-run-id=paused]').waitFor()
            assert.equal(await page.locator('[data-chat-turn="1"] [data-workflow-chat-card=run]').count(), 2)
            assert.equal(await page.locator('[data-chat-turn="2"] [data-workflow-chat-card]').count(), 0)
            assert.equal(await page.getByText('Unknown legacy run', { exact: true }).count(), 0)
            assert.equal(await page.getByRole('button', { name: 'Save workflow', exact: true }).count(), 0)
            assert.deepEqual(calls.map(call => call.endpoint), ['workflow-runs'])
            await page.evaluate(() => window.qaGreeting(true))
            await page.evaluate(() => window.qaGreeting(false))
            await page.waitForTimeout(1950)
            assert.deepEqual(calls.map(call => call.endpoint), ['workflow-runs'], 'a greeting with a verification task does not poll or start a workflow')
            assert.equal(await dock.locator('[data-workflow-run-id=paused]').count(), 1)
            await dock.locator('summary').first().click()
            assert.equal(await dock.getByRole('button', { name: 'Retry failed step', exact: true }).isDisabled(), true)
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
            if (directory) await page.screenshot({ path: join(directory, `${sessionId}-${width}-activity-placement.png`), fullPage: true })
            await dock.getByRole('button', { name: 'Cancel run', exact: true }).click()
            await page.locator('[data-chat-turn="1"] [data-workflow-run-id=paused]').waitFor()
            assert.equal(await dock.count(), 0)
            assert.equal(await page.locator('[data-chat-turn="2"] [data-workflow-chat-card]').count(), 0)
            assert.equal(calls.filter(call => call.endpoint === 'workflow-cancel').length, 1)
            assert.equal(calls.filter(call => call.endpoint === 'workflow-runs').length, 2)
            assert.deepEqual(errors, [])
          } finally { await page.close() }
        })
      }
    }
  } finally { await browser.close() }
})

test('script forms confirm the full program and inputs before saving in Bot and Agent libraries', async t => {
  let browser
  try { browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return } throw error }
  }
  try {
    const bundle = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
        contents: `import {createElement as h} from 'react';
        import {createRoot} from 'react-dom/client';
        import {WorkflowLibrary} from './src/client/workflows/library.js';
        import {installLocale} from './src/client/i18n.js';
        import {indexRoster} from './src/client/sources.js';
        import {SHELL_CSS} from './src/client/styles.js';
        import {WORKFLOW_CSS} from './src/client/workflows/styles.js';
        const sheet=document.createElement('style'); sheet.textContent=SHELL_CSS+WORKFLOW_CSS; document.head.append(sheet);
        const dictionaries=new Map();
        installLocale({ register:(_ns,lang,dict)=>dictionaries.set(lang,dict), bind:()=>key=>dictionaries.get(document.documentElement.lang)?.[key]??key, getLocale:()=>({active:document.documentElement.lang}) });
        const roster=indexRoster({bots:[{id:'writer',name:'Writer',sessionId:'bot-chat'}],agents:[{id:'project',sessions:['agent-chat']}]});
        createRoot(document.querySelector('main')).render(h(WorkflowLibrary,{sessionId:window.qaSession,roster}));`,
      },
      bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
    })
    for (const [sessionId, lang, width] of [['bot-chat', 'en', 360], ['agent-chat', 'zh', 360], ['bot-chat', 'zh', 1100], ['agent-chat', 'en', 1440]]) {
      await t.test(`${sessionId} ${lang} at ${width}px`, async () => {
        const zh = lang === 'zh'
        const page = await browser.newPage({ viewport: { width, height: 820 }, reducedMotion: 'reduce' })
        page.setDefaultTimeout(7000)
        const errors = [], calls = []
        const args = { name: { label: 'Project name', default: 'MoMo' } }
        const source = 'return args.name;'
        let item
        page.on('pageerror', error => errors.push(error.message))
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
        await page.route('http://momo-workflow.test/**', async route => {
          if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="${lang}"><head><title>Workflow library</title></head><body${sessionId === 'agent-chat' ? ' data-ds-dark-theme' : ''}><main class="bt-shell" style="display:block;box-sizing:border-box;padding:16px;min-height:100vh;font:13px/1.5 var(--bt-font);background:var(--bt-main);color:var(--bt-ink)"></main></body></html>` })
          const { endpoint, payload } = route.request().postDataJSON()
          calls.push({ endpoint, payload })
          let value
          if (endpoint === 'workflow-list') value = { items: item ? [item] : [] }
          else if (endpoint === 'workflow-script-preview') {
            const workflow = { version: 1, kind: 'script', summary: payload.summary, args: payload.args, source: payload.source }
            value = { draftId: 'draft-id', digest: 'source-digest', title: payload.title, workflow, missingCapabilities: ['FileReader'] }
          } else if (endpoint === 'workflow-script-save') {
            item = { id: 'flow-1', revision: 1, status: 'active', title: payload.title, workflow: { kind: 'script', summary: 'Return the project name', source, args } }
            value = item
          } else if (endpoint === 'workflow-read') value = item
          else throw new Error(endpoint)
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
        })
        const button = (en, cn) => page.getByRole('button', { name: zh ? cn : en, exact: true })
        try {
          await page.goto('http://momo-workflow.test/')
          assert.equal(await page.title(), 'Workflow library')
          await page.evaluate(id => { window.qaSession = id }, sessionId)
          await page.addScriptTag({ content: bundle.outputFiles[0].text })
          await button('Create script workflow', '创建脚本工作流').press('Enter')
          await page.getByLabel(zh ? '工作流名称' : 'Workflow name', { exact: true }).fill('Project name')
          await page.getByLabel(zh ? '概要' : 'Summary', { exact: true }).fill('Return the project name')
          await page.getByLabel(zh ? '脚本源码' : 'Script source', { exact: true }).fill(source)
          await page.getByLabel(zh ? '输入参数定义（JSON）' : 'Input definitions (JSON)', { exact: true }).fill(JSON.stringify(args))
          await button('Preview workflow', '预览工作流').press('Enter')
          const review = page.locator('[data-workflow-draft]')
          await review.waitFor()
          assert.equal(await review.locator('pre').last().innerText(), source)
          assert.deepEqual(JSON.parse(await review.locator('pre').first().innerText()), args)
          assert.match(await review.innerText(), /FileReader/)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          assert.equal(await page.evaluate(() => document.activeElement.matches('[data-workflow-draft]')), true)
          if (process.env.WORKFLOW_QA_DIR) {
            await mkdir(process.env.WORKFLOW_QA_DIR, { recursive: true })
            await page.screenshot({ animations: 'disabled', path: join(process.env.WORKFLOW_QA_DIR, `script-${sessionId}-${lang}-${width}.png`), fullPage: true })
          }
          await button('Confirm and save', '确认并保存').press('Enter')
          await button('Run workflow', '运行工作流').waitFor()
          assert.equal(await button('Run workflow', '运行工作流').isEnabled(), true)
          assert.deepEqual(calls.find(call => call.endpoint === 'workflow-script-save').payload, { sessionId, draftId: 'draft-id', digest: 'source-digest', title: 'Project name' })
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          assert.deepEqual(errors, [])
        } catch (error) { throw new Error([error.message, ...errors, await page.locator('body').innerText()].join('\n'), { cause: error }) } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})
