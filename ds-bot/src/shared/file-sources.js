export const LIBRARY_FILE_SOURCE_META = 'momo-library-source'
export const LIBRARY_REFERENCE_SOURCE = 'momo-library-reference'
export const LIBRARY_REQUEST_PREFIX = 'momo-library:'
export const isReferenceRequest = requestId => typeof requestId === 'string' && requestId.startsWith(LIBRARY_REQUEST_PREFIX)

const MAX_SOURCES = 12
const WORKSPACE_READ_TOOLS = new Set(['read', 'read_file', 'read_image'])
const WORKSPACE_SEARCH_TOOLS = new Set(['glob', 'grep', 'list_directory'])
const READ_LIBRARY = 'read_shared_library'
const SEARCH_LIBRARY = 'search_shared_library'

const fileLocation = value => typeof value === 'string' && value.length <= 4096
  && !Array.from(value, char => char.charCodeAt(0)).some(code => code <= 31 || code === 127)
const windowsAbsolute = path => /^[a-z]:\/(?!\/)/i.test(path)
const absolute = path => path.startsWith('/') || windowsAbsolute(path)
const nonLocal = path => /^(?:~|\/\/)/.test(path) || (/^[a-z][a-z\d+.-]*:/i.test(path) && !windowsAbsolute(path))

function relativeLocation(value) {
  if (!fileLocation(value)) return undefined
  const path = value.replaceAll('\\', '/')
  if (absolute(path) || nonLocal(path) || path.split('/').includes('..')) return undefined
  return path.split('/').filter(part => part !== '' && part !== '.').join('/')
}

function workspaceLocation(value, cwd) {
  if (!fileLocation(value) || !fileLocation(cwd)) return undefined
  const path = value.replaceAll('\\', '/')
  const base = cwd.replaceAll('\\', '/')
  if (!absolute(base) || nonLocal(base) || nonLocal(path) || path.split('/').includes('..')) return undefined
  if (!absolute(path)) return relativeLocation(path)
  const windows = windowsAbsolute(base)
  const candidate = windows ? path.toLowerCase() : path
  const root = (windows ? base.toLowerCase() : base).replace(/\/+$/, '')
  if (candidate.replace(/\/+$/, '') === root) return ''
  const prefix = `${root}/`
  return candidate.startsWith(prefix) ? relativeLocation(path.slice(prefix.length)) : undefined
}

function librarySource(value) {
  const folderName = value?.folderName
  const path = relativeLocation(value?.path)
  if (fileLocation(folderName) && folderName.trim() && path !== undefined) return { kind: 'library', folderName, path }
}

export function mergeFileSources(...lists) {
  const sources = []
  const keys = new Set()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const value of list) {
      const path = relativeLocation(value?.path)
      const source = value?.kind === 'library' ? librarySource(value)
        : value?.kind === 'workspace' && path !== undefined ? { kind: 'workspace', path } : undefined
      if (!source) continue
      const key = JSON.stringify(source)
      if (keys.has(key)) continue
      keys.add(key)
      sources.push(source)
      if (sources.length === MAX_SOURCES) return sources
    }
  }
  return sources
}

function readJson(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function fileSourcesFromReference(source) {
  if (source?.kind !== LIBRARY_REFERENCE_SOURCE || !Array.isArray(source.references)) return []
  return mergeFileSources(source.references.map(librarySource).filter(entry => entry?.path))
}

export function fileSourcesFromToolResult({ name, arguments: rawArguments, content, isError, error, meta }, cwd) {
  if (isError !== false || error != null) return []
  if (name === READ_LIBRARY || name === SEARCH_LIBRARY) {
    if (meta?.kind === LIBRARY_FILE_SOURCE_META) {
      const source = librarySource(meta)
      return source && (source.path !== '' || name === SEARCH_LIBRARY) ? [source] : []
    }
    // Older saved results have no presentation metadata. Only an exact read tool
    // with a complete file result can supply this fallback.
    const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
    const legacy = name === READ_LIBRARY && typeof text === 'string'
      ? readJson(text.replace(/^\s*§\d+§\s*/, '')) : undefined
    const source = typeof legacy?.text === 'string' && typeof legacy.folderId === 'string' ? librarySource(legacy) : undefined
    return source?.path ? [source] : []
  }
  const read = WORKSPACE_READ_TOOLS.has(name)
  if (!read && !WORKSPACE_SEARCH_TOOLS.has(name)) return []
  const args = readJson(rawArguments)
  if (rawArguments && (args == null || typeof args !== 'object' || Array.isArray(args))) return []
  const requestedPath = args?.file_path ?? args?.path ?? args?.directory
  if (requestedPath !== undefined && workspaceLocation(requestedPath, cwd) === undefined) return []
  const path = workspaceLocation(meta?.path ?? requestedPath ?? (read ? undefined : '.'), cwd)
  return path !== undefined ? [{ kind: 'workspace', path }] : []
}
