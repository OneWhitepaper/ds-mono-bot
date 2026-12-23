import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/agents.js'

function fixture() {
  const summaries = new Map([['root', { sessionId: 'root', cwd: '/workspace', projections: { title: 'Main conversation' } }]])
  const archived = []
  const forks = []
  const owner = { id: 'agent', sessions: ['root'] }
  let failSave = false
  const ctx = {
    on: () => () => {},
    sessionController: {
      list: async () => ({ items: [...summaries.values()] }),
      fork: async options => {
        forks.push(options)
        const sessionId = `side-${forks.length}`
        summaries.set(sessionId, { sessionId, origin: options.origin, parentSessionId: options.sessionId, cwd: '/workspace', projections: { title: { title: 'Side conversation' } } })
        return { sessionId }
      },
    },
    workspaceRegistry: { archiveSession: async id => { archived.push(id); summaries.delete(id) } },
  }
  const rt = {
    ctx, state: { agents: { agent: owner } }, own: (value, id) => value[id], readOnly: () => undefined,
    selfOf: id => id === 'bot' ? 'bot' : undefined,
    roomOf: () => undefined,
    save: async () => { if (failSave) throw new Error('disk full'); rt.indexAgents() },
  }
  install(rt)
  rt.indexAgents()
  return { rt, owner, summaries, archived, forks, failSave: () => { failSave = true } }
}

test('Agent side forks retain independent ownership and alpha.4 refuses a new nested fork', async () => {
  const { rt, owner, forks } = fixture()
  const first = await rt.createAgentSideSession('root')
  await assert.rejects(rt.createAgentSideSession(first.sessionId), /main conversation/)
  assert.deepEqual(forks, [{ sessionId: 'root', origin: 'side' }])
  assert.deepEqual(owner.sessions, ['root'])
  assert.equal(rt.agentOf(first.sessionId), owner)
  assert.deepEqual(rt.agentSessionIds(owner.id), ['root', first.sessionId])
  const list = await rt.listAgentSideSessions(first.sessionId)
  assert.equal(list.rootSessionId, 'root')
  assert.deepEqual(list.sessions.map(item => item.id), [first.sessionId])
  assert.equal(first.title, 'Side conversation')
})

test('side creation rejects unknown, Bot and subagent sources before forking', async () => {
  const { rt, summaries, forks } = fixture()
  for (const id of ['bot', 'foreign', '', null]) await assert.rejects(rt.createAgentSideSession(id))
  summaries.get('root').origin = 'subagent'
  await assert.rejects(rt.createAgentSideSession('root'), /source conversation/)
  assert.deepEqual(forks, [])
})

test('saved side ownership validates parent chains and cold restart keeps valid descendants', async () => {
  const { rt, owner, summaries } = fixture()
  const child = await rt.createAgentSideSession('root')
  owner.sideSessions.push({ id: 'older-nested', parentSessionId: child.sessionId, origin: 'side' })
  summaries.set('older-nested', { sessionId: 'older-nested', parentSessionId: child.sessionId, origin: 'side' })
  owner.sideSessions.push({ id: 'foreign', parentSessionId: 'outsider', origin: 'side' })
  owner.sideSessions.push({ id: 'cycle', parentSessionId: 'cycle', origin: 'side' })
  owner.sideSessions.push({ id: 'subagent', parentSessionId: 'root', origin: 'subagent' })
  rt.indexAgents()
  for (const id of ['foreign', 'cycle', 'subagent']) assert.equal(rt.agentOf(id), undefined)
  assert.equal(rt.agentOf(child.sessionId), owner)
  assert.equal(rt.agentOf('older-nested'), owner)
  const saved = await rt.listAgentSideSessions('older-nested')
  assert.equal(saved.rootSessionId, 'root')
  assert.deepEqual(saved.sessions.map(item => item.id), [child.sessionId, 'older-nested'])
  summaries.get(child.sessionId).parentSessionId = 'outsider'
  summaries.get('older-nested').parentSessionId = 'outsider'
  assert.deepEqual((await rt.listAgentSideSessions('root')).sessions, [])
})

test('a failed side save rolls back ownership and archives only the newly forked Session', async () => {
  const { rt, owner, archived, failSave } = fixture()
  failSave()
  await assert.rejects(rt.createAgentSideSession('root'), /disk full/)
  assert.deepEqual(archived, ['side-1'])
  assert.deepEqual(owner.sessions, ['root'])
  assert.deepEqual(owner.sideSessions, [])
  assert.equal(rt.agentOf('side-1'), undefined)
})

test('archiving a main conversation preserves independent side Sessions and removing the Agent archives them', async () => {
  const { rt, owner, archived } = fixture()
  const child = await rt.createAgentSideSession('root')
  await rt.archiveAgentSession(owner.id, 'root')
  assert.equal(rt.agentOf('root'), undefined)
  assert.equal(rt.agentOf(child.sessionId), owner)
  assert.equal((await rt.listAgentSideSessions(child.sessionId)).rootSessionId, 'root')
  await rt.removeAgent(owner.id)
  assert.deepEqual(archived, ['root', child.sessionId])
  assert.equal(rt.state.agents.agent, undefined)
})

test('the public side fork drops inherited queues before the child is published', async () => {
  const { rt, summaries, forks } = fixture()
  const mainQueue = { nextTurn: ['queued turn'], nextStep: ['queued step'] }
  const childQueue = structuredClone(mainQueue)
  const child = {
    inbox: {
      clear() {
        childQueue.nextTurn.length = 0
        childQueue.nextStep.length = 0
      },
    },
  }
  rt.ctx.sessionController.forkSession = async (sessionId, planner) => {
    assert.equal(sessionId, 'root')
    const plan = await planner()
    assert.deepEqual(plan.cut, { kind: 'latest-started' })
    assert.deepEqual(plan.meta, { origin: 'side', parentSession: 'root' })
    await plan.afterPresetMount?.({}, child)
    summaries.set('side-public', { sessionId: 'side-public', origin: 'side', parentSessionId: sessionId })
    return { sessionId: 'side-public' }
  }

  const side = await rt.createAgentSideSession('root')

  assert.equal(side.sessionId, 'side-public')
  assert.deepEqual(forks, [])
  assert.deepEqual(childQueue, { nextTurn: [], nextStep: [] })
  assert.deepEqual(mainQueue, { nextTurn: ['queued turn'], nextStep: ['queued step'] })
})
