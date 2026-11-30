import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterInbox, inboxHistory, inboxOverview } from '../src/client/inbox-filter.js'
import { indexRoster } from '../src/client/sources.js'

test('inbox search requires every term and combines with exact source and state filters', () => {
  const rows = [
    { id: 'a', botId: 'writer', name: 'Writer', title: 'Release notes', preview: 'Ready for review', state: 'unread' },
    { id: 'b', botId: 'coder', name: 'Coder', title: 'Release build', preview: 'Still running', state: 'working' },
    { id: 'c', roomId: 'desk', name: 'Desk', title: 'Release notes', preview: 'Review done', state: 'finished' },
  ]
  assert.deepEqual(filterInbox(rows, { query: '  RELEASE  review  ', source: 'writer', state: 'unread' }).map(row => row.id), ['a'])
  assert.deepEqual(filterInbox(rows, { query: 'release missing' }), [])
  assert.deepEqual(filterInbox(rows, { source: 'desk' }).map(row => row.id), ['c'])
})

test('overview separates pinned/active/recent, caps recent to ten and omits empty new chats', () => {
  const rows = [
    { id: 'pin', pinned: true, state: 'finished', at: 0 },
    { id: 'empty', state: 'finished', turn: -1, at: 99 },
    { id: 'active', state: 'waiting', at: 100 },
    ...Array.from({ length: 20 }, (_, id) => ({ id: String(id), state: 'finished', turn: 1, at: id })),
  ]
  const groups = inboxOverview(rows)
  assert.deepEqual(groups.map(([title, rows]) => [title, rows.length]), [['Pinned conversations', 1], ['Active conversations', 1], ['Recently finished', 10]])
  assert.equal(groups[2][1][0].id, '19')
  assert.ok(groups.every(([, rows]) => rows.every(row => row.id !== 'empty')))
})

test('history uses distinct occurrences and current source metadata without preserving card payloads', () => {
  const roster = indexRoster({ bots: [{ id: 'bot', name: 'Writer', conversations: [{ id: 'side', sessionId: 's', title: 'Archived work', archived: true }] }], rooms: [], inbox: { history: [
    { id: 'question:one', kind: 'question', group: 'decide', ref: 'one', botId: 'bot', sessionId: 's', resolvedAt: 20 },
    { id: 'question:one', kind: 'question', group: 'decide', ref: 'one', botId: 'bot', sessionId: 's', resolvedAt: 30 },
    { id: 'question:deleted', kind: 'question', group: 'decide', ref: 'deleted', botId: 'gone', resolvedAt: 40 },
  ] } })
  const history = inboxHistory(roster)
  assert.equal(history.length, 2)
  assert.deepEqual(history.map(row => row.key), ['question:one:30', 'question:one:20'])
  assert.equal(history[0].archived, true)
  assert.equal(history[0].title, 'Archived work')
  assert.equal(history[0].preview, 'Question')
})
