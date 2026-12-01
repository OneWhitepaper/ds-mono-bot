import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isGitRef, parseInstallInput, skillPathSegments } from './capability-install-input.js'

const TREE_LIMIT = 4000
const CHOICE_LIMIT = 100
const FILE_LIMIT = 8 * 1024 * 1024
const TOTAL_LIMIT = 32 * 1024 * 1024
const LIST_LIMIT = 4 * 1024 * 1024
const DOC_LIMIT = 128 * 1024
const FRONTMATTER_LIMIT = 16 * 1024
const SHA1 = /^[a-f0-9]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const decoder = new TextDecoder('utf-8', { fatal: true })

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid' })
}

function cancelled(signal) {
  signal?.throwIfAborted()
}

function skillPath(value) {
  return skillPathSegments(value).join('/')
}

function within(path, parent) {
  return parent === '' || path === parent || path.startsWith(`${parent}/`)
}

function parentOf(path) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

function checkPortablePaths(entries) {
  const spelled = new Map()
  const full = new Map()
  for (const item of entries) {
    const { path, directory } = item
    if (full.has(path)) throw invalid('The skill tree contains duplicate paths.')
    full.set(path, directory)
    let segment = path
    while (segment) {
      const portable = segment.normalize('NFD').toLowerCase()
      const original = spelled.get(portable)
      if (original === segment) break
      if (original !== undefined) throw invalid('The skill tree contains paths that conflict on some filesystems.')
      spelled.set(portable, segment)
      segment = parentOf(segment)
    }
  }
  for (const path of full.keys()) {
    for (let part = parentOf(path); part; part = parentOf(part)) {
      if (full.get(part) === false) throw invalid('The skill tree contains conflicting file and directory paths.')
    }
  }
}

function sorted(entries) {
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

function normalizeFileSize(size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > FILE_LIMIT) throw invalid('A skill resource exceeds the supported file size.')
  return size
}

function totalFileSize(entries) {
  let total = 0
  for (const { directory, size } of entries) {
    if (!directory) total += normalizeFileSize(size)
    if (total > TOTAL_LIMIT) throw invalid('The skill tree exceeds the supported total size.')
  }
}

function foldPlain(lines) {
  let value = ''
  let blanks = 0
  for (const line of lines) {
    const trimmed = line.replace(/(?:^|\s+)#.*$/, '').trim()
    if (trimmed === '') {
      if (!line.trim()) blanks++
      continue
    }
    if (value) value += blanks ? '\n'.repeat(blanks) : ' '
    value += trimmed
    blanks = 0
  }
  return value
}

function scalar(line, rest) {
  const style = /^([>|])([+-]?)\s*(?:#.*)?$/.exec(line)
  if (style) {
    const lines = rest.join('\n').trimEnd().replace(/^\n+/, '').split('\n')
    const indent = Math.min(...lines.filter(value => value.trim()).map(value => /^ */.exec(value)[0].length))
    const values = lines.map(value => value.slice(indent))
    return (style[1] === '|' ? values.join('\n') : values.filter(Boolean).join(' ')).trim()
  }
  if (/^["']/.test(line) && rest.some(value => value.trim() && !value.trimStart().startsWith('#'))) {
    throw invalid('The skill has unsupported multiline quoted metadata; use a block or plain scalar.')
  }
  if (line.startsWith('"')) {
    const quoted = /^("(?:\\.|[^"\\])*")(?:\s*#.*)?$/.exec(line)
    if (quoted) {
      try { return JSON.parse(quoted[1]) } catch { throw invalid('The skill has invalid quoted metadata.') }
    }
  } else if (line.startsWith("'")) {
    const quoted = /^'((?:''|[^'])*)'(?:\s*#.*)?$/.exec(line)
    if (quoted) return quoted[1].replaceAll("''", "'")
  } else if (!/^[&*!{}[\]@`]/.test(line)) return foldPlain([line, ...rest])
  throw invalid('The skill has unsupported name or description metadata.')
}

export function parseInstalledSkillDocument(bytes) {
  if (bytes.length > DOC_LIMIT) throw invalid('SKILL.md exceeds the supported file size.')
  let raw
  try { raw = decoder.decode(bytes) } catch { throw invalid('SKILL.md must be UTF-8 text.') }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)
  if (!frontmatter || frontmatter[1].length > FRONTMATTER_LIMIT) throw invalid('SKILL.md must contain bounded name and description frontmatter.')
  const metadata = {}
  const lines = frontmatter[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = /^(name|description):[ \t]*(.*?)\s*$/.exec(lines[i])
    if (!match) continue
    const [, key, value] = match
    if (Object.hasOwn(metadata, key)) throw invalid('SKILL.md duplicates a name or description field.')
    let end = i + 1
    while (end < lines.length && /^(?:[ \t]|$)/.test(lines[end])) end++
    metadata[key] = scalar(value, lines.slice(i + 1, end))
    i = end - 1
  }
  const { name, description } = metadata
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name ?? '') || name.length > 64) throw invalid('SKILL.md must provide a valid skill name.')
  // eslint-disable-next-line no-control-regex
  if (!description?.trim() || description.length > 1024 || /[\x00-\x08\x0b-\x1f\x7f]/.test(description)) throw invalid('SKILL.md must provide a bounded description.')
  return { name, description, content: raw.slice(frontmatter[0].length).trim() }
}

async function scanLocal(directory, signal) {
  const state = await lstat(directory)
  if (state.isSymbolicLink()) throw invalid('Skill folders cannot be symlinks.')
  if (!state.isDirectory()) throw invalid('Choose a skill folder.')
  const base = await realpath(directory)
  const entries = []
  const visit = async (folder, prefix) => {
    cancelled(signal)
    // Check the real directory before traversing it; local source paths are host inputs, not model inputs.
    if ((await realpath(folder)) !== folder) throw invalid('Skill folders cannot contain symlinks.')
    for await (const item of await opendir(folder)) {
      cancelled(signal)
      if (entries.length >= TREE_LIMIT) throw invalid('The skill tree contains too many paths.')
      const path = skillPath(prefix + item.name)
      const target = join(folder, item.name)
      const stat = await lstat(target)
      if (stat.isSymbolicLink()) throw invalid('The skill tree contains a symlink.')
      if (!stat.isFile() && !stat.isDirectory()) throw invalid('The skill tree contains an unsupported file type.')
      const directory = stat.isDirectory()
      entries.push({ path, target, stat, directory, size: stat.size, execute: (stat.mode & 0o111) !== 0 })
      if (directory) await visit(target, `${path}/`)
    }
  }
  await visit(base, '')
  checkPortablePaths(entries)
  totalFileSize(entries)
  return sorted(entries)
}

async function readLocal(entry, signal) {
  cancelled(signal)
  if ((await realpath(dirname(entry.target))) !== dirname(entry.target)) throw invalid('A skill resource directory changed while reading it.')
  const handle = await open(entry.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const { stat, size } = entry
    const current = () => handle.stat().then(next => next.isFile() && next.dev === stat.dev && next.ino === stat.ino
      && next.size === size && next.mtimeMs === stat.mtimeMs && next.ctimeMs === stat.ctimeMs)
    if (!await current()) throw invalid('A skill resource changed while reading it.')
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < bytes.length) {
      cancelled(signal)
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw invalid('A skill resource changed while reading it.')
      offset += bytesRead
    }
    if (!await current()) throw invalid('A skill resource changed while reading it.')
    return bytes
  } finally { await handle.close() }
}

async function remoteBody(fetch, url, maxBytes, signal, accept) {
  cancelled(signal)
  let response
  try {
    response = await fetch(url, { redirect: 'error', signal, headers: { accept, 'user-agent': 'MoMo-Capability-Installer' } })
  } catch {
    cancelled(signal)
    throw invalid('Could not read the skill from GitHub.')
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    const error = invalid(response.status === 403 || response.status === 429
      ? 'GitHub refused the read or its public API rate limit was reached.' : 'GitHub did not return the requested skill source.')
    if (response.status === 404) error.code = 'github-not-found'
    throw error
  }
  const reader = response.body.getReader()
  try {
    const length = response.headers.get('content-length')
    if (length !== null && Number(length) > maxBytes) throw invalid('A GitHub response exceeds the supported size.')
    const chunks = []
    let size = 0
    while (true) {
      cancelled(signal)
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw invalid('A GitHub response exceeds the supported size.')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    cancelled(signal)
    if (error?.code === 'invalid') throw error
    throw invalid('Could not read the skill from GitHub.')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function gitJson(fetch, url, signal) {
  const bytes = await remoteBody(fetch, url, LIST_LIMIT, signal, 'application/vnd.github+json')
  try { return JSON.parse(decoder.decode(bytes)) } catch { throw invalid('GitHub returned invalid repository metadata.') }
}

async function resolveCommit(parsed, pinned, api, fetch, signal) {
  if (pinned !== undefined && (typeof pinned !== 'string' || !SHA1.test(pinned))) throw invalid('The reviewed GitHub revision is invalid.')
  const ref = pinned ?? parsed.ref ?? (await gitJson(fetch, api, signal))?.default_branch
  if (typeof ref !== 'string') throw invalid('GitHub did not return a default branch.')
  const request = value => gitJson(fetch, `${api}/commits/${encodeURIComponent(value)}`, signal)
  const parts = skillPathSegments(parsed.path ?? '')
  if (pinned !== undefined || parsed.ref === undefined || parsed.ref.includes('/') || SHA1.test(ref) || !parts.length) {
    return { parsed, requested: ref, commit: await request(ref) }
  }
  // A slash in a GitHub link can belong to either its ref or its directory.
  // Check every feasible split, even when the short ref exists.
  let match
  for (let i = 0; i <= parts.length; i++) {
    const requested = [ref, ...parts.slice(0, i)].join('/')
    if (!isGitRef(requested)) continue
    const suffix = parts.slice(i).map(part => `/${encodeURIComponent(part)}`).join('')
    const file = parsed.file ? `/${parsed.file}` : ''
    const view = file ? 'blob' : 'tree'
    const resolved = parseInstallInput(`${parsed.repository}/${view}/${encodeURIComponent(requested)}${suffix}${file}`, { kind: 'skill' })
    let commit
    try { commit = await request(requested) } catch (error) {
      if (error?.code === 'github-not-found') continue
      throw error
    }
    if (match) throw invalid('This GitHub link has an ambiguous ref. Encode ref slashes or use a full commit URL.')
    match = { parsed: resolved, requested, commit }
  }
  if (match) return match
  throw invalid('GitHub did not return the requested branch or tag. Encode slashes in the GitHub ref or use its commit URL.')
}

async function githubTree(source, fetch, signal) {
  const parsed = parseInstallInput(source.source ?? source.repository, { kind: 'skill' })
  const { repository, ref, path: originalPath = '' } = parsed
  if (source.repository !== undefined && source.repository !== repository) throw invalid('The skill source repository does not match the reviewed source.')
  if (source.path !== undefined && skillPath(source.path) !== originalPath) throw invalid('The skill source path does not match the reviewed source.')
  if (source.ref !== undefined && source.ref !== ref) throw invalid('The skill source ref does not match the reviewed source.')
  if (source.file !== undefined && source.file !== parsed.file) throw invalid('The skill file does not match the reviewed source.')
  const repo = repository.slice('https://github.com/'.length)
  const api = `https://api.github.com/repos/${repo}`
  const { parsed: resolved, requested, commit } = await resolveCommit(parsed, source.revision, api, fetch, signal)
  const path = resolved.path ?? ''
  const revision = commit?.sha
  const tree = commit?.commit?.tree?.sha
  if (!SHA1.test(revision ?? '') || !SHA1.test(tree ?? '') || (SHA1.test(requested) && requested !== revision)) {
    throw invalid('GitHub did not return the requested repository revision.')
  }
  const listing = await gitJson(fetch, `${api}/git/trees/${tree}?recursive=1`, signal)
  if (listing?.sha !== tree || listing.truncated !== false || !Array.isArray(listing.tree) || listing.tree.length > TREE_LIMIT) {
    throw invalid('GitHub did not return a complete skill tree within the supported size.')
  }
  const entries = []
  for (const item of listing.tree) {
    cancelled(signal)
    if (!item || !item.path || skillPath(item.path) !== item.path) throw invalid('GitHub returned an unsafe skill path.')
    if (!within(item.path, path)) continue
    if (item.mode === '120000') throw invalid('The GitHub skill tree contains a symlink.')
    if (item.mode === '160000' || item.type === 'commit') throw invalid('The GitHub skill tree contains a submodule.')
    const directory = item.type === 'tree' && item.mode === '040000'
    if (!directory && (item.type !== 'blob' || !['100644', '100755'].includes(item.mode) || !SHA1.test(item.sha ?? ''))) {
      throw invalid('GitHub returned an unsupported skill tree entry.')
    }
    entries.push({ path: item.path, directory, size: item.size, execute: item.mode === '100755', oid: item.sha })
  }
  checkPortablePaths(entries)
  totalFileSize(entries)
  const read = async entry => {
    const url = `https://raw.githubusercontent.com/${repo}/${revision}/${entry.path.split('/').map(encodeURIComponent).join('/')}`
    const bytes = await remoteBody(fetch, url, entry.size, signal, 'application/octet-stream')
    const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    if (oid !== entry.oid || bytes.length !== entry.size) throw invalid('A GitHub skill resource did not match its reviewed Git object.')
    return bytes
  }
  return { base: path, entries: sorted(entries), source: { ...resolved, revision }, revision, read }
}

async function localTree(source, signal) {
  if (typeof source.path !== 'string' || !isAbsolute(source.path)) throw invalid('A host-selected local skill folder is required.')
  const path = resolve(source.path)
  const entries = await scanLocal(path, signal)
  for (const entry of entries) {
    if (!entry.directory) entry.bytes = await readLocal(entry, signal)
  }
  const revision = fingerprint(entries, '')
  if (source.revision !== undefined && (!SHA256.test(source.revision) || source.revision !== revision)) {
    throw invalid('The local skill source changed; review it again.')
  }
  return { base: '', entries, source: { kind: 'skill', sourceType: 'local', path, revision }, revision, read: entry => entry.bytes }
}

function fingerprint(entries, base) {
  const hash = createHash('sha256')
  for (const item of entries) {
    const path = base ? item.path.slice(base.length + 1) : item.path
    hash.update(JSON.stringify([path, item.directory ? 'directory' : item.execute ? 'executable' : 'file', item.bytes?.length])).update('\0')
    if (item.bytes) hash.update(item.bytes)
  }
  return hash.digest('hex')
}

function pickSkillEntries(entries, base, requested, file) {
  if (requested !== undefined && !within(requested, base)) throw invalid('Select a skill path within the reviewed source.')
  const manifests = entries.filter(item => !item.directory && /(?:^|\/)SKILL\.md$/.test(item.path))
  if (file) {
    if (requested !== undefined && requested !== base) throw invalid('The selection does not match the exact SKILL.md link.')
    return manifests.filter(item => item.path === (base ? `${base}/${file}` : file))
  }
  if (requested !== undefined) return manifests.filter(item => parentOf(item.path) === requested)
  return manifests
}

async function stageTree({ entries, source, revision, read }, choice, root, signal) {
  const selected = entries.filter(item => item.path !== choice.path && within(item.path, choice.path))
  const stage = await mkdtemp(join(root, 'capability-skill-'))
  const cleanup = () => rm(stage, { recursive: true, force: true })
  try {
    for (const item of selected) {
      cancelled(signal)
      const path = choice.path ? item.path.slice(choice.path.length + 1) : item.path
      const destination = join(stage, ...skillPathSegments(path))
      if (item.directory) await mkdir(destination, { recursive: true, mode: 0o700 })
      else {
        item.bytes ??= await read(item)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, item.bytes, { flag: 'wx', mode: item.execute ? 0o700 : 0o600 })
      }
    }
    cancelled(signal)
    return { directory: stage, name: choice.name, description: choice.description, content: choice.content,
      source, revision, skillPath: choice.path || '.', digest: fingerprint(selected, choice.path), fileCount: selected.filter(item => !item.directory).length, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function prepareSkill(input, { root, skillPath: pick, signal, fetch = globalThis.fetch } = {}) {
  cancelled(signal)
  const source = typeof input === 'string' ? parseInstallInput(input, { kind: 'skill' }) : input
  if (!source || !['github', 'local'].includes(source.sourceType) || (source.kind !== undefined && source.kind !== 'skill')) {
    throw invalid('Choose a GitHub or host-selected local skill source.')
  }
  if (typeof root !== 'string' || !isAbsolute(root)) throw invalid('A private skill staging folder is required.')
  const requested = pick === undefined ? undefined : skillPath(pick)
  if (source.sourceType === 'local' && typeof source.path === 'string') {
    const rel = relative(resolve(source.path), resolve(root))
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
      throw invalid('The staging folder must be outside the local skill source.')
    }
  }
  const deadline = AbortSignal.timeout(45_000)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  const work = source.sourceType === 'github' ? await githubTree(source, fetch, active) : await localTree(source, active)
  const matches = pickSkillEntries(work.entries, work.base, requested, work.source.file)
  if (!matches.length) throw invalid('The selected skill source does not contain SKILL.md.')
  if (matches.length > CHOICE_LIMIT) throw invalid('The skill tree contains too many choices; use a narrower GitHub directory.')
  const choices = []
  for (const item of matches) {
    cancelled(active)
    if (item.size > DOC_LIMIT) throw invalid('SKILL.md exceeds the supported file size.')
    item.bytes ??= await work.read(item)
    choices.push({ ...parseInstalledSkillDocument(item.bytes), path: parentOf(item.path) })
  }
  if (choices.length > 1) return { candidates: choices.map(({ name, description, path }) => ({ path: path || '.', name, description })), source: work.source }
  await mkdir(root, { recursive: true, mode: 0o700 })
  cancelled(active)
  return stageTree(work, choices[0], root, active)
}
