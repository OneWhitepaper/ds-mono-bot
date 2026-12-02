import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/models.js'
import { install as installProviders } from '../src/host/providers.js'

function fixture(profile) {
  const info = { reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' } }
  const section = { ns: 'llm-pi-ai', revision: 0, value: { providers: { relay: profile } }, user: { providers: { relay: profile } }, base: {} }
  const settings = { describe: () => [section], mutate: async () => { throw new Error('Metadata reads must not write settings') } }
  const credentials = { describe: async () => ({ configured: false }) }
  const ctx = {
    get: name => name === 'settings' ? settings : name === 'credentials' ? credentials : undefined,
    llm: {
      listProviders: () => [{ id: 'relay', name: 'Relay' }],
      listModels: async () => [{ id: 'reasoner', name: 'Reasoner' }],
      listConfigurableProviders: () => [{ provider: 'relay', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'relay'], declared: true }],
      resolveModelInfo: async () => info,
    },
  }
  const rt = { ctx, state: { bots: { main: { id: 'main', model: 'relay/reasoner', effort: 'max' } } } }
  install(rt)
  installProviders(rt)
  return { rt, info, section }
}

test('model capabilities expose the Ultra wire mapping by name while keeping the canonical Max id', async (t) => {
  const reasoningEfforts = { high: 'high', max: 'ultra' }
  const cases = [
    { name: 'explicit model list', profile: { models: [{ id: 'reasoner', reasoningEfforts }] } },
    { name: 'catalog model override', profile: { modelOverrides: { reasoner: { reasoningEfforts } } } },
  ]
  for (const { name, profile } of cases) await t.test(name, async () => {
    const { rt, info, section } = fixture(profile)
    const before = structuredClone({ info, section })
    const expected = { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Ultra' }], defaultEffort: 'high' }
    assert.deepEqual(await rt.reasoningOf('relay/reasoner'), expected)
    assert.deepEqual((await rt.catalog({ fresh: true })).find(model => model.ref === 'relay/reasoner').reasoning, expected)
    assert.equal(await rt.resolveEffort('relay/reasoner', 'Ultra'), 'max')
    assert.equal(await rt.desiredEffort(rt.state.bots.main, 'relay/reasoner'), 'max')
    assert.deepEqual({ info, section }, before, 'display normalization must not mutate DSH metadata or settings')
  })
})

test('ordinary Max and another model Ultra declaration do not invent Ultra support for this model', async (t) => {
  const cases = [
    { name: 'ordinary Max wire value', profile: { models: [{ id: 'reasoner', reasoningEfforts: { high: 'high', max: 'max' } }] } },
    { name: 'unrelated model mapping', profile: { models: [{ id: 'other', reasoningEfforts: { max: 'ultra' } }] } },
  ]
  for (const { name, profile } of cases) await t.test(name, async () => {
    const { rt } = fixture(profile)
    assert.equal((await rt.reasoningOf('relay/reasoner')).efforts.find(effort => effort.id === 'max').name, 'Max')
    await assert.rejects(rt.resolveEffort('relay/reasoner', 'Ultra'), /not available/)
  })
})

test('optional Ultra display aliases cannot break valid reasoning metadata or the model catalog', async (t) => {
  for (const operation of ['reasoning', 'catalog']) await t.test(operation, async () => {
    const { rt, info } = fixture({ models: [{ id: 'reasoner', reasoningEfforts: { max: 'ultra' } }] })
    rt.reasoningNamesOf = () => { throw new Error('Provider settings metadata is temporarily unavailable') }
    const actual = operation === 'reasoning'
      ? await rt.reasoningOf('relay/reasoner')
      : (await rt.catalog({ fresh: true })).find(model => model.ref === 'relay/reasoner').reasoning
    assert.deepEqual(actual, info.reasoning)
  })
})

test('Ultra display aliases only override their own effort ids, including future metadata keys', async () => {
  const { rt, info } = fixture({ models: [{ id: 'reasoner', reasoningEfforts: { max: 'ultra' } }] })
  info.reasoning.efforts.push({ id: 'constructor', name: 'Future constructor level' }, { id: 'toString', name: 'Future string level' })
  assert.deepEqual((await rt.reasoningOf('relay/reasoner')).efforts, [
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Ultra' },
    { id: 'constructor', name: 'Future constructor level' },
    { id: 'toString', name: 'Future string level' },
  ])
})
