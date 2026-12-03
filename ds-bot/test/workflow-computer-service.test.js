import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { computerIdentity } from '../src/host/workflows/computer-target.js'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

test('computer progress reaches disk synchronously before another action and survives interrupted restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'momo-computer-checkpoint-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const rt = { home, state: { prefs: {}, computer: { enabled: true } }, readOnly: () => undefined }
  const store = createWorkflowStore(home, rt.readOnly)
  const agent = { session: { id: 'fixture' }, followup(marker) { this.marker = marker }, whenIdle: () => new Promise(() => {}) }
  const context = { agent, sessionId: 'fixture', kind: 'bot', botId: 'b', ownerKey: 'bot:b', scopeKey: 'fixture-scope', captureSupported: true, private: false, busy: false, cwd: home }
  const actions = ['Preview', 'Next preview'].map(label => ({ tool: 'click', operation: 'invoke', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXButton', label, path: [] } }))
  const definition = { version: 1, summary: 'Preview', args: {}, steps: [{ id: 's1', kind: 'computer', label: 'Preview', provider: 'cua', on: 'yourComputer', computerId: computerIdentity(rt), actions }] }
  let interrupted
  const sent = []
  const options = {
    store,
    resolveContext: async () => context,
    capture: async () => ({ turn: 1, messages: [
      { id: 'ask', role: 'user', kind: 'text', text: 'Preview' },
      { id: 'write', role: 'bot', kind: 'activity', tool: { name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: 'note.txt', content: 'Fixture' }), itemId: 'fixture-write', ok: true, output: 'Wrote note.txt' } },
    ] }),
    executors: (_rt, deps) => ({ computer: async input => {
      await deps.resolveTarget(input.signal)
      for (const [index, action] of input.actions.entries()) {
        deps.beforeDispatch()
        sent.push(action.element.label)
        deps.noteComputerAction({ stepId: deps.stepId(), done: input.startAction + index + 1, total: input.startAction + input.actions.length })
        const saved = store.list('runs')[0]
        assert.equal(saved.state.results.s1.detail.actionsDone, sent.length)
        assert.equal(saved.activeStep, 's1')
        assert.equal(saved.inFlight, 's1')
        if (!interrupted) {
          interrupted = saved
          return { ok: false, done: 1, error: 'Fixture provider interrupted' }
        }
      }
      return { ok: true, output: { actions: input.actions.length } }
    } }),
  }
  const service = createWorkflowService(rt, options)
  t.after(() => service.dispose())
  const api = (active, action, body) => active.endpoint(action, body, undefined, { localUI: true })
  const draft = await api(service, 'preview', { sessionId: context.sessionId, turn: 1 })
  const item = await api(service, 'save', { sessionId: context.sessionId, draftId: draft.draftId, workflow: definition })
  const run = await api(service, 'run', { sessionId: context.sessionId, id: item.id, revision: item.revision })
  const flush = active => active.preStep({ agent, messages: [agent.marker], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  await flush(service)
  assert.deepEqual(sent, ['Preview'])
  assert.equal(interrupted.state.results.s1.detail.actionsTotal, 2)
  service.dispose()
  store.write('runs', interrupted)
  const restarted = createWorkflowService(rt, options)
  t.after(() => restarted.dispose())
  const target = { sessionId: context.sessionId, runId: run.id }
  assert.equal((await api(restarted, 'run-status', target)).status, 'needs_verification')
  await assert.rejects(api(restarted, 'resume', { ...target, action: 'retry' }), /Verify/)
  assert.deepEqual(sent, ['Preview'])
  await api(restarted, 'resume', { ...target, action: 'retry', verified: true })
  await flush(restarted)
  assert.deepEqual(sent, ['Preview', 'Next preview'])
  assert.equal((await api(restarted, 'run-status', target)).status, 'done')
})
