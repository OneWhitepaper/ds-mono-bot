import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installRuntimeOptions } from '../src/host/runtime-options.js'

function fixture() {
  const entry = { id: 'preset-standard', options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', private: 'preserve-me', plugins: [
    { id: 'todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true, reminder: { enabled: false } } },
    { id: 'delegation', name: 'cordis:group', config: [{ id: 'control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: true } }] },
  ] } } }
  const changes = []
  const loader = { entries: () => [entry], update: async (id, options) => { changes.push({ id, options }); entry.options.config = options.config } }
  const rt = { ctx: { get: name => name === 'loader' ? loader : undefined }, readOnly: () => undefined }
  installRuntimeOptions(rt)
  return { rt, entry, changes }
}

test('runtime deployment controls list nested preset rows with only supported non-secret values', async () => {
  const { rt } = fixture()
  const result = await rt.runtimeOptionsEndpoint('runtime-options')
  assert.equal(result.writable, true)
  assert.equal(result.items.length, 2)
  assert.ok(result.items.every(item => item.scope === 'standard'))
  assert.ok(!JSON.stringify(result).includes('preserve-me'))
  assert.deepEqual(result.items[0].values.reminder, { enabled: false, intervalSteps: 64, maxReminderChars: 16384 })
})

test('runtime options persist through public Loader update while retaining unrelated preset config', async () => {
  const { rt, entry, changes } = fixture()
  const todo = (await rt.runtimeOptionsEndpoint('runtime-options')).items[0]
  const result = await rt.runtimeOptionsEndpoint('runtime-options-set', {
    id: todo.id, expectedRevision: todo.revision,
    values: { reminder: { enabled: true, intervalSteps: 32, maxReminderChars: 4096 } },
  })
  assert.equal(result.application, 'applied')
  assert.equal(entry.options.config.private, 'preserve-me')
  assert.equal(entry.options.config.plugins[0].config.allowParallelInProgress, true)
  assert.equal(changes[0].id, entry.id)
  assert.equal(result.items[0].values.reminder.enabled, true)
  const control = result.items[1]
  await rt.runtimeOptionsEndpoint('runtime-options-set', { id: control.id, expectedRevision: control.revision, values: { interrupt: false } })
  assert.equal(entry.options.config.plugins[1].config[0].config.interrupt, false)
})

test('runtime options reject arbitrary fields, stale revisions, unknown rows and read-only hosts', async () => {
  const { rt, changes } = fixture()
  const control = (await rt.runtimeOptionsEndpoint('runtime-options')).items[1]
  for (const patch of [
    { id: 'other', expectedRevision: control.revision, values: { interrupt: false } },
    { id: control.id, expectedRevision: 'old', values: { interrupt: false } },
    { id: control.id, expectedRevision: control.revision, values: { interrupt: false, secret: 'bad' } },
  ]) await assert.rejects(rt.runtimeOptionsEndpoint('runtime-options-set', patch))
  rt.readOnly = () => 'Read only'
  await assert.rejects(rt.runtimeOptionsEndpoint('runtime-options-set', { id: control.id, expectedRevision: control.revision, values: { interrupt: false } }), /Read only/)
  assert.equal(changes.length, 0)
})
