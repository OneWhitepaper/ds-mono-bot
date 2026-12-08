import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkflowStore } from '../../ds-bot/src/host/workflows/store.js'
import { readWorkflowImports, resolveWorkflowImport } from '../../ds-bot/src/host/workflows/script-import.js'
import { importTeam } from '../src/import.mjs'
import { copyData } from '../src/move-data.mjs'

test('first-run import preserves a complete orphan Agent script and authenticated run attachments', async t => {
  const root = mkdtempSync(join(tmpdir(), 'momo-workflow-import-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const from = join(root, 'original'), to = join(root, 'desktop')
  const oldHome = join(from, 'bot'), home = join(to, 'bot')
  mkdirSync(oldHome, { recursive: true })
  const agentId = randomUUID(), botId = randomUUID()
  const state = JSON.stringify({ workspaceId: 'old-workspace', agents: { [agentId]: { id: agentId, sessions: [] } }, bots: { [botId]: { id: botId } } })
  writeFileSync(join(oldHome, 'state.json'), state)
  const source = createWorkflowStore(oldHome, () => undefined)
  const workflow = { kind: 'script', version: 1, summary: 'Read total', args: { x: { default: 3 } }, source: 'return args.x', runtime: { name: 'psychoscript', version: '0.12.0' } }
  const item = { version: 2, revision: 1, id: randomUUID(), title: 'Read total', workflow, status: 'active', shared: true, createdAt: 1, updatedAt: 1, source: { kind: 'agent', ownerKey: 'agent:' + agentId } }
  source.write('items', item)
  for (const change of [{ source: { kind: 'bot', ownerKey: 'bot:' + botId } }, { source: { kind: 'bot', ownerKey: 'agent:' + agentId } }, { status: 'deleted' }]) {
    source.write('items', { ...item, id: randomUUID(), ...change })
  }
  const invalidId = randomUUID()
  writeFileSync(join(oldHome, 'workflows', 'script-items', invalidId + '.json'), JSON.stringify({ ...item, id: invalidId, workflow: { ...workflow, source: 7 } }))
  const run = { id: randomUUID(), version: 2, kind: 'script', workflowId: item.id, revision: 1, updatedAt: 1, ownerKey: item.source.ownerKey,
    workflow, stateVersion: 1, journalVersion: 1, generation: 0, status: 'waiting', scopeKey: 'old-scope', sessionId: 'old-session', runtimeBuild: '0.12.0', hostApiVersion: 1, state: { args: { x: 3 } } }
  source.write('runs', run)
  const lease = source.scripts.acquire(run.id)
  lease.append({ event: 'result', value: 3 })
  lease.checkpoint(Buffer.from('reviewed snapshot'))
  lease.release()
  const oldManifest = JSON.stringify({ workflowImport: { manifestId: randomUUID(), items: [] } })
  const oldRecord = join(oldHome, 'imported.json')
  const localRecord = join(root, 'previous-import')
  writeFileSync(localRecord, oldManifest)
  if (process.platform === 'win32') writeFileSync(oldRecord, oldManifest)
  else symlinkSync(localRecord, oldRecord)
  const summary = await importTeam({ from, to, workspace: join(root, 'workspace') })
  const { manifestId, items } = summary.workflowImport
  assert.deepEqual(items.map(entry => entry.id), [item.id])
  assert.match(items[0].sha256, /^[0-9a-f]{64}$/u)
  assert.notEqual(manifestId, JSON.parse(oldManifest).workflowImport.manifestId)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'imported.json'))).workflowImport, summary.workflowImport)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'))).agents, {})
  assert.equal(readFileSync(join(oldHome, 'state.json'), 'utf8'), state)
  assert.equal(readFileSync(oldRecord, 'utf8'), oldManifest)
  const moved = join(root, 'moved')
  await copyData(to, moved)
  for (const data of [home, join(moved, 'bot')]) {
    const destination = createWorkflowStore(data, () => undefined)
    assert.deepEqual(readWorkflowImports(data, destination), [{ manifestId, id: item.id, title: item.title, summary: workflow.summary }])
    assert.deepEqual(resolveWorkflowImport(data, destination, { manifestId, id: item.id }), item)
    const copied = destination.scripts.acquire(run.id)
    try {
      const saved = copied.load()
      assert.equal(saved.snapshot.toString(), 'reviewed snapshot')
      assert.deepEqual(saved.entries.map(entry => entry.value), [3])
    } finally { copied.release() }
  }
})
