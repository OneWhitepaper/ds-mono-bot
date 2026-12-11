import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LIBRARY_REQUEST_PREFIX, createLibrary, installLibraryGuidance, installLibraryTools, libraryScope } from '../src/host/library.js'
import { LIBRARY_FILE_SOURCE_META } from '../src/shared/file-sources.js'
import { LIBRARY_REFERENCE_SOURCE } from '../src/host/context-messages.js'
import { createLibraryFolders } from '../src/host/library-folders.js'
import { pendingLibraryReferences } from '../src/host/library-pending.js'
import { attachReference } from '../src/host/turns.js'

function host() {
  const bot = { id: 'bot', sessionId: 'direct', private: true }
  const room = { id: 'room', sessionId: 'relay', members: [bot.id], sessions: { bot: 'member' } }
  const state = { rooms: { room }, bots: { bot } }
  const rt = {
    state,
    ctx: {
      workspaceRegistry: {
        archivedSessionIds: ['archived'],
        list: () => [{ id: 'project', sessionIds: ['agent', 'archived'] }],
      },
    },
    botOf: id => state.bots[id],
    roomOf: id => [room.id, room.sessionId].includes(id) ? room : undefined,
    sessionOfRoom: room => room.sessionId,
    agentOf: () => ({ sessions: ['agent', 'archived'] }),
    pastOwners: new Map([['old', { botId: bot.id }]]),
    taskOwners: new Map([['task', { botId: bot.id }]]),
    chatOwners: new Map([['direct', bot.id], ['task', bot.id], ['old', bot.id]]),
    groupOwners: new Map([['member', { roomId: room.id, botId: bot.id }]]),
    load: async () => {},
  }
  return { rt, room }
}

test('the library resolves the current permission boundary for each chat kind', async () => {
  const { rt, room } = host()
  assert.deepEqual(await libraryScope(rt, 'agent'), { kind: 'workspace', id: 'project' })
  assert.deepEqual(await libraryScope(rt, 'direct'), { kind: 'bot', id: 'bot' })
  assert.deepEqual(await libraryScope(rt, 'relay', { relay: true }), { kind: 'room', id: 'room' })
  assert.deepEqual(await libraryScope(rt, 'member'), { kind: 'room', id: 'room' })
  for (const id of ['relay', 'old', 'task', 'archived', 'unknown']) assert.equal(await libraryScope(rt, id), undefined)
  room.members = []
  assert.equal(await libraryScope(rt, 'member'), undefined)
})

test('a revised Agent chat keeps its original project grants and denies historical execution scope', async () => {
  const { rt } = host()
  let active = 'revision'
  let pending = 'pending'
  const live = { session: { id: pending } }
  let registered = live
  rt.agentExecutionOwner = id => ['agent', 'older', 'revision', 'pending'].includes(id) ? 'agent' : undefined
  rt.activeAgentExecution = id => id === 'agent' ? active : id
  rt.isPendingAgentEditExecution = id => id === pending
  rt.ctx.get = key => key === 'agents' ? { get: id => id === live.session.id ? registered : undefined } : undefined
  const library = createLibrary(rt, { folders: {}, artifacts: {} })
  const modelScope = id => library.modelScope({ session: { id } })()
  const project = { kind: 'workspace', id: 'project' }
  assert.deepEqual(await library.uiScope('agent'), project)
  assert.deepEqual(await modelScope('revision'), project)
  for (const id of ['agent', 'older', 'pending']) assert.equal(await modelScope(id), undefined)
  assert.equal(await library.uiScope('older'), undefined)
  assert.equal(await library.uiScope('pending'), undefined)
  assert.equal(await libraryScope(rt, 'pending', { agent: live }), undefined)
  const pendingToolScope = library.modelScope(live)
  assert.deepEqual(await pendingToolScope(), project)
  registered = { session: live.session }
  assert.equal(await pendingToolScope(), undefined)
  registered = live
  rt.ctx.workspaceRegistry.archivedSessionIds.push('agent')
  assert.equal(await library.uiScope('agent'), undefined)
  assert.equal(await modelScope('revision'), undefined)
  assert.equal(await pendingToolScope(), undefined)
  rt.ctx.workspaceRegistry.archivedSessionIds.pop()
  pending = undefined
  assert.equal(await pendingToolScope(), undefined)
  active = 'pending'
  assert.equal(await modelScope('revision'), undefined)
  assert.deepEqual(await modelScope('pending'), project)
  assert.deepEqual(await pendingToolScope(), project)
})

test('desktop file-source guidance also reaches ungranted conversations and group members, but not the relay', () => {
  const { rt } = host()
  let section
  rt.ctx.systemPrompt = { section(value) { section = value } }
  installLibraryGuidance(rt)
  for (const id of ['direct', 'agent', 'member']) {
    const text = section.text({ agent: { session: { id } } })
    assert.match(text, /tell the user the actual limitation/i)
    assert.match(text, /before accessing either one/i)
  }
  for (const id of ['relay', 'old', 'task']) {
    assert.equal(section.text({ agent: { session: { id } } }), '')
  }
})

test('a registered checkout inherits grants only through its recorded worktree ancestry', async () => {
  const { rt } = host()
  const path = name => join(tmpdir(), name)
  const main = { id: 'main', path: path('main'), sessionIds: [] }
  const other = { id: 'other', path: path('other'), sessionIds: [] }
  const linked = { id: 'checkout', path: path('linked'), sessionIds: ['agent'] }
  const previous = path('previous-checkout')
  let workspaces = [main, other, linked]
  rt.ctx.workspaceRegistry.list = () => workspaces
  let records = []
  const projectData = () => ({ values: { worktree: records } })
  const projections = { snapshot: projectData, snapshotData: projectData }
  rt.ctx.get = key => key === 'worktrees' ? {} : key === 'sessionProjections' ? projections : undefined
  rt.observeSession = async (_id, read) => read({ data: {} })
  const agent = { session: { id: 'agent' } }
  const creation = (path, repositoryRoot) => ({ worktree: { path, repositoryRoot }, owned: false })
  const scope = id => ({ kind: 'workspace', id })

  assert.deepEqual(await libraryScope(rt, 'agent'), scope('checkout'))
  records = [creation(path('linked-elsewhere'), main.path)]
  assert.deepEqual(await libraryScope(rt, 'agent'), scope('checkout'))
  records = [creation(linked.path, previous), creation(previous, main.path)]
  assert.deepEqual(await libraryScope(rt, 'agent'), scope('main'))
  assert.deepEqual(await libraryScope(rt, 'agent', { agent }), scope('main'))

  const library = createLibrary(rt, { folders: {}, artifacts: {} })
  const boundScope = library.modelScope(agent)
  assert.deepEqual(await boundScope(), scope('main'))
  workspaces = [other, linked]
  assert.deepEqual(await libraryScope(rt, 'agent'), scope('checkout'))
  assert.equal(await boundScope(), undefined)
  workspaces = [main, other, linked]
  records.push(creation(linked.path, other.path))
  assert.equal(await libraryScope(rt, 'agent'), undefined)
})

test('a queued reference survives Host recreation and is rechecked before it becomes model context', async t => {
  const { rt } = host()
  const dir = await mkdtemp(join(tmpdir(), 'momo-library-reference-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  rt.home = join(dir, 'app')
  const files = join(dir, 'materials')
  await mkdir(files)
  await mkdir(rt.home)
  const filename = 'Guide.md'
  const privateExcerpt = 'ONLY_THE_ALLOWED_CONVERSATION_SEES_THIS'
  await writeFile(join(files, filename), privateExcerpt)
  const folders = createLibraryFolders(rt)
  t.after(() => folders.dispose())
  const pendingPath = join(rt.home, 'library-references.json')
  const boot = () => createLibrary(rt, { folders, artifacts: {}, pending: pendingLibraryReferences(pendingPath) })
  let library = boot()
  const local = { localUI: true }
  await assert.rejects(library.endpoint('info', {}, undefined, { ...local, viaPhone: true }), /local MoMo desktop/)
  await library.endpoint('configure', { path: files }, undefined, local)
  await assert.rejects(library.endpoint('stage-reference', { sessionId: 'bot', path: filename }, undefined, local), /access/)
  const grants = [{ kind: 'bot', id: 'bot' }]
  await library.endpoint('configure', { grants }, undefined, local)
  const { path, revision } = await library.endpoint('stage-reference', { sessionId: 'bot', path: filename }, undefined, local)
  const requestId = LIBRARY_REQUEST_PREFIX + 'queued-example'
  const message = { id: 'input', role: 'user', source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'Read the guide' }] }
  const agent = { session: { id: 'direct' } }
  await library.prepareReferences(await library.uiScope('bot'), 'direct', requestId, [{ path, revision }])
  assert.doesNotMatch(await readFile(pendingPath, 'utf8'), new RegExp(privateExcerpt))
  library = boot()
  const input = await library.referenceMessages(agent, [message])
  assert.equal(input[0], message)
  assert.equal(input[1].source.kind, LIBRARY_REFERENCE_SOURCE)
  assert.deepEqual(input[1].source.references, [{ label: filename, folderName: 'materials', path: filename }])
  assert.match(input[1].content[0].text, new RegExp(privateExcerpt))
  assert.doesNotMatch(JSON.stringify(await library.referenceMessages({ session: { id: 'member' } }, [message])), new RegExp(privateExcerpt))

  await library.endpoint('configure', { grants: [] }, undefined, local)
  assert.doesNotMatch(JSON.stringify(await library.referenceMessages(agent, [message])), new RegExp(privateExcerpt))
  await assert.rejects(library.prepareReferences(await library.uiScope('bot'), 'direct', requestId, [{ path, revision }]), /access/)
  await library.endpoint('configure', { grants }, undefined, local)
  await writeFile(join(files, filename), 'Replacement')
  await assert.rejects(library.prepareReferences(await library.uiScope('bot'), 'direct', requestId, [{ path, revision }]), /changed/)
})

test('group reference context follows the matching submitted request in a batched relay', () => {
  const earlier = { userRequestId: 'a', text: 'first' }
  const newer = { userRequestId: 'b', text: 'second' }
  attachReference([earlier, newer], { kind: LIBRARY_REFERENCE_SOURCE, requestId: 'a', references: [{ label: 'Guide.md' }] }, 'Shared document')
  assert.deepEqual(earlier.references, [{ labels: ['Guide.md'], text: 'Shared document', library: true }])
  assert.equal(newer.references, undefined)
})

test('shared folder identity scopes picker, model tools, and deferred references', async t => {
  const { rt } = host()
  const dir = await mkdtemp(join(tmpdir(), 'momo-library-multiple-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  rt.home = dir
  const files = [join(dir, 'Materials'), join(dir, 'Projects')]
  const path = 'Guide.md'
  await Promise.all(files.map(async (root, index) => {
    await mkdir(root)
    await writeFile(join(root, path), ['BRAND_TEXT', 'PROJECT_TEXT'][index])
  }))
  const folders = createLibraryFolders(rt)
  t.after(() => folders.dispose())
  const library = createLibrary(rt, { folders, artifacts: { read: async () => ({ name: 'Copy.md', bytes: Buffer.from('COPY') }) } })
  const request = (name, body = {}) => library.endpoint(name, body, undefined, { localUI: true })
  const { folders: [materials, projects] } = await request('configure', { paths: files })
  const grant = (folderId, ...grants) => request('configure', { folderId, grants })
  const bot = { kind: 'bot', id: 'bot' }
  const workspace = { kind: 'workspace', id: 'project' }
  const room = { kind: 'room', id: 'room' }
  await grant(materials.id, workspace, bot)
  await grant(projects.id, room)
  const scoped = folder => ({ id: folder.id, name: folder.name, available: true })
  assert.deepEqual(await request('info', { sessionId: 'bot' }), { folders: [scoped(materials)] })
  assert.deepEqual(await request('info', { sessionId: 'room' }), { folders: [scoped(projects)] })
  await assert.rejects(request('list-files', { sessionId: 'bot', folderId: projects.id }), /access/)
  await assert.rejects(request('reference-capabilities', { sessionId: 'bot', folderId: projects.id }), /access/)
  const referencesFor = (sessionId, ...roots) => Promise.all(roots.map(root =>
    request('stage-reference', { sessionId, folderId: root.id, path })))
  const [before] = await referencesFor('bot', materials)
  assert.equal(before.folderId, materials.id)
  await assert.rejects(request('stage-reference', { sessionId: 'bot', folderId: projects.id, path }), /access/)
  assert.equal((await request('read-file', { folderId: projects.id, path })).text, 'PROJECT_TEXT')
  await request('save-artifact', { folderId: projects.id })
  assert.equal(await readFile(join(files[1], 'Copy.md'), 'utf8'), 'COPY')
  await assert.rejects(readFile(join(files[0], 'Copy.md')), { code: 'ENOENT' })

  const agent = { session: { id: 'direct' } }
  const tools = new Map()
  agent.ctx = { tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } } }
  const hooks = new Map()
  rt.ctx.on = (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name) }
  rt.ctx.effect = setup => { t.after(setup()) }
  rt.ctx.get = key => key === 'agents' ? { list: () => [agent] } : undefined
  rt.libraryToolsChanged = installLibraryTools(rt, folders, library.modelScope)
  await hooks.get('agent/created')({ agent })
  const runTool = async (name, args) => tools.get(name).execute(args, { agent })
  const search = args => runTool('search_shared_library', args).then(JSON.parse)
  assert.equal((await search({ query: 'Guide' })).entries[0].path, path)
  const metadata = (name, value) => tools.get(name).output.presentationMeta({}, value)
  const refused = await runTool('read_shared_library', { folderId: projects.id, path })
  assert.match(refused, /access/)
  assert.equal(metadata('read_shared_library', refused), undefined)

  await grant(projects.id, room, bot)
  assert.deepEqual((await search({})).folders, [scoped(materials), scoped(projects)])
  assert.equal((await search({ folderId: projects.id, query: 'Guide' })).folderId, projects.id)
  const result = await runTool('read_shared_library', { folderId: projects.id, path })
  const found = JSON.parse(result)
  assert.equal(found.text, 'PROJECT_TEXT')
  assert.equal(found.folderName, projects.name)
  assert.deepEqual(metadata('read_shared_library', result), {
    kind: LIBRARY_FILE_SOURCE_META, folderName: projects.name, path,
  })
  assert.deepEqual(metadata('search_shared_library', await runTool('search_shared_library', { folderId: projects.id })), {
    kind: LIBRARY_FILE_SOURCE_META, folderName: projects.name, path: '',
  })
  assert.equal(metadata('search_shared_library', await runTool('search_shared_library', {})), undefined)
  const requested = await referencesFor('bot', materials, projects)
  const id = LIBRARY_REQUEST_PREFIX + 'same-relative-path'
  await library.prepareReferences(bot, 'direct', id, requested)
  await assert.rejects(library.prepareReferences(bot, 'direct', id, [requested[0], requested[0]]), /different shared files/)
  const input = { role: 'user', source: { kind: 'user', rpcId: id }, content: [] }
  const context = () => library.referenceMessages(agent, [input]).then(JSON.stringify)
  const full = await context()
  assert.match(full, /BRAND_TEXT/)
  assert.match(full, /PROJECT_TEXT/)
  await grant(projects.id, room)
  const revoked = await context()
  assert.doesNotMatch(revoked, /PROJECT_TEXT/)
  assert.match(revoked, /unavailable/)

  const groupId = LIBRARY_REQUEST_PREFIX + 'deferred-group-text'
  await library.prepareReferences(room, 'relay', groupId, await referencesFor('room', projects))
  const relayed = await library.referenceMessages({ session: { id: 'relay' } }, [{ ...input, source: { kind: 'user', rpcId: groupId } }])
  assert.doesNotMatch(JSON.stringify(relayed), /PROJECT_TEXT/)
  const post = { userRequestId: groupId }
  attachReference([post], relayed[1].source, relayed[1].content[0].text, 'relay')
  const envelope = { role: 'user', source: { kind: 'bot', role: 'room', roomId: room.id, libraryImages: [post.references[0].libraryImage] }, content: [] }
  const member = { session: { id: 'member' } }
  assert.match(JSON.stringify(await library.referenceMessages(member, [envelope])), /PROJECT_TEXT/)
  await grant(projects.id, bot)
  assert.doesNotMatch(JSON.stringify(await library.referenceMessages(member, [envelope])), /PROJECT_TEXT/)
  await grant(materials.id, workspace)
  await grant(projects.id, room)
  assert.equal(tools.size, 0)
  await grant(materials.id, workspace, bot)
  assert.equal(tools.size, 2)
})
