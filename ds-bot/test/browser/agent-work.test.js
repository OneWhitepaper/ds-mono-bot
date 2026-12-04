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
    contents: `import {createElement as h,useSyncExternalStore} from 'react';
      import {createRoot} from 'react-dom/client';
      import {AgentWorkDock,AgentWorkCard,AgentWorkTurnTail,AGENT_WORK_CSS} from './src/client/agent-work.js';
      import {InboxDetail,INBOX_DETAIL_CSS} from './src/client/inbox-detail.js';
      import {SHELL_CSS} from './src/client/styles.js';
      import {indexRoster} from './src/client/sources.js';
      let state=window.qaInitial;
      const listeners=new Set();
      const subscribe=listener=>{listeners.add(listener);return ()=>listeners.delete(listener)};
      const snapshot=()=>state;
      const useRoster=pick=>pick(useSyncExternalStore(subscribe,snapshot).roster);
      const useWork=pick=>pick(useSyncExternalStore(subscribe,snapshot).work);
      const actions={
        setSurface:mode=>window.qa.navigation.push(['surface',mode]),
        openSession:id=>window.qa.navigation.push(['session',id]),
        inboxContext:async()=>({messages:[],unavailable:true,openInChat:true}),
        send:async()=>{throw new Error('Agent inbox must not create a second composer')},
      };
      window.qa={navigation:[],set(patch){state={...state,...patch};for(const listener of listeners)listener()}};
      state={...state,roster:indexRoster(state.roster)};
      const sheet=document.createElement('style');
      sheet.textContent=(state.native?'':SHELL_CSS)+AGENT_WORK_CSS+INBOX_DETAIL_CSS+
        'body{margin:0;font-family:system-ui;background:var(--bt-main,var(--dsw-alias-bg-base,Canvas));color:var(--bt-ink,var(--dsw-alias-label-primary,CanvasText))}main{box-sizing:border-box;max-width:760px;margin:auto;padding:20px;min-width:0}h1{font-size:20px}form.chat{display:flex;flex-direction:column;gap:8px;margin-top:20px}form.chat textarea{box-sizing:border-box;max-width:100%;min-height:80px;padding:12px;border:1px solid var(--bt-line,var(--dsw-alias-border-l2));border-radius:12px;color:inherit;background:inherit}';
      document.head.append(sheet);
      function App(){const current=useSyncExternalStore(subscribe,snapshot);return current.panel==='inbox'
        ? h(InboxDetail,{row:current.row,roster:current.roster,actions,onBack(){},onOpen:row=>actions.openSession(row.sessionId),
          renderAction:row=>{const work=current.work.agentDelegations.find(item=>item.id===row.ref);return work?h(AgentWorkCard,{work,sessionId:row.sessionId,readOnly:current.roster.readOnly,actions,inline:true}):null}})
        : h('section',null,h('h1',null,'MoMo Agent'),h('p',null,'Conversation: '+current.sessionId),
          h('section',{'data-agent-transcript':true},(current.turns??[]).map(turn=>h('article',{key:turn.turn,'data-agent-turn':turn.turn},
            h('p',{'data-message':true},turn.message),
            h(AgentWorkTurnTail,{sessionId:current.sessionId,turn,useRoster,useWork,actions})))),
          h('section',{'data-agent-composer':true},h(AgentWorkDock,{sessionId:current.sessionId,useRoster,useWork,actions}),
            h('form',{className:'chat',onSubmit:event=>{event.preventDefault();const turns=state.turns??[];window.qa.set({turns:[...turns,{turn:Math.max(0,...turns.map(turn=>turn.turn))+1,status:'closed',message:event.currentTarget.elements.message.value}]})}},h('label',null,'Message',h('textarea',{name:'message','aria-label':'Message'})),h('button',{type:'submit'},'Send message'))))}
      createRoot(document.getElementById('root')).render(h(App));`,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

const requester = sessionId => ({ kind: 'agent', agentId: 'project', sessionId, displayName: 'Project Agent', key: `agent:project:${sessionId}` })
const workOf = (extra = {}) => ({
  id: 'work-1', workRef: 'W1', requester: requester('agent-a'), targetBotId: 'writer', targetName: 'Writer',
  workerSessionId: 'hidden-worker', taskId: 'task-1', status: 'waiting', revision: 900, goal: 'Prepare a report for this conversation.',
  pendingQuestion: 'Which report format should I use?', reason: null, result: '', canAnswer: true, canCancel: true, canResume: false,
  createdAt: 10, updatedAt: 20, receiptDelivery: { status: 'pending' }, ...extra,
})
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

async function launchBrowser(t) {
  try { return await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }) }
  catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    try { return await chromium.launch({ channel: 'chrome', headless: true }) }
    catch { if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) { t.skip('Chromium or Chrome is required'); return null } throw error }
  }
}

async function openPage(browser, { items = [workOf()], turns = [], sessionId = 'agent-a', width = 1100, native = false, dark = false, readOnly = false, handle } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 960 }, colorScheme: dark ? 'dark' : 'light' })
  const calls = []
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()) })
  await page.route('http://momo-agent-work.test/**', async route => {
    if (!route.request().url().endsWith('/api/bot')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><title>MoMo Agent team work</title></head><body><main id="root"></main></body></html>' })
    const { endpoint, payload } = route.request().postDataJSON()
    calls.push({ endpoint, payload })
    const response = await handle?.(endpoint, payload)
    if (response?.error) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: false, error: response.error }) })
    const value = response ?? items.find(item => item.id === payload.id)
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, value }) })
  })
  await page.goto('http://momo-agent-work.test/')
  if (dark) await page.locator('body').evaluate(body => body.setAttribute('data-ds-dark-theme', ''))
  if (native) await page.addStyleTag({ content: `body{--dsw-alias-label-primary:${dark ? '#f5f5f5' : '#181818'};--dsw-alias-label-secondary:${dark ? '#bbbbbb' : '#5d5d5d'};--dsw-alias-bg-base:${dark ? '#181818' : '#fafafa'};--dsw-alias-bg-layer-1:${dark ? '#242424' : '#ffffff'};--dsw-alias-bg-layer-2:${dark ? '#303030' : '#f0f0f0'};--dsw-alias-border-l2:${dark ? '#494949' : '#d5d5d5'};--dsw-alias-brand-primary:#7162ed;--dsw-alias-state-error-primary:#e02135;color-scheme:${dark ? 'dark' : 'light'}}` })
  await page.evaluate(initial => { window.qaInitial = initial }, { native, turns, sessionId, roster: { readOnly, bots: [{ id: 'writer', name: 'Writer' }], agents: [{ id: 'project', name: 'Project Agent', sessions: ['agent-a', 'agent-b'] }] }, work: { agentDelegations: items } })
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.getByRole('heading', { name: 'MoMo Agent' }).waitFor()
  return { page, calls, errors }
}

async function openHistoryCard(page, id = 'work-1') {
  await page.locator('.bt-agent-work-history > summary').click()
  const card = page.locator(`.bt-agent-work-history [data-agent-work="${id}"]`)
  await card.locator('> summary').click()
  return card
}

test('Agent work answers, recovers and navigates with the exact original identity', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  try {
    await t.test('answer uses opaque revision, blocks duplicate submits and accepts later broadcasts', async () => {
      const response = deferred()
      const initial = workOf()
      const running = workOf({ revision: 7, status: 'running', pendingQuestion: null, canAnswer: false, updatedAt: 30 })
      const { page, calls, errors } = await openPage(browser, { handle: async () => { await response.promise; return running } })
      try {
        const card = page.locator('[data-agent-work=work-1]')
        assert.equal(await card.getAttribute('open'), null)
        assert.deepEqual(calls, [])
        await card.locator('summary').click()
        await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).fill('  Markdown report  ')
        await card.locator('form').evaluate(form => { form.requestSubmit(); form.requestSubmit() })
        await page.waitForFunction(() => document.querySelector('[data-agent-work]').getAttribute('aria-busy') === 'true')
        assert.equal(calls.length, 1)
        assert.deepEqual(calls[0], { endpoint: 'agent-work-answer', payload: { sessionId: 'agent-a', id: 'work-1', revision: initial.revision, answer: 'Markdown report' } })
        response.resolve()
        await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).waitFor({ state: 'detached' })
        assert.match(await card.textContent(), /Running/)
        const done = { ...running, revision: 3, status: 'done', result: 'The report is ready.', canCancel: false, receiptDelivery: { status: 'delivered' }, updatedAt: 40 }
        await page.evaluate(work => window.qa.set({ work: { agentDelegations: [work] } }), done)
        await page.locator('.bt-agent-work-dock > [data-agent-work]').waitFor({ state: 'detached' })
        assert.equal(await page.locator('[data-agent-work]').count(), 0, 'finished card is not mounted until history is opened')
        await openHistoryCard(page)
        await page.getByText('The report is ready.', { exact: true }).waitFor()
        assert.match(await card.textContent(), /Reply delivered to the original conversation/)
        assert.equal(await page.getByRole('button', { name: 'Cancel delegated work', exact: true }).count(), 0)
        await page.getByRole('button', { name: 'Open Bot', exact: true }).click()
        assert.deepEqual(await page.evaluate(() => window.qa.navigation), [['surface', 'bot'], ['session', 'writer']])
        assert.deepEqual(errors, [])
      } finally { response.resolve(); await page.close() }
    })

    await t.test('cancel and verified recovery never target the hidden worker or a sibling session', async () => {
      let current = workOf({ status: 'needs_verification', canAnswer: false, canResume: true, pendingQuestion: null, reason: 'The previous run stopped after a restart.' })
      const { page, calls, errors } = await openPage(browser, { items: [current], handle: async (endpoint, payload) => {
        assert.equal(payload.sessionId, 'agent-a')
        if (endpoint === 'agent-work-resume') current = { ...current, revision: 12, status: 'running', canResume: false, reason: null }
        else if (endpoint === 'agent-work-cancel') current = { ...current, revision: 11, status: 'stopped', canCancel: false }
        else throw new Error(`Unexpected endpoint: ${endpoint}`)
        return current
      } })
      try {
        await page.locator('[data-agent-work] summary').click()
        assert.equal(await page.getByRole('button', { name: 'Verify and continue', exact: true }).isDisabled(), true)
        assert.deepEqual(calls, [])
        await page.getByRole('checkbox', { name: 'I checked what completed before continuing.', exact: true }).check()
        await page.getByRole('button', { name: 'Verify and continue', exact: true }).click()
        await page.getByRole('button', { name: 'Verify and continue', exact: true }).waitFor({ state: 'detached' })
        assert.deepEqual(calls[0], { endpoint: 'agent-work-resume', payload: { sessionId: 'agent-a', id: 'work-1', revision: 900, verified: true } })
        await page.getByRole('button', { name: 'Cancel delegated work', exact: true }).click()
        await page.getByRole('button', { name: 'Cancel delegated work', exact: true }).waitFor({ state: 'detached' })
        assert.deepEqual(calls[1], { endpoint: 'agent-work-cancel', payload: { sessionId: 'agent-a', id: 'work-1', revision: 12 } })
        assert.match(await page.locator('[data-agent-work]').textContent(), /Cancelled/)
        assert.deepEqual(await page.evaluate(() => window.qa.navigation), [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('normal chat and a sibling Agent session show no delegation and start no work', async () => {
      const { page, calls, errors } = await openPage(browser, { sessionId: 'agent-b' })
      try {
        assert.equal(await page.locator('[data-agent-work]').count(), 0)
        await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello, can we talk about reports?')
        await page.getByRole('button', { name: 'Send message', exact: true }).click()
        await page.evaluate(() => window.qa.set({ sessionId: 'ordinary-chat', work: { agentDelegations: [] } }))
        assert.equal(await page.locator('[data-agent-work]').count(), 0)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('read-only and backend capability denial prevent mutations and allow status refresh', async () => {
      const initial = workOf()
      const denied = workOf({ revision: 111, canAnswer: false, canCancel: false, status: 'running', pendingQuestion: null })
      const { page, calls, errors } = await openPage(browser, { readOnly: true, handle: async () => denied })
      try {
        await page.locator('[data-agent-work] summary').click()
        assert.equal(await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).isDisabled(), true)
        assert.equal(await page.getByRole('button', { name: 'Answer teammate', exact: true }).isDisabled(), true)
        assert.equal(await page.getByRole('button', { name: 'Cancel delegated work', exact: true }).isDisabled(), true)
        await page.getByRole('button', { name: 'Refresh work status', exact: true }).click()
        await page.getByRole('button', { name: 'Cancel delegated work', exact: true }).waitFor({ state: 'detached' })
        assert.deepEqual(calls, [{ endpoint: 'agent-work-read', payload: { sessionId: 'agent-a', id: 'work-1', revision: initial.revision } }])
        assert.equal(await page.getByRole('button', { name: 'Answer teammate', exact: true }).count(), 0)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('switching sessions during a reply discards the old response', async () => {
      const response = deferred()
      const other = workOf({ id: 'work-2', workRef: 'W2', requester: requester('agent-b'), goal: 'Only for the second conversation.' })
      const { page, calls, errors } = await openPage(browser, { items: [workOf(), other], handle: async () => {
        await response.promise
        return workOf({ result: 'Private result from the first conversation.', pendingQuestion: null, canAnswer: false })
      } })
      try {
        await page.locator('[data-agent-work=work-1] summary').click()
        await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).fill('First answer')
        await page.getByRole('button', { name: 'Answer teammate', exact: true }).click()
        await page.evaluate(() => window.qa.set({ sessionId: 'agent-b' }))
        await page.locator('[data-agent-work=work-2]').waitFor()
        response.resolve()
        await page.locator('[data-agent-work=work-2] summary').click()
        assert.match(await page.locator('[data-agent-work=work-2]').textContent(), /Only for the second conversation/)
        assert.doesNotMatch(await page.locator('main').textContent(), /Private result from the first conversation/)
        assert.equal(await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).inputValue(), '')
        assert.equal(calls.length, 1)
        assert.deepEqual(errors, [])
      } finally { response.resolve(); await page.close() }
    })

    await t.test('backend refusal preserves the answer and surfaces the failure without retrying', async () => {
      const { page, calls, errors } = await openPage(browser, { handle: async () => ({ error: { code: 'bot/refused', message: 'This work changed. Refresh before replying.' } }) })
      try {
        await page.locator('[data-agent-work] summary').click()
        await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).fill('Keep this answer')
        await page.getByRole('button', { name: 'Answer teammate', exact: true }).click()
        await page.getByRole('alert').filter({ hasText: 'This work changed. Refresh before replying.' }).waitFor()
        assert.equal(await page.getByRole('textbox', { name: 'Reply to teammate', exact: true }).inputValue(), 'Keep this answer')
        assert.equal(calls.length, 1)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('Agent inbox opens the original native conversation without a duplicate composer', async () => {
      const { page, calls, errors } = await openPage(browser)
      try {
        await page.evaluate(() => window.qa.set({ panel: 'inbox', row: { id: 'agent-work:work-1', kind: 'agent-work', agentId: 'project', sessionId: 'agent-a', title: 'Project Agent report' } }))
        await page.getByRole('region', { name: 'Inbox detail', exact: true }).waitFor()
        assert.equal(await page.getByRole('textbox').count(), 0)
        await page.getByRole('button', { name: 'Open in chat', exact: true }).click()
        await page.waitForFunction(() => window.qa.navigation.length === 1)
        assert.deepEqual(await page.evaluate(() => window.qa.navigation), [['session', 'agent-a']])
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })
  } finally { await browser.close() }
})

test('settled Agent delegations leave the active composer area during ordinary chat', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  const finished = workOf({ status: 'done', canAnswer: false, canCancel: false, pendingQuestion: null,
    result: 'The earlier task is complete.', receiptDelivery: { status: 'delivered' } })
  const cancelled = { ...finished, id: 'work-2', workRef: 'W2', status: 'stopped', result: '' }
  const { page, calls, errors } = await openPage(browser, { items: [finished, cancelled] })
  try {
    assert.equal(await page.locator('.bt-agent-work-dock [data-agent-work]').count(), 0,
      'completed and cancelled work must not stay mounted over the input')
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    assert.equal(await page.locator('.bt-agent-work-dock [data-agent-work]').count(), 0)
    assert.deepEqual(calls, [])
    assert.deepEqual(errors, [])
  } finally { await page.close(); await browser.close() }
})

test('Agent delegation history stays with the originating turn as normal chat continues', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  const settled = workOf({ status: 'done', canAnswer: false, canCancel: false, pendingQuestion: null,
    result: 'The original report is ready.', receiptDelivery: { status: 'delivered' }, anchorTurn: 1 })
  try {
    await t.test('completed and cancelled cards precede a new greeting while active work remains accessible', async () => {
      const cancelled = { ...settled, id: 'work-2', workRef: 'W2', status: 'stopped', result: '', anchorTurn: 2 }
      const waiting = workOf({ id: 'work-3', workRef: 'W3', anchorTurn: 2 })
      const sibling = { ...settled, id: 'work-other', requester: requester('agent-b') }
      const { page, calls, errors } = await openPage(browser, {
        items: [settled, cancelled, waiting, sibling],
        turns: [{ turn: 1, status: 'closed', message: 'Prepare the original report.' }, { turn: 2, status: 'closed', message: 'Cancel the second request.' }],
      })
      try {
        assert.equal(await page.locator('[data-agent-turn="1"] [data-agent-work="work-1"]').count(), 1)
        assert.equal(await page.locator('[data-agent-turn="2"] [data-agent-work="work-2"]').count(), 1)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work="work-3"]').count(), 1)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work="work-1"]').count(), 0)
        assert.equal(await page.locator('[data-agent-work="work-other"]').count(), 0)
        await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello, this is an ordinary new message.')
        await page.getByRole('button', { name: 'Send message', exact: true }).click()
        await page.locator('[data-agent-turn="3"] [data-message]').waitFor()
        const order = await page.locator('[data-agent-transcript]').evaluate(element =>
          [...element.querySelectorAll('[data-agent-work],[data-message]')].map(node => node.dataset.agentWork ?? node.textContent))
        assert.deepEqual(order, ['Prepare the original report.', 'work-1', 'Cancel the second request.', 'work-2', 'Hello, this is an ordinary new message.'])
        assert.equal(await page.locator('[data-agent-turn="3"] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-work="work-1"]').count(), 1)
        assert.deepEqual(calls, [], 'rendering and ordinary chat must not read or restart team work')
        assert.deepEqual(errors, [])
        if (process.env.AGENT_WORK_QA_DIR) await page.screenshot({ path: join(process.env.AGENT_WORK_QA_DIR, 'agent-work-history-before-new-message.png'), fullPage: true })
      } finally { await page.close() }
    })

    await t.test('a completed status broadcast moves the card only after its receipt is delivered', async () => {
      const active = workOf({ anchorTurn: 1, status: 'running', canAnswer: false, pendingQuestion: null })
      const { page, calls, errors } = await openPage(browser, { items: [active], turns: [{ turn: 1, status: 'closed', message: 'Delegate this report.' }] })
      try {
        assert.equal(await page.locator('[data-agent-transcript] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work]').count(), 1)
        await page.evaluate(work => window.qa.set({ work: { agentDelegations: [work] } }), { ...settled, receiptDelivery: { status: 'pending' } })
        await page.getByText('The reply is waiting for delivery.', { exact: true }).waitFor({ state: 'attached' })
        assert.equal(await page.locator('[data-agent-transcript] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work]').count(), 1)
        await page.evaluate(work => window.qa.set({ work: { agentDelegations: [work] } }), settled)
        await page.locator('[data-agent-turn="1"] [data-agent-work]').waitFor()
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-work]').count(), 1)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('legacy records use exact nested tool-call evidence and explicit anchors take precedence', async () => {
      const legacy = { ...settled, id: 'legacy', anchorTurn: null, requestCallId: 'legacy-delegate' }
      const anchored = { ...settled, id: 'anchored', requestCallId: 'different-turn-call' }
      const { page, calls, errors } = await openPage(browser, { items: [legacy, anchored], turns: [
        { turn: 1, status: 'closed', message: 'First request.', workflowTools: [{ kind: 'tool-result', name: 'run_code', callId: 'ptc-root', subCalls: [{ kind: 'tool-result', name: 'delegate_work', callId: 'legacy-delegate' }] }] },
        { turn: 2, status: 'closed', message: 'Later retry.', workflowTools: [{ kind: 'tool-result', name: 'delegate_work', callId: 'different-turn-call' }] },
        { turn: 3, status: 'closed', message: 'Hello.' },
      ] })
      try {
        assert.equal(await page.locator('[data-agent-turn="1"] [data-agent-work="legacy"]').count(), 1)
        assert.equal(await page.locator('[data-agent-turn="1"] [data-agent-work="anchored"]').count(), 1)
        assert.equal(await page.locator('[data-agent-turn="2"] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-turn="3"] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work]').count(), 0)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('unattributed legacy history stays collapsed until explicitly opened and resets for another session', async () => {
      const unknown = { ...settled, anchorTurn: null, requestCallId: 'unloaded-call' }
      const { page, calls, errors } = await openPage(browser, { items: [unknown], turns: [{ turn: 99, status: 'closed', message: 'New chat without that call.' }] })
      try {
        assert.equal(await page.locator('[data-agent-work]').count(), 0)
        const history = page.locator('.bt-agent-work-history')
        assert.equal(await history.getAttribute('open'), null)
        await openHistoryCard(page)
        assert.match(await history.textContent(), /The original report is ready/)
        assert.equal(await page.locator('[data-agent-transcript] [data-agent-work]').count(), 0)
        await history.locator('> summary').click()
        await page.locator('[data-agent-work]').waitFor({ state: 'detached' })
        await openHistoryCard(page)
        await page.locator('.bt-agent-work-history [data-agent-work]').waitFor()
        await page.evaluate(() => window.qa.set({ sessionId: 'agent-b' }))
        assert.equal(await page.locator('[data-agent-work]').count(), 0)
        assert.equal(await page.locator('.bt-agent-work-history').count(), 0)
        await page.evaluate(() => window.qa.set({ sessionId: 'agent-a' }))
        await page.locator('.bt-agent-work-history').waitFor()
        assert.equal(await page.locator('.bt-agent-work-history').getAttribute('open'), null)
        assert.equal(await page.locator('[data-agent-work]').count(), 0)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('terminal work that still needs verification remains actionable in the composer', async () => {
      const interrupted = { ...settled, canResume: true, receiptDelivery: { status: 'needs_verification' }, reason: 'Verify receipt delivery after restart.' }
      const { page, calls, errors } = await openPage(browser, { items: [interrupted], turns: [{ turn: 1, status: 'closed', message: 'Original task.' }] })
      try {
        assert.equal(await page.locator('[data-agent-transcript] [data-agent-work]').count(), 0)
        assert.equal(await page.locator('[data-agent-composer] [data-agent-work]').count(), 1)
        await page.locator('[data-agent-work] > summary').click()
        assert.equal(await page.getByRole('button', { name: 'Verify and continue', exact: true }).isDisabled(), true)
        await page.getByRole('checkbox', { name: 'I checked what completed before continuing.', exact: true }).check()
        assert.equal(await page.getByRole('button', { name: 'Verify and continue', exact: true }).isEnabled(), true)
        assert.equal(await page.locator('.bt-agent-work-history').count(), 0)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })
  } finally { await browser.close() }
})

test('long Agent results remain paginated, exact-session scoped and safe after access changes', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  const full = 'AVAILABLE-REPORT-START\n' + 'a'.repeat(38000) + '\nACTUAL-SAVED-TAIL'
  const initial = workOf({ status: 'done', canAnswer: false, canCancel: false, pendingQuestion: null, receiptDelivery: { status: 'delivered' },
    result: full.slice(0, 8000), resultOffset: 0, resultLength: full.length, resultComplete: true, resultTruncated: true, resultNextOffset: 8000 })
  const pageOf = (payload, extra = {}) => ({ ...initial, result: full.slice(payload.offset, payload.offset + payload.limit), resultOffset: payload.offset,
    resultNextOffset: payload.offset + payload.limit < full.length ? payload.offset + payload.limit : null, ...extra })
  try {
    for (const panel of ['history', 'inbox']) await t.test(`${panel} labels the preview and lazily reads every result page`, async () => {
      const { page, calls, errors } = await openPage(browser, { width: 360, items: [initial], handle: async (endpoint, payload) => {
        assert.equal(endpoint, 'agent-work-read')
        return pageOf(payload)
      } })
      try {
        if (panel === 'inbox') await page.evaluate(() => window.qa.set({ panel: 'inbox', row: { id: 'agent-work:work-1', ref: 'work-1', kind: 'agent-work', agentId: 'project', sessionId: 'agent-a', title: 'Project Agent report' } }))
        else await openHistoryCard(page)
        const result = page.getByRole('region', { name: 'Delegated result', exact: true })
        await result.waitFor()
        assert.match(await result.textContent(), /Result preview · 8000 of/)
        assert.doesNotMatch(await result.textContent(), /ACTUAL-SAVED-TAIL/)
        assert.deepEqual(calls, [])
        await result.locator('summary').click()
        await result.getByText(`Read 16000 of ${full.length} characters`, { exact: true }).waitFor()
        assert.deepEqual(calls[0], { endpoint: 'agent-work-read', payload: { sessionId: 'agent-a', id: 'work-1', revision: initial.revision, offset: 0, limit: 16000 } })
        await result.getByRole('button', { name: 'Load more result', exact: true }).click()
        await result.getByText(`Read 32000 of ${full.length} characters`, { exact: true }).waitFor()
        await result.getByRole('button', { name: 'Load more result', exact: true }).click()
        await result.getByText(`Full result · ${full.length} characters`, { exact: true }).waitFor()
        assert.match(await result.textContent(), /ACTUAL-SAVED-TAIL/)
        assert.deepEqual(calls.map(call => call.payload.offset), [0, 16000, 32000])
        assert.equal(await result.getByRole('button', { name: 'Load more result', exact: true }).count(), 0)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        if (process.env.AGENT_WORK_QA_DIR) await page.screenshot({ path: join(process.env.AGENT_WORK_QA_DIR, `agent-result-full-${panel}-360.png`), fullPage: true })
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('permission refusal clears all cached pages and the preview without automatic retry', async () => {
      const { page, calls, errors } = await openPage(browser, { items: [initial], handle: async (endpoint, payload) => payload.offset === 0
        ? pageOf(payload) : { error: { code: 'bot/refused', message: 'This result is no longer available in this session.' } } })
      try {
        await openHistoryCard(page)
        const result = page.getByRole('region', { name: 'Delegated result', exact: true })
        await result.locator('summary').click()
        await result.getByRole('button', { name: 'Load more result', exact: true }).click()
        await result.getByRole('alert').waitFor()
        assert.match(await result.getByRole('alert').textContent(), /no longer available/)
        assert.doesNotMatch(await result.textContent(), /AVAILABLE-REPORT-START|ACTUAL-SAVED-TAIL/)
        assert.equal(await result.getByRole('button', { name: 'Load more result', exact: true }).count(), 0)
        assert.equal(calls.length, 2)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    for (const malformed of [{ revision: initial.revision + 1 }, { resultOffset: 17 }, { resultNextOffset: null }]) await t.test(`changed result metadata ${JSON.stringify(malformed)} discards partial output`, async () => {
      const { page, calls, errors } = await openPage(browser, { items: [initial], handle: async (endpoint, payload) => pageOf(payload, malformed) })
      try {
        await openHistoryCard(page)
        const result = page.getByRole('region', { name: 'Delegated result', exact: true })
        await result.locator('summary').click()
        await result.getByRole('alert').waitFor()
        assert.match(await result.getByRole('alert').textContent(), /Refresh before reading/)
        assert.doesNotMatch(await result.textContent(), /AVAILABLE-REPORT-START/)
        assert.equal(calls.length, 1)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('switching away during a page read discards the old result and stops pagination', async () => {
      const response = deferred()
      const other = workOf({ id: 'work-2', requester: requester('agent-b'), result: 'Second conversation only.', canAnswer: false, pendingQuestion: null })
      const { page, calls, errors } = await openPage(browser, { items: [initial, other], handle: async (endpoint, payload) => { await response.promise; return pageOf(payload) } })
      try {
        await openHistoryCard(page)
        await page.getByRole('region', { name: 'Delegated result', exact: true }).locator('summary').click()
        await page.waitForFunction(() => document.querySelector('.bt-agent-work-result').getAttribute('aria-busy') === 'true')
        await page.evaluate(() => window.qa.set({ sessionId: 'agent-b' }))
        await page.locator('[data-agent-work=work-2] > summary').click()
        response.resolve()
        assert.match(await page.locator('main').textContent(), /Second conversation only/)
        assert.doesNotMatch(await page.locator('main').textContent(), /AVAILABLE-REPORT-START|ACTUAL-SAVED-TAIL/)
        assert.equal(calls.length, 1)
        assert.deepEqual(errors, [])
      } finally { response.resolve(); await page.close() }
    })

    await t.test('fresh access revocation replaces a locally refreshed view even with the same revision', async () => {
      const { page, calls, errors } = await openPage(browser, { items: [initial] })
      try {
        await openHistoryCard(page)
        await page.getByRole('button', { name: 'Refresh work status', exact: true }).click()
        await page.waitForFunction(() => document.querySelector('[data-agent-work]').getAttribute('aria-busy') === 'false')
        await page.evaluate(work => window.qa.set({ work: { agentDelegations: [{ ...work, result: '', resultLength: 0, resultComplete: false, resultTruncated: true, resultNextOffset: null }] } }), initial)
        await page.getByRole('region', { name: 'Delegated result', exact: true }).waitFor({ state: 'detached' })
        assert.doesNotMatch(await page.locator('main').textContent(), /AVAILABLE-REPORT-START/)
        assert.equal(calls.length, 1)
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })

    await t.test('incomplete backing text is never presented as a complete saved result', async () => {
      const { page, calls, errors } = await openPage(browser, { items: [{ ...initial, result: 'Only a short saved summary.', resultComplete: false, resultNextOffset: null }] })
      try {
        await openHistoryCard(page)
        const result = page.getByRole('region', { name: 'Delegated result', exact: true })
        assert.match(await result.textContent(), /saved result is incomplete/)
        assert.match(await result.textContent(), /Only a short saved summary/)
        assert.equal(await result.locator('summary').count(), 0)
        assert.deepEqual(calls, [])
        assert.deepEqual(errors, [])
      } finally { await page.close() }
    })
  } finally { await browser.close() }
})

test('Agent delegation cards follow the selected theme at narrow and wide widths', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  const directory = process.env.AGENT_WORK_QA_DIR
  if (directory) await mkdir(directory, { recursive: true })
  try {
    for (const native of [false, true]) for (const dark of [false, true]) for (const width of [360, 1100]) {
      await t.test(`${native ? 'native Agent' : 'MoMo Bot'} ${dark ? 'dark' : 'light'} at ${width}px`, async () => {
        const { page, calls, errors } = await openPage(browser, { native, dark, width, items: [workOf({ goal: `Prepare the report: ${'long-project-name/'.repeat(20)}`, result: 'An existing result can be checked before continuing.' })] })
        try {
          await page.locator('[data-agent-work] summary').click()
          const card = page.locator('[data-agent-work]')
          const style = await card.evaluate(element => {
            const styles = getComputedStyle(element)
            return { ink: styles.color, background: styles.backgroundColor, overflow: element.scrollWidth > element.clientWidth + 1 }
          })
          assert.notEqual(style.background, 'rgba(0, 0, 0, 0)')
          assert.notEqual(style.ink, style.background)
          if (native) assert.equal(style.background, dark ? 'rgb(36, 36, 36)' : 'rgb(255, 255, 255)')
          assert.equal(style.overflow, false)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          for (const button of await card.getByRole('button').all()) {
            const box = await button.boundingBox()
            assert.ok(box.width >= 28 && box.height >= 28, `${await button.textContent()} has a usable target`)
          }
          if (directory) await page.screenshot({ path: join(directory, `agent-work-${native ? 'native' : 'bot'}-${dark ? 'dark' : 'light'}-${width}.png`), fullPage: true })
          assert.deepEqual(calls, [])
          assert.deepEqual(errors, [])
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('delegation history is bounded, keyboard accessible and quiet at narrow and wide widths', async t => {
  const browser = await launchBrowser(t)
  if (!browser) return
  const directory = process.env.AGENT_WORK_QA_DIR
  if (directory) await mkdir(directory, { recursive: true })
  const completed = Array.from({ length: 12 }, (_, index) => workOf({
    id: `old-${index + 1}`, workRef: `W${index + 1}`, status: index % 2 ? 'stopped' : 'done',
    canAnswer: false, canCancel: false, pendingQuestion: null, receiptDelivery: { status: 'delivered' },
    goal: `Earlier request ${index + 1}: ${'long-workspace-name/'.repeat(10)}`, updatedAt: index,
  }))
  try {
    for (const dark of [false, true]) for (const width of [360, 1100]) {
      await t.test(`${dark ? 'dark' : 'light'} history at ${width}px`, async () => {
        const { page, calls, errors } = await openPage(browser, { native: true, dark, width, items: completed })
        try {
          const summary = page.locator('.bt-agent-work-history > summary')
          assert.equal(await page.locator('[data-agent-work]').count(), 0)
          await summary.focus()
          await summary.press('Space')
          await page.locator('.bt-agent-work-history [data-agent-work]').first().waitFor()
          assert.equal(await page.locator('.bt-agent-work-history [data-agent-work]').count(), 12)
          const list = page.locator('.bt-agent-work-history-list')
          assert.equal(await list.evaluate(element => element.scrollHeight > element.clientHeight), true)
          const box = await list.boundingBox()
          assert.ok(box.height <= page.viewportSize().height / 2, 'expanded history must leave room for the message composer')
          assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, 'history should stay within the viewport')
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
          if (directory) await page.screenshot({ path: join(directory, `agent-work-bounded-history-${dark ? 'dark' : 'light'}-${width}.png`), fullPage: true })
          await summary.press('Space')
          await page.locator('[data-agent-work]').first().waitFor({ state: 'detached' })
          assert.deepEqual(calls, [], 'opening saved previews must not start or refresh delegated work')
          assert.deepEqual(errors, [])
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})
