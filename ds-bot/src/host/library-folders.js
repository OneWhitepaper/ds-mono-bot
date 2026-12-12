import { createHash, randomUUID } from 'node:crypto'
import { constants, linkSync, lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { access, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { replaceFile } from './files.js'
import { folderNameOk, within } from './folders.js'
import { approvedRealDirectory, drainFileHandle, openFileWithinRoot, readFileWithinRoot, sameRealEntry } from './safe-file.js'
import { MAX_OFFICE_INPUT_BYTES, officeFilePreview, supportsOfficePreview } from './workspace-panel.js'
import { createWorkspaceSearcher } from './workspace-search.js'

const VERSION = 2
const GRANT_KINDS = new Set(['workspace', 'bot', 'room'])
const MAX_GRANTS = 256
const MAX_FOLDERS = 128
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_PATH = 4096
const MAX_TEXT_BYTES = 48 * 1024
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024
const MAX_CURSORS = 64
const CURSOR_TTL = 30_000
const TEXT_CURSOR_TTL = 120_000

const TEXT_MIMES = new Map([
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.markdown', 'text/markdown'],
  ['.csv', 'text/csv'], ['.tsv', 'text/tab-separated-values'], ['.json', 'application/json'],
])
const IMAGE_MIMES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
])
const FILE_MIMES = new Map([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
])

const error = (code, message) => Object.assign(new Error(message), { code: 'bot/' + code })
const unavailable = () => error('not-found', 'The shared folder is no longer available. Choose the folder again.')
const forbidden = () => error('forbidden', 'This conversation cannot access the shared folder.')
const stale = () => error('stale', 'The library search expired. Search again.')
const validGrant = value => GRANT_KINDS.has(value?.kind) && typeof value.id === 'string'
  && value.id.length > 0 && value.id.length <= MAX_PATH && !value.id.includes('\0')
const grantKey = ({ kind, id }) => kind + ':' + id
const identity = info => [info.dev, info.ino, info.birthtimeNs].map(String).join(':')
const digest = parts => createHash('sha256').update(parts.join(':')).digest('base64url')
const validFolderId = id => typeof id === 'string' && /^[\w-]{20,64}$/u.test(id)
const validRootPath = path => typeof path === 'string' && isAbsolute(path) && path.length <= MAX_PATH && !path.includes('\0')
const revisionOf = (info, folderId) => digest([
  info.dev, info.ino, info.size, info.birthtimeMs, info.mtimeMs, info.ctimeMs,
  ...(folderId === undefined ? [] : [folderId]),
])
const EMPTY_STATE = { folders: [], defaultId: null, legacyId: null }
const EMPTY_INFO = { name: null, path: null, grants: [], available: false }
const fileName = text => folderNameOk(text) && !text.startsWith('.') && !text.includes(':')
  && !Array.from(text, char => char.charCodeAt(0)).some(code => code <= 31 || code === 127)
  && Buffer.byteLength(text) <= 255
const pathFields = (path, allowRoot = false) => {
  if (allowRoot && path === '') return []
  if (typeof path !== 'string' || path.length > MAX_PATH) throw error('invalid', 'Choose a path in the shared folder.')
  const fields = path.split('/')
  if (!fields.every(fileName)) throw error('invalid', 'Choose a path in the shared folder.')
  return fields
}
const grantList = values => {
  if (!Array.isArray(values) || values.length > MAX_GRANTS || !values.every(validGrant)) {
    throw error('invalid', 'Choose valid access settings for the shared folder.')
  }
  return [...new Map(values.map(({ kind, id }) => [grantKey({ kind, id }), { kind, id }])).values()]
}

function savedRoot({ path, stamp, grants } = {}) {
  if (!validRootPath(path) || typeof stamp !== 'string' || !/^\d+:\d+:-?\d+$/u.test(stamp)) throw new Error()
  return { path, stamp, grants: grantList(grants) }
}

function savedConfig(data) {
  if (data?.version === 1) {
    if (data.library === null) return EMPTY_STATE
    const root = savedRoot(data.library)
    const id = digest([root.path, root.stamp])
    return { folders: [{ id, ...root }], defaultId: id, legacyId: id }
  }
  const { version, folders, defaultId, legacyId } = data ?? {}
  if (version !== VERSION || !Array.isArray(folders) || folders.length > MAX_FOLDERS
    || ![defaultId, legacyId].every(id => id === null || validFolderId(id))) throw new Error()
  const roots = folders.map(folder => {
    if (!validFolderId(folder?.id)) throw new Error()
    return { id: folder.id, ...savedRoot(folder) }
  })
  if (new Set(roots.map(root => root.id)).size !== roots.length || new Set(roots.map(root => root.path)).size !== roots.length) throw new Error()
  return { folders: roots, defaultId, legacyId }
}

const toFileError = problem => {
  if (problem.code?.startsWith('bot/')) return problem
  if (problem.safeFileReason === 'outside') return forbidden()
  if (problem.safeFileReason === 'not-found' || problem.code === 'ENOENT') return error('not-found', 'This file is no longer available.')
  if (problem.safeFileReason === 'too-large') return error('refused', 'This file is too large to open here.')
  if (problem.safeFileReason === 'changed') return error('stale', 'This file changed while it was open. Try again.')
  return error('refused', 'This file could not be opened.')
}

async function writeTemporary(file, bytes) {
  const handle = await open(file, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function readText(handle, info, original, { offset = 0, firstLine = 1, startsMidLine = false }, limit) {
  const count = Math.min(info.size - offset, limit)
  const bytes = original ? original.subarray(offset, offset + count) : Buffer.alloc(count)
  if (!original) {
    let filled = 0
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, offset + filled)
      if (bytesRead === 0) throw error('stale', 'This file changed while it was open. Try again.')
      filled += bytesRead
    }
  }
  let decoded
  try {
    // Keep the BOM in the byte count and leave an incomplete trailing character for the next read.
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: offset + count < info.size })
  } catch {
    throw error('refused', 'This text file is not valid UTF-8.')
  }
  const nextOffset = offset + Buffer.byteLength(decoded)
  const truncated = nextOffset < info.size
  const text = offset === 0 && decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded
  return {
    row: { text, firstLine, ...(startsMidLine && { startsMidLine }), ...(truncated && { truncated }) },
    next: truncated ? {
      offset: nextOffset,
      firstLine: firstLine + text.split('\n').length - 1,
      startsMidLine: text !== '' && !text.endsWith('\n'),
    } : undefined,
  }
}

export function createLibraryFolders(rt, { configPath = join(rt.home, 'shared-library.json'), protectedRoot } = {}) {
  const configFile = resolve(configPath)
  const configRoot = dirname(configFile)
  const configuredGuards = []
  if (configRoot !== resolve(rt.home)) configuredGuards.push(configRoot)
  if (typeof protectedRoot === 'string' && isAbsolute(protectedRoot)) configuredGuards.push(resolve(protectedRoot))
  const cursors = new Map()
  let state
  let loading
  let writes = Promise.resolve()
  let resolvedGuards

  const cursorRemove = (id) => {
    const old = cursors.get(id)
    cursors.delete(id)
    if (old?.searchId) searcher.cancel(old.searchId)
  }
  const guards = () => resolvedGuards ??= Promise.all(configuredGuards.map(path => realpath(path).catch(() => path)))
    .then(canonical => [...new Set([...configuredGuards, ...canonical])])
  const protectedPath = async path => path === configFile || (await guards()).some(root => within(path, root)) || Boolean(await rt.inData?.(path))
  const searcher = createWorkspaceSearcher({ withinRoot: within, isProtectedData: protectedPath })

  async function load() {
    if (state !== undefined) return state
    loading ??= (async () => {
      try {
        const meta = await lstat(configFile).catch(problem => {
          if (problem.code === 'ENOENT') return undefined
          throw problem
        })
        if (meta === undefined) return state = EMPTY_STATE
        const root = await realpath(configRoot)
        const raw = await readFileWithinRoot(root, join(root, basename(configFile)), MAX_CONFIG_BYTES)
        return state = savedConfig(JSON.parse(raw.toString('utf8')))
      } catch {
        throw error('refused', 'The saved shared folder settings could not be read.')
      }
    })().finally(() => { loading = undefined })
    return loading
  }

  const writable = () => {
    if (rt.readOnly?.() === true) throw error('refused', 'This window is read-only.')
  }

  function writing(operation) {
    const next = writes.then(() => {
      writable()
      return operation()
    })
    writes = next.catch(() => {})
    return next
  }

  async function inspectRoot(path, choose = false) {
    const canonical = choose ? await realpath(path).catch(() => undefined) : await approvedRealDirectory(path)
    if (canonical === undefined) throw unavailable()
    if ((await guards()).some(root => within(root, canonical)) || await rt.guarded?.(canonical) || await protectedPath(canonical)) {
      throw error('forbidden', 'Choose a folder outside application data.')
    }
    const info = await lstat(canonical, { bigint: true }).catch(() => undefined)
    if (info?.isDirectory() !== true || info.isSymbolicLink()) throw unavailable()
    return { path: canonical, stamp: identity(info) }
  }

  async function currentRoot(library) {
    if (!library) throw unavailable()
    const found = await inspectRoot(library.path)
    if (found.path !== library.path || found.stamp !== library.stamp) throw unavailable()
    return found.path
  }

  async function publish(next) {
    const bytes = JSON.stringify({ version: VERSION, ...next })
    if (Buffer.byteLength(bytes) > MAX_CONFIG_BYTES) throw error('refused', 'Too many shared folder grants.')
    const retained = new Map(next.folders.map(folder => [folder.id, folder]))
    const changed = new Set(state.folders.filter(folder => retained.get(folder.id) !== folder).map(folder => folder.id))
    await mkdir(configRoot, { recursive: true, mode: 0o700 })
    const temp = join(configRoot, '.library-' + randomUUID() + '.tmp')
    try {
      await writeTemporary(temp, bytes)
      await replaceFile(temp, configFile, writable, { sync: true, onReplaced() {
        state = next
        for (const [id, cursor] of cursors) if (changed.has(cursor.folderId)) cursorRemove(id)
      } })
    } finally {
      await unlink(temp).catch(() => {})
    }
  }

  const scopeValue = scope => typeof scope === 'function' ? scope() : scope
  const grantsAccess = (library, key) => library?.grants.some(grant => grantKey(grant) === key)
  const selectRoot = (config, folderId, legacy = false) => config.folders.find(folder => (
    folder.id === (folderId ?? (legacy ? config.legacyId : config.defaultId))
  ))

  async function checked(scope, folderId, previous, legacy) {
    if (folderId !== undefined && !validFolderId(folderId)) throw scope === undefined ? unavailable() : forbidden()
    const config = await load()
    const library = selectRoot(config, folderId, legacy)
    let key = ''
    if (scope !== undefined) {
      const grant = await scopeValue(scope)
      if (!validGrant(grant) || !grantsAccess(library, grantKey(grant))) throw forbidden()
      key = grantKey(grant)
      if (previous && previous.key !== key) throw forbidden()
    }
    const root = await currentRoot(library)
    if (selectRoot(state, folderId, legacy) !== library || (previous && previous.library !== library)) {
      throw scope === undefined ? unavailable() : forbidden()
    }
    return { library, key, root }
  }

  const rootAvailable = library => currentRoot(library).then(() => true, () => false)

  async function info(scope) {
    const config = await load()
    if (scope !== undefined) {
      const grant = await scopeValue(scope)
      if (!validGrant(grant)) return { folders: [] }
      const key = grantKey(grant)
      const eligible = config.folders.filter(folder => grantsAccess(folder, key))
      const available = await Promise.all(eligible.map(async folder => await rootAvailable(folder) ? folder : null))
      const latest = await scopeValue(scope)
      if (!validGrant(latest) || grantKey(latest) !== key) return { folders: [] }
      return { folders: available.filter(folder => folder && state.folders.includes(folder)).map(({ id, path }) => ({
        id, name: basename(path), available: true,
      })) }
    }
    const folders = await Promise.all(config.folders.map(async folder => ({
      id: folder.id, name: basename(folder.path), path: folder.path,
      grants: folder.grants.map(item => ({ ...item })), available: await rootAvailable(folder),
    })))
    const { name, path, grants, available } = folders.find(folder => folder.id === config.defaultId) ?? EMPTY_INFO
    return { name, path, grants, available, folders }
  }

  async function chooseRoot(path) {
    if (!validRootPath(path)) throw error('invalid', 'Choose an existing shared folder.')
    return inspectRoot(path, true)
  }

  async function addRoots(config, paths) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FOLDERS) {
      throw error('invalid', 'Choose existing shared folders.')
    }
    const folders = [...config.folders]
    for (const path of paths) {
      const root = await chooseRoot(path)
      const index = folders.findIndex(folder => folder.path === root.path)
      if (index === -1) folders.push({ id: randomUUID(), ...root, grants: [] })
      else if (folders[index].stamp !== root.stamp) folders[index] = { id: randomUUID(), ...root, grants: [] }
    }
    if (folders.length > MAX_FOLDERS) throw error('refused', 'Too many shared folders.')
    return folders.every((folder, index) => folder === config.folders[index])
      ? config : { ...config, folders, defaultId: config.defaultId ?? folders[0].id }
  }

  async function replaceDefault(config, path, grants) {
    const previous = selectRoot(config)
    const remaining = config.folders.filter(folder => folder !== previous)
    if (path === null) return previous ? { ...config, folders: remaining } : config
    const root = await chooseRoot(path)
    if (root.path === previous?.path && root.stamp === previous.stamp) {
      return grants === undefined ? config : { ...config, folders: config.folders.map(folder => (
        folder === previous ? { ...folder, grants } : folder
      )) }
    }
    const existing = remaining.find(folder => folder.path === root.path && folder.stamp === root.stamp)
    const replacement = existing ?? { id: randomUUID(), ...root, grants: [] }
    return {
      folders: [replacement, ...remaining.filter(folder => folder.path !== root.path)],
      defaultId: replacement.id,
      // Pending v1 references have no folder identifier. Keep them pinned to the original folder.
      legacyId: config.legacyId ?? (config.defaultId === null ? replacement.id : null),
    }
  }

  function configure(request = {}) {
    return writing(async () => {
      const config = await load()
      const grants = request.grants === undefined ? undefined : grantList(request.grants)
      const { folderId, paths, path, remove } = request
      if (folderId !== undefined && !validFolderId(folderId)) throw unavailable()
      let next = config
      if (paths !== undefined) {
        if ([folderId, path, remove, grants].some(value => value !== undefined)) throw error('invalid', 'Choose existing shared folders.')
        next = await addRoots(config, paths)
      } else if (path !== undefined) {
        if (folderId !== undefined || remove !== undefined) throw error('invalid', 'Choose an existing shared folder.')
        next = await replaceDefault(config, path, grants)
      } else if (remove === true || grants !== undefined) {
        const library = selectRoot(config, folderId)
        if (!library) throw unavailable()
        if (remove === true) {
          if (folderId === undefined || grants !== undefined) throw error('invalid', 'Choose a shared folder to disconnect.')
          next = { ...config, folders: config.folders.filter(folder => folder !== library) }
        }
        else {
          // Allow removing grants while a disk is disconnected. New grants require the original root.
          const old = new Set(library.grants.map(grantKey))
          if (folderId === undefined || grants.some(grant => !old.has(grantKey(grant)))) await currentRoot(library)
          next = { ...config, folders: config.folders.map(folder => folder === library ? { ...folder, grants } : folder) }
        }
      }
      if (next !== config) await publish(next)
      return info()
    })
  }

  async function directoryAt(root, segments) {
    const full = join(root, ...segments)
    const checkedPath = await approvedRealDirectory(full)
    if (!checkedPath || !within(checkedPath, root) || await protectedPath(checkedPath)) {
      throw error('not-found', 'This folder is no longer available.')
    }
    return checkedPath
  }

  async function listedEntry(root, folderId, path, kind) {
    const parts = pathFields(path)
    const name = parts.at(-1)
    const full = join(root, ...parts)
    try {
      const meta = await lstat(full)
      if (meta.isSymbolicLink() || (kind === 'folder' ? !meta.isDirectory() : !meta.isFile())) return undefined
      const canonical = await realpath(full)
      if (!await sameRealEntry(full, canonical) || !within(canonical, root) || await protectedPath(canonical)) return undefined
      return { path, name, kind, ...(kind === 'file' ? { size: meta.size, revision: revisionOf(meta, folderId) } : {}) }
    } catch {
      return undefined
    }
  }

  function readCursor(id, fingerprint) {
    if (id === undefined || id === null || id === '') return {}
    const cursor = cursors.get(id)
    if (!cursor || cursor.until < Date.now() || cursor.fingerprint !== fingerprint) throw stale()
    cursors.delete(id)
    return cursor
  }

  function keepCursor(value, ttl = CURSOR_TTL) {
    const now = Date.now()
    for (const [id, cursor] of cursors) if (cursor.until <= now) cursorRemove(id)
    if (cursors.size >= MAX_CURSORS) cursorRemove(cursors.keys().next().value)
    const id = randomUUID()
    cursors.set(id, { ...value, until: now + ttl })
    return id
  }

  async function list({ folderId, directory = '', query = '', cursor, limit = 60, signal } = {}, scope) {
    signal?.throwIfAborted()
    const authorized = await checked(scope, folderId)
    const id = authorized.library.id
    const segments = pathFields(directory, true)
    const root = await directoryAt(authorized.root, segments)
    if (typeof query !== 'string' || query.length > 256) throw error('invalid', 'Enter a shorter search.')
    query = query.trim()
    const take = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 60
    const fingerprint = JSON.stringify([id, authorized.key, root, query])
    const previous = readCursor(cursor, fingerprint)
    const entries = []
    let next
    let incomplete = previous.incomplete
    if (query) {
      let { searchId, pending } = previous
      if (!pending || pending.length < take && searchId) {
        const page = await searcher.search({ realRoot: root, query, searchId, batchMs: 40, respectGitignore: false, signal })
        searchId = page.searchId
        pending = [...pending ?? [], ...page.entries]
        incomplete = page.incomplete || incomplete
      }
      let read = 0
      for (; read < pending.length && entries.length < take; read += 1) {
        signal?.throwIfAborted()
        const item = pending[read]
        const row = await listedEntry(authorized.root, id, [...segments, item.path].join('/'), item.kind === 'dir' ? 'folder' : 'file').catch(() => undefined)
        if (row) entries.push(row)
      }
      if (read < pending.length || searchId) next = { searchId, pending: pending.slice(read), incomplete }
    } else {
      const raw = await readdir(root, { withFileTypes: true }).catch(() => { throw error('not-found', 'This folder is no longer available.') })
      const visible = raw.filter(item => fileName(item.name) && (item.isDirectory() || item.isFile()))
        .sort((a, b) => Number(a.isFile()) - Number(b.isFile()) || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : 1))
      const start = previous.last === undefined ? 0 : visible.findIndex(item => item.name === previous.last) + 1
      if (previous.last !== undefined && start === 0) throw stale()
      let index = start
      for (; index < visible.length && entries.length < take; index += 1) {
        signal?.throwIfAborted()
        const item = visible[index]
        const row = await listedEntry(authorized.root, id, [...segments, item.name].join('/'), item.isDirectory() ? 'folder' : 'file')
        if (row) entries.push(row)
      }
      if (index < visible.length) next = { last: visible[index - 1].name }
    }
    if (await directoryAt(authorized.root, segments) !== root) throw stale()
    await checked(scope, folderId, authorized)
    signal?.throwIfAborted()
    return {
      folderId: id, folderName: basename(authorized.library.path), directory: segments.join('/'), entries,
      ...(next && { nextCursor: keepCursor({ ...next, fingerprint, folderId: id }) }), ...(incomplete && { incomplete: true }),
    }
  }

  async function read({ folderId, path, bytes = false, preview = false, revision, cursor, textBytes, format, signal, legacy = false } = {}, scope) {
    signal?.throwIfAborted()
    const authorized = await checked(scope, folderId, undefined, legacy)
    const id = authorized.library.id
    const parts = pathFields(path)
    const name = parts.at(-1)
    const target = join(authorized.root, ...parts)
    const extension = extname(name).toLowerCase()
    const textMime = TEXT_MIMES.get(extension)
    const imageMime = IMAGE_MIMES.get(extension)
    const kind = textMime ? 'text' : imageMime ? 'image' : 'file'
    const office = preview === true && scope === undefined && supportsOfficePreview(name)
    if (await protectedPath(target)) throw forbidden()
    try {
      const { handle, stat } = await openFileWithinRoot(authorized.root, target)
      let row
      let source
      let next
      try {
        const actual = revisionOf(stat, id)
        if (revision !== undefined && revision !== actual && !(legacy && folderId === undefined && revision === revisionOf(stat))) {
          throw error('stale', 'This file changed since it was selected. Choose it again.')
        }
        const fingerprint = JSON.stringify(['text', id, authorized.key, path, actual])
        if (cursor && !textMime) throw stale()
        const previous = readCursor(cursor, fingerprint)
        const mime = textMime ?? imageMime ?? FILE_MIMES.get(extension) ?? 'application/octet-stream'
        row = { folderId: id, folderName: basename(authorized.root), path, name, kind, mime, size: stat.size, revision: actual }
        if (office && stat.size <= MAX_OFFICE_INPUT_BYTES) {
          source = await drainFileHandle(handle, stat, MAX_OFFICE_INPUT_BYTES)
        } else if (!office && bytes === true && !(textMime && (cursor || preview && stat.size > MAX_PREVIEW_BYTES))
          && (scope === undefined || ['image/png', 'image/jpeg', 'image/webp'].includes(imageMime))) {
          source = await drainFileHandle(handle, stat, MAX_PREVIEW_BYTES)
          row.base64 = source.toString('base64')
        }
        if (textMime) {
          const limit = Number.isInteger(textBytes) ? Math.max(4, Math.min(MAX_TEXT_BYTES, textBytes)) : MAX_TEXT_BYTES
          const page = await readText(handle, stat, source, previous, limit)
          Object.assign(row, page.row)
          if (page.next) next = { ...page.next, fingerprint, folderId: id }
        }
      } finally {
        await handle.close()
      }
      if (office) row = await officeFilePreview(row, {
        readBytes: () => source,
        source: () => source,
        convert: typeof rt.convertOfficeToPdf === 'function' ? rt.convertOfficeToPdf : undefined,
        format, signal,
      })
      const after = await lstat(target).catch(() => undefined)
      if (!after?.isFile() || revisionOf(after, id) !== row.revision) throw error('stale', 'This file changed while it was open. Try again.')
      await checked(scope, folderId, authorized, legacy)
      signal?.throwIfAborted()
      if (next) row.nextCursor = keepCursor(next, TEXT_CURSOR_TTL)
      return row
    } catch (problem) {
      signal?.throwIfAborted()
      throw toFileError(problem)
    }
  }

  function save({ folderId, directory = '', name, bytes } = {}) {
    return writing(async () => {
      const authorized = await checked(undefined, folderId)
      if (typeof name !== 'string' || !fileName(name)) throw error('invalid', 'Choose a valid file name.')
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PREVIEW_BYTES) throw error('refused', 'This file is too large to save here.')
      const parts = pathFields(directory, true)
      const dir = await directoryAt(authorized.root, parts)
      const dirInfo = await lstat(dir, { bigint: true })
      const before = identity(dirInfo)
      const checkDirectory = () => {
        const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false })
        if (!stat?.isDirectory() || identity(stat) !== before || realpathSync.native(dir) !== dir) throw stale()
      }
      let directoryHandle
      let tempHandle
      let temp
      let tempStamp
      const checkTemp = () => {
        const staged = lstatSync(temp, { bigint: true, throwIfNoEntry: false })
        if (!staged?.isFile() || identity(staged) !== tempStamp) throw stale()
      }
      try {
        if (process.platform === 'linux') {
          const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
          directoryHandle = await open(dir, flags)
          if (identity(await directoryHandle.stat({ bigint: true })) !== before) throw stale()
        }
        const saveDir = directoryHandle ? `/proc/self/fd/${directoryHandle.fd}` : dir
        const rootInfo = directoryHandle ? undefined : await lstat(authorized.root, { bigint: true })
        // Staging at the root lets us clean up if the selected subfolder moves while saving.
        const writableRoot = rootInfo?.dev === dirInfo.dev
          && await access(authorized.root, constants.W_OK).then(() => true, () => false)
        const tempDir = writableRoot ? authorized.root : saveDir
        temp = join(tempDir, '.library-' + randomUUID() + '.tmp')
        checkDirectory()
        tempHandle = await open(temp, 'wx', 0o600)
        tempStamp = identity(await tempHandle.stat({ bigint: true }))
        checkDirectory()
        checkTemp()
        await tempHandle.writeFile(bytes)
        await tempHandle.sync()
        await tempHandle.close()
        tempHandle = undefined
        await checked(undefined, folderId, authorized)
        if (await directoryAt(authorized.root, parts) !== dir) throw stale()
        writable()
        checkDirectory()
        // Hardlink publication refuses any existing entry. Linux resolves both names
        // relative to the pinned directory. Elsewhere keep the path check and link synchronous.
        checkTemp()
        linkSync(temp, join(saveDir, name))
        return { folderId: authorized.library.id, path: [...parts, name].join('/'), name, size: bytes.byteLength }
      } catch (problem) {
        if (problem.code === 'EEXIST') throw error('conflict', 'A file with this name already exists. Choose another name.')
        if (problem.code?.startsWith('bot/')) throw problem
        throw error('refused', 'This file could not be saved in the shared folder.')
      } finally {
        await tempHandle?.close().catch(() => {})
        if (tempStamp !== undefined) {
          try {
            checkTemp()
            unlinkSync(temp)
          } catch {}
        }
        await directoryHandle?.close().catch(() => {})
      }
    })
  }

  return {
    info, configure, list, read, save,
    async canRead(scope, folderId) {
      if (scope === undefined) return false
      return folderId === undefined
        ? info(scope).then(result => result.folders.length > 0, () => false)
        : checked(scope, folderId).then(() => true, () => false)
    },
    dispose() {
      cursors.clear()
      searcher.dispose()
    },
  }
}
