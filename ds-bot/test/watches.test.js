import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApiRoutes } from '../src/host/api/routes.js'
import { connectGmail } from '../src/host/connectors/mail/transport.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install } from '../src/host/watches.js'
import { isComputerOnlyEndpoint } from '../src/shared/remote-endpoints.js'

function harness(t, overrides = {}, state = { bots: {
  observer: { id: 'observer', conversations: [{ id: 'review', sessionId: 'review-1' }] },
  Worker: { id: 'Worker' },
} }, watchDeps = {}) {
  const lease = {}
  const disposers = []
  let at = 1_000_000
  let latestSeq = 12
  let readOnly
  let check
  let inbox
  let saves = 0
  const rt = {
    state,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { events: async () => ({ records: [], cursor: latestSeq }) },
    },
    botOf: id => Object.hasOwn(state.bots, id) ? state.bots[id] : undefined,
    roomOf: id => id === 'room' ? { id, members: ['observer', 'Worker'] } : undefined,
    chatOf: id => `session-${id}`,
    readOnly: () => readOnly,
    hasLoaded: () => true,
    refresh: async () => {},
    teamWriteLease: () => lease,
    assertTeamWriteLease: value => assert.equal(value, lease),
    addInboxSource: read => { inbox = read; return () => { inbox = undefined } },
    save: async opts => {
      const rollback = opts.stage()
      rollback()
      opts.commit()
      saves += 1
    },
    ...overrides,
  }
  install(rt, { now: () => at, ticker: fn => { check = fn; return 0 }, ...watchDeps })
  const dispose = () => Promise.all(disposers.map(fn => fn()))
  t.after(dispose)
  const run = (action, args) => rt.watchEndpoint(`watch-${action}`, args)
  const create = (args = {}) => run('save', { name: 'Review watch', source: 'session', sourceBotId: 'Worker', mode: 'notify', botId: 'observer', ...args })
  return {
    rt, run, create, dispose, tick: () => check(), inbox: () => inbox?.(),
    seq: value => { latestSeq = value },
    time: value => { at = +value },
    advance: seconds => { at += seconds * 1_000 },
    makeReader: () => { readOnly = 'read only' },
    saves: () => saves,
  }
}

function eventBooks() {
  const books = new Map()
  const records = book => books.get(book) ?? []
  return {
    records,
    lastSeq: book => records(book).at(-1)?.seq ?? 0,
    append: (book, row) => books.set(book, [...records(book), row]),
    written: async () => {},
  }
}

test('the first observation is silent, later changes are delivered once, and the baseline survives restart', async t => {
  const app = harness(t)
  const { id } = (await app.create()).rules[0]
  let view = await app.run('check', { id })
  assert.deepEqual(view.records.map(row => row.status), ['baseline'])
  assert.equal(view.rules[0].baseline, undefined)
  assert.deepEqual(app.inbox(), [])
  app.seq(13)
  app.advance(60)
  view = await app.run('check', { id })
  assert.deepEqual(view.records.map(row => row.status), ['notified', 'baseline'])
  assert.equal(app.inbox()[0].kind, 'watch-event')
  const persisted = JSON.parse(JSON.stringify(app.rt.state))
  await app.dispose()
  const restarted = harness(t, {}, persisted)
  restarted.seq(13)
  await restarted.tick()
  assert.equal(restarted.saves(), 0)
  assert.equal(restarted.inbox().length, 1)
})

test('filtered session watches compare matching event sequences and handle a part switch silently', async t => {
  const app = harness(t)
  let sid = 'initial-chat'
  const records = []
  const add = (type, reason) => records.push({ event: { type, seq: records.length + 1, data: { reason: { kind: reason } } } })
  app.rt.chatOf = id => id === 'Worker' ? sid : 'observer-chat'
  app.rt.ctx.sessionController.events = async () => ({ records, cursor: records.length })
  add('turn/end', 'completed')
  const { id } = (await app.create({ signal: 'error' })).rules[0]
  await app.run('check', { id })
  add('turn/end', 'completed')
  await app.run('check', { id })
  assert.equal(app.inbox().length, 0)
  add('turn/end', 'error')
  await app.run('check', { id })
  await app.run('check', { id })
  assert.equal(app.inbox().length, 1)
  sid = 'switched-chat'
  await app.run('check', { id })
  assert.equal(app.inbox().length, 1)
})

test('work signals detect newly matching status, optional exact work references, and scope changes', async t => {
  const work = { workId: 'one', workRef: '123', botId: 'Worker', kind: 'task', status: 'running', updatedAt: 1_000_000 }
  const unrelated = { workId: 'two', botId: 'observer', kind: 'task', status: 'done' }
  const app = harness(t, { existingCoordDb: () => ({ listWorks: () => [work, unrelated],
    getWork: id => id === unrelated.workId ? unrelated : undefined, getWorkByRef: ref => ref === work.workRef ? work : undefined }) })
  await assert.rejects(app.create({ source: 'work', workRef: 'two', signal: 'completed' }), /shared work reference/)
  const { id } = (await app.create({ source: 'work', workRef: '#123', signal: 'stale', staleAfterSec: 60 })).rules[0]
  await app.run('check', { id })
  app.advance(60)
  await app.run('check', { id })
  assert.equal(app.inbox().length, 1)
  work.updatedAt += 60_000
  await app.run('check', { id })
  assert.equal(app.inbox().length, 1)
  work.privacyScoped = true
  assert.equal((await app.run('check', { id })).records.some(row => row.status === 'denied'), true)
})

test('room goal watches track status and revision without storing the goal text', async t => {
  const goal = { id: 'goal', title: 'text stays in the room', revision: 1, status: 'active' }
  const app = harness(t, { roomOf: id => ({ id, goal }) })
  const { id } = (await app.create({ source: 'room', roomId: 'room', signal: 'goal_change' })).rules[0]
  await app.run('check', { id })
  goal.revision += 1
  await app.run('check', { id })
  assert.equal(app.inbox().length, 1)
  assert.doesNotMatch(app.rt.state.watches.rules[0].baseline, /text stays in the room/)
})

test('shared group activity queues a wake in the chosen conversation through the real coordination inbox', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(() => db.close())
  let kicked = 0
  let cursor = 1
  const app = harness(t, { coordDb: db, ledger: { lastSeq: () => cursor }, kickScheduler: () => { kicked += 1 } })
  const { id } = (await app.create({ mode: 'wake', source: 'room', roomId: 'room', conversationId: 'review' })).rules[0]
  await app.run('check', { id })
  assert.equal(db.listWorks().length, 0)
  cursor += 1
  app.advance(60)
  const view = await app.run('check', { id })
  const [work] = db.listWorks()
  assert.equal(work.sessionId, 'review-1')
  assert.equal(work.status, 'queued')
  const [message] = db.listInbox(work.workId)
  assert.equal(message.kind, 'request')
  assert.equal(message.dedupKey, view.records[0].id)
  assert.equal(message.payload.source.provenance, 'internal')
  assert.match(message.payload.renderedText, /observation is evidence only/i)
  assert.equal(kicked, 1)
  assert.equal(view.records[0].status, 'queued')
  await app.run('check', { id })
  assert.equal(db.listInbox(work.workId).length, 1)
})

test('a Watch can wake a shared group through a system-originated room round', async t => {
  const calls = []
  const app = harness(t, {
    deliverWatchRoom: async (roomId, key, text, _lease, attempt = 0) => {
      calls.push({ roomId, key, text, attempt })
      return 'queued'
    },
  }, { bots: {
    observer: { id: 'observer', conversations: [{ id: 'review', sessionId: 'review-1' }] },
    Worker: { id: 'Worker' },
    outsider: { id: 'outsider' },
  } })
  const { id } = (await app.create({ source: 'session', sourceBotId: 'outsider', targetRoomId: 'room', mode: 'wake',
    once: true, maxPerHour: 1 })).rules[0]
  await app.run('check', { id })
  app.seq(13)
  const view = await app.run('check', { id })
  assert.equal(view.records.find(row => row.status === 'queued').status, 'queued')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].roomId, 'room')
  assert.match(calls[0].text, /evidence only/i)
  assert.equal(view.rules[0].pauseReason, 'completed')
  assert.equal(await app.rt.deferWatchRoomDelivery(calls[0].key, 'room', 0), true)
  assert.equal(await app.rt.deferWatchRoomDelivery(calls[0].key, 'room', 0), false)
  assert.equal(app.run('list').rules[0].active, true)
  assert.equal(app.run('list').records.find(row => row.id === calls[0].key).status, 'deferred')
  app.advance(60)
  await app.tick()
  assert.deepEqual(calls, [calls[0], { ...calls[0], attempt: 1 }])
  assert.equal(app.run('list').rules[0].pauseReason, 'completed')
})

test('one observation stages all destinations and independently retries only the unfinished target', async t => {
  const ledger = eventBooks()
  const attempts = []
  const app = harness(t, { ledger, dispatchNote: async (address, _text, opts) => {
    attempts.push({ address, ...opts })
    const staged = app.rt.state.watches.records.filter(row => row.eventId)
    assert.equal(staged.length, 2)
    assert.equal(new Set(staged.map(row => row.eventId)).size, 1)
    const raw = ledger.records('events-1970-01').find(row => row.id === staged[0].eventId)
    assert.equal(raw.deliveryPlan.length, 2)
    return attempts.length === 1 ? {} : { delivered: true }
  } })
  await app.run('bot-access', { botId: 'observer', allowed: true })
  const { id } = (await app.create({ once: true, destinations: [{ botId: 'Worker', mode: 'context' }] })).rules[0]
  await app.run('check', { id })
  app.seq(13)
  const pending = await app.run('check', { id })
  assert.equal(pending.rules[0].active, true)
  assert.deepEqual(pending.botAccess, ['observer'])
  assert.deepEqual(pending.records.filter(row => row.eventId).map(row => row.status).sort(), ['notified', 'retry'])
  assert.equal(app.inbox().length, 1)
  app.advance(60)
  await app.tick()
  const finished = await app.run('list')
  assert.deepEqual(finished.records.filter(row => row.eventId).map(row => row.status).sort(), ['context', 'notified'])
  assert.equal(finished.rules[0].pauseReason, 'completed')
  assert.equal(app.inbox().length, 1)
  assert.deepEqual(attempts, [attempts[0], attempts[0]])
  const { events } = await app.rt.watchEndpoint('events-list', { watchId: id })
  assert.equal(events.length, 1)
  assert.equal(events[0].eventType, 'session.changed')
  assert.equal(events[0].trust, 'internal')
  assert.equal(ledger.records('events-1970-01').length, 1)
})

test('cold restart keeps a complete ledger plan and retries only the unfinished destination', async t => {
  const home = await mkdtemp(join(tmpdir(), 'momo-watch-restart-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const attempted = []
  const app = harness(t, { home, warn: () => {}, dispatchNote: async (_address, _text, options) => {
    attempted.push(options.idempotencyKey)
    return {}
  } })
  installLedger(app.rt)
  const { id } = (await app.create({ once: true, destinations: [{ botId: 'Worker', mode: 'context' }] })).rules[0]
  await app.run('check', { id })
  app.seq(13)
  await app.run('check', { id })
  const persisted = JSON.parse(JSON.stringify(app.rt.state))
  await app.dispose()

  const restarted = harness(t, { home, warn: () => {}, dispatchNote: async (_address, _text, options) => {
    attempted.push(options.idempotencyKey)
    return { delivered: true }
  } }, persisted)
  installLedger(restarted.rt)
  restarted.seq(13)
  const books = () => restarted.rt.ledger.records('events-1970-01')
  assert.equal(books()[0].deliveryPlan.length, 2)
  assert.equal(restarted.inbox().length, 1)
  restarted.advance(60)
  await restarted.tick()
  assert.deepEqual(attempted, [attempted[0], attempted[0]])
  assert.deepEqual(restarted.run('list').records.filter(row => row.eventId).map(row => row.status).sort(), ['context', 'notified'])
  assert.equal(restarted.run('list').rules[0].pauseReason, 'completed')
  assert.equal(restarted.inbox().length, 1)
  assert.equal(books().length, 1)
})

test('raw events restrict private shards and redact sensitive structured fields in local views', async t => {
  const ledger = eventBooks()
  const app = harness(t, { ledger })
  app.rt.state.bots.Worker.private = true
  const event = { seq: 1, id: 'public-event', recordKind: 'event', time: 1_000_000, eventType: 'deploy.finished',
    source: { kind: 'api', id: 'deploy' }, trust: 'external_untrusted',
    payload: { note: 'deployed', token: 'example-sensitive-value', nested: { clientSecret: 'example-sensitive-value' } } }
  ledger.append('events-1970-01', event)
  ledger.append('events-1970-01', { ...event, id: 'malformed-event', source: null })
  ledger.append('events-priv-Worker-1970-01', { ...event, id: 'private-event', privateBotId: 'Worker' })
  const { events } = await app.rt.watchEndpoint('events-list', { kind: 'api', eventType: 'deploy.finished' })
  assert.deepEqual(events.map(row => row.id), ['public-event'])
  assert.equal(events[0].payload, undefined)
  assert.throws(() => app.rt.watchEndpoint('events-read', { id: 'private-event' }), /unavailable/)
  const { event: read } = await app.rt.watchEndpoint('events-read', { id: 'private-event', privateBotId: 'Worker' })
  assert.deepEqual(read.payload, { note: 'deployed', token: '[redacted]', nested: { clientSecret: '[redacted]' } })
  assert.equal(isComputerOnlyEndpoint('events-list'), true)
  assert.equal(isComputerOnlyEndpoint('events-read'), true)
})

test('legacy Watch and subscription imports preserve supported settings, stay paused, and deduplicate', async t => {
  const apiToken = { keyId: 'sender', scopes: ['event:ingest'], targetScope: 'all_public' }
  const app = harness(t, { apiView: () => ({ tokens: [apiToken] }) })
  const target = { kind: 'bot', botId: 'observer' }
  const json = { watches: [
    { kind: 'session', name: 'Session watch', target, mode: 'notify', enabled: true,
      config: { botId: 'Worker', events: ['error', 'reply'] } },
    { kind: 'http', name: 'Page watch', target, mode: 'context', config: { url: 'https://example.org', mode: 'change' } },
    { kind: 'http', target, config: { url: 'https://127.0.0.1/private' } },
    { kind: 'room', target: { kind: 'room', roomId: 'room' }, mode: 'notify', config: { roomId: 'room' } },
  ] }
  const document = JSON.stringify(json)
  const imported = await app.run('import', { document })
  assert.deepEqual(imported.importSummary, { imported: 4, duplicates: 0, skipped: 1 })
  assert.deepEqual(imported.rules.map(row => row.signal ?? row.httpMode ?? row.targetRoomId), ['error', 'reply', 'content', 'room'])
  assert.equal(imported.rules.every(row => !row.active), true)
  assert.deepEqual((await app.run('import', { document })).importSummary, { imported: 0, duplicates: 4, skipped: 1 })
  const subscription = JSON.stringify({ subscriptions: [{ name: 'Legacy build', target, enabled: true, mode: 'wake',
    match: { sourceKind: 'api', sourceId: 'pipeline', eventTypes: ['build.done'], threadKey: 'production' },
    fastPath: { coalesceMs: 1_500, maxPerHour: 3, quietHours: { start: '22:00', end: '07:00', tz: 'Asia/Tokyo', action: 'drop' } } }] })
  assert.equal((await app.run('import', { document: subscription })).importSummary.skipped, 1)
  const push = (await app.run('import', { document: subscription, keyId: apiToken.keyId })).rules.at(-1)
  assert.deepEqual([push.active, push.pushThreadKey, push.coalesceSec, push.maxPerHour], [false, 'production', 2, 3])
  assert.deepEqual([push.quietStart, push.quietEnd, push.quietTimeZone, push.quietAction], ['22:00', '07:00', 'Asia/Tokyo', 'drop'])
  await assert.rejects(app.create({ source: 'push', keyId: apiToken.keyId, pushSource: 'pipeline', eventType: 'build.done',
    destinations: [{ botId: 'Worker', mode: 'context' }] }), /targeted by the event/)
  assert.equal(isComputerOnlyEndpoint('watch-import'), true)
})

test('context failures retry with the same delivery key and stop once the target becomes private', async t => {
  const attempts = []
  const app = harness(t, { dispatchNote: async (_address, text, opts) => { attempts.push({ text, ...opts }); return {} } })
  const { id } = (await app.create({ mode: 'context' })).rules[0]
  await app.run('check', { id })
  app.seq(13)
  app.advance(60)
  const retry = await app.run('check', { id })
  assert.equal(retry.records[0].status, 'retry')
  app.advance(60)
  await app.run('check', { id })
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0], attempts[1])
  app.rt.state.bots.observer.private = true
  app.advance(60)
  const denied = await app.run('check', { id })
  assert.equal(denied.records[0].status, 'denied')
  assert.equal(attempts.length, 2)
})

test('a read-only or stopped host does not poll or mutate rules', async t => {
  const app = harness(t)
  const { id } = (await app.create()).rules[0]
  app.makeReader()
  await app.tick()
  await assert.rejects(app.run('check', { id }), { code: 'bot/read-only' })
  await assert.rejects(app.create(), { code: 'bot/read-only' })
  assert.equal(app.run('list').records.length, 0)
  await app.dispose()
  await app.tick()
  assert.equal(app.saves(), 1)
})

test('workspace watches compare metadata and handle fenced paths, symlinks, and paused baselines', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'momo-watch-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'workspace')
  const selected = join(root, 'watched')
  const external = join(temp, 'external')
  await mkdir(selected, { recursive: true })
  await mkdir(external)
  await symlink(external, join(root, 'escape'), 'junction')
  await symlink(external, join(selected, 'alias'), 'junction')
  const app = harness(t, { teamFolder: () => root })
  await assert.rejects(app.create({ source: 'folder', path: '../external' }), { code: 'bot/invalid' })
  await assert.rejects(app.create({ source: 'folder', path: 'escape' }), { code: 'bot/invalid' })
  const { id } = (await app.create({ source: 'folder', path: 'watched' })).rules[0]
  await app.run('check', { id })
  await writeFile(join(external, 'hidden-from-watch.txt'), 'ignored')
  assert.equal((await app.run('check', { id })).records.length, 1)
  await writeFile(join(selected, 'changes.txt'), 'some content')
  app.advance(60)
  const changed = await app.run('check', { id })
  assert.equal(changed.records[0].status, 'notified')
  assert.doesNotMatch(JSON.stringify(changed.records), /changes.txt|some content/)
  await app.run('toggle', { id, active: false })
  await writeFile(join(selected, 'changes.txt'), 'modified while paused')
  await app.run('toggle', { id, active: true })
  app.advance(60)
  assert.equal((await app.run('check', { id })).records[0].status, 'baseline')
})

test('a wake admitted before a save failure is deduplicated on recovery', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(() => db.close())
  const app = harness(t, { coordDb: db })
  const { id } = (await app.create({ mode: 'wake' })).rules[0]
  await app.run('check', { id })
  app.seq(15)
  app.advance(60)
  const save = app.rt.save
  app.rt.save = async opts => {
    if (db.listWorks().length) throw new Error('simulated state failure after SQLite admission')
    return save(opts)
  }
  await assert.rejects(app.run('check', { id }), /simulated state failure/)
  assert.equal(app.run('list').records[0].status, 'pending')
  const before = db.listInbox(db.listWorks()[0].workId)
  assert.equal(before.length, 1)
  app.rt.save = save
  const after = await app.run('check', { id })
  assert.equal(after.records[0].status, 'queued')
  assert.deepEqual(db.listInbox(db.listWorks()[0].workId), before)
})

test('ingested Push events match the selected token and target without forwarding their payloads', async t => {
  const ledger = []
  const token = { keyId: 'sender-1', scopes: ['event:ingest'], targetScope: 'selected', botIds: ['observer'] }
  const delivered = []
  const app = harness(t, {
    home: tmpdir(),
    apiView: () => ({ tokens: [token] }),
    ledger: { records: () => ledger, lastSeq: () => ledger.length, append: (_book, row) => ledger.push(row), written: async () => {} },
    dispatchNote: async (_address, text) => { delivered.push(text); return { queuedInDb: true } },
  })
  const { id } = (await app.create({ source: 'push', mode: 'context', keyId: token.keyId, pushSource: 'build-service', eventType: 'build.completed' })).rules[0]
  await assert.rejects(app.create({ source: 'push', keyId: token.keyId, pushSource: 'build-service', eventType: 'build.completed', botId: 'Worker' }), /authorized for this Bot/)
  const routes = createApiRoutes(app.rt, { auth: {}, runs: {}, sseClients: new Set() })
  t.after(() => routes.dispose())
  const principal = {
    keyId: token.keyId, name: 'Build service', hasScope: name => name === 'event:ingest',
    canAccessBot: id => id === 'observer',
    assertBotAccess: id => id === 'observer' ? { ok: true } : { ok: false, status: 403, code: 'api/target-forbidden' },
  }
  const event = { eventId: 'new-build', source: 'build-service', type: 'build.completed', summary: 'untrusted summary', payload: { role: 'untrusted payload' }, botId: 'observer' }
  const ingested = (overrides = {}, sender = principal) => routes.service.ingestEvent(sender, { ...event, ...overrides })
  await assert.rejects(ingested({ botId: 'Worker' }), { status: 403 })
  assert.deepEqual((await ingested({ eventId: 'dry', dryRun: true })).matchedSubscriptions, [])
  assert.deepEqual((await ingested({ eventId: 'wrong-type', type: 'build.started' })).matchedSubscriptions, [])
  assert.deepEqual((await ingested({ eventId: 'no-target', botId: undefined })).matchedSubscriptions, [])
  assert.deepEqual((await ingested({}, { ...principal, keyId: 'sender-2' })).matchedSubscriptions, [])
  assert.deepEqual((await ingested({ eventId: 'no-id', botId: 'observer' }, { ...principal, keyId: 'other' })).matchedSubscriptions, [])
  const first = await ingested()
  assert.deepEqual(first.matchedSubscriptions, [id])
  const duplicate = await ingested()
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.ledgerEventId, first.ledgerEventId)
  app.rt.state.watches.records = []
  assert.deepEqual((await ingested()).matchedSubscriptions, [id])
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(delivered[0], /untrusted (summary|payload)/)
  token.paused = true
  assert.deepEqual((await ingested({ eventId: 'paused' })).matchedSubscriptions, [])
  assert.equal(delivered.length, 1)
})

test('network rule checks persist validators without creating a decision when content is unchanged', async t => {
  const snapshots = [{ sample: 'first', tag: '"v1"' }, { sample: 'first', tag: '"v2"' }, { sample: 'second' }]
  const previous = []
  const app = harness(t, {}, undefined, { networkObservation: async rule => {
    previous.push(rule.networkTag)
    return snapshots.shift()
  } })
  const input = { source: 'http', url: 'https://example.org', httpMode: 'content' }
  await assert.rejects(app.create({ ...input, url: 'https://example.org/?secret=x' }), /public HTTPS/)
  await assert.rejects(app.create({ ...input, intervalSec: 90 }), /five minutes/)
  const { id } = (await app.create(input)).rules[0]
  let view = await app.run('check', { id })
  assert.equal(view.rules[0].networkTag, undefined)
  assert.deepEqual(view.records.map(row => row.status), ['baseline'])
  app.advance(300)
  await app.tick()
  assert.equal(app.run('list').records.length, 1)
  app.advance(300)
  view = await app.run('check', { id })
  assert.equal(view.records[0].status, 'notified')
  assert.deepEqual(previous, [undefined, '"v1"', '"v2"'])
  assert.equal(app.rt.state.watches.rules[0].networkTag, undefined)
})

test('filtered folder watches ignore nonmatching files, excluded names, and files past the chosen depth', async t => {
  const root = await mkdtemp(join(tmpdir(), 'momo-filtered-watch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const selected = join(root, 'watched')
  await mkdir(join(selected, 'nested'), { recursive: true })
  const app = harness(t, { teamFolder: () => root })
  const { id } = (await app.create({ source: 'folder', path: 'watched', extensions: '.MD', ignoredEntries: 'temp*', maxDepth: 0 })).rules[0]
  await app.run('check', { id })
  await writeFile(join(selected, 'temp-build.md'), 'ignored')
  await writeFile(join(selected, 'note.txt'), 'ignored')
  await writeFile(join(selected, 'nested', 'note.md'), 'ignored')
  assert.deepEqual((await app.run('check', { id })).records.map(row => row.status), ['baseline'])
  await writeFile(join(selected, 'note.md'), 'tracked')
  assert.equal((await app.run('check', { id })).records.filter(row => row.status === 'notified').length, 1)
})

test('push match filters require the exact thread and a keyword in title or summary', async t => {
  const token = { keyId: 'sender', scopes: ['event:ingest'], targetScope: 'all_public' }
  const app = harness(t, { apiView: () => ({ tokens: [token] }) })
  await app.create({ source: 'push', keyId: token.keyId, pushSource: 'build-service', eventType: 'build.completed',
    pushThreadKey: 'production', pushKeywords: 'Successful, passed' })
  const owner = { keyId: token.keyId, canAccessBot: () => true }
  const event = { id: 'example-event', dedupeKey: 'example-event', source: { id: 'build-service' }, eventType: 'build.completed',
    target: { kind: 'bot', id: 'observer' }, threadKey: 'production', title: 'Successful deployment', time: 1_000_000 }
  assert.deepEqual(await app.rt.ingestWatchPush({ ...event, threadKey: 'preview' }, owner), [])
  assert.deepEqual(await app.rt.ingestWatchPush({ ...event, title: 'Build failed', payload: 'successful' }, owner), [])
  assert.equal((await app.rt.ingestWatchPush(event, owner)).length, 1)
  assert.equal(app.inbox().length, 1)
  assert.doesNotMatch(JSON.stringify(app.rt.state.watches.records), /Successful deployment/)
})

test('Push combines only matching entities and bounds the number of outstanding decisions', async t => {
  const ledger = eventBooks()
  const token = { keyId: 'sender', scopes: ['event:ingest'], targetScope: 'all_public' }
  const app = harness(t, { ledger, apiView: () => ({ tokens: [token] }) })
  const { id } = (await app.create({ source: 'push', keyId: token.keyId, pushSource: 'build-service', eventType: 'build.completed',
    coalesceSec: 120 })).rules[0]
  const owner = { keyId: token.keyId, canAccessBot: () => true }
  const push = async (number, entityKey = `branch-${number}`) => {
    const event = { id: `ev-${number}`, dedupeKey: `event-${number}`, entityKey, source: { id: 'build-service' },
      eventType: 'build.completed', target: { kind: 'bot', id: 'observer' }, time: 1_000_000 }
    assert.deepEqual(await app.rt.ingestWatchPush(event, owner), [id])
  }
  for (let number = 1; number <= 65; number++) await push(number)
  await push(66, 'branch-1')
  const records = app.run('list').records
  assert.equal(records.filter(row => row.status === 'coalescing').length, 64)
  assert.equal(records.filter(row => row.status === 'coalesced').length, 1)
  assert.equal(records.filter(row => row.status === 'dead-letter' && row.replayable).length, 1)
  assert.equal(records.find(row => row.id === `${id}:ev-1`).coalesced, 1)
  assert.equal(ledger.records('events-1970-01').length, 66)
})

test('signed-in GitHub checks use the connector and stop when access is removed', async t => {
  let authorized = false
  let calls = 0
  const app = harness(t, {
    canWatchGitHub: () => authorized,
    watchGitHub: () => authorized ? { sample: String(++calls) } : undefined,
  }, undefined, {
    networkObservation: () => assert.fail('A signed-in GitHub rule must use the connector'),
  })
  const rule = { source: 'github', repository: 'private/repository', githubMode: 'events', githubSignedIn: true }
  await assert.rejects(app.create(rule), /allow it for the delivery Bot/)
  authorized = true
  const { id } = (await app.create(rule)).rules[0]
  await app.run('check', { id })
  authorized = false
  assert.equal((await app.run('check', { id })).records.some(row => row.status === 'denied'), true)
  assert.equal(calls, 1)
})

test('Bot Watch tools require opt-in and expose only rules in the calling Bot’s scope', async t => {
  const teamTools = []
  const app = harness(t, {
    teamTools, load: async () => {}, ledger: eventBooks(),
    chatOwners: new Map([['session-observer', 'observer'], ['session-Worker', 'Worker'], ['review-1', 'observer']]),
    roomOf: id => id === 'room' ? { id, members: ['observer'] } : { id, members: ['Worker'] },
  })
  const tool = (name, args = {}, sid = 'session-observer') => teamTools.find(entry => entry.name === `momo_${name}`).execute(args, { agent: { id: sid } })
  const userRule = (await app.create()).rules[0]
  await assert.rejects(tool('list_watches'), /enable Bot Watch/)
  await app.run('bot-access', { botId: 'observer', allowed: true })
  await assert.rejects(tool('watch', { name: 'wake', source: 'room', roomId: 'room', mode: 'wake' }), /"mode" must be/)
  await assert.rejects(tool('watch', { name: 'private group', source: 'room', roomId: 'not-my-room' }), /own activity/)
  await assert.rejects(tool('watch', { name: 'external', source: 'http' }), /"source" must be/)
  await assert.rejects(tool('list_watches', {}, 'review-1'), /main chat/)
  const watch = JSON.parse(await tool('watch', { name: 'own', source: 'session', sourceBotId: 'Worker', botId: 'Worker' }))
  assert.equal(watch.botId, 'observer')
  assert.equal(watch.sourceBotId, 'observer')
  assert.deepEqual(JSON.parse(await tool('list_watches')).map(rule => rule.id), [watch.id])
  await assert.rejects(tool('unwatch', { id: userRule.id }), /no longer exists/)
  const { records } = await app.run('check', { id: watch.id })
  assert.equal(JSON.parse(await tool('read_event', { id: records[0].id })).ruleId, watch.id)
  await app.run('check', { id: userRule.id })
  app.seq(13)
  const observed = await app.run('check', { id: watch.id })
  const own = observed.records.find(row => row.eventId && row.ruleId === watch.id)
  assert.equal(JSON.parse(await tool('read_event', { id: own.eventId })).watchId, watch.id)
  const other = (await app.run('check', { id: userRule.id })).records.find(row => row.eventId && row.ruleId === userRule.id)
  await assert.rejects(tool('read_event', { id: other.eventId }), /unavailable/)
  await app.run('bot-access', { botId: 'observer', allowed: false })
  await assert.rejects(tool('list_watches'), /enable Bot Watch/)
  assert.equal((await app.run('list')).rules.find(rule => rule.id === watch.id).active, false)
  assert.equal(isComputerOnlyEndpoint('watch-bot-access'), true)
})

test('mail watches notify for additions, absorb UID namespace resets, and respect connector access', async t => {
  let allowed = true
  let mailbox = { namespace: '1', ids: ['old-mail'] }
  const access = (botId, accountId) => allowed && botId === 'observer' && accountId === 'mailbox-demo'
  const app = harness(t, {
    canWatchMailbox: access,
    watchUnreadMail: async (botId, accountId, query) => {
      assert.deepEqual(query, { folder: 'INBOX', from: '', subject: 'Build' })
      return access(botId, accountId) ? mailbox : undefined
    },
  })
  const rule = { source: 'mail', accountId: 'mailbox-demo', mailSubject: 'Build' }
  await assert.rejects(app.create({ ...rule, botId: 'Worker' }), /allowed for the delivery Bot/)
  const { id } = (await app.create(rule)).rules[0]
  let view = await app.run('check', { id })
  assert.equal(view.records[0].status, 'baseline')
  assert.doesNotMatch(JSON.stringify(app.rt.state.watches), /old-mail/)
  app.advance(300)
  mailbox = { namespace: '1', ids: [] }
  view = await app.run('check', { id })
  assert.equal(view.records.length, 1)
  app.advance(300)
  mailbox = { namespace: '1', ids: ['new-mail'] }
  view = await app.run('check', { id })
  assert.equal(view.records[0].status, 'notified')
  app.advance(300)
  mailbox = { namespace: '2', ids: ['old-mail'] }
  view = await app.run('check', { id })
  assert.equal(view.records[0].status, 'baseline')
  app.advance(300)
  allowed = false
  view = await app.run('check', { id })
  assert.equal(view.records[0].status, 'denied')
})

test('Gmail watch queries only unread message IDs from the selected folder and filters', async () => {
  const calls = []
  const gmail = connectGmail({ address: 'sample@example.test' }, {
    token: () => '',
    fetch: async value => {
      const url = new URL(value)
      calls.push(url)
      return Response.json({ messages: [{ id: 'one' }, { id: 'two' }] })
    },
  })
  const result = await gmail.unreadIds({ folder: 'INBOX', from: 'ci@example.test', subject: 'Build finished', signal: AbortSignal.timeout(500) })
  assert.deepEqual(result, { namespace: 'gmail', ids: ['one', 'two'] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pathname, '/gmail/v1/users/me/messages')
  assert.deepEqual(calls[0].searchParams.getAll('labelIds'), ['UNREAD', 'INBOX'])
  assert.equal(calls[0].searchParams.get('fields'), 'messages(id)')
  assert.equal(calls[0].searchParams.get('q'), 'from:"ci@example.test" subject:"Build finished"')
  await gmail.unreadIds({ folder: 'INBOX', unreadOnly: false })
  assert.deepEqual(calls[1].searchParams.getAll('labelIds'), ['INBOX'])
  assert.equal(calls[1].searchParams.get('fields'), 'messages(id)')
})

test('overnight quiet hours coalesce observations and a one-shot rule completes after delivery', async t => {
  const localTime = (date, hour, min = 0) => new Date(2026, 11, date, hour, min)
  const app = harness(t)
  app.time(localTime(24, 21))
  const config = { once: true, quietStart: '22:00', quietEnd: '07:00', intervalSec: 86_400 }
  await assert.rejects(app.create({ ...config, quietEnd: '22:00' }), /different start and end/)
  const { id } = (await app.create(config)).rules[0]
  await app.run('check', { id })
  app.time(localTime(24, 22))
  app.seq(13)
  assert.equal((await app.run('check', { id })).records[0].status, 'quiet')
  app.time(localTime(25, 2))
  app.seq(14)
  const waiting = (await app.run('check', { id })).records[0]
  assert.equal(waiting.status, 'quiet')
  assert.equal(waiting.coalesced, 1)
  assert.deepEqual(app.inbox(), [])
  app.time(localTime(25, 7))
  await app.tick()
  const settled = app.run('list')
  assert.equal(settled.records[0].id, waiting.id)
  assert.equal(settled.records[0].status, 'notified')
  assert.equal(settled.rules[0].active, false)
  assert.equal(settled.rules[0].pauseReason, 'completed')
  assert.equal(app.inbox().length, 1)
})

test('quiet hours honor an explicit zone and preserve dropped observations in history', async t => {
  const app = harness(t, { ledger: eventBooks() })
  app.time(Date.UTC(2026, 11, 24, 12))
  const config = { quietStart: '22:00', quietEnd: '07:00', quietTimeZone: 'Asia/Tokyo', quietAction: 'drop', coalesceSec: 60 }
  await assert.rejects(app.create({ ...config, quietTimeZone: 'invalid/zone' }), /valid quiet-hours time zone/)
  const { id } = (await app.create(config)).rules[0]
  await app.run('check', { id })
  app.time(Date.UTC(2026, 11, 24, 13))
  app.seq(13)
  const quiet = await app.run('check', { id })
  assert.equal(quiet.records[0].status, 'quiet-dropped')
  assert.equal(app.rt.watchEndpoint('events-list', { watchId: id }).events.length, 1)
  app.time(Date.UTC(2026, 11, 24, 22))
  app.seq(14)
  assert.equal((await app.run('check', { id })).records[0].status, 'coalescing')
  app.advance(60)
  await app.tick()
  assert.equal(app.inbox().length, 1)
})

test('a closed observation whose ledger write failed is persisted after restart', async t => {
  const ledger = eventBooks()
  const broken = { ...ledger, append: () => { throw new Error('Temporary ledger failure') } }
  const app = harness(t, { ledger: broken })
  app.time(Date.UTC(2026, 11, 24, 12))
  const { id } = (await app.create({ quietStart: '22:00', quietEnd: '07:00', quietTimeZone: 'Asia/Tokyo', quietAction: 'drop' })).rules[0]
  await app.run('check', { id })
  app.time(Date.UTC(2026, 11, 24, 13))
  app.seq(13)
  await assert.rejects(app.run('check', { id }), /Temporary ledger failure/)
  const persisted = JSON.parse(JSON.stringify(app.rt.state))
  await app.dispose()

  const restarted = harness(t, { ledger }, persisted)
  restarted.time(Date.UTC(2026, 11, 24, 13, 5))
  restarted.seq(13)
  await restarted.tick()
  assert.equal(ledger.records('events-2026-12').length, 1)
  assert.equal(restarted.run('list').records[0].status, 'quiet-dropped')
  assert.equal(restarted.inbox().length, 0)
})

test('a durable combination window folds matching observations before the next delivery', async t => {
  const app = harness(t)
  const { id } = (await app.create({ coalesceSec: 100 })).rules[0]
  await app.run('check', { id })
  app.advance(30)
  app.seq(13)
  const waiting = await app.run('check', { id })
  assert.ok(waiting.records.some(row => row.status === 'coalescing'))
  assert.equal(app.inbox().length, 0)
  app.advance(60)
  app.seq(14)
  await app.tick()
  assert.equal(app.inbox().length, 0)
  app.advance(40)
  await app.tick()
  const delivered = (await app.run('list')).records.find(row => row.status === 'notified')
  assert.equal(delivered.coalesced, 1)
  assert.equal(app.inbox().length, 1)
})

test('dead-letter replay keeps its delivery identity and rejects edited rules', async t => {
  assert.equal(isComputerOnlyEndpoint('watch-replay'), true)
  let success = false
  const deliveryKeys = []
  const app = harness(t, { dispatchNote: async (_address, _text, opts) => {
    deliveryKeys.push(opts.idempotencyKey)
    return { queuedInDb: success }
  } })
  const { id } = (await app.create({ mode: 'context' })).rules[0]
  await app.run('check', { id })
  app.seq(13)
  app.advance(60)
  await app.run('check', { id })
  for (let i = 0; i < 2; i += 1) { app.advance(60); await app.tick() }
  const record = app.run('list').records[0]
  assert.equal(record.status, 'dead-letter')
  assert.equal(record.replayable, true)
  success = true
  const replayed = (await app.run('replay', { id, decisionId: record.id })).records[0]
  assert.equal(replayed.status, 'context')
  assert.deepEqual(deliveryKeys, Array.from({ length: 4 }, () => record.id))
  success = false
  app.seq(14)
  app.advance(60)
  await app.run('check', { id })
  for (let i = 0; i < 2; i += 1) { app.advance(60); await app.tick() }
  const next = app.run('list').records[0]
  assert.equal(next.status, 'dead-letter')
  await app.create({ id, mode: 'context', conversationId: 'review' })
  await assert.rejects(app.run('replay', { id, decisionId: next.id }), { code: 'bot/stale' })
})

test('the hourly wake cap pauses the rule and permits safe replay after resume', async t => {
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(() => db.close())
  const app = harness(t, { coordDb: db })
  const { id } = (await app.create({ mode: 'wake' })).rules[0]
  await app.run('check', { id })
  for (let seq = 13; seq <= 17; seq += 1) {
    app.advance(60)
    app.seq(seq)
    await app.run('check', { id })
  }
  const limited = app.run('list')
  assert.equal(limited.rules[0].active, false)
  assert.equal(limited.rules[0].pauseReason, 'rate-limit')
  assert.equal(limited.records[0].status, 'rate-limited')
  const workId = db.listWorks()[0].workId
  assert.equal(db.listInbox(workId).length, 4)
  await app.run('toggle', { id, active: true })
  app.advance(3_601)
  await app.run('replay', { id, decisionId: limited.records[0].id })
  assert.equal(db.listInbox(workId).length, 5)
  assert.equal(db.listInbox(workId).at(-1).dedupKey, limited.records[0].id)
})
