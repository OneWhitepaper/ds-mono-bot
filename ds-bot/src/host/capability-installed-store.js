import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseStoredMcp } from './capability-install-input.js'
import { parseInstalledSkillDocument } from './capability-install-skills.js'

const VERSION = 1
const MAX_BYTES = 4 * 1024 * 1024
export const MAX_INSTALLED = 128
export const installedId = () => `installed:${randomUUID()}`
const isId = id => typeof id === 'string' && /^installed:[0-9a-f-]{36}$/.test(id)
const bounded = (value, size) => typeof value === 'string' && value.length > 0 && value.length <= size
const isTarget = target => target?.kind === 'shared' || (target?.kind === 'bot' && bounded(target.key, 1024))
  || (target?.kind === 'agent' && bounded(target.key, 4096) && isAbsolute(target.key))

export function installError(code, message) {
  return Object.assign(new Error(message), { code: `bot/${code}` })
}

function valid(entry) {
  if (!isId(entry?.id) || !bounded(entry.name, 256) || !bounded(entry.source, 2048) || !isTarget(entry.target)) return false
  if (entry.kind === 'plugin') return entry.target.kind === 'shared' && bounded(entry.spec, 256)
    && ['installed', 'restart-required'].includes(entry.status)
  if (entry.kind === 'skill') return /^[a-f\d]{64}$/.test(entry.digest) && bounded(entry.revision, 128)
  if (entry.kind !== 'mcp') return false
  try {
    const parsed = parseStoredMcp(entry.config, entry.name)
    const requirements = parsed.requirements.map(({ name }) => name)
    const names = Object.keys(entry.secrets ?? {})
    const suffix = entry.id.slice('installed:'.length).replaceAll('-', '').toUpperCase()
    return isDeepStrictEqual(entry.config, parsed.config) && requirements.length === names.length && requirements.every((name, index) => entry.secrets[name] === `MI_${suffix}_${index}`)
  } catch { return false }
}

function validEntries(entries) {
  return entries.every(valid) && new Set(entries.map(entry => entry.id)).size === entries.length
}

async function readBounded(path, max) {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > max) throw new Error('File exceeds the supported size.')
    const data = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    if (bytesRead !== stat.size) throw new Error('File changed while being read.')
    return data.subarray(0, bytesRead)
  } finally { await file.close() }
}

export function createInstalledStore(home) {
  const root = join(home, 'capability-installer')
  const staging = join(root, 'staging')
  const resources = join(root, 'skills')
  const manifest = join(root, 'manifest.json')
  const directory = id => join(resources, id.slice('installed:'.length))
  const skillFile = id => join(directory(id), 'SKILL.md')
  let entries
  let loading
  async function load() {
    if (entries) return entries
    loading ??= (async () => {
      let raw
      try { raw = await readBounded(manifest, MAX_BYTES) } catch (error) {
        if (error.code === 'ENOENT') return entries = []
        throw error
      }
      const data = JSON.parse(raw.toString('utf8'))
      if (data?.version !== VERSION || !Array.isArray(data.entries) || data.entries.length > MAX_INSTALLED
        || !validEntries(data.entries)) throw new Error()
      return entries = data.entries
    })().catch(() => { throw installError('refused', 'The saved installation catalog is unavailable. Its contents were left unchanged.') }).finally(() => { loading = undefined })
    return loading
  }
  async function save(next) {
    if (next.length > MAX_INSTALLED) throw installError('refused', 'Remove an installed capability before adding another.')
    if (!validEntries(next)) throw installError('refused', 'The installation could not be saved in the catalog.')
    const bytes = JSON.stringify({ version: VERSION, entries: next })
    if (Buffer.byteLength(bytes) > MAX_BYTES) throw installError('refused', 'The saved installation catalog is full.')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const temporary = join(root, `.manifest-${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      await rename(temporary, manifest)
      entries = next
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
  }
  return {
    staging, load, save, directory, skillFile,
    async publishSkill(staged, id) {
      await mkdir(resources, { recursive: true, mode: 0o700 })
      await rename(staged, directory(id))
    },
    async readSkill(id) {
      return parseInstalledSkillDocument(await readBounded(skillFile(id), 128 * 1024)).content
    },
    removeSkill: id => rm(directory(id), { recursive: true, force: true }),
  }
}
