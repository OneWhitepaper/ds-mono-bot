import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowStore } from '../src/host/workflows/store.js'

const workflow = { version: 1, kind: 'script', summary: 'Summarize', args: {}, source: 'return 4', runtime: { name: 'psychoscript', version: '0.12.0' } }
const run = (overrides = {}) => ({ version: 2, stateVersion: 1, kind: 'script', generation: 0, updatedAt: 1, id: randomUUID(), workflowId: randomUUID(), revision: 1, ownerKey: 'me', sessionId: 'session', scopeKey: '/workspace', runtimeBuild: '0.12.0', hostApiVersion: 1, journalVersion: 1, workflow, state: { args: {} }, status: 'running', ...overrides })
const item = () => ({ version: 2, updatedAt: 1, title: 'Summarize', id: randomUUID(), workflow, source: { ownerKey: 'me' }, status: 'active' })
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'momo-script-store-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = createWorkflowStore(home, () => undefined)
  return { home, root: join(home, 'workflows'), store, reopen: () => createWorkflowStore(home, () => undefined) }
}

test('both formats share a catalog and ID namespace, retaining the legacy layout', t => {
  const { store, root } = fixture(t)
  const script = item()
  const legacy = { ...item(), version: 1, workflow: { summary: 'Legacy', steps: [] } }
  store.write('items', script, { create: true })
  store.write('items', legacy, { create: true })
  assert.equal(store.list('items').length, 2)
  assert.equal(store.catalog().length, 2)
  assert.doesNotMatch(JSON.stringify(store.catalog()), /return 4/)
  assert.deepEqual(readdirSync(join(root, 'items')), [legacy.id + '.json'])
  assert.deepEqual(readdirSync(join(root, 'script-items')), [script.id + '.json'])
  assert.throws(() => store.write('items', { ...legacy, id: script.id }), /identifier|exists/)
  assert.throws(() => store.write('items', script, { create: true }), /identifier|exists/)
  assert.throws(() => store.read('misc', script.id))
  writeFileSync(join(root, 'items', script.id + '.json'), JSON.stringify({ ...legacy, id: script.id }))
  assert.throws(() => store.catalog(), /identifier|duplicate/)
})

test('one driver commits an ordered journal across a checkpoint and restart', t => {
  const { store, reopen } = fixture(t)
  const record = run()
  store.write('runs', record, { create: true })
  const lease = store.scripts.acquire(record.id)
  assert.throws(() => reopen().scripts.acquire(record.id), /driver|lease/)
  assert.equal(lease.append({ type: 'intent', slot: 'report' }), 1)
  const saved = lease.checkpoint(Buffer.from('interpreter state'))
  assert.equal(saved.generation, 1)
  assert.equal(lease.append({ type: 'result', slot: 'report', value: 4 }), 2)
  assert.throws(() => store.write('runs', record), /checkpoint|generation|changed/)
  assert.throws(() => store.write('runs', { ...saved, ownerKey: 'stranger' }))
  lease.release()
  assert.throws(() => lease.append({ type: 'intent' }), /driver|lease/)
  const next = reopen().scripts.acquire(record.id)
  t.after(() => next.release())
  const recovery = next.load()
  assert.equal(recovery.checkpointSequence, 1)
  assert.equal(recovery.snapshot.toString(), 'interpreter state')
  assert.deepEqual(recovery.entries.map(entry => entry.type), ['intent', 'result'])
  assert.throws(() => next.checkpoint(Buffer.alloc(4 * 1024 * 1024 + 1)), /large/)
  assert.equal(next.load().generation, 1)
})

test('ordinary record writes fence a stale writer at the same checkpoint generation', t => {
  const { store, reopen } = fixture(t)
  const record = run({ status: 'waiting' })
  store.write('runs', record, { create: true })
  const stale = reopen().read('runs', record.id)
  store.write('runs', { ...record, status: 'done' })
  assert.throws(() => reopen().write('runs', stale), /changed/)
  assert.equal(store.read('runs', record.id).status, 'done')
})

test('read-only journal inspection verifies full entries without taking a driver lease', t => {
  const { home, store } = fixture(t)
  const record = run()
  store.write('runs', record, { create: true })
  const lease = store.scripts.acquire(record.id)
  lease.append({ event: 'intent', slot: 'read#1', kind: 'step.file', input: { path: 'a.txt' } })
  lease.append({ event: 'result', slot: 'read#1', ok: true, value: 'x'.repeat(12000) })
  const readonly = createWorkflowStore(home, () => 'Read-only view')
  const saved = readonly.scripts.inspect(record.id)
  assert.equal(saved.entries.length, 2)
  assert.equal(saved.entries[1].value.length, 12000)
  assert.equal(saved.generation, 0)
  lease.release()
  const next = store.scripts.acquire(record.id)
  t.after(() => next.release())
  assert.equal(next.load().entries.length, 2)
})

test('reject changed journal bytes, wrong run attachments, and entries beyond the committed head', t => {
  for (const change of ['entry', 'head', 'extra', 'snapshot', 'record', 'key']) {
    const { store, root, reopen } = fixture(t)
    const r = run()
    store.write('runs', r, { create: true })
    const lease = store.scripts.acquire(r.id)
    lease.append({ type: 'result', value: 4 })
    lease.checkpoint(Buffer.from('state'))
    lease.release()
    const dir = join(root, 'script-runs', r.id)
    const journal = join(dir, 'journal')
    const entry = readdirSync(journal).find(name => name !== 'head.json')
    const path = { entry: join(journal, entry), head: join(journal, 'head.json'), extra: join(journal, '2.json'), snapshot: join(dir, 'checkpoints', '1', 'snapshot.bin'), record: join(dir, 'record.json'), key: join(root, 'script-integrity.key') }[change]
    if (change === 'extra') writeFileSync(path, readFileSync(join(journal, entry)))
    else if (change === 'key') rmSync(path)
    else writeFileSync(path, 'corrupt')
    assert.throws(() => {
      const damaged = reopen().scripts.acquire(r.id)
      try { damaged.load() } finally { damaged.release() }
    }, undefined, change)
  }
})

test('script run directories cannot redirect writes through symlinks', t => {
  const { store, root, home } = fixture(t)
  mkdirSync(root)
  const outside = join(home, 'elsewhere')
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'script-runs'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => store.write('runs', run(), { create: true }))
  assert.deepEqual(readdirSync(outside), [])
})

test('shared capacity protects cancelled runs with outstanding facts and active drivers', t => {
  const { store, root } = fixture(t)
  const pending = run({ status: 'cancelled', cleanupPending: true })
  const active = run({ status: 'done', updatedAt: 2 })
  const uncertain = run({ status: 'cancelled', updatedAt: 2 })
  const expired = run({ status: 'done', updatedAt: 3 })
  for (const r of [pending, active, uncertain, expired]) store.write('runs', r, { create: true })
  const held = store.scripts.acquire(active.id)
  t.after(() => held.release())
  const journal = store.scripts.acquire(uncertain.id)
  journal.append({ event: 'intent', slot: '1', kind: 'step.file' })
  journal.release()
  for (let n = 0; n < 92; n++) store.write('runs', { version: 1, id: randomUUID(), updatedAt: n, status: 'waiting' }, { create: true })
  store.write('runs', run(), { create: true })
  assert.equal(store.list('runs').length, 96)
  assert.equal(store.read('runs', pending.id).id, pending.id)
  assert.equal(store.read('runs', active.id).id, active.id)
  assert.equal(store.read('runs', uncertain.id).id, uncertain.id)
  assert.equal(readdirSync(join(root, 'script-runs')).includes(expired.id), false)
  assert.throws(() => store.write('runs', run(), { create: true }), /make room/)
})

// Stop a real writer directly after a selected atomic rename. The process loses
// its in-memory lease, callbacks and caches, just as it would on a host crash.
function interruptedWriter(home, id, target, operation, replacement) {
  const code = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const [module,home,id,target,operation,replacement] = process.argv.slice(1)
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (to.endsWith(target)) {
        fs.writeSync(1, 'interrupted')
        process.kill(process.pid, 'SIGKILL')
      }
    }
    syncBuiltinESMExports()
    const { createWorkflowStore } = await import(module)
    const store = createWorkflowStore(home, () => undefined)
    if (operation === 'replace') {
      store.write('runs', JSON.parse(replacement), { create: true })
    } else {
      const writer = store.scripts.acquire(id)
      if (operation === 'append') writer.append({ type: 'result', value: 'committed' })
      else writer.checkpoint(Buffer.from('new snapshot'))
    }
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code,
    new URL('../src/host/workflows/store.js', import.meta.url).href, home, id, target,
    operation, JSON.stringify(replacement ?? {})], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.stdout, 'interrupted', child.stderr)
}

test('restarting at each journal or checkpoint publish boundary retains committed outcomes', t => {
  for (const phase of ['entry', 'head', 'snapshot', 'manifest', 'record']) {
    const { store, home, reopen } = fixture(t)
    const r = run()
    store.write('runs', r, { create: true })
    const writer = store.scripts.acquire(r.id)
    writer.append({ type: 'intent' })
    writer.checkpoint(Buffer.from('previous snapshot'))
    const journal = phase === 'entry' || phase === 'head'
    if (!journal) writer.append({ type: 'result', value: 'committed' })
    writer.release()
    const target = { entry: '2.json', head: 'head.json', snapshot: 'snapshot.bin', manifest: 'manifest.json', record: 'record.json' }[phase]
    interruptedWriter(home, r.id, target, journal ? 'append' : 'checkpoint')
    const restarted = reopen().scripts.acquire(r.id)
    try {
      if (phase === 'entry') {
        assert.throws(() => restarted.load(), /integrity/)
        assert.throws(() => restarted.append({ type: 'intent' }), /integrity/)
      } else {
        const restored = restarted.load()
        assert.equal(restored.entries.length, 2)
        assert.equal(restored.entries[1].value, 'committed')
        assert.equal(restored.checkpointSequence, phase === 'record' ? 2 : 1)
        assert.equal(restored.snapshot.toString(), phase === 'record' ? 'new snapshot' : 'previous snapshot')
      }
    } finally { restarted.release() }
  }
})

test('a replacement interrupted before or after publication recovers to exactly one retained run', t => {
  for (const published of [false, true]) {
    const { store, home, reopen } = fixture(t)
    const old = run({ status: 'done' })
    store.write('runs', old, { create: true })
    for (let n = 0; n < 95; n++) store.write('runs', { version: 1, id: randomUUID(), updatedAt: n, status: 'waiting' }, { create: true })
    const replacement = { version: 1, id: randomUUID(), updatedAt: 1, status: 'waiting' }
    interruptedWriter(home, old.id, published ? replacement.id + '.json' : '.admission.json', 'replace', replacement)
    const restarted = reopen()
    assert.equal(restarted.list('runs').length, 96)
    assert.equal(!!restarted.read('runs', replacement.id), published)
    assert.equal(!!restarted.read('runs', old.id), !published)
  }
})
