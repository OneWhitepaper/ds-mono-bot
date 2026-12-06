import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service, symbols as cordisSymbols } from '@deepseek-ai/cordis'
import { install as installSteer } from '../src/host/steer.js'
import { install as installTurns } from '../src/host/turns.js'

test('MoMo prompt and queue wrappers leave public Cordis service methods unchanged during reload', async (t) => {
  class RealSessionController extends Service {
    constructor(ctx) {
      super(ctx, 'sessionController')
      this.calls = []
    }
    async updateQueue(request) {
      this.calls.push(request.itemId)
      return { accepted: true }
    }
    async prompt(request) {
      this.calls.push(request.requestId)
      if (request.fail) {
        const err = new Error('session busy')
        err.code = 'session/agent-busy'
        err.details = { reason: 'provider timeout' }
        throw err
      }
      return { accepted: true }
    }
  }

  const root = new Context()
  await root.plugin(RealSessionController)
  t.after(() => root.fiber.dispose())

  const rawTarget = root.sessionController[cordisSymbols.original]
  assert.ok(rawTarget instanceof RealSessionController)
  assert.equal(Object.hasOwn(rawTarget, 'prompt'), false)

  const failures = []
  const makeRt = ctx => ({
    ctx,
    state: { bots: {}, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {}, views: {}, prefs: {} },
    chatOwners: new Map([['dm-a', 'a']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => (id === 'a' ? { id: 'a', name: 'Chief', sessionId: 'dm-a' } : undefined),
    roomOf: () => undefined,
    selfOf: id => (id === 'dm-a' ? 'a' : undefined),
    isBotSession: id => id === 'dm-a',
    noteFailure: entry => failures.push(entry),
    redactSecrets: value => value,
    warn: () => {},
  })

  let rt
  const install = (ctx) => {
    rt = makeRt(ctx)
    installTurns(rt)
    installSteer(rt)
  }
  const fiber1 = root.plugin({
    name: 'turns-reload-1',
    inject: ['sessionController'],
    apply: install,
  })
  await fiber1
  assert.equal(rawTarget.prompt, RealSessionController.prototype.prompt)
  assert.equal(rawTarget.updateQueue, RealSessionController.prototype.updateQueue)
  assert.equal(Object.hasOwn(rawTarget, 'prompt'), false)
  assert.equal(Object.hasOwn(rawTarget, 'updateQueue'), false)

  await assert.rejects(
    rt.promptSession({ sessionId: 'dm-a', requestId: 'r1', fail: true }),
    /provider timeout/,
  )
  assert.equal(failures.length, 1)
  assert.deepEqual(await rt.updateSessionQueue({ sessionId: 'dm-a', itemId: 'q1', action: { kind: 'steer' } }), { accepted: true })

  await fiber1.dispose()
  assert.equal(Object.hasOwn(rawTarget, 'prompt'), false, 'prompt wrapper must be deleted on plugin unload')
  assert.equal(rawTarget.prompt, RealSessionController.prototype.prompt)

  // Reinstall once more to confirm no stacking or leaked listener.
  const fiber2 = root.plugin({
    name: 'turns-reload-2',
    inject: ['sessionController'],
    apply: install,
  })
  await fiber2
  await rt.promptSession({ sessionId: 'dm-a', requestId: 'r2', mode: 'steer' })
  await fiber2.dispose()
  assert.equal(Object.hasOwn(rawTarget, 'prompt'), false)
  assert.equal(rawTarget.updateQueue, RealSessionController.prototype.updateQueue)
  assert.deepEqual(rawTarget.calls, ['r1', 'q1', 'r2'])
})
