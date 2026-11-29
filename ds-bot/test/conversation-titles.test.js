import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { install } from '../src/host/conversations.js'
import { fakeContext } from './fake-ctx.js'

function setup(t) {
  const ctx = fakeContext()
  const bot = { id: 'bot', name: 'Lead', sessionId: 'main', conversations: [
    { id: 'project', sessionId: 'project-now', title: 'New conversation', segments: [{ sessionId: 'project-old' }] },
  ] }
  const sessions = new Map()
  const saved = []
  const refreshed = []
  let appending = false
  const fire = (session, event) => {
    if (event.type === 'session/title') session.title = { ...event.data, eventSeq: event.seq }
    appending = true
    try { for (const listener of ctx.listeners.get('session/event') ?? []) listener(session, event) }
    finally { appending = false }
  }
  const session = (id, title) => {
    const value = { id, header: {}, title, snapshotEvents: () => { throw new Error('deprecated Session history access') } }
    sessions.set(id, value)
    return value
  }
  ctx.sessionTitle = {
    get: current => current.title,
    refresh: async (current, signal) => {
      signal?.throwIfAborted()
      refreshed.push(current.id)
      fire(current, { type: 'session/title', seq: 9, data: { title: 'Release planning', source: { kind: 'provider' } } })
      return current.title
    },
  }
  const rt = {
    ctx, state: { bots: { bot } },
    chatOwners: new Map([['main', 'bot'], ['project-now', 'bot']]),
    botOf: id => id === 'bot' ? bot : undefined,
    load: async () => {}, readOnly: () => undefined,
    save: async () => { assert.equal(appending, false, 'never save inside a Session append'); saved.push(structuredClone(bot)) },
    warn: () => {},
  }
  install(rt)
  t.after(() => ctx.dispose())
  return { rt, ctx, bot, session, fire, saved, refreshed }
}
const settle = async () => { await setImmediate(); await setImmediate() }
const titleEvent = (title, kind = 'provider', seq = 4) => ({ type: 'session/title', seq, data: { title, source: { kind } } })
const humanEvent = () => ({ type: 'user/message', seq: 5, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Plan a release' }] } })

test('native fallback and model titles update the correct Bot conversation and persist outside append', async t => {
  const { bot, session, fire, saved } = setup(t)
  const main = session('main')
  const project = session('project-now')
  fire(main, titleEvent('Release plan', 'fallback'))
  fire(project, titleEvent('Project release'))
  await settle()
  assert.equal(bot.conversationTitle, 'Release plan')
  assert.equal(bot.conversations[0].title, 'Project release')
  assert.equal(bot.conversations[0].titleSource, 'auto')
  assert.ok(saved.some(value => value.conversations[0].title === 'Project release'))
  fire(main, titleEvent('Launch checklist', 'provider', 8))
  await settle()
  assert.equal(bot.conversationTitle, 'Launch checklist')
})

test('a model title arriving while a fallback save is pending is persisted after that save', async t => {
  const { rt, bot, session, fire, saved } = setup(t)
  const current = session('main')
  let release
  const save = rt.save
  rt.save = async () => {
    await save()
    if (saved.length === 1) await new Promise(resolve => { release = resolve })
  }
  fire(current, titleEvent('Earlier fallback', 'fallback'))
  await settle()
  assert.equal(typeof release, 'function')
  fire(current, titleEvent('Final model title', 'provider', 8))
  release()
  await settle()
  assert.equal(bot.conversationTitle, 'Final model title')
  assert.equal(saved.at(-1).conversationTitle, 'Final model title')
})

test('a title arriving while a completed job is being released starts another sync', async t => {
  const { rt, bot, session, fire, saved } = setup(t)
  const current = session('main')
  const save = rt.save
  rt.save = async () => {
    await save()
    if (saved.length !== 1) return
    let pending = 6
    const later = () => {
      if (--pending > 0) queueMicrotask(later)
      else fire(current, titleEvent('Final title after save', 'provider', 8))
    }
    queueMicrotask(later)
  }
  fire(current, titleEvent('Earlier fallback', 'fallback'))
  await settle()
  assert.equal(bot.conversationTitle, 'Final title after save')
  assert.equal(saved.at(-1).conversationTitle, 'Final title after save')
})

test('manual names, legacy custom names, old parts, and foreign Sessions are not overwritten', async t => {
  const { bot, session, fire } = setup(t)
  bot.conversationTitle = 'Main notebook'
  bot.conversations[0].titleSource = 'user'
  for (const id of ['main', 'project-now', 'project-old', 'foreign']) fire(session(id), titleEvent('Automatic replacement'))
  await settle()
  assert.equal(bot.conversationTitle, 'Main notebook')
  assert.equal(bot.conversations[0].title, 'New conversation')
})

test('legacy default pins recover only after the main request route is logged', async t => {
  const { bot, session, fire, refreshed } = setup(t)
  const main = session('main', { title: 'Lead', source: { kind: 'user' } })
  const project = session('project-now', { title: 'Lead · New conversation', source: { kind: 'user' } })
  fire(main, humanEvent())
  fire(project, humanEvent())
  await settle()
  assert.deepEqual(refreshed, [])
  for (const value of [main, project]) fire(value, { type: 'request/header', data: {} })
  await settle()
  assert.deepEqual(refreshed.sort(), ['main', 'project-now'])
  assert.equal(bot.conversationTitle, 'Release planning')
  assert.equal(bot.conversations[0].title, 'Release planning')
  fire(project, { type: 'turn/end', data: {} })
  await settle()
  assert.equal(refreshed.length, 2)
})

test('a native manual rename pins an automatic conversation but system defaults and non-user inputs do not', async t => {
  const { bot, session, fire, refreshed } = setup(t)
  const main = session('main')
  fire(main, titleEvent('Personal notebook', 'user'))
  const project = session('project-now', { title: 'Lead · New conversation', source: { kind: 'user' } })
  fire(project, { type: 'user/message', data: { source: { kind: 'bot' }, content: [{ type: 'text', text: 'Welcome' }] } })
  fire(project, { type: 'request/header', data: {} })
  await settle()
  assert.equal(bot.conversationTitle, 'Personal notebook')
  assert.equal(bot.conversationTitleSource, 'user')
  assert.deepEqual(refreshed, [])
})

test('late model results cannot rename a manually named conversation or its replacement part', async t => {
  const { ctx, bot, session, fire } = setup(t)
  let finish
  const project = session('project-now', { title: 'Lead · New conversation', source: { kind: 'user' } })
  ctx.sessionTitle.refresh = () => new Promise(resolve => { finish = resolve })
  fire(project, humanEvent())
  fire(project, { type: 'request/header', data: {} })
  await settle()
  assert.equal(typeof finish, 'function')
  bot.conversations[0].title = 'Keep my title'
  bot.conversations[0].titleSource = 'user'
  fire(project, titleEvent('Late model result'))
  finish(project.title)
  await settle()
  assert.equal(bot.conversations[0].title, 'Keep my title')
  bot.conversations[0].titleSource = 'auto'
  bot.conversations[0].sessionId = 'replacement'
  fire(project, titleEvent('Stale previous part', 'provider', 10))
  await settle()
  assert.equal(bot.conversations[0].title, 'Keep my title')
})

test('an independent conversation keeps its automatic name across a system-labeled fresh part', async t => {
  const { bot, session, fire, refreshed } = setup(t)
  Object.assign(bot.conversations[0], { title: 'Release planning', titleSource: 'auto' })
  const current = session('project-now')
  fire(current, titleEvent('Lead', 'user'))
  fire(current, humanEvent())
  fire(current, { type: 'request/header', data: {} })
  await settle()
  assert.equal(bot.conversations[0].title, 'Release planning')
  assert.equal(bot.conversations[0].titleSource, 'auto')
  assert.deepEqual(refreshed, [])
})

for (const kind of ['user', 'provider']) test(`an unnamed branch retitles after its own human input instead of adopting its inherited ${kind} title`, async t => {
  const { bot, session, fire, refreshed } = setup(t)
  Object.assign(bot.conversations[0], { titleSource: 'auto', titleSeeded: true })
  const current = session('project-now', { title: 'Parent title', source: { kind } })
  fire(current, { type: 'request/header', data: {} })
  await settle()
  assert.equal(bot.conversations[0].title, 'New conversation')
  fire(current, humanEvent())
  fire(current, { type: 'turn/end', data: {} })
  await settle()
  assert.deepEqual(refreshed, ['project-now'])
  assert.equal(bot.conversations[0].title, 'Release planning')
  assert.equal(bot.conversations[0].titleSource, 'auto')
  assert.equal(bot.conversations[0].titleSeeded, undefined)
})
