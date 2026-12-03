import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indexRoster } from '../src/client/sources.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

test('Agent mode preserves all team notifications and switches surfaces without duplicate delivery', async t => {
  const previous = { window: globalThis.window, document: globalThis.document }
  const notices = []
  const badges = []
  const openListeners = new Set()
  const opened = []
  globalThis.window = {
    addEventListener() {}, removeEventListener() {},
    dsBotApp: {
      notify: notice => { notices.push(notice) }, setBadge: count => { badges.push(count) },
      onOpenSession: listener => { openListeners.add(listener); return () => openListeners.delete(listener) },
    },
  }
  globalThis.document = { visibilityState: 'visible', hasFocus: () => false }
  const code = await loadClientBundle("export { AgentWorkNotifications, NotificationWatcher } from './src/client/notifications.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, () => harness.React)
  const { AgentWorkNotifications, NotificationWatcher } = module.exports
  let mode = 'agent'
  let roster = indexRoster({ readOnly: true, bots: [{ id: 'writer', name: 'Writer' }], agents: [{ id: 'project', name: 'Project Agent', sessions: ['agent-a', 'agent-b'] }], inbox: { items: [] } })
  let statuses = new Map()
  let completions = {}
  const props = {
    actions: { openSession: sessionId => opened.push(sessionId) },
    useSurface: pick => pick({ mode }), useRoster: pick => pick(roster), useSessionStatus: pick => pick(statuses),
    useSessions: pick => pick({ byId: {} }), useBotCompletions: pick => pick(completions),
  }
  const draw = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement(AgentWorkNotifications, props),
    mode === 'bot' ? harness.React.createElement(NotificationWatcher, props) : null))
  t.after(() => { harness.unmount(); Object.assign(globalThis, previous) })
  draw()
  assert.deepEqual(notices, [])
  assert.deepEqual(badges, [0])
  assert.equal(openListeners.size, 1)
  completions = { writer: true }
  draw()
  assert.equal(notices.length, 1, 'a background Bot still notifies in Agent mode')
  assert.equal(notices[0].sessionId, 'writer')
  statuses = new Map([['agent-b', { completionUnread: true }]])
  draw()
  assert.equal(notices.length, 2)
  assert.equal(notices[1].sessionId, 'agent-b')
  assert.equal(badges.at(-1), 2)

  mode = 'bot'
  draw()
  assert.equal(openListeners.size, 1, 'the Agent watcher releases when the Bot overlay mounts')
  assert.equal(notices.length, 2, 'mounting the other surface does not replay old notifications')
  roster = { ...roster, inbox: { items: [{ id: 'agent-work:work-1', kind: 'agent-work', agentId: 'project', sessionId: 'agent-a', group: 'decide' }] } }
  draw()
  assert.equal(notices.length, 3)
  assert.equal(notices[2].sessionId, 'agent-a')
  assert.equal(badges.at(-1), 3)
  for (const listener of openListeners) listener('agent-a')
  assert.deepEqual(opened, ['agent-a'])

  mode = 'agent'
  draw()
  assert.equal(openListeners.size, 1)
  assert.equal(notices.length, 3)
  roster = { ...roster, inbox: { items: [{ id: 'agent-work:work-2', kind: 'agent-work', agentId: 'project', sessionId: 'agent-a', group: 'decide' }] } }
  draw()
  assert.equal(notices.length, 4, 'a new pending item still notifies after switching back')
  draw()
  assert.equal(notices.length, 4, 'unchanged snapshots do not notify twice')
  assert.equal(notices.every(notice => !notice.body.includes('work-')), true, 'notifications omit task payloads')
  harness.unmount()
  assert.equal(openListeners.size, 0)
})
