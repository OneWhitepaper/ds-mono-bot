import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createInstallGrants } from '../src/host/capability-install-grants.js'

function fixture() {
  const grants = createInstallGrants()
  const target = { kind: 'bot', key: 'writer' }
  const event = (type, data) => grants.event('chat', { type, data })
  const capture = requestId => grants.capture('chat', { requestId, fingerprint: 'source', target, expires: Date.now() + 60_000 })
  const consume = (callId = 'call') => grants.consume('chat', { fingerprint: 'source', target }, { rootCallId: callId })
  const admit = (requestId = 'local', turn = 2, step = 1) => {
    event('turn/start', { turn })
    event('step/start', { turn, step })
    event('user/message', { source: { kind: 'user', rpcId: requestId } })
    event('tool/call', { turn, step, callId: 'call', name: 'capability_install' })
  }
  return { grants, target, event, capture, consume, admit }
}

test('an accepted local prompt grants only its observed tool call and only once', () => {
  const f = fixture()
  const revoke = f.capture('local')
  f.admit()
  assert.equal(f.consume(), false, 'submission is not yet accepted')
  revoke.accept()
  assert.equal(f.consume('forged'), false)
  assert.equal(f.consume(), true)
  assert.equal(f.consume(), false)
})

test('a queued prompt cannot authorize the running turn or its older tool calls', () => {
  const f = fixture()
  f.event('turn/start', { turn: 1 })
  f.event('step/start', { turn: 1, step: 1 })
  f.event('tool/call', { turn: 1, step: 1, callId: 'old-call' })
  const revoke = f.capture('local')
  revoke.accept()
  assert.equal(f.consume('old-call'), false)
  f.event('turn/end', { turn: 1 })
  f.admit()
  assert.equal(f.consume(), true)
})

test('steered input requires a call from a step that admitted the actual request', () => {
  const f = fixture()
  f.event('turn/start', { turn: 1 })
  f.event('step/start', { turn: 1, step: 1 })
  f.event('tool/call', { turn: 1, step: 1, callId: 'old-call' })
  f.capture('local').accept()
  f.event('step/start', { turn: 1, step: 2 })
  f.event('user/message', { source: { kind: 'user', rpcId: 'local' } })
  assert.equal(f.consume('old-call'), false)
  f.event('tool/call', { turn: 1, step: 2, callId: 'call' })
  assert.equal(f.consume(), true)
})

test('revocation, later user input, turn end, source and target changes cannot reuse a grant', () => {
  for (const invalidate of [
    f => f.revoke(),
    f => f.event('user/message', { source: { kind: 'user', rpcId: 'other' } }),
    f => f.event('turn/end', { turn: 2 }),
    f => f.event('turn/start', { turn: 3 }),
  ]) {
    const f = fixture()
    f.revoke = f.capture('local')
    f.revoke.accept()
    f.admit()
    invalidate(f)
    assert.equal(f.consume(), false)
  }
  const f = fixture()
  f.capture('local').accept()
  f.admit()
  assert.equal(f.grants.consume('chat', { fingerprint: 'other', target: f.target }, { rootCallId: 'call' }), false)
  assert.equal(f.grants.consume('chat', { fingerprint: 'source', target: { kind: 'bot', key: 'other' } }, { rootCallId: 'call' }), false)
  assert.equal(f.consume(), true)
})

test('missing request, admission, call identity or expired consent stays in review', () => {
  const f = fixture()
  f.capture(undefined).accept()
  f.admit()
  assert.equal(f.consume(), false)
  f.capture('local').accept()
  assert.equal(f.consume(), false)
  f.admit()
  assert.equal(f.grants.consume('chat', { fingerprint: 'source', target: f.target }), false)
  f.grants.capture('chat', { requestId: 'local', fingerprint: 'source', target: f.target, expires: 0 }).accept()
  f.admit()
  assert.equal(f.consume(), false)
})

test('a public tool result retires its completed call identity', () => {
  const f = fixture()
  f.capture('local').accept()
  f.admit()
  f.event('tool/result', { message: { source: { callId: 'call' } } })
  assert.equal(f.consume(), false)
})
