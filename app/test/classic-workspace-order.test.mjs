import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { act, createElement as h, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const { outputFiles } = await build({
  stdin: {
    contents: "export { ClassicSidebar } from './ui/src/classic-sidebar.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function sidebarFixture({ workspaces, rows, newAgentSession = async () => {}, initialUi = {} }) {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const sandbox = {
    module: { exports: {} }, require: createRequire(import.meta.url),
    window, document, setTimeout, clearTimeout,
  }
  runInNewContext(outputFiles[0].text, sandbox)
  const { ClassicSidebar } = sandbox.module.exports
  const mount = document.createElement('div')
  document.body.appendChild(mount)
  let root = createRoot(mount)
  const agent = { id: 'agent', sessions: rows.map(row => row.id) }
  const roster = { workspaceId: 'team', agents: [agent] }
  const sessions = {
    ids: [...agent.sessions],
    byId: Object.fromEntries(rows.map(row => [row.id, row])),
    workspaces,
  }
  const statuses = new Map()
  let ui = { agentWorkspaceFolds: {}, ...initialUi }
  const uiListeners = new Set()
  const subscribeUi = listener => { uiListeners.add(listener); return () => uiListeners.delete(listener) }
  const getUi = () => ui
  const props = {
    useRoster: select => select(roster),
    useSessions: select => select(sessions),
    useSessionStatus: select => select(statuses),
    useUi: select => select(useSyncExternalStore(subscribeUi, getUi)),
    actions: {
      newAgentSession,
      setAgentWorkspaceCollapsed(id, collapsed) {
        ui = { ...ui, agentWorkspaceFolds: { ...ui.agentWorkspaceFolds, [id]: collapsed } }
        for (const listener of uiListeners) listener()
      },
    },
    wide: true,
  }
  return {
    mount, agent, sessions, statuses,
    get ui() { return ui },
    hide: () => act(async () => root.render(null)),
    async remount() {
      await act(async () => root.unmount())
      root = createRoot(mount)
      await act(async () => root.render(h(ClassicSidebar, props)))
    },
    render: (wide = true) => act(async () => root.render(h(ClassicSidebar, { ...props, wide }))),
    click: button => act(async () => button.dispatchEvent(new window.Event('click'))),
    names: () => [...mount.querySelectorAll('.dsb-classic-workspace-title')].map(button => button.textContent),
    async close() {
      await act(async () => root.unmount())
      mount.remove()
      delete globalThis.IS_REACT_ACT_ENVIRONMENT
    },
  }
}

test('workspace refresh preserves existing positions while updating names, appending new projects, and removing departed projects', async () => {
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }],
    rows: [],
  })
  try {
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta', 'Gamma'])
    await view.render(false)
    assert.equal(view.mount.querySelector('[data-classic-sidebar]').getAttribute('data-classic-sidebar'), 'rail')
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta', 'Gamma'], 'returning from the compact sidebar preserves hook state')

    view.sessions.workspaces = [{ id: 'c', name: 'Gamma renamed' }, { id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta', 'Gamma renamed'])

    view.sessions.workspaces = [{ id: 'd', name: 'Delta' }, { id: 'c', name: 'Gamma renamed' }, { id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta', 'Gamma renamed', 'Delta'])

    view.sessions.workspaces = [{ id: 'd', name: 'Delta' }, { id: 'c', name: 'Gamma renamed' }, { id: 'a', name: 'Alpha' }]
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Gamma renamed', 'Delta'])
  } finally {
    await view.close()
  }
})

test('session-derived workspace positions survive activity changes and later registry hydration', async () => {
  const view = sidebarFixture({
    workspaces: [],
    rows: [
      { id: 'chat-a', title: 'Alpha conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: 200 },
      { id: 'chat-b', title: 'Beta conversation', workspaceId: 'b', workspaceName: 'Beta', updatedAt: 100 },
    ],
  })
  try {
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])

    view.sessions.byId['chat-b'].updatedAt = 300
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta'], 'recent activity reorders conversations inside their own project')

    view.sessions.workspaces = [{ id: 'b', name: 'Beta registered' }, { id: 'a', name: 'Alpha registered' }]
    await view.render()
    assert.deepEqual(view.names(), ['Alpha registered', 'Beta registered'])
  } finally {
    await view.close()
  }
})

test('creating a session expands its project and places the conversation first without moving the project', async () => {
  const calls = []
  let finishCreate
  const creation = new Promise(resolve => { finishCreate = resolve })
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
    rows: [
      { id: 'chat-a', title: 'Alpha conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: 200 },
      { id: 'chat-b', title: 'Beta conversation', workspaceId: 'b', workspaceName: 'Beta', updatedAt: 100 },
    ],
    newAgentSession: async (agentId, options) => {
      calls.push([agentId, options?.workspaceId])
      if (options?.workspaceId === 'b') await creation
    },
  })
  try {
    await view.render()
    const betaTitle = [...view.mount.querySelectorAll('.dsb-classic-workspace-title')].find(button => button.textContent === 'Beta')
    await view.click(betaTitle)
    assert.equal(betaTitle.getAttribute('aria-expanded'), 'false')
    assert.equal(view.ui.agentWorkspaceFolds.b, true, 'collapse state belongs to the shared UI store')
    assert.equal(view.mount.querySelector('[aria-label="Beta"]'), null)

    await view.click(view.mount.querySelector('[aria-label="New session in Beta"]'))
    assert.deepEqual(calls, [['agent', 'b']])
    assert.equal(view.ui.agentWorkspaceFolds.b, false, 'creating in the project clears its shared collapsed state')
    assert.equal(betaTitle.getAttribute('aria-expanded'), 'true')
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])

    await act(async () => {
      finishCreate()
      await creation
      view.agent.sessions.push('chat-new')
      view.sessions.ids.push('chat-new')
      view.sessions.byId['chat-new'] = { id: 'chat-new', title: '', blank: true, workspaceId: 'b', workspaceName: 'Beta', updatedAt: 300 }
      view.sessions.workspaces = [{ id: 'b', name: 'Beta' }, { id: 'a', name: 'Alpha' }]
    })
    await view.render()
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])
    const betaList = view.mount.querySelector('[aria-label="Beta"]')
    assert.deepEqual([...betaList.querySelectorAll('[data-session-id]')].map(row => row.getAttribute('data-session-id')), ['chat-new', 'chat-b'])
    assert.equal(betaTitle.getAttribute('aria-expanded'), 'true')

    await view.click(view.mount.querySelector('.dsb-classic-new'))
    await view.render()
    assert.deepEqual(calls, [['agent', 'b'], ['agent', undefined]])
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])
    assert.equal(betaTitle.getAttribute('aria-expanded'), 'true')
  } finally {
    finishCreate()
    await view.close()
  }
})

test('session reply status replaces the trailing time with a spinner and restores it without moving workspaces', async () => {
  const now = Date.now()
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
    rows: [
      { id: 'chat-a', title: 'Current conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: now - 3600000, retainedBy: { mainView: 1 } },
      { id: 'chat-b', title: 'Background conversation', workspaceId: 'b', workspaceName: 'Beta', updatedAt: now - 7200000 },
    ],
  })
  const row = id => view.mount.querySelector(`[data-session-id="${id}"]`)
  const spinner = id => row(id).querySelector('.dsb-classic-spinner')
  const time = id => row(id).querySelector('.dsb-classic-time')
  try {
    await view.render()
    const currentTime = time('chat-a').textContent
    const backgroundTime = time('chat-b').textContent
    assert.equal(row('chat-a').querySelector('.dsb-classic-btn').getAttribute('aria-current'), 'page')
    assert.equal(row('chat-b').querySelector('.dsb-classic-btn').getAttribute('aria-current'), null)
    assert.equal(spinner('chat-a'), null)
    assert.equal(spinner('chat-b'), null)

    view.statuses.set('chat-a', { running: true })
    view.sessions.workspaces = [{ id: 'b', name: 'Beta' }, { id: 'a', name: 'Alpha' }]
    await view.render()
    assert.ok(spinner('chat-a'), 'the live session status shows a waiting indicator')
    assert.equal(spinner('chat-a').getAttribute('role'), 'status')
    assert.equal(spinner('chat-a').getAttribute('aria-label'), 'Working…')
    assert.equal(row('chat-a').querySelector('.dsb-classic-btn').lastChild, spinner('chat-a'), 'the indicator occupies the trailing position after the session title')
    assert.equal(time('chat-a'), null, 'the running indicator replaces the relative time')
    assert.equal(time('chat-b').textContent, backgroundTime)
    assert.equal(view.mount.querySelector('.dsb-classic-dot'), null)
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])

    view.statuses.set('chat-a', { running: false })
    view.statuses.set('chat-b', { running: true })
    await view.render()
    assert.equal(spinner('chat-a'), null)
    assert.equal(time('chat-a').textContent, currentTime, 'finishing the reply restores the relative time')
    assert.ok(spinner('chat-b'), 'a background session shows its own running state')
    assert.equal(row('chat-b').querySelector('.dsb-classic-btn').lastChild, spinner('chat-b'))
    assert.equal(time('chat-b'), null)
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])

    view.statuses.set('chat-b', { running: false })
    await view.render()
    assert.equal(view.mount.querySelector('.dsb-classic-spinner'), null)
    assert.equal(time('chat-a').textContent, currentTime)
    assert.equal(time('chat-b').textContent, backgroundTime)
    assert.deepEqual(view.names(), ['Alpha', 'Beta'])
  } finally {
    await view.close()
  }
})


test('running session snapshots keep their spinner until live status provides a running value', async () => {
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }],
    rows: [{ id: 'chat-a', title: 'Conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: Date.now() - 3600000, running: true }],
  })
  try {
    await view.render()
    assert.ok(view.mount.querySelector('.dsb-classic-spinner'), 'a running snapshot supplies the initial state before status hydration')
    assert.equal(view.mount.querySelector('.dsb-classic-time'), null)

    view.statuses.set('chat-a', { completionUnread: true })
    await view.render()
    assert.ok(view.mount.querySelector('.dsb-classic-spinner'), 'unrelated completion metadata preserves the running snapshot fallback')
    assert.equal(view.mount.querySelector('.dsb-classic-time'), null)
  } finally {
    await view.close()
  }
})

test('an explicit stopped live status overrides a stale running session snapshot', async () => {
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }],
    rows: [{ id: 'chat-a', title: 'Conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: Date.now() - 3600000, running: true }],
  })
  try {
    view.statuses.set('chat-a', { running: true })
    await view.render()
    assert.ok(view.mount.querySelector('.dsb-classic-spinner'))

    view.statuses.set('chat-a', { running: false, completionUnread: true })
    await view.render()
    assert.equal(view.sessions.byId['chat-a'].running, true, 'the session list still contains the earlier running snapshot')
    assert.equal(view.mount.querySelector('.dsb-classic-spinner'), null)
    assert.ok(view.mount.querySelector('.dsb-classic-time'), 'stopping restores the session time immediately')
  } finally {
    await view.close()
  }
})


test('workspace folds survive sidebar removal, compact mode, and a new React root independently', async () => {
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }],
    rows: [
      { id: 'chat-a', title: 'Alpha conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: 300 },
      { id: 'chat-b', title: 'Beta conversation', workspaceId: 'b', workspaceName: 'Beta', updatedAt: 200 },
      { id: 'chat-c', title: 'Gamma conversation', workspaceId: 'c', workspaceName: 'Gamma', updatedAt: 100 },
    ],
  })
  const title = name => [...view.mount.querySelectorAll('.dsb-classic-workspace-title')].find(button => button.textContent === name)
  const assertFolds = () => {
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Gamma').getAttribute('aria-expanded'), 'true')
    assert.equal(view.mount.querySelector('[aria-label="Alpha"]'), null)
    assert.equal(view.mount.querySelector('[aria-label="Beta"]'), null)
    assert.ok(view.mount.querySelector('[aria-label="Gamma"]'))
  }
  try {
    await view.render()
    await view.click(title('Alpha'))
    await view.click(title('Beta'))
    assertFolds()

    await view.hide()
    assert.equal(view.mount.querySelector('[data-classic-sidebar]'), null)
    await view.render()
    assertFolds()
    assert.equal(view.ui.agentWorkspaceFolds.a, true)
    assert.equal(view.ui.agentWorkspaceFolds.b, true)

    await view.render(false)
    await view.render()
    assertFolds()

    await view.remount()
    assertFolds()
    await view.click(title('Alpha'))
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'true')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'false')
    assert.equal(view.ui.agentWorkspaceFolds.a, false)
    assert.equal(view.ui.agentWorkspaceFolds.b, true)
  } finally {
    await view.close()
  }
})

test('a workspace plus expands only its target and the general new-session action preserves all folds', async () => {
  const calls = []
  const view = sidebarFixture({
    workspaces: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }],
    rows: [
      { id: 'chat-a', title: 'Alpha conversation', workspaceId: 'a', workspaceName: 'Alpha', updatedAt: 300 },
      { id: 'chat-b', title: 'Beta conversation', workspaceId: 'b', workspaceName: 'Beta', updatedAt: 200 },
      { id: 'chat-c', title: 'Gamma conversation', workspaceId: 'c', workspaceName: 'Gamma', updatedAt: 100 },
    ],
    initialUi: { agentWorkspaceFolds: { a: true, b: true, c: true } },
    newAgentSession: async (agentId, options) => { calls.push([agentId, options?.workspaceId]) },
  })
  const title = name => [...view.mount.querySelectorAll('.dsb-classic-workspace-title')].find(button => button.textContent === name)
  try {
    await view.render()
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Gamma').getAttribute('aria-expanded'), 'false')

    await view.click(view.mount.querySelector('[aria-label="New session in Beta"]'))
    assert.deepEqual(calls, [['agent', 'b']])
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'true')
    assert.equal(title('Gamma').getAttribute('aria-expanded'), 'false')
    assert.equal(view.ui.agentWorkspaceFolds.a, true)
    assert.equal(view.ui.agentWorkspaceFolds.b, false)
    assert.equal(view.ui.agentWorkspaceFolds.c, true)

    await view.click(view.mount.querySelector('.dsb-classic-new'))
    assert.deepEqual(calls, [['agent', 'b'], ['agent', undefined]])
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'true')
    assert.equal(title('Gamma').getAttribute('aria-expanded'), 'false')

    view.agent.sessions.push('chat-new')
    view.sessions.ids.push('chat-new')
    view.sessions.byId['chat-new'] = { id: 'chat-new', title: '', blank: true, workspaceId: 'c', workspaceName: 'Gamma', updatedAt: 400 }
    await view.render()
    assert.equal(view.mount.querySelector('[aria-label="Gamma"]'), null, 'session hydration preserves the collapsed workspace')
    await view.remount()
    assert.equal(title('Alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(title('Beta').getAttribute('aria-expanded'), 'true')
    assert.equal(title('Gamma').getAttribute('aria-expanded'), 'false')
  } finally {
    await view.close()
  }
})
