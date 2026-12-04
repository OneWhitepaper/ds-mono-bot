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
            assert.equal(await card.getAttribute('open'), null)
            assert.deepEqual(calls.map(call => call.endpoint), ['workflow-runs'])
            await card.locator('summary').first().click()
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
