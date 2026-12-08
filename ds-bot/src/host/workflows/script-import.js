import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, opendirSync } from 'node:fs'
import { join } from 'node:path'
import { boundedFile, validWorkflowId, workflowDirectory, workflowError } from './script-store.js'
import { WORKFLOW_MAX_BYTES } from '../../shared/workflows/format.js'
import { scriptDefinitionSchema } from '../../shared/workflows/script-definition.js'

const MAX_ITEMS = 128
const MAX_SUMMARY_BYTES = 4 * 1024 * 1024
const unavailable = () => workflowError('not-found', 'That imported workflow is not available here.')

function canonical(value, depth = 0) {
  if (depth > 64 || typeof value === 'number' && !Number.isFinite(value)) throw unavailable()
  if (Array.isArray(value)) return value.map(entry => canonical(entry, depth + 1))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]))
  }
  return value
}

function digest(item) {
  return createHash('sha256').update(JSON.stringify(canonical(item))).digest('hex')
}

function agentOf(item) {
  if (item?.version !== 2 || item.workflow?.kind !== 'script' || item.status !== 'active'
    || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 120
    || !Number.isSafeInteger(item.revision) || item.revision < 1 || !Number.isFinite(item.updatedAt)
    || (item.shared !== undefined && typeof item.shared !== 'boolean')
    || item.source?.kind !== 'agent' || typeof item.source.ownerKey !== 'string'
    || !item.source.ownerKey.startsWith('agent:')) return undefined
  const id = item.source.ownerKey.slice(6)
  return validWorkflowId(id) ? id : undefined
}

// Inspect only the staged copy. A previous desktop import may have left its own
// summary in the source, which cannot identify the contents of this import.
export function createWorkflowImportManifest(home) {
  const dir = join(home, 'workflows', 'script-items')
  if (!workflowDirectory(home, dir)) return undefined
  const legacy = join(home, 'workflows', 'items')
  const hasLegacy = workflowDirectory(home, legacy)
  const files = opendirSync(dir)
  const items = []
  try {
    let scanned = 0
    for (let file; (file = files.readSync()) !== null;) {
      if (++scanned > MAX_ITEMS * 2) throw workflowError('invalid', 'The imported script library contains too many files.')
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      const id = file.name.slice(0, -5)
      if (!validWorkflowId(id)) continue
      try {
        if (hasLegacy && lstatSync(join(legacy, file.name), { throwIfNoEntry: false })) continue
        // The normal store read recovers interrupted run admissions. Inspect the
        // staged template directly so manifest creation cannot change that history.
        const item = JSON.parse(boundedFile(join(dir, file.name), WORKFLOW_MAX_BYTES + 16_384))
        if (item?.id !== id || !agentOf(item)) continue
        const sha256 = digest(item)
        if (scriptDefinitionSchema.safeParse(item.workflow).success) items.push({ id, sha256 })
      } catch { /* A damaged or ambiguous record cannot be reviewed. */ }
      if (items.length > MAX_ITEMS) throw workflowError('invalid', 'The imported script library contains too many workflows.')
    }
  } finally { files.closeSync() }
  return items.length ? { manifestId: randomUUID(), items } : undefined
}

function importManifest(home) {
  try {
    if (!workflowDirectory(home, home)) return undefined
    const manifest = JSON.parse(boundedFile(join(home, 'imported.json'), MAX_SUMMARY_BYTES)).workflowImport
    if (!validWorkflowId(manifest?.manifestId) || !Array.isArray(manifest.items) || manifest.items.length > MAX_ITEMS) return undefined
    const seen = new Set()
    for (const entry of manifest.items) {
      if (!validWorkflowId(entry?.id) || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256) || seen.has(entry.id)) return undefined
      seen.add(entry.id)
    }
    return manifest
  } catch { return undefined }
}

function currentAgents(home, agents) {
  try {
    const current = agents ?? JSON.parse(boundedFile(join(home, 'state.json'), 32 * 1024 * 1024)).agents
    return current && typeof current === 'object' && !Array.isArray(current) ? current : undefined
  } catch { return undefined }
}

function matchingItem(store, entry, agents) {
  if (!agents) return undefined
  try {
    const item = store.read('items', entry.id)
    const agentId = agentOf(item)
    if (agentId && !Object.hasOwn(agents, agentId) && digest(item) === entry.sha256) return item
  } catch { /* Missing, corrupt or changed since the first-run copy. */ }
  return undefined
}

export function readWorkflowImports(home, store, agents) {
  const manifest = importManifest(home)
  if (!manifest) return []
  const roster = currentAgents(home, agents)
  return manifest.items.flatMap(entry => {
    const item = matchingItem(store, entry, roster)
    return item ? [{ manifestId: manifest.manifestId, id: item.id, title: item.title, summary: item.workflow.summary }] : []
  })
}

export function resolveWorkflowImport(home, store, request, agents) {
  if (!validWorkflowId(request?.id) || !validWorkflowId(request.manifestId)
    || Object.keys(request).some(key => key !== 'id' && key !== 'manifestId')) throw unavailable()
  const manifest = importManifest(home)
  if (manifest?.manifestId !== request.manifestId) throw unavailable()
  const entry = manifest.items.find(entry => entry.id === request.id)
  const item = entry && matchingItem(store, entry, currentAgents(home, agents))
  if (!item) throw unavailable()
  return item
}
