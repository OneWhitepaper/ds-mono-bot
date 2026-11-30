import assert from 'node:assert/strict'
import { test } from 'node:test'
import { watchBotCompletions } from '../src/client/bot-completions.js'
import { inboxCoversChat } from '../src/client/inbox-state.js'
import { createSource } from '../src/client/sources.js'

test('Inbox covers chat only in the full-page plugin or a desktop overlay', () => {
  assert.equal(inboxCoversChat(), false)
  assert.equal(inboxCoversChat({ inbox: false, inboxOverlay: true }), false)
  assert.equal(inboxCoversChat({ inbox: true }), true)
  assert.equal(inboxCoversChat({ inbox: true, inboxDocked: true }), false)
  assert.equal(inboxCoversChat({ inbox: true, inboxDocked: true, inboxOverlay: true }), true)
})

test('docked Inbox keeps the visible conversation read while preserving background replies', () => {
  const ids = ['b1', 'b2', 'b1-side']
  const roster = createSource({ bots: [
    { id: 'b1', sessionId: 'b1', conversations: [{ id: 'side', botId: 'b1', sessionId: 'b1-side' }] },
    { id: 'b2', sessionId: 'b2' },
  ] })
  const sessions = createSource({
    ids,
    byId: Object.fromEntries(ids.map(id => [id, {
      id,
      retainedBy: { mainView: id === 'b1' ? 1 : 0 },
      projectionValues: { turnOutline: [{ turn: 0, response: 'earlier reply' }] },
    }])),
  })
  const statuses = createSource(new Map(ids.map(id => [id, { running: false, completionUnread: false }])))
  const unread = createSource({})
  const ui = createSource({ inbox: false, inboxDocked: true, inboxOverlay: false })
  const append = (sessionIds, turn) => sessions.set(list => ({
    ...list,
    byId: Object.fromEntries(Object.entries(list.byId).map(([id, row]) => [id, sessionIds.includes(id) ? {
      ...row,
      projectionValues: { turnOutline: [...row.projectionValues.turnOutline, { turn, response: `reply ${turn}` }] },
    } : row])),
  }))
  const stop = watchBotCompletions({ roster, sessions, statuses, unread, ui })
  try {
    ui.set(state => ({ ...state, inbox: true }))
    append(ids, 1)
    assert.deepEqual(unread.getSnapshot(), { b2: true, 'b1-side': true })

    ui.set(state => ({ ...state, inboxOverlay: true }))
    append(['b1'], 2)
    assert.deepEqual(unread.getSnapshot(), { b1: true, b2: true, 'b1-side': true })

    ui.set(state => ({ ...state, inboxOverlay: false }))
    assert.deepEqual(unread.getSnapshot(), { b2: true, 'b1-side': true }, 'revealing chat clears only its own unread reply')
    ui.set(state => ({ ...state, inbox: false }))
    assert.deepEqual(unread.getSnapshot(), { b2: true, 'b1-side': true })
  } finally {
    stop()
  }
})
