import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PNG } from 'pngjs'
import { SOURCE_KIND } from '../src/host/constants.js'
import { createLibraryArtifacts } from '../src/host/library-artifacts.js'
import { createLibraryFolders } from '../src/host/library-folders.js'
import { LIBRARY_READS, createLibrary } from '../src/host/library.js'

const imageEvent = (seq, attachmentId, time = seq) => ({
  seq, time, type: 'tool/result', data: {
    turn: 1,
    meta: { kind: 'momo-image-generation', source: 'cloud',
      image: { attachmentId, name: `${attachmentId}.png`, mediaType: 'image/png', width: 1, height: 1, bytes: 4 } },
  },
})
const deliveryEvent = (seq, path, turn = 1) => ({
  seq, time: seq, type: 'deliverables/presented', data: { turn, files: [{ path }] },
})
const titleEvent = (seq, title) => ({ seq, time: seq, type: 'session/title', data: { title } })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'momo-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const events = new Map()
  const listeners = new Map()
  const roomLines = []
  const stops = []
  const emit = (name, ...args) => listeners.get(name)?.(...args)
  const room = { id: 'room', name: 'Design', sessionId: 'relay', seq: 20, parts: [] }
  const bot = {
    id: 'bot', name: 'Writer', sessionId: 'main', segments: [{ sessionId: 'earlier', throughSeq: 4 }],
    conversations: [{ id: 'topic', sessionId: 'topic-part', title: 'Launch', archived: true }],
  }
  const pageCalls = []
  const rt = {
    state: {
      agents: { agent: { id: 'agent', name: 'MoMo Agent', sessions: ['agent-part'], retiredSessions: ['agent-archived', 'agent-deleted'] } },
      bots: { bot }, rooms: { room }, exchangeTurns: { main: [2] },
    },
    load: async () => {},
    chatOf: (_, thread) => thread === 'topic' ? 'topic-part' : 'main',
    sessionOfRoom: current => current.sessionId,
    groupRows: (_id, from, to) => roomLines.filter(line => line.roomSeq >= from && line.roomSeq <= to),
    readSessionHeader: async id => events.has(id) ? { id, cwd: root } : undefined,
    resolveWorkspaceRoots: async () => [{ path: root }],
    isProtectedData: async () => false,
    isPrivatePathBlocked: async () => false,
    ctx: {
      on: (name, listener) => {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      effect: run => stops.push(run()),
      workspaceRegistry: { archivedSessionIds: ['agent-archived', 'unrelated'] },
      get: name => name === 'attachments' ? { readImage: async () => ({ data: Buffer.from('test') }) } : undefined,
      sessionController: {
        events: async (address) => {
          pageCalls.push(address)
          const rows = events.get(address.address.sessionId)
          if (!rows) throw Object.assign(new Error('missing session'), { code: 'session/not-found' })
          const records = rows.filter(event => event.seq < (address.beforeSeq ?? Infinity) && event.seq <= (address.throughSeq ?? Infinity))
          return { records: records.slice(-5).map(event => ({ event })), cursor: records.at(-1)?.seq, hasMore: records.length > 5 }
        },
      },
    },
  }
  return { root, events, emit, roomLines, rt, catalog: createLibraryArtifacts(rt), pageCalls, stops }
}

async function loaded(catalog, options) {
  for (let n = 0; n < 40; n++) {
    const page = await catalog.list(options)
    if (!page.loading) return page
  }
  assert.fail('Catalog did not settle')
}

test('indexes explicit delivery and generated images across Agent, Bot history and published group replies', async t => {
  const { root, events, roomLines, catalog, pageCalls, rt } = await fixture(t)
  const path = name => join(root, name)
  await Promise.all(['notes.txt', 'room.docx', 'draft.txt', 'legacy.csv'].map(name => writeFile(path(name), name)))
  rt.ctx.workspaceRegistry.list = () => [{ title: 'Studio Project', path: root, sessionIds: ['agent-part', 'agent-archived'] }]
  rt.state.bots.bot.conversationTitle = 'Drafting'
  events.set('agent-part', [titleEvent(7, 'Launch Campaign'), imageEvent(8, 'launch'), {
    seq: 9, time: 9, type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: { name: 'user-upload.txt' } }] },
  }])
  events.set('agent-archived', [titleEvent(7, 'Archived Campaign'), imageEvent(8, 'launch'), imageEvent(9, 'archive')])
  events.set('earlier', [deliveryEvent(3, path('notes.txt')), deliveryEvent(5, path('future.txt'))])
  events.set('main', [deliveryEvent(4, path('internal.txt'), 2)])
  events.set('topic-part', [imageEvent(10, 'topic')])
  events.set('room-member', [deliveryEvent(4, path('room.docx')), deliveryEvent(8, path('draft.txt'))])
  events.set('relay', [{
    type: 'user/message', seq: 6, time: 12,
    data: { source: { kind: SOURCE_KIND, role: 'post', exchangeId: 'public', senderSessionId: 'designer', senderName: 'Designer', presented: [
      { path: path('room.docx'), sessionId: 'room-member', seq: 4, index: 0 },
    ] } },
  }])
  roomLines.push({ botId: 'bot', name: 'Writer', roomSeq: 13, time: 13, presented: [{ path: path('legacy.csv') }] })
  const { entries } = await loaded(catalog, { limit: 60 })
  assert.deepEqual(entries.map(row => row.name), ['legacy.csv', 'room.docx', 'topic.png', 'archive.png', 'launch.png', 'notes.txt'])
  assert.deepEqual(new Set(entries.map(row => row.source.kind)), new Set(['room', 'agent', 'bot']))
  assert.equal(entries.find(row => row.name === 'notes.txt').source.viewSessionId, 'main')
  assert.equal(entries.find(row => row.name === 'topic.png').source.conversationId, 'topic')
  assert.equal(entries.find(row => row.name === 'topic.png').source.archived, true)
  assert.equal(entries.find(row => row.name === 'room.docx').source.messageId, 'post:public')
  assert.equal(entries.find(row => row.name === 'legacy.csv').source.roomSeq, 13)
  assert.deepEqual(entries.map(({ source: { projectName, conversationTitle, botName, roomName, publisherName } }) =>
    [projectName, conversationTitle, botName, roomName, publisherName]), [
    [undefined, undefined, undefined, 'Design', 'Writer'],
    [undefined, undefined, undefined, 'Design', 'Designer'],
    [undefined, 'Launch', 'Writer', undefined, undefined],
    ['Studio Project', 'Archived Campaign', undefined, undefined, undefined],
    ['Studio Project', 'Launch Campaign', undefined, undefined, undefined],
    [undefined, 'Drafting', 'Writer', undefined, undefined],
  ])
  assert.deepEqual((await loaded(catalog, { query: 'studio archived' })).entries.map(row => row.name), ['archive.png', 'launch.png'])
  assert.deepEqual((await loaded(catalog, { query: 'designer' })).entries.map(row => row.name), ['room.docx'])
  assert.equal(pageCalls.some(call => ['room-member', 'unrelated', 'agent-deleted'].includes(call.address.sessionId)), false)
  assert.equal((await catalog.read({ id: entries[1].id })).bytes.toString(), 'room.docx')
  assert.equal((await catalog.read({ id: entries[2].id })).bytes.toString(), 'test')
  assert.equal((await catalog.read(entries[0])).bytes.toString(), 'legacy.csv')
  assert.equal((await catalog.read(entries[1])).bytes.toString(), 'room.docx')
})

test('source metadata follows verified side project ownership and hides private and secret labels', async t => {
  const { root, events, roomLines, catalog, rt } = await fixture(t)
  rt.ctx.workspaceRegistry.list = () => [
    { title: 'Project secret-value', path: root, sessionIds: ['agent-part'] },
    { title: 'Unrelated project', path: join(root, 'unrelated'), sessionIds: ['unrelated'] },
  ]
  const agent = rt.state.agents.agent
  agent.sideSessions = [
    { id: 'side', rootSessionId: 'agent-part', origin: 'side' },
    { id: 'unmapped-side', rootSessionId: 'unrelated', origin: 'side' },
  ]
  rt.agentOf = id => agent.sideSessions.some(side => side.id === id) ? agent : undefined
  rt.redactSecrets = label => label.replaceAll('secret-value', '[hidden]')
  rt.redactGroupVault = (_, label) => label.replaceAll('vault-value', '[hidden]')
  rt.isPrivate = id => id === 'private'
  events.set('side', [titleEvent(1, 'Conversation secret-value'), imageEvent(2, 'side')])
  events.set('unmapped-side', [imageEvent(3, 'unmapped')])
  events.set('relay', [])
  roomLines.push(
    { botId: 'private', name: 'Private author', roomSeq: 4, time: 4, presented: [{ path: join(root, 'private.txt') }] },
    { botId: 'known', name: 'Public author vault-value', roomSeq: 5, time: 5, presented: [{ path: join(root, 'public.txt') }] },
  )
  const { entries } = await loaded(catalog, { limit: 60 })
  const byName = Object.fromEntries(entries.map(row => [row.name, row.source]))
  assert.equal(byName['side.png'].projectName, 'Project [hidden]')
  assert.equal(byName['side.png'].conversationTitle, 'Conversation [hidden]')
  assert.equal(byName['unmapped.png'].projectName, undefined)
  assert.equal(byName['private.txt'].publisherName, undefined)
  assert.equal(byName['public.txt'].publisherName, 'Public author [hidden]')
  for (const value of [root, 'Private author', 'secret-value', 'vault-value']) assert.ok(!JSON.stringify(entries).includes(value))
  assert.deepEqual((await loaded(catalog, { query: 'secret-value' })).entries, [])
})

test('keeps exact Agent revision sources and excludes duplicated prefix artifacts', async t => {
  const { root, events, catalog, rt, pageCalls } = await fixture(t)
  const path = name => join(root, name)
  const names = ['prefix.txt', 'original.txt', 'revision.txt', 'pending.txt']
  await Promise.all(names.map(name => writeFile(path(name), name)))
  const prefix = deliveryEvent(2, path('prefix.txt'))
  events.set('agent-part', [titleEvent(1, 'Launch'), prefix, deliveryEvent(4, path('original.txt'))])
  events.set('revision', [titleEvent(1, 'Launch'), structuredClone(prefix), deliveryEvent(4, path('revision.txt'))])
  events.set('pending', [deliveryEvent(4, path('pending.txt'))])
  rt.ctx.workspaceRegistry.archivedSessionIds.push('revision')
  rt.ctx.workspaceRegistry.list = () => [{ title: 'Studio Project', path: root, sessionIds: ['agent-part'] }]
  rt.getAgentConversationVersions = id => id === 'agent-part'
    ? [{ executionId: id }, { executionId: 'revision', beforeSeq: 5, inheritedEventCount: 3 }]
    : [{ executionId: id }]
  const { entries } = await loaded(catalog, { source: 'agent', archived: false })
  assert.deepEqual(entries.map(row => row.name).sort(), names.filter(name => name !== 'pending.txt').sort())
  const revision = entries.find(row => row.name === 'revision.txt')
  assert.equal(revision.source.sessionId, 'revision')
  assert.equal(revision.source.viewSessionId, 'agent-part')
  assert.equal(revision.source.conversationTitle, 'Launch')
  assert.equal(revision.source.projectName, 'Studio Project')
  assert.equal((await catalog.read(revision)).bytes.toString(), 'revision.txt')
  await assert.rejects(catalog.read({ ...revision, source: { ...revision.source, sessionId: 'agent-part' } }), { code: 'bot/not-found' })
  assert.equal(pageCalls.some(call => call.address.sessionId === 'pending'), false)
  rt.ctx.workspaceRegistry.archivedSessionIds.push('agent-part')
  assert.deepEqual((await loaded(catalog, { source: 'agent', archived: false })).entries, [])
  assert.equal((await loaded(catalog, { source: 'agent', archived: true })).entries.length, 3)
  rt.state.agents.agent.sessions = []
  assert.deepEqual((await loaded(catalog, { source: 'agent' })).entries, [])
  await assert.rejects(catalog.read(revision), { code: 'bot/not-found' })
})

test('rechecks deleted sources and missing files; live results appear after indexing', async t => {
  const { root, events, emit, rt, catalog } = await fixture(t)
  const path = join(root, 'output.txt')
  await writeFile(path, 'first')
  events.set('main', [deliveryEvent(3, path)])
  const first = (await loaded(catalog, { kind: 'file' })).entries[0]
  assert.equal(first.available, true)
  await rm(path)
  assert.equal((await loaded(catalog, { query: 'output' })).entries[0].available, false)
  await assert.rejects(() => catalog.read({ id: first.id }), { code: 'bot/not-found' })
  const image = imageEvent(13, 'latest')
  events.get('main').push(image)
  emit('session/event', { id: 'main' }, image)
  assert.equal((await loaded(catalog, { source: 'bot', kind: 'image' })).entries[0].name, 'latest.png')
  delete rt.state.bots.bot
  assert.deepEqual((await loaded(catalog)).entries, [])
  await assert.rejects(() => catalog.read({ id: first.id }), { code: 'bot/not-found' })
})

test('paginates the indexed ledger and does not serve delivery paths outside an authorized workspace', async t => {
  const { root, events, catalog } = await fixture(t)
  const outside = await mkdtemp(join(tmpdir(), 'momo-artifacts-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const foreign = join(outside, 'foreign.txt')
  await writeFile(foreign, 'foreign')
  const rows = Array.from({ length: 10 }, (_, index) => deliveryEvent(index + 1, join(root, `report-${index}.txt`)))
  events.set('main', [...rows, deliveryEvent(11, foreign)])
  const first = await loaded(catalog, { query: 'report', limit: 3 })
  assert.deepEqual(first.entries.map(row => row.name), ['report-9.txt', 'report-8.txt', 'report-7.txt'])
  const second = await loaded(catalog, { query: 'report', limit: 3, cursor: first.nextCursor })
  assert.deepEqual(second.entries.map(row => row.name), ['report-6.txt', 'report-5.txt', 'report-4.txt'])
  const item = (await loaded(catalog, { query: 'foreign' })).entries[0]
  assert.equal(item.available, false)
  await assert.rejects(() => catalog.read({ id: item.id }), { code: 'bot/not-found' })
})

test('filters artifacts by inclusive delivery time and current archive status before paginating', async t => {
  const { events, catalog } = await fixture(t)
  events.set('agent-archived', [imageEvent(1, 'beyond-start', 99), imageEvent(2, 'first-day', 100)])
  events.set('topic-part', [imageEvent(1, 'last-day', 200), imageEvent(2, 'beyond-end', 201)])
  events.set('main', [imageEvent(1, 'current-bot', 150)])
  const filters = { fromTime: 100, toTime: 200, archived: true, limit: 1 }
  const first = await loaded(catalog, filters)
  assert.deepEqual(first.entries.map(row => row.name), ['last-day.png'])
  assert.ok(first.nextCursor)
  const second = await loaded(catalog, { ...filters, cursor: first.nextCursor })
  assert.deepEqual(second.entries.map(row => row.name), ['first-day.png'])
  assert.equal(second.nextCursor, null)
  assert.deepEqual((await loaded(catalog, { ...filters, archived: false })).entries.map(row => row.name), ['current-bot.png'])
  await assert.rejects(() => catalog.list({ fromTime: 200, toTime: 100 }), { code: 'bot/invalid' })
  await assert.rejects(() => catalog.list({ fromTime: '100' }), { code: 'bot/invalid' })
  await assert.rejects(() => catalog.list({ archived: 'false' }), { code: 'bot/invalid' })
})

test('Office preview uses the authorized original bytes and leaves the raw artifact available for saving', async t => {
  const { root, events, catalog, rt } = await fixture(t)
  const path = join(root, 'Brief.docx')
  const original = Buffer.from('Office package')
  const pdf = Buffer.from('%PDF-1.6\npreview')
  await writeFile(path, original)
  events.set('main', [deliveryEvent(1, path)])
  let conversions = 0
  rt.convertOfficeToPdf = async (input, ext) => {
    conversions += 1
    assert.deepEqual(input, original)
    assert.equal(ext, '.docx')
    return { status: 'ok', bytes: pdf }
  }
  const { entries: [{ id }] } = await loaded(catalog)
  const preview = await catalog.read({ id, preview: true })
  assert.equal(preview.kind, 'pdf')
  assert.equal(preview.convertedFrom, '.docx')
  assert.equal(preview.name, 'Brief.docx')
  assert.deepEqual(Buffer.from(preview.base64, 'base64'), pdf)
  assert.deepEqual((await catalog.read({ id })).bytes, original)
  assert.equal(conversions, 1)
})

test('reads and saves the exact listed source of an inherited delivery', async t => {
  const { root, events, catalog, rt } = await fixture(t)
  const original = join(root, 'original')
  const fork = join(root, 'fork')
  const shared = join(root, 'shared')
  rt.home = join(root, 'config')
  await Promise.all([original, fork, shared].map(path => mkdir(path)))
  await writeFile(join(original, 'brief.txt'), 'Original worktree')
  await writeFile(join(fork, 'brief.txt'), 'Fork worktree')
  const event = deliveryEvent(3, 'brief.txt')
  event.data.callId = 'initial-delivery'
  events.set('agent-archived', [event])
  events.set('agent-part', [structuredClone(event)])
  const worktrees = { 'agent-archived': original, 'agent-part': fork }
  rt.readSessionHeader = async id => worktrees[id] ? { id, cwd: worktrees[id] } : undefined
  rt.resolveWorkspaceRoots = async id => worktrees[id] ? [{ path: worktrees[id] }] : []
  const folders = createLibraryFolders(rt)
  t.after(() => folders.dispose())
  await folders.configure({ path: shared })
  const { endpoint } = createLibrary(rt, { folders, artifacts: catalog })
  const request = (name, body) => endpoint(name, body, undefined, { localUI: true })
  const [current] = (await loaded(catalog, { archived: false })).entries
  const [archived] = (await loaded(catalog, { archived: true })).entries
  assert.equal(archived.id, current.id)
  assert.equal(current.available, true)
  assert.equal(archived.available, true)
  assert.equal(current.source.sessionId, 'agent-part')
  assert.equal(archived.source.sessionId, 'agent-archived')
  for (const [row, name, contents] of [[current, 'fork.txt', 'Fork worktree'], [archived, 'archive.txt', 'Original worktree']]) {
    const { id, source: { sessionId, seq } } = row
    const source = { sessionId, seq }
    const preview = await request('read-artifact', { id, source })
    assert.equal(Buffer.from(preview.base64, 'base64').toString(), contents)
    assert.deepEqual(await request('read-artifact-thumbnail', { id, source }), { kind: 'text', text: contents })
    await request('save-artifact', { id, source, name })
    assert.equal(await readFile(join(shared, name), 'utf8'), contents)
  }
  const { id, source } = archived
  await assert.rejects(request('read-artifact', { id, source: { sessionId: source.sessionId } }), { code: 'bot/not-found' })
  await assert.rejects(request('read-artifact', { id, source: { ...source, seq: source.seq + 1 } }), { code: 'bot/not-found' })
  await assert.rejects(request('read-artifact-thumbnail', { id }), { code: 'bot/not-found' })
  await assert.rejects(request('read-artifact-thumbnail', { id, source: { ...source, seq: source.seq + 1 } }), { code: 'bot/not-found' })
  await assert.rejects(endpoint('read-artifact-thumbnail', { id, source }, undefined, { localUI: true, remote: true }), { code: 'bot/refused' })
  await assert.rejects(endpoint('read-artifact-thumbnail', { id, source }, undefined, { localUI: true, viaPhone: true }), { code: 'bot/refused' })
  assert.equal(LIBRARY_READS.includes('library-read-artifact-thumbnail'), true)
  rt.ctx.workspaceRegistry.archivedSessionIds = []
  await assert.rejects(request('read-artifact', { id, source }), { code: 'bot/not-found' })
  await assert.rejects(request('read-artifact-thumbnail', { id, source }), { code: 'bot/not-found' })
  await assert.rejects(request('save-artifact', { id, source, name: 'removed.txt' }), { code: 'bot/not-found' })
  await assert.rejects(readFile(join(shared, 'removed.txt')), { code: 'ENOENT' })
  assert.equal((await catalog.read({ id })).bytes.toString(), 'Fork worktree')
})

test('builds bounded thumbnails from images, text, and workbook cells, and falls back for unsupported or invalid files', async t => {
  const { root, events, catalog } = await fixture(t)
  const photo = new PNG({ width: 14, height: 8 })
  const png = PNG.sync.write(photo)
  const oversized = Buffer.from(png)
  oversized.writeUInt32BE(100_000, 16)
  const spreadsheet = await readFile(new URL('./fixtures/office/sample.xlsx', import.meta.url))
  const files = [
    ['photo.png', png], ['oversized.png', oversized], ['corrupt.png', 'invalid image'],
    ['archive.zip', 'No preview'], ['sample.xlsx', spreadsheet], ['binary.txt', 'not\0text'],
    ['guide.markdown', `${'\n'.repeat(4095)}中`], ['notes.txt', `# Notes\n${'brief\n'.repeat(30)}`],
  ]
  await Promise.all(files.map(([name, bytes]) => writeFile(join(root, name), bytes)))
  events.set('main', files.map(([name], index) => deliveryEvent(index + 1, join(root, name))))
  const { entries } = await loaded(catalog)
  const thumbnail = name => catalog.thumbnail(entries.find(row => row.name === name))
  assert.deepEqual(await thumbnail('photo.png'), {
    kind: 'image', mime: 'image/png', base64: png.toString('base64'), width: 14, height: 8,
  })
  for (const name of ['oversized.png', 'corrupt.png', 'archive.zip', 'binary.txt', 'guide.markdown']) {
    assert.equal(await thumbnail(name), null)
  }
  const markdown = await thumbnail('notes.txt')
  assert.equal(markdown.kind, 'text')
  assert.equal(markdown.text, ['# Notes', ...Array(11).fill('brief')].join('\n'))
  const preview = await thumbnail('sample.xlsx')
  assert.equal(preview.kind, 'table')
  assert.ok(preview.rows.length <= 6)
  assert.ok(preview.rows.every(row => row.length <= 5 && row.every(value => typeof value === 'string')))
  assert.equal(preview.rows[0][0], 'Region')
})

test('requests a small generated image variant and discards bytes when the request is cancelled', async t => {
  const { root, events, catalog, rt } = await fixture(t)
  const png = PNG.sync.write(new PNG({ width: 12, height: 8 }))
  const path = join(root, 'generated.png')
  await writeFile(path, png)
  const ready = Promise.withResolvers()
  const result = Promise.withResolvers()
  let reads = 0
  rt.ctx.get = name => name === 'attachments' ? {
    readImage: () => assert.fail('Raw attachment opened instead of thumbnail'),
    imageHostPath: () => path,
    readImageRequest: async (ref, target, signal) => {
      assert.equal(ref.attachmentId, 'generated')
      assert.deepEqual(target, { width: 512, height: 512, maxImageBytes: 2 * 1024 * 1024, imageTargetBytes: 256 * 1024 })
      const image = { data: png, mediaType: 'image/png', width: 12, height: 8 }
      reads++
      if (reads === 1) return image
      if (reads === 2) return { ...image, data: Buffer.alloc(target.maxImageBytes + 1) }
      ready.resolve(signal)
      await result.promise
      return image
    },
  } : undefined
  const event = imageEvent(1, 'generated')
  Object.assign(event.data.meta.image, { width: 12, height: 8, bytes: png.length })
  events.set('main', [event])
  const { entries: [entry] } = await loaded(catalog)
  assert.equal(entry.available, true)
  assert.deepEqual(await catalog.thumbnail(entry), {
    kind: 'image', mime: 'image/png', base64: png.toString('base64'), width: 12, height: 8,
  })
  assert.equal(await catalog.thumbnail(entry), null)
  const cancellation = new AbortController()
  const pending = catalog.thumbnail(entry, { signal: cancellation.signal })
  const attachmentSignal = await ready.promise
  cancellation.abort()
  assert.equal(attachmentSignal.aborted, true)
  result.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('keeps split-page hidden turns private and refreshes metadata for a formerly empty session', async t => {
  const { events, emit, rt, catalog } = await fixture(t)
  events.set('agent-part', [])
  events.set('main', [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 2 } },
    ...Array.from({ length: 5 }, (_, index) => ({ seq: index + 2, time: index + 2, type: 'tool/call', data: {} })),
    imageEvent(7, 'hidden'),
    { seq: 8, time: 8, type: 'turn/start', data: { turn: 3 } },
    imageEvent(9, 'published'),
    imageEvent(10, 'failed'),
  ])
  delete events.get('main')[6].data.turn
  delete events.get('main')[8].data.turn
  events.get('main')[9].data.message = { isError: true }
  assert.deepEqual((await loaded(catalog)).entries.map(row => row.name), ['published.png'])

  const rename = { seq: 1, time: 11, type: 'session/title', data: { title: 'Launch Campaign' } }
  const first = imageEvent(2, 'campaign', 12)
  for (const event of [rename, first]) {
    events.get('agent-part').push(event)
    emit('session/event', { id: 'agent-part' }, event)
  }
  const page = await loaded(catalog, { query: 'Launch' })
  assert.deepEqual(page.entries.map(row => row.name), ['campaign.png'])
  assert.equal(page.entries[0].source.label, 'Launch Campaign')

  rt.state.exchangeTurns.main.push(3)
  assert.deepEqual((await loaded(catalog, { source: 'bot' })).entries, [])
})

test('backfills every page of a newly appended public room ledger and deduplicates inherited deliveries', async t => {
  const { root, events, roomLines, rt, catalog } = await fixture(t)
  const path = name => join(root, name)
  const event = deliveryEvent(3, path('brief.txt'))
  event.data.callId = 'initial-delivery'
  rt.state.agents.agent.sessions.push('fork')
  events.set('agent-part', [event])
  events.set('fork', [structuredClone(event)])
  events.set('relay', [])
  assert.deepEqual((await loaded(catalog)).entries.map(entry => entry.name), ['brief.txt'])

  for (let roomSeq = 21; roomSeq <= 641; roomSeq++) {
    roomLines.push({ botId: 'bot', roomSeq, time: roomSeq, presented: roomSeq % 200 === 21
      ? [{ path: path(`post-${roomSeq}.txt`) }] : [] })
  }
  rt.state.rooms.room.seq = roomLines.at(-1).roomSeq
  const { entries } = await loaded(catalog, { source: 'room' })
  assert.deepEqual(entries.map(row => row.name), ['post-621.txt', 'post-421.txt', 'post-221.txt', 'post-21.txt'])
})


test('stops work when the Host disposes and rechecks reconciled room sequence counters', async t => {
  const { root, events, rt, catalog, stops } = await fixture(t)
  const legacy = join(root, 'legacy.txt')
  events.set('relay', [])
  delete rt.state.rooms.room.seq
  const originalEvents = rt.ctx.sessionController.events
  const originalRows = rt.groupRows
  rt.groupRows = (id, from, to) => {
    rt.state.rooms.room.seq ??= 8
    return from <= 8 && to >= 8
      ? [{ botId: 'bot', roomSeq: 8, time: 8, presented: [{ path: legacy }] }]
      : originalRows(id, from, to)
  }
  assert.equal((await loaded(catalog)).entries[0].name, 'legacy.txt')

  let entered
  const started = new Promise(resolve => { entered = resolve })
  rt.state.agents.agent.sessions.push('blocked')
  rt.ctx.sessionController.events = (request, signal) => {
    if (request.address.sessionId !== 'blocked') return originalEvents(request, signal)
    entered()
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const scanning = catalog.list()
  await started
  for (const stop of stops) stop()
  await assert.rejects(scanning, { name: 'AbortError' })
  await assert.rejects(catalog.list(), { name: 'AbortError' })
})
