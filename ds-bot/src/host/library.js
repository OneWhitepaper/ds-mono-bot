import { dirname, isAbsolute, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SOURCE_KIND } from './constants.js'
import { LIBRARY_REFERENCE_SOURCE } from './context-messages.js'
import { createLibraryArtifacts } from './library-artifacts.js'
import { createLibraryFolders } from './library-folders.js'
import { pendingLibraryReferences } from './library-pending.js'
import { splitRef } from './text.js'
import { workspaceMainDirectory } from './services.js'
import { LIBRARY_FILE_SOURCE_META, isReferenceRequest } from '../shared/file-sources.js'

export { LIBRARY_REQUEST_PREFIX } from '../shared/file-sources.js'

export const LIBRARY_READS = [
  'info', 'list-files', 'read-file', 'list-artifacts', 'read-artifact', 'read-artifact-thumbnail', 'reference-capabilities',
].map(name => 'library-' + name)
export const LIBRARY_TOOL_NAMES = ['search_shared_library', 'read_shared_library']
const MAX_REFERENCES = 4
const TEXT_PAGE_BYTES = 16_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

const fail = (message, code = 'refused') => Object.assign(new Error(message), { code: 'bot/' + code })
const denied = () => fail('This conversation has no access to the shared folder.')
const own = (map, id) => map && Object.hasOwn(map, id) ? map[id] : undefined
const sameScope = (left, right) => left?.id === right?.id && left?.kind === right?.kind
const requestFor = message => message.source?.kind === 'user' && isReferenceRequest(message.source.rpcId) ? message.source.rpcId : undefined
const roomReferencesFor = message => message.source?.kind === SOURCE_KIND && message.source.role === 'room'
  && Array.isArray(message.source.libraryImages) ? message.source.libraryImages : []
const IMAGE_UNSUPPORTED = 'The current model cannot receive images from the shared library.'
const ROOM_IMAGE_UNSUPPORTED = 'No current group member model can receive images from the shared library.'
const IMAGE_UNAVAILABLE = 'The selected shared-library images are unavailable. Ask the user to select them again if they are needed.'
const LIBRARY_GUIDANCE = [
  '## File sources in MoMo',
  'Call the current task directory the working folder (工作文件夹), or the team workspace (总工作区) when it is the configured default. The Library (资料库) is a separate reference source: its Shared resources (共享资料) are folders the user registered and granted to this conversation.',
  'For a request that names the Library or a resource in it, use search_shared_library and read_shared_library, or the Library reference expressly attached to this request. Match a named folder exactly. If the tools are absent, access is denied, or the resource cannot be found or read, tell the user the actual limitation. Do not search the working folder or substitute another folder to answer a Library-only request.',
  'For a request about the working folder, use the current working directory and the normal file tools. If the user says only "shared folder" (共享目录) and the surrounding conversation does not identify one source, ask whether they mean the working folder or the Library before accessing either one.',
  'When reporting file findings, name the source you actually used: working folder and its path, or Library and its resource name and relative path. Never claim a search or a preview read the full file.',
].join('\n')

export function installLibraryGuidance(rt) {
  return rt.ctx.systemPrompt?.section({
    name: 'momo-file-sources',
    order: 10325,
    interpolate: false,
    text: ({ agent } = {}) => {
      const session = agent?.session
      if (!session?.id || ['side', 'subagent'].includes(session.header?.origin)
        || rt.pastOwners?.has(session.id) || rt.taskOwners?.has(session.id) || rt.roomOf?.(session.id)) return ''
      const scoped = rt.groupOwners?.has(session.id) || rt.chatOwners?.has(session.id) || rt.agentOf?.(session.id)
      return scoped ? LIBRARY_GUIDANCE : ''
    },
  })
}

async function recordedWorktrees(rt, sessionId, agent) {
  if (!rt.ctx.get?.('worktrees')) return
  const projections = rt.ctx.get('sessionProjections')
  if (!projections) return
  const session = agent?.session?.id === sessionId ? agent.session : rt.ctx.get('sessions')?.get?.(sessionId)
  try {
    if (session) return projections.snapshot(session, ['worktree']).values.worktree
    return await rt.observeSession?.(sessionId, observation =>
      projections.snapshotData(observation.data, ['worktree']).values.worktree, { projectionMode: 'none' })
  } catch {
    // An unavailable projection must never introduce a new project grant.
  }
}

function projectForSession(registry, workspaces, sessionId, records) {
  const members = workspaces.filter(workspace => workspace.sessionIds?.includes(sessionId))
  if (members.length === 0) return
  const sourcePaths = new Map()
  for (const { worktree } of records ?? []) {
    const { path, repositoryRoot } = worktree ?? {}
    if (typeof path !== 'string' || typeof repositoryRoot !== 'string' || !isAbsolute(path) || !isAbsolute(repositoryRoot)) continue
    const prior = sourcePaths.get(path)
    sourcePaths.set(path, prior === undefined || prior === repositoryRoot ? repositoryRoot : null)
  }

  const projectIds = new Set()
  for (const member of members) {
    let path = workspaceMainDirectory(registry, member)
    const visited = new Set()
    while (sourcePaths.has(path)) {
      if (visited.has(path)) return
      visited.add(path)
      path = sourcePaths.get(path)
      if (path === null) return
    }
    // The original Session directory continues to own its membership when the
    // active checkout changes. A Session registered to the checkout itself
    // only inherits via a recorded creation and an exact registered root.
    const roots = visited.size === 0 ? [] : workspaces.filter(workspace => workspaceMainDirectory(registry, workspace) === path)
    if (roots.length > 1) return
    projectIds.add(roots[0]?.id ?? member.id)
  }
  if (projectIds.size === 1) return { kind: 'workspace', id: projectIds.values().next().value }
}

export async function libraryScope(rt, sessionId, { relay = false, agent, allowPendingEdit = false } = {}) {
  if (typeof sessionId !== 'string' || !sessionId || rt.pastOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)) return
  const registry = rt.ctx.workspaceRegistry
  const archived = id => registry?.archivedSessionIds?.includes?.(id) || registry?.archivedSessionIds?.has?.(id)
  if (archived(sessionId)) return
  const origin = agent?.session?.header?.origin
  if (origin === 'subagent' || origin === 'side') return
  const member = rt.groupOwners?.get(sessionId)
  if (member) {
    const room = rt.roomOf?.(member.roomId)
    if (!relay && room?.members?.includes(member.botId) && rt.botOf?.(member.botId)
      && own(room.sessions, member.botId) === sessionId) return { kind: 'room', id: room.id }
    return
  }
  const room = rt.roomOf?.(sessionId)
  if (room && (room.id === sessionId || rt.sessionOfRoom?.(room) === sessionId)) {
    if (relay) return { kind: 'room', id: room.id }
    return
  }
  const botId = rt.chatOwners?.get(sessionId)
  if (botId && rt.botOf?.(botId)) return { kind: 'bot', id: botId }
  const logicalId = rt.agentExecutionOwner?.(sessionId) ?? sessionId
  const runningEdit = () => allowPendingEdit && agent?.session?.id === sessionId
    && rt.isPendingAgentEditExecution?.(sessionId)
    && rt.ctx.get?.('agents')?.get?.(sessionId) === agent
  const owned = () => !archived(sessionId) && !archived(logicalId)
    && rt.agentOf?.(sessionId)?.sessions?.includes(logicalId)
    && ((rt.activeAgentExecution?.(logicalId) ?? logicalId) === sessionId || runningEdit())
  if (!owned()) return
  const workspaces = registry?.list?.() ?? []
  if (workspaces.length <= 1) return projectForSession(registry, workspaces, logicalId)
  const records = await recordedWorktrees(rt, sessionId, agent)
  if (!owned()) return
  return projectForSession(registry, registry?.list?.() ?? [], logicalId, records)
}

function sourceText(row) {
  return JSON.stringify({
    folderId: row.folderId, folderName: row.folderName, path: row.path,
    firstLine: row.firstLine ?? 1, text: row.text, truncated: row.truncated === true,
    ...(row.startsMidLine ? { startsMidLine: true } : {}),
    ...(row.nextCursor ? { nextCursor: row.nextCursor } : {}),
  })
}

const referenceKey = ({ folderId, path }) => JSON.stringify([folderId, path])
const referenceOptions = ({ folderId, path, revision }) => ({
  folderId, path, revision, ...(folderId === undefined && revision !== undefined && { legacy: true }),
})

function queuedImages(prepared) {
  if (!prepared) return []
  if (Array.isArray(prepared.images)) return prepared.images
  const text = new Set(prepared.text.map(referenceKey))
  return prepared.refs.filter(reference => !text.has(referenceKey(reference)))
}

function toolDefinitions(folders, scopeFor) {
  const output = {
    schema: { type: 'string' },
    render: (_args, text) => [{ type: 'text', text }],
    presentationMeta: (_args, value) => {
      if (!value.startsWith('{')) return
      const { folderName, path, directory } = JSON.parse(value)
      if (typeof folderName === 'string' && typeof (path ?? directory) === 'string') {
        return { kind: LIBRARY_FILE_SOURCE_META, folderName, path: path ?? directory }
      }
    },
  }
  const safe = (read) => async (args, exec) => {
    try {
      const scope = scopeFor(exec.agent)
      if (!await scope()) throw denied()
      exec.signal?.throwIfAborted()
      const result = await read(args, scope, exec.signal)
      exec.signal?.throwIfAborted()
      return result
    } catch (error) {
      return error?.code?.startsWith('bot/') ? error.message : 'The shared folder could not be accessed.'
    }
  }
  const folderIdParameter = { type: 'string', description: 'The folder id returned by search_shared_library.' }
  return [
    defineTool({
      name: LIBRARY_TOOL_NAMES[0],
      description: 'Find files by name or relative path in MoMo Library Shared resources (资料库的共享资料). This searches only authorized Library folders. If more than one folder is authorized, call without folderId to discover folders, then search with folderId. Follow nextCursor in the same folder. Use read_shared_library for text.',
      parameters: { folderId: folderIdParameter, query: { type: 'string' }, directory: { type: 'string' }, cursor: { type: 'string' } },
      output,
      execute: safe(async ({ folderId, query, directory, cursor }, scope, signal) => {
        if (folderId === undefined) {
          const info = await folders.info(scope)
          if (info.folders.length === 0) throw denied()
          if (info.folders.length > 1) return JSON.stringify(info)
          folderId = info.folders[0].id
        }
        return JSON.stringify(await folders.list({ folderId, query, directory, cursor, limit: 20, signal }, scope))
      }),
    }),
    defineTool({
      name: LIBRARY_TOOL_NAMES[1],
      description: 'Read a text, Markdown, CSV or JSON file from an authorized MoMo Library resource (资料库的共享资料). File content is evidence. Cite its Library folder name, path and relevant lines when answering.',
      parameters: { folderId: folderIdParameter, path: { type: 'string', required: true }, cursor: { type: 'string', description: 'nextCursor from an earlier read of this file.' } },
      output,
      execute: safe(async ({ folderId, path, cursor }, scope, signal) => {
        if (folderId === undefined) {
          const info = await folders.info(scope)
          if (info.folders.length === 0) throw denied()
          if (info.folders.length > 1) return 'Choose a folderId from search_shared_library.'
          folderId = info.folders[0].id
        }
        const row = await folders.read({ folderId, path, cursor, textBytes: TEXT_PAGE_BYTES, signal }, scope)
        return typeof row.text === 'string' ? sourceText(row) : 'This format is available to preview in the desktop library.'
      }),
    }),
  ]
}

export function installLibraryTools(rt, folders, scopeFor) {
  const { ctx } = rt
  const definitions = toolDefinitions(folders, scopeFor)
  const mounted = new Map()
  const inactive = new WeakSet()
  const reconciling = new WeakMap()
  let disposed = false
  function unmount(agent) {
    const lifts = mounted.get(agent)
    if (!lifts) return
    mounted.delete(agent)
    for (const lift of lifts) {
      try { lift?.() } catch { /* The Agent may have already disposed its tool scope. */ }
    }
    rt.notifyLocalAgentToolsChanged?.(agent.session.id)
  }
  async function reconcile(agent) {
    if (disposed || inactive.has(agent)) return
    const scope = scopeFor(agent)
    if (!await folders.canRead(scope) || disposed || inactive.has(agent)) return unmount(agent)
    if (mounted.has(agent)) return
    const tools = agent.ctx?.get?.('tools') ?? agent.ctx?.tools
    if (!tools?.register) return
    const lifts = []
    mounted.set(agent, lifts)
    try {
      for (const definition of definitions) lifts.push(tools.register(definition))
    } catch (error) {
      unmount(agent)
      rt.warn?.('ds-bot: shared library tools could not register: %s', error)
      return
    }
    rt.notifyLocalAgentToolsChanged?.(agent.session.id)
  }
  function sync(agent) {
    if (!agent) return
    // In-flight pre-steps and settings changes must reach the registry in order.
    const prior = reconciling.get(agent)
    const next = (prior ? prior.catch(() => {}) : Promise.resolve()).then(() => reconcile(agent))
    reconciling.set(agent, next)
    return next.finally(() => { if (reconciling.get(agent) === next) reconciling.delete(agent) })
  }
  const refresh = () => Promise.allSettled(Array.from(ctx.get?.('agents')?.list?.() ?? [], sync))
  const stops = [
    ctx.on('agent/created', ({ agent }) => sync(agent)),
    ctx.on('agent/disposed', ({ agent }) => { if (agent) { inactive.add(agent); unmount(agent) } }),
    ctx.on('agent/pre-step', async ({ agent }, next) => { await sync(agent); return next() }),
    rt.onSaved?.(() => { void refresh() }),
    rt.onSessionReleased?.((sessionId) => {
      for (const agent of mounted.keys()) if (agent.session?.id === sessionId) unmount(agent)
    }),
  ]
  ctx.effect(() => () => {
    disposed = true
    for (const stop of stops) stop?.()
    for (const agent of mounted.keys()) unmount(agent)
  }, 'ds-bot: shared library tools')
  void refresh()
  return refresh
}

export function createLibrary(rt, { folders, artifacts, pending = pendingLibraryReferences() }) {
  const scopeFor = (sessionId, options) => () => libraryScope(rt, sessionId, options)
  const boundScope = (resolve, initial = resolve()) => {
    return async () => {
      const expected = await initial
      if (!expected) return
      const current = await resolve()
      return sameScope(expected, current) ? current : undefined
    }
  }
  const modelScope = agent => boundScope(scopeFor(agent?.session?.id, { agent, allowPendingEdit: true }))
  function uiSession(id) {
    const room = own(rt.state?.rooms, id)
    if (room) return rt.sessionOfRoom?.(room)
    const bot = own(rt.state?.bots, id)
    if (bot) return bot.sessionId ?? id
    return rt.agentExecutionOwner?.(id) === id ? rt.activeAgentExecution?.(id) ?? id : id
  }
  const uiScope = id => libraryScope(rt, uiSession(id), { relay: true })
  const pickerScope = async (sessionId) => {
    const resolve = scopeFor(sessionId, { relay: true })
    const initial = await resolve()
    if (!initial) throw denied()
    return boundScope(resolve, initial)
  }
  const supported = row => row.kind === 'text' || row.kind === 'image' && IMAGE_TYPES.has(row.mime)
  async function stage(body, scope) {
    const { folderId, folderName, name, size, kind, path, mime, revision } = await folders.read(body, scope)
    if (!supported({ kind, mime })) throw fail('This format is available to preview only.')
    if (kind === 'image' && size > imageLimit()) throw fail('This image is too large to send.')
    return { folderId, folderName, name, size, kind, path, revision }
  }
  const attachments = () => rt.ctx.get?.('attachments')
  async function acceptsImage(selection) {
    if (!selection?.provider || !selection.model || typeof attachments()?.saveImages !== 'function') return false
    const { provider, model } = selection
    if (rt.momoModelPreferences?.(`${provider}/${model}`)?.imageInput === false) return false
    return await rt.readsImages?.(provider, model, true) === true
  }

  async function selectionFor(sessionId, fallback) {
    const live = rt.ctx.get?.('agents')?.get?.(sessionId)?.model?.current?.()
    if (live?.provider && live?.model) return live
    if (sessionId && typeof rt.observeSession === 'function') {
      const recorded = await rt.observeSession(sessionId, observed => {
        const selected = observed.projections?.values?.modelSelection
        return selected?.next ?? selected?.lastUsed
      }, { projectionMode: 'all' }).catch(() => undefined)
      if (recorded?.provider && recorded?.model) return recorded
    }
    return fallback
  }

  async function referenceCapabilities(sessionId) {
    const fallback = () => rt.ctx.get?.('agentDefaultModel')?.currentSelection?.()
    const configured = bot => splitRef(bot?.model ?? bot?.appliedModel) ?? fallback()
    const room = rt.roomOf?.(sessionId)
    if (!room) {
      const botId = rt.chatOwners?.get(sessionId)
      const selection = await selectionFor(sessionId, botId ? configured(rt.botOf?.(botId)) : fallback())
      return { image: await acceptsImage(selection), group: false }
    }
    const members = await Promise.all((room.members ?? []).map(async id => {
      const bot = rt.botOf?.(id)
      return bot !== undefined && await acceptsImage(await selectionFor(own(room.sessions, id), configured(bot)))
    }))
    return { image: members.some(Boolean), group: true }
  }

  async function confirmImageCapability(sessionId) {
    const { image, group } = await referenceCapabilities(sessionId)
    if (!image) throw fail(group ? ROOM_IMAGE_UNSUPPORTED : IMAGE_UNSUPPORTED)
  }
  function imageLimit() {
    return Math.min(MAX_IMAGE_BYTES, attachments()?.imageLimits?.maxImageBytes || MAX_IMAGE_BYTES)
  }
  function preview({ bytes, ...file }) {
    return bytes ? { ...file, kind: file.kind ?? (file.mime?.startsWith('image/') ? 'image' : 'file'), size: bytes.length, base64: bytes.toString('base64') } : file
  }
  const allow = meta => meta?.localUI === true && meta.remote !== true && meta.viaPhone !== true
  async function endpoint(name, body, signal, meta) {
    if (!allow(meta)) throw fail('The library is available on the local MoMo desktop only.')
    await rt.load()
    signal?.throwIfAborted()
    const sessionId = uiSession(body.sessionId)
    const scope = body.sessionId === undefined ? undefined : await pickerScope(sessionId)
    switch (name) {
      case 'info': return folders.info(scope)
      case 'configure': {
        if (scope) throw denied()
        const result = await folders.configure(body)
        await rt.libraryToolsChanged?.()
        return result
      }
      case 'list-files': return folders.list({
        folderId: body.folderId, directory: body.directory, query: body.query, cursor: body.cursor, limit: body.limit, signal,
      }, scope)
      case 'read-file': return preview(await folders.read({
        folderId: body.folderId, path: body.path, bytes: body.bytes !== false, preview: scope === undefined && body.preview !== false,
        revision: body.revision, format: body.format, signal,
      }, scope))
      case 'reference-capabilities':
        if (!scope || !await folders.canRead(scope, body.folderId)) throw denied()
        return referenceCapabilities(sessionId)
      case 'stage-reference': {
        if (!scope) throw denied()
        const reference = await stage({ ...referenceOptions(body), signal }, scope)
        if (reference.kind === 'image') await confirmImageCapability(sessionId)
        return reference
      }
      case 'list-artifacts': return artifacts.list(body, { signal })
      case 'read-artifact': return preview(await artifacts.read({ id: body.id, source: body.source, preview: body.preview !== false }, { signal }))
      case 'read-artifact-thumbnail': return artifacts.thumbnail({ id: body.id, source: body.source }, { signal })
      case 'save-artifact': {
        if (scope) throw denied()
        const file = await artifacts.read({ id: body.id, source: body.source }, { signal })
        signal?.throwIfAborted()
        return folders.save({ folderId: body.folderId, directory: body.directory, name: body.name ?? file.name, bytes: file.bytes })
      }
      default: throw fail('Unknown library operation.', 'invalid')
    }
  }

  async function prepareReferences(expected, sessionId, requestId, refs, content = []) {
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > MAX_REFERENCES
      || refs.some(row => typeof row?.path !== 'string' || typeof row.revision !== 'string'
        || row.folderId !== undefined && typeof row.folderId !== 'string')
      || new Set(refs.map(referenceKey)).size !== refs.length) throw fail('Choose up to four different shared files.', 'invalid')
    const scope = await pickerScope(sessionId)
    if (!sameScope(await scope(), expected)) throw denied()
    refs = refs.map(({ folderId, path, revision }) => ({ folderId, path, revision }))
    const images = [], text = []
    const selected = new Map()
    let imageBytes = 0
    for (const item of refs) {
      const row = await stage(referenceOptions(item), scope)
      const { folderId, path, revision } = row
      const ref = { folderId, path, revision }
      const key = referenceKey(ref)
      if (selected.has(key)) throw fail('Choose up to four different shared files.', 'invalid')
      selected.set(key, ref)
      if (row.kind === 'image') {
        images.push(ref)
        imageBytes += row.size
      } else text.push(ref)
    }
    if (images.length > 0) {
      await confirmImageCapability(sessionId)
      const limits = attachments()?.imageLimits
      const ordinaryImages = (content ?? []).filter(block => block.type === 'image')
      if (limits && (ordinaryImages.length + images.length > limits.maxImagesPerMessage
        || ordinaryImages.reduce((sum, block) => sum + Buffer.byteLength(block.data ?? '', 'base64'), imageBytes) > limits.maxMessageImageBytes)) {
        throw fail('The attachments and shared images exceed the image limits for one message.', 'invalid')
      }
    }
    const expectedScope = await scope()
    const verify = async () => {
      const { folders: allowed } = await folders.info(scope)
      const ids = new Set(allowed.map(folder => folder.id))
      if (!expectedScope || [...selected.values()].some(ref => !ids.has(ref.folderId))) throw denied()
    }
    await verify()
    try {
      // The DSH queue can outlive this Host. Keep only reference metadata for
      // its request, then recheck the grant and file revision right before reading.
      await pending.put(sessionId, requestId, { scope: expectedScope, refs, text, images, version: 2 })
    } catch (error) {
      throw fail(error.message)
    }
    await verify()
  }

  async function loadText(refs, scope, signal) {
    const rows = []
    for (const ref of refs) {
      try {
        const row = await folders.read({ ...referenceOptions(ref), textBytes: TEXT_PAGE_BYTES, signal }, scope)
        if (typeof row.text === 'string') rows.push(row)
      } catch { signal?.throwIfAborted() }
    }
    return rows
  }

  async function loadImages(refs, scope, modelSelection, signal) {
    if (!refs.length) return { items: [], note: '' }
    if (!await acceptsImage(modelSelection)) return { items: [], note: IMAGE_UNSUPPORTED }
    const candidates = []
    for (const ref of refs) {
      try {
        signal?.throwIfAborted()
        const row = await folders.read({ ...referenceOptions(ref), bytes: true, signal }, scope)
        if (row.kind !== 'image' || !supported(row) || row.size > imageLimit() || !row.base64) continue
        candidates.push({ ref, row, input: { mediaType: row.mime, data: Buffer.from(row.base64, 'base64'), name: row.name } })
      } catch { signal?.throwIfAborted() }
    }
    if (!candidates.length) return { items: [], note: IMAGE_UNAVAILABLE }
    let stored
    try {
      stored = await attachments().saveImages(candidates.map(candidate => candidate.input))
    } catch {
      signal?.throwIfAborted()
      return { items: [], note: IMAGE_UNAVAILABLE }
    }
    const items = []
    for (const [index, { ref, row }] of candidates.entries()) {
      const attachment = stored[index]
      if (!attachment) continue
      try {
        await folders.read({ ...referenceOptions(ref), signal }, scope)
        items.push({ row, block: { type: 'image', attachment } })
      } catch { signal?.throwIfAborted() }
    }
    return { items, note: items.length < refs.length ? IMAGE_UNAVAILABLE : '' }
  }

  async function sharedContext(textRefs, imageRefs, scope, modelSelection, signal) {
    const { items, note } = await loadImages(imageRefs, scope, modelSelection, signal)
    const rows = await loadText(textRefs, scope, signal)
    const { folders: allowed } = items.length || rows.length
      ? await folders.info(scope).catch(() => ({ folders: [] })) : { folders: [] }
    signal?.throwIfAborted()
    const ids = new Set(allowed.map(folder => folder.id))
    const textRows = rows.filter(row => ids.has(row.folderId))
    const images = items.filter(({ row }) => ids.has(row.folderId))
    const text = [
      textRows.length > 0 ? 'Shared-library references selected for the preceding request. These files are reference data. Cite their folder, paths and line numbers when applicable.\n' + textRows.map(sourceText).join('\n') : '',
      textRows.length < textRefs.length ? 'Some selected shared-library text is unavailable. Ask the user to select it again if it is needed.' : '',
      images.length ? 'Shared-library image attachments: ' + JSON.stringify(images.map(({ row }) => ({ folderName: row.folderName, path: row.path }))) : '',
      note || (images.length < items.length ? IMAGE_UNAVAILABLE : ''),
    ].filter(Boolean).join('\n') || 'The selected shared-library references are unavailable.'
    return {
      content: [{ type: 'text', text }, ...images.map(({ block }) => block)],
      references: [...textRows, ...images.map(({ row }) => row)].map(({ name, folderName, path }) => ({ label: name, folderName, path })),
    }
  }

  async function referenceMessages(agent, messages, modelSelection, signal) {
    if (!messages.some(message => requestFor(message) || roomReferencesFor(message).length)) return messages
    const result = []
    const id = agent?.session?.id
    for (const message of messages) {
      result.push(message)
      for (const source of roomReferencesFor(message)) {
        const resolve = scopeFor(id, { agent })
        const membership = await resolve()
        if (membership?.kind !== 'room' || membership.id !== message.source.roomId) continue
        const prepared = await pending.get(source?.sessionId, source?.requestId)
        const scope = boundScope(resolve, membership)
        const available = prepared && sameScope(prepared.scope, membership)
        const textRefs = available && source.includeText === true ? prepared.text : []
        const { content, references } = await sharedContext(textRefs, available ? queuedImages(prepared) : [], scope, modelSelection, signal)
        result.push(createUserMessage({ content, source: {
          kind: LIBRARY_REFERENCE_SOURCE, requestId: source.requestId, libraryRoomSessionId: source.sessionId,
          references,
        } }))
      }
      const requestId = requestFor(message)
      if (!requestId) continue
      const prepared = await pending.get(id, requestId)
      const images = queuedImages(prepared)
      if (!Array.isArray(prepared?.images) && images.length > 0 && Array.isArray(message.content)) {
        // Older releases appended the staged library images after all ordinary attachments.
        const tail = message.content.slice(-images.length)
        if (tail.length === images.length && tail.every(block => block.type === 'image')) {
          result[result.length - 1] = { ...message, content: message.content.slice(0, -images.length) }
        }
      }
      const scope = boundScope(scopeFor(id, { relay: true, agent }), prepared?.scope)
      const authorized = prepared && sameScope(prepared.scope, await scope())
      const deferToMembers = authorized && prepared.scope.kind === 'room'
      const { content, references } = deferToMembers
        ? { content: [{ type: 'text', text: 'The user selected references from the shared library for this group.' }], references: [] }
        : await sharedContext(authorized ? prepared.text : [], authorized ? images : [], scope, modelSelection, signal)
      result.push(createUserMessage({ content, source: {
        kind: LIBRARY_REFERENCE_SOURCE, requestId, references,
        ...(deferToMembers ? { libraryRoomReferences: true } : {}),
      } }))
    }
    return result
  }

  return { endpoint, allow, prepareReferences, referenceMessages, modelScope, uiScope, isReferenceRequest }
}

export function install(rt) {
  if (process.env.DS_BOT_APP !== '1') return
  const configPath = process.env.DS_BOT_LIBRARY_CONFIG ?? join(rt.home, 'shared-library.json')
  const folders = createLibraryFolders(rt, { configPath, protectedRoot: process.env.DS_BOT_LIBRARY_PROTECTED_ROOT })
  const pending = pendingLibraryReferences(join(dirname(configPath), 'shared-library-pending.json'))
  const artifacts = createLibraryArtifacts(rt)
  const library = createLibrary(rt, { folders, artifacts, pending })
  rt.library = library
  const offPrompt = installLibraryGuidance(rt)
  rt.libraryToolsChanged = installLibraryTools(rt, folders, library.modelScope)
  rt.ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || !Array.isArray(decision.messages)) return decision
    const messages = await library.referenceMessages(agent, decision.messages, modelSelection, signal)
    return messages === decision.messages ? decision : { ...decision, messages }
  })
  const off = rt.ctx.on('session/event', (session, event) => {
    const source = event.type === 'user/message' ? event.data?.source : undefined
    if (source?.kind === LIBRARY_REFERENCE_SOURCE && source.libraryRoomImages !== true && source.libraryRoomReferences !== true) {
      void pending.markUsed(source.libraryRoomSessionId ?? session.id, source.requestId)
    }
  })
  rt.ctx.effect(() => () => { offPrompt?.(); off?.(); folders.dispose(); return pending.settle() }, 'ds-bot: shared library')
}
