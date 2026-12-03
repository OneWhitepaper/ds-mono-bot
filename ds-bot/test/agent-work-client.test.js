import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentSessionOwner, agentWorkForSession, agentWorkNeedsAttention, agentWorkTarget } from '../src/client/agent-work-model.js'
import { inboxConversations } from '../src/client/inbox-model.js'
import { notificationRows, notifyKind } from '../src/client/notify.js'
import { readInboxContext } from '../src/client/inbox-context.js'
import { filterInbox, inboxHistory } from '../src/client/inbox-filter.js'
import { indexRoster } from '../src/client/sources.js'

const requester = sessionId => ({ kind: 'agent', agentId: 'project', sessionId, displayName: 'Project Agent', key: `agent:project:${sessionId}` })
const work = (sessionId = 'agent-a', extra = {}) => ({ id: 'work-1', workRef: 'W1', requester: requester(sessionId), targetBotId: 'writer', targetName: 'Writer', status: 'waiting', revision: 3, updatedAt: 100, ...extra })
const rosterOf = items => indexRoster({ bots: [{ id: 'writer', name: 'Writer' }], agents: [{ id: 'project', name: 'Project Agent', sessions: ['agent-a', 'agent-b'] }], inbox: { items: items ?? [] } })

test('Agent work views and mutation targets remain bound to the exact original session', () => {
  const rows = [work(), work('agent-b', { id: 'work-2' }), { ...work(), requester: { kind: 'bot', sessionId: 'agent-a' } }]
  assert.deepEqual(agentWorkForSession(rows, 'agent-a').map(row => row.id), ['work-1'])
  assert.deepEqual(agentWorkTarget(rows[0], 'agent-a'), { sessionId: 'agent-a', id: 'work-1', revision: 3 })
  assert.equal(agentWorkTarget(rows[0], 'agent-b'), undefined)
  assert.equal(agentWorkTarget(rows[2], 'agent-a'), undefined)
  assert.equal(agentSessionOwner(rosterOf(), 'agent-a', 'project')?.id, 'project')
  assert.equal(agentSessionOwner(rosterOf(), 'agent-a', 'other'), undefined)
  assert.equal(agentSessionOwner(rosterOf(), 'retired'), undefined)
})

test('only actual waits and verification states require attention', () => {
  for (const state of ['idle', 'queued', 'running', 'waiting', 'done', 'stopped']) assert.equal(agentWorkNeedsAttention(work('agent-a', { status: state })), false)
  for (const state of ['paused', 'needs_verification', 'failed']) assert.equal(agentWorkNeedsAttention(work('agent-a', { status: state })), true)
  assert.equal(agentWorkNeedsAttention(work('agent-a', { canAnswer: true })), true)
})

test('Agent inbox and notification rows keep two sessions separate and ignore Bot completion flags', () => {
  const item = { id: 'agent-work:work-1', kind: 'agent-work', ref: 'work-1', agentId: 'project', sessionId: 'agent-a', requester: requester('agent-a'), group: 'decide' }
  const roster = rosterOf([item])
  const statuses = new Map([['agent-b', { completionUnread: true }]])
  const rows = inboxConversations({ roster, statuses, completions: {} }).filter(row => row.agent)
  assert.deepEqual(rows.map(row => [row.sessionId, row.pending, row.unread]), [['agent-a', true, false], ['agent-b', false, true]])
  assert.equal(rows[0].botId, undefined)
  assert.equal(rows[0].ownerId, 'agent:project:agent-a')
  const notices = notificationRows({ roster, statuses, completions: {} }).filter(row => row.agent)
  assert.equal(notifyKind({ before: {}, after: notices[0].status, enabled: true }), 'question')
  assert.equal(notifyKind({ before: notices[0].status, after: notices[0].status, enabled: true }), undefined)
})

test('Agent inbox source filtering and resolved history retain their exact session', () => {
  const roster = rosterOf()
  roster.inbox.history = [{ id: 'agent-work:work-1', kind: 'agent-work', agentId: 'project', sessionId: 'agent-a', requester: requester('agent-a'), resolvedAt: 100 }]
  const history = inboxHistory(roster)
  assert.equal(history[0].agent.id, 'project')
  assert.equal(history[0].unavailable, false)
  assert.equal(filterInbox(history, { source: 'agent:project:agent-a', roster }).length, 1)
  assert.equal(filterInbox(history, { source: 'agent:project:agent-b', roster }).length, 0)
})

test('Agent inbox context opens its original session without fetching a Bot transcript', async () => {
  const calls = []
  const context = await readInboxContext(async (...args) => { calls.push(args); return {} }, rosterOf(), { agentId: 'project', sessionId: 'agent-a' })
  assert.deepEqual(context, { messages: [], unavailable: true, openInChat: true })
  assert.deepEqual(calls, [])
  await assert.rejects(readInboxContext(async () => {}, rosterOf(), { agentId: 'project', sessionId: 'agent-bad' }), /no longer available/)
})
