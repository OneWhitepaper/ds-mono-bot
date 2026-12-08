import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowStore } from '../src/host/workflows/store.js'
import { installWorkflowChatTools } from '../src/host/workflows/chat-tools.js'
import { createWorkflowService } from '../src/host/workflows/service.js'

const id = '94eccd16-4349-48fb-9a6c-87dbab313fa0'
const item = (overrides = {}) => ({
  version: 1, id, title: 'Saved report', revision: 1, status: 'active', shared: false,
  source: { ownerKey: 'bot:writer', botId: 'writer', private: false }, updatedAt: 1,
  workflow: { summary: 'Write the report', args: {}, steps: [{ kind: 'file', id: 's1', label: 'Write', path: 'report.txt', content: 'private task contents' }] },
  ...overrides,
})

async function storage(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-catalog-'))
  t.after(() => rm(home, { force: true, recursive: true }))
  const store = createWorkflowStore(home, () => undefined)
  store.write('items', item())
  return { store, path: join(home, 'workflows', 'items', `${id}.json`) }
}

test('workflow discovery reuses a lightweight snapshot without retaining saved actions or inputs', async t => {
  const { store } = await storage(t)
  const rows = store.catalog()
  assert.equal(rows[0].summary, 'Write the report')
  assert.equal(rows[0].source.ownerKey, 'bot:writer')
  assert.equal(Object.hasOwn(rows[0], 'workflow'), false)
  assert.doesNotMatch(JSON.stringify(rows), /private task contents|report\.txt/)
  assert.strictEqual(store.catalog(), rows)
})

test('workflow catalog detects external content changes, deletion and replacement without a state-save event', async t => {
  const { store, path } = await storage(t)
  const before = store.catalog()
  const record = JSON.parse(await readFile(path, 'utf8'))
  record.title = 'Different report'
  record.workflow.summary = 'Review the report'
  await writeFile(path, JSON.stringify(record))
  const changed = store.catalog()
  assert.notStrictEqual(changed, before)
  assert.equal(changed[0].title, 'Different report')
  assert.equal(changed[0].summary, 'Review the report')
  await unlink(path)
  assert.deepEqual(store.catalog(), [])
  store.write('items', item({ title: 'Restored report' }))
  assert.equal(store.catalog()[0].title, 'Restored report')
})

test('a corrupt workflow catalog fails closed instead of returning its previous successful snapshot', async t => {
  const { store, path } = await storage(t)
  store.catalog()
  await writeFile(path, '{broken')
  assert.throws(() => store.catalog(), /could not be read/)
  assert.throws(() => store.catalog(), /could not be read/)
  store.write('items', item())
  assert.equal(store.catalog()[0].title, 'Saved report')
})

async function serviceFixture(t) {
  const f = await storage(t)
  const agents = { writer: { session: { id: 'writer-session' } }, reader: { session: { id: 'reader-session' } } }
  const bots = { writer: { id: 'writer', private: false }, reader: { id: 'reader', private: false } }
  const contexts = new Map(Object.entries(agents).map(([name, agent]) => [agent.session.id, {
    agent, sessionId: agent.session.id, ownerKey: `bot:${name}`, scopeKey: `workspace:${name}`,
    botId: name, kind: 'bot', captureSupported: true, cwd: '/fixture',
  }]))
  const calls = { contexts: 0, fullLists: 0 }
  const originalList = f.store.list
  const store = { ...f.store, list(kind) { calls.fullLists += 1; return originalList(kind) } }
  const rt = { state: { prefs: { workflows: true } }, botOf: name => bots[name], readOnly: () => undefined }
  const service = createWorkflowService(rt, { store, resolveContext: async sessionId => {
    calls.contexts += 1
    if (!contexts.has(sessionId)) throw Object.assign(new Error('Session is archived'), { code: 'workflow/ineligible-session' })
    return contexts.get(sessionId)
  } })
  t.after(() => service.dispose())
  return { ...f, service, agents, bots, contexts, calls, rt }
}

test('discovery checks the current Agent once and avoids full list views on every model step', async t => {
  const f = await serviceFixture(t)
  const exec = { agent: f.agents.writer }
  for (let step = 0; step < 4; step += 1) {
    const value = await f.service.catalogFor(exec)
    assert.deepEqual(value.items, [{ id, title: 'Saved report', summary: 'Write the report', status: 'active' }])
  }
  assert.equal(f.calls.contexts, 4)
  assert.equal(f.calls.fullLists, 0)
  assert.equal(Object.hasOwn((await f.service.catalogFor(exec)).items[0], 'sha256'), false)
})

test('a reused catalog never caches shared-template access, real Agent identity or Session qualification', async t => {
  const f = await serviceFixture(t)
  f.store.write('items', item({ shared: true }))
  const exec = { agent: f.agents.reader }
  assert.equal((await f.service.catalogFor(exec)).items.length, 1)
  f.bots.writer.private = true
  assert.deepEqual((await f.service.catalogFor(exec)).items, [])
  assert.equal((await f.service.catalogFor({ agent: f.agents.writer })).items.length, 1)
  f.bots.writer.private = false
  f.store.write('items', item({ shared: false }))
  assert.deepEqual((await f.service.catalogFor(exec)).items, [])
  await assert.rejects(f.service.catalogFor({ agent: { session: { id: 'writer-session' } } }), /current Agent/)
  f.contexts.get('reader-session').captureSupported = false
  await assert.rejects(f.service.catalogFor(exec), /local Agent/)
  f.contexts.delete('reader-session')
  await assert.rejects(f.service.catalogFor(exec), /archived/)
  f.rt.state.prefs.workflows = false
  await assert.rejects(f.service.catalogFor({ agent: f.agents.writer }), /turned off/)
})

test('template mutations and corrupt files refresh discovery while execution reads retain live revision checks', async t => {
  const f = await serviceFixture(t)
  const exec = { agent: f.agents.writer }
  assert.equal((await f.service.catalogFor(exec)).items[0].title, 'Saved report')
  const changed = item({ revision: 2, title: 'Updated report', updatedAt: 2 })
  f.store.write('items', changed)
  assert.equal((await f.service.catalogFor(exec)).items[0].title, 'Updated report')
  await assert.rejects(f.service.modelAction('run', { id, revision: 1 }, exec), /changed/)
  const current = await f.service.modelAction('read', { id }, exec)
  assert.equal(current.revision, 2)
  assert.equal(current.workflow.steps[0].content, 'private task contents')
  await writeFile(f.path, '{broken')
  await assert.rejects(f.service.catalogFor(exec), /could not be read/)
  await assert.rejects(f.service.modelAction('read', { id }, exec), /could not be read/)
})

test('turning workflows off while discovery awaits context prevents late directory disclosure', async t => {
  const f = await serviceFixture(t)
  let finish
  const pendingContext = new Promise(resolve => { finish = resolve })
  f.contexts.set('writer-session', pendingContext)
  const pending = f.service.catalogFor({ agent: f.agents.writer })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.contexts, 1)
  f.rt.state.prefs.workflows = false
  finish({ agent: f.agents.writer, sessionId: 'writer-session', ownerKey: 'bot:writer', captureSupported: true })
  await assert.rejects(pending, /turned off/)
})

function installer(t, load = async () => ({ items: [{ id, title: 'Saved report', status: 'active', summary: 'Write the report' }] })) {
  const events = new Map()
  const hooks = {}
  const registered = new Map()
  const cleanups = []
  const calls = []
  const agent = { session: { id: 'session-a' }, ctx: { tools: { register(tool) {
    registered.set(tool.name, tool)
    return () => registered.delete(tool.name)
  } } } }
  const service = {
    catalogFor(exec) { calls.push('catalog'); return load(exec) },
    async modelAction(action, _args, exec) { calls.push(action); return load(exec) },
    onChanged(fn) { hooks.changed = fn; return () => { delete hooks.changed } },
  }
  const rt = {
    onSaved(fn) { hooks.saved = fn; return () => { delete hooks.saved } },
    onSessionReleased(fn) { hooks.released = fn; return () => { delete hooks.released } },
    onSessionUnarchiving(fn) { hooks.unarchiving = fn; return () => { delete hooks.unarchiving } },
    ctx: {
      get: name => name === 'agents' ? { list: () => [agent] } : undefined,
      on(name, handler) { events.set(name, handler); return () => events.delete(name) },
      systemPrompt: { section(value) { hooks.prompt = value.text; return () => { delete hooks.prompt } } },
      effect(fn) { cleanups.push(fn()) },
    },
  }
  const sync = installWorkflowChatTools(rt, service)
  const dispose = () => { for (const cleanup of cleanups.splice(0)) cleanup?.() }
  t.after(dispose)
  return { agent, sync, hooks, events, registered, calls, dispose, prompt: () => hooks.prompt?.({ agent }) ?? '' }
}

test('ordinary model steps use the lightweight discovery path, never the full workflow-list action', async t => {
  const f = installer(t)
  await f.sync(f.agent)
  const next = async () => 'ordinary answer'
  assert.equal(await f.events.get('agent/pre-step')({ agent: f.agent }, next), 'ordinary answer')
  assert.equal(await f.events.get('agent/pre-step')({ agent: f.agent }, next), 'ordinary answer')
  assert.deepEqual(new Set(f.calls), new Set(['catalog']))
  assert.equal(f.registered.size, 5)
  assert.match(f.prompt(), /Saved report/)
})

test('a library or privacy change during discovery discards the stale response before mounting tools', async t => {
  let finish
  let loads = 0
  const f = installer(t, () => ++loads === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ items: [] }))
  const pending = f.sync(f.agent)
  f.hooks.changed()
  finish({ items: [{ id, title: 'Formerly shared report', summary: 'Old visible template', status: 'active' }] })
  await pending
  assert.equal(loads, 2)
  assert.equal(f.registered.size, 1)
  assert.match(f.prompt(), /propose_workflow/)
  assert.doesNotMatch(f.prompt(), /Formerly shared/)
})

test('continuous team saves cannot hold a model step open or publish stale discovery, and a later stable sync recovers', async t => {
  let unstable = false
  let loads = 0
  const f = installer(t, async () => {
    loads += 1
    await new Promise(resolve => setImmediate(resolve))
    if (unstable) f.hooks.saved()
    return { items: [{ id, title: unstable ? 'Stale report' : 'Current report', summary: 'Write the report', status: 'active' }] }
  })
  await f.sync(f.agent)
  assert.equal(f.registered.size, 5)
  const before = loads
  unstable = true
  const pending = f.sync(f.agent)
  let timer
  try {
    await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Discovery did not settle')), 1000) })])
  } finally { clearTimeout(timer) }
  assert.ok(loads - before <= 4)
  assert.equal(f.registered.size, 0)
  assert.equal(f.prompt(), '')
  unstable = false
  f.hooks.saved()
  await f.sync(f.agent)
  assert.equal(f.registered.size, 5)
  assert.match(f.prompt(), /Current report/)
  assert.doesNotMatch(f.prompt(), /Stale report/)
})

test('releasing a Session during discovery prevents the late response and later state saves from reviving its tools', async t => {
  let finish
  const f = installer(t, () => new Promise(resolve => { finish = resolve }))
  const pending = f.sync(f.agent)
  assert.equal(typeof f.hooks.released, 'function')
  f.hooks.released(f.agent.session.id, { agent: f.agent })
  finish({ items: [{ id, title: 'Saved report', summary: 'Write the report', status: 'active' }] })
  await pending
  f.hooks.saved()
  await f.sync(f.agent)
  assert.equal(f.registered.size, 0)
  assert.equal(f.prompt(), '')
})

test('Session release removes mounted discovery tools and unarchiving allows a fresh qualification', async t => {
  const f = installer(t)
  await f.sync(f.agent)
  assert.equal(f.registered.size, 5)
  f.hooks.released(f.agent.session.id, { agent: f.agent })
  assert.equal(f.registered.size, 0)
  assert.equal(f.prompt(), '')
  await f.hooks.unarchiving(f.agent.session.id, { agent: f.agent })
  await f.sync(f.agent)
  assert.equal(f.registered.size, 5)
})

test('plugin disposal while discovery is pending leaves no tools or prompt behind', async t => {
  let finish
  const f = installer(t, () => new Promise(resolve => { finish = resolve }))
  const pending = f.sync(f.agent)
  f.dispose()
  finish({ items: [{ id, title: 'Saved report', summary: 'Write the report', status: 'active' }] })
  await pending
  assert.equal(f.registered.size, 0)
  assert.equal(f.prompt(), '')
})
