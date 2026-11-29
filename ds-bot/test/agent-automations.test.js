import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installAgentAutomations } from '../src/host/agent-automations.js'

const updatedAt = '2026-11-20T03:00:00.000Z'
const existing = { kind: 'session', sessionId: 'agent-session' }
const generated = { targetSessionId: 'generated', messageId: 'delivery-message' }
const task = (id, target, involvedSessionIds, overrides = {}) => ({
  id, title: id, prompt: 'Check the report.', kind: 'rrule', rrule: 'DTSTART:20261201T090000Z\nRRULE:FREQ=MONTHLY',
  scheduledAt: '2026-12-01T09:00:00.000Z', updatedAt, status: 'active', target, involvedSessionIds, ...overrides,
})

function fixture() {
  const listeners = new Map()
  const events = []
  const writes = []
  const owner = { id: 'main-agent', sessions: ['agent-session'] }
  const archived = new Set()
  const external = new Set(['bot-session', 'group-session'])
  const entries = new Map([
    ['owned', task('owned', existing, ['agent-session'])],
    ['foreign', task('foreign', { kind: 'session', sessionId: 'bot-session' }, ['agent-session', 'bot-session'])],
    ['unrelated', task('unrelated', { kind: 'session', sessionId: 'other-session' }, ['agent-session', 'other-session'])],
    ['convert', task('convert', { kind: 'session', sessionId: 'generated' }, ['agent-session', 'generated'], { lastDelivery: generated })],
    ['repeat', task('repeat', { kind: 'new', create: {} }, ['agent-session'], { lastDelivery: generated })],
    ['foreign-new', task('foreign-new', { kind: 'new', create: {} }, ['bot-session', 'agent-session'])],
  ])
  const histories = new Map([['repeat', [{ ...generated, prompt: 'The saved prompt.' }, { targetSessionId: 'bot-session', messageId: 'foreign-delivery' }]]])
  const service = {
    catalog: async () => [...entries.values()],
    view: async ({ id }) => entries.get(id) ?? { id, code: 'schedule_not_found' },
    history: async ({ id, before }) => {
      const source = histories.get(id) ?? []
      const start = before === undefined ? 0 : source.findIndex(record => record.messageId === before) + 1
      if (before !== undefined && start === 0) return { id, code: 'delivery_cursor_not_found' }
      return { id, records: source.slice(start), earlierRecordsUnavailable: id === 'repeat', earlierRecordsPruned: true }
    },
    create: async (request, actorSessionId) => {
      writes.push(['create', request, actorSessionId])
      return task('created', request.target, [actorSessionId])
    },
    edit: async (request, actorSessionId) => {
      writes.push(['edit', request, actorSessionId])
      const stored = entries.get(request.id)
      return (stored?.updatedAt ?? null) !== request.expectedUpdatedAt
        ? { id: request.id, code: 'schedule_conflict' }
        : request.action === 'delete' ? { id: request.id, deleted: true } : { ...stored, ...request.patch }
    },
    run: async (request) => {
      writes.push(['run', request])
      return request.id === 'repeat' ? { id: request.id, code: 'schedule_execution_pending' } : entries.get(request.id)
    },
  }
  const rt = {
    ctx: {
      on: (event, fn) => listeners.set(event, fn),
      get: name => name === 'schedule' ? service : undefined,
      workspaceRegistry: { get: id => ({ permitted: { id, path: '/workspace/safe' }, protected: { id, path: '/protected' } })[id], get archivedSessionIds() { return [...archived] } },
    },
    agentOf: id => owner.sessions.includes(id) ? owner : undefined,
    state: { agents: { [owner.id]: owner } },
    isBotSession: id => external.has(id),
    resolveAgent: async id => ({ session: { id, header: {} } }),
    teamFolder: () => '/workspace/default',
    cleanWorkDir: async path => {
      if (path === '/protected') throw new Error('Protected folder')
      return path === '/workspace/default' ? undefined : path
    },
    adoptAgentSession: async (agentId, sessionId) => {
      writes.push(['adopt', agentId, sessionId])
      owner.sessions.push(sessionId)
      return sessionId
    },
    readOnly: () => undefined,
    publishLocalFeed: (...event) => events.push(event),
  }
  return { rt, service, writes, events, listeners, entries, archived, endpoint: installAgentAutomations(rt, true).endpoint }
}

test('lists only ordinary Agent schedules and scopes delivery history to the same owner', async () => {
  const { endpoint, listeners, events } = fixture()
  const { available, tasks } = await endpoint('list', {})
  assert.equal(available, true)
  assert.deepEqual(tasks.map(row => row.id), ['owned', 'convert', 'repeat'])
  assert.equal(tasks.some(row => Object.hasOwn(row, 'involvedSessionIds')), false)
  await assert.rejects(endpoint('history', { id: 'foreign' }), { code: 'bot/not-found' })
  const page = await endpoint('history', { id: 'repeat' })
  assert.deepEqual(page.records.map(record => record.targetSessionId), ['generated'])
  assert.equal(page.earlierRecordsUnavailable, true)
  listeners.get('schedule/changed')()
  assert.deepEqual(events, [['agent-automations', {}]])
})

test('creates a recurring task with a registered, safe default or explicit workspace and its MoMo actor', async () => {
  const { endpoint, writes } = fixture()
  const draft = { title: 'Report', prompt: 'Check the report.', timing: { kind: 'every', every_seconds: 900 } }
  await endpoint('create', { ...draft, target: { kind: 'new', workspaceId: 'permitted' }, sessionId: 'agent-session' })
  await endpoint('create', { ...draft, target: { kind: 'new_once' }, sessionId: 'agent-session' })
  assert.deepEqual(writes, [
    ['create', { ...draft, target: { kind: 'new', create: { cwd: '/workspace/safe' } } }, 'agent-session'],
    ['create', { ...draft, target: { kind: 'new_once', create: { cwd: '/workspace/default' } } }, 'agent-session'],
  ])
  await assert.rejects(endpoint('create', { ...draft, target: { kind: 'new', workspaceId: 'protected' } }), { code: 'bot/refused' })
  await assert.rejects(endpoint('create', { ...draft, target: { kind: 'session', sessionId: 'group-session' } }), { code: 'bot/refused' })
  await assert.rejects(endpoint('create', { ...draft, target: { kind: 'new', create: { cwd: '/other' } } }), { code: 'bot/invalid' })
  assert.equal(writes.length, 2)
})

test('passes optimistic revisions through and leaves advanced timing untouched for title-only edits', async () => {
  const { endpoint, writes } = fixture()
  const body = { id: 'owned', expectedUpdatedAt: updatedAt, patch: { title: 'New title' } }
  const row = await endpoint('edit', body)
  assert.equal(row.rrule, 'DTSTART:20261201T090000Z\nRRULE:FREQ=MONTHLY')
  assert.deepEqual(writes[0], ['edit', { id: 'owned', action: 'update', expectedUpdatedAt: updatedAt, patch: { title: 'New title' } }, 'agent-session'])
  await assert.rejects(endpoint('edit', { ...body, expectedUpdatedAt: '2026-11-19T03:00:00.000Z' }), { code: 'bot/stale' })
  await assert.rejects(endpoint('delete', { id: 'owned' }), { code: 'bot/invalid' })
  assert.deepEqual(await endpoint('delete', { id: 'owned', expectedUpdatedAt: updatedAt }), { id: 'owned', deleted: true })
})

test('read-only and remote callers cannot start deliveries; pending execution is not reported as delivery', async () => {
  const { rt, endpoint, writes } = fixture()
  rt.readOnly = () => 'Read-only test worker'
  assert.equal((await endpoint('list', {})).tasks.length, 3)
  await assert.rejects(endpoint('run', { id: 'owned' }), { code: 'bot/read-only' })
  await assert.rejects(endpoint('list', {}, undefined, { remote: true }), { code: 'bot/refused' })
  assert.equal(writes.length, 0)
  rt.readOnly = () => undefined
  await assert.rejects(endpoint('run', { id: 'foreign' }), { code: 'bot/not-found' })
  assert.deepEqual(await endpoint('run', { id: 'repeat' }), { status: 'pending' })
  assert.deepEqual(await endpoint('run', { id: 'owned' }), { status: 'delivered' })
})

test('opens a generated session only from its actual saved receipt and never adopts foreign or archived sessions', async () => {
  const { endpoint, writes, archived } = fixture()
  await assert.rejects(endpoint('open', { id: 'repeat', messageId: 'missing', sessionId: 'generated' }), { code: 'bot/not-found' })
  await assert.rejects(endpoint('open', { id: 'repeat', messageId: 'foreign-delivery', sessionId: 'bot-session' }), { code: 'bot/not-found' })
  await assert.rejects(endpoint('open', { id: 'repeat', messageId: 'delivery-message', sessionId: 'other-session' }), { code: 'bot/not-found' })
  archived.add('generated')
  await assert.rejects(endpoint('open', { id: 'repeat', messageId: 'delivery-message', sessionId: 'generated' }), { code: 'bot/not-found' })
  archived.clear()
  assert.deepEqual(await endpoint('open', { id: 'repeat', messageId: 'delivery-message', sessionId: 'generated' }), { sessionId: 'generated' })
  assert.deepEqual(writes, [['adopt', 'main-agent', 'generated']])
})
