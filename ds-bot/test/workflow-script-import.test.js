import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkflowStore } from '../src/host/workflows/store.js'
import { createWorkflowImportManifest, readWorkflowImports, resolveWorkflowImport } from '../src/host/workflows/script-import.js'

const unavailable = { code: 'bot/not-found' }
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'momo-import-review-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = createWorkflowStore(home, () => undefined)
  const agentId = randomUUID()
  const item = {
    id: randomUUID(), version: 2, revision: 1, updatedAt: 1, createdAt: 1, status: 'active', shared: false,
    title: 'Count', source: { kind: 'agent', ownerKey: 'agent:' + agentId, sessionId: randomUUID() },
    workflow: { kind: 'script', version: 1, args: {}, summary: 'Read the total', source: 'return 3', runtime: { name: 'psychoscript', version: '0.12.0' } },
  }
  store.write('items', item)
  const manifest = createWorkflowImportManifest(home)
  const request = { manifestId: manifest.manifestId, id: item.id }
  const record = join(home, 'imported.json')
  writeFileSync(record, JSON.stringify({ workflowImport: manifest }))
  writeFileSync(join(home, 'state.json'), '{"agents":{}}')
  return { home, store, item, agentId, manifest, request, record }
}

test('review binds the complete record across reserialization and checks the current Agent roster', t => {
  const { home, store, item, agentId, request } = fixture(t)
  store.write('items', { ...Object.fromEntries(Object.entries(item).reverse()), workflow: Object.fromEntries(Object.entries(item.workflow).reverse()) })
  assert.deepEqual(readWorkflowImports(home, store), [{ ...request, title: item.title, summary: item.workflow.summary }])
  assert.deepEqual(resolveWorkflowImport(home, store, request), item)
  const agents = { [agentId]: { id: agentId } }
  assert.throws(() => resolveWorkflowImport(home, store, request, agents), unavailable)
  writeFileSync(join(home, 'state.json'), JSON.stringify({ agents }))
  assert.deepEqual(readWorkflowImports(home, store), [])
  assert.throws(() => resolveWorkflowImport(home, store, request), unavailable)
})

test('a changed title, owner, provenance, or script invalidates the imported template for listing and preview', t => {
  const { home, store, item, request } = fixture(t)
  for (const change of [{ title: 'New' }, { source: { ...item.source, sessionId: 'other' } }, { provenance: { kind: 'other' } }, { workflow: { ...item.workflow, source: 'return 2' } }]) {
    store.write('items', { ...item, ...change })
    assert.deepEqual(readWorkflowImports(home, store), [])
    assert.throws(() => resolveWorkflowImport(home, store, request), unavailable)
  }
})

test('a run admission interrupted in the old home does not hide valid templates from the staged copy', t => {
  const { home, item, manifest } = fixture(t)
  const transaction = join(home, 'workflows', '.admission.json')
  writeFileSync(transaction, JSON.stringify({ addId: randomUUID(), removeId: randomUUID() }))
  assert.deepEqual(createWorkflowImportManifest(home).items, manifest.items)
  assert.equal(manifest.items[0].id, item.id)
})

test('the manifest hash must match the complete current template', t => {
  const { home, store, record, manifest, request } = fixture(t)
  writeFileSync(record, JSON.stringify({ workflowImport: { ...manifest, items: [{ id: request.id, sha256: '0'.repeat(64) }] } }))
  assert.deepEqual(readWorkflowImports(home, store), [])
  assert.throws(() => resolveWorkflowImport(home, store, request), unavailable)
})

test('foreign manifests, paths, unlisted IDs, malformed and oversized manifests never open records', t => {
  const { home, request, record, manifest } = fixture(t)
  let reads = 0
  const store = { read() { reads++ } }
  for (const change of [{ manifestId: randomUUID() }, { manifestId: '../other' }, { id: randomUUID() }, { id: '../state.json' }, { path: '../state.json' }]) {
    assert.throws(() => resolveWorkflowImport(home, store, { ...request, ...change }), unavailable)
  }
  for (const content of ['{}', '{', ' '.repeat(5 * 1024 * 1024), JSON.stringify({ workflowImport: { ...manifest, items: Array(129).fill(manifest.items[0]) } })]) {
    writeFileSync(record, content)
    assert.deepEqual(readWorkflowImports(home, store), [])
    assert.throws(() => resolveWorkflowImport(home, store, request), unavailable)
  }
  assert.equal(reads, 0)
})

test('the review reads only a regular local manifest and regular script item', { skip: process.platform === 'win32' }, t => {
  const { home, store, item, record, manifest, request } = fixture(t)
  const outside = join(home, 'outside')
  writeFileSync(outside, JSON.stringify({ workflowImport: manifest }))
  rmSync(record)
  symlinkSync(outside, record)
  assert.deepEqual(readWorkflowImports(home, store), [])
  rmSync(record)
  writeFileSync(record, JSON.stringify({ workflowImport: manifest }))
  const path = join(home, 'workflows', 'script-items', item.id + '.json')
  rmSync(path)
  writeFileSync(outside, JSON.stringify(item))
  symlinkSync(outside, path)
  assert.deepEqual(readWorkflowImports(home, store), [])
  assert.throws(() => resolveWorkflowImport(home, store, request), unavailable)
})
