// Adapted from OpenMausBot server/skill-burger/input-renames.test.ts at e76e23ddec18e3483428c31adebf4b3a5a2b61c3.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyChoices } from '../src/shared/workflows/draft-choices.js'
import { workflowSchema } from '../src/shared/workflows/format.js'
import { startRun } from '../src/host/workflows/core/runner.js'

const original = workflowSchema.parse({
  version: 1,
  summary: 'Compare two sites',
  args: { url: { default: 'https://alpha.example', label: 'First site' }, url_2: { default: 'https://beta.example', label: 'Second site' } },
  steps: [
    { id: 'left', kind: 'browser', label: 'Open the first site', action: 'open', url: { $arg: 'url' } },
    { id: 'right', kind: 'browser', label: 'Open the second site', action: 'open', url: { $arg: 'url_2' } },
    { id: 'record', kind: 'shell', label: 'Record both sites', run: 'printf "%s\\n%s\\n" "$OMB_ARG_URL" "$OMB_ARG_URL_2"', check: { says: 'Contains {url} and {url_2}', rule: { op: 'exists' } } },
    { id: 'summary', kind: 'ai', deterministic: false, label: 'Compare the sites', prompt: 'Compare {url} and {url_2}.' },
  ],
})

for (const { name, left, right } of [
  { name: 'swapped names', left: 'url_2', right: 'url' },
  { name: 'a reused name whose owner moves', left: 'url_2', right: 'destination' },
  { name: 'two fresh names', left: 'left', right: 'right' },
]) {
  test(`workflow inputs keep distinct values after ${name}`, async () => {
    const before = structuredClone(original)
    const chosen = applyChoices(original, { inputs: {
      url: { name: left, value: 'https://saved-alpha.example' },
      url_2: { name: right, value: 'https://saved-beta.example' },
    } })
    assert.equal(chosen.error, undefined)
    assert.deepEqual(chosen.steps[0].url, { $arg: left })
    assert.deepEqual(chosen.steps[1].url, { $arg: right })
    assert.equal(chosen.steps[2].run, `printf "%s\\n%s\\n" "$OMB_ARG_${left.toUpperCase()}" "$OMB_ARG_${right.toUpperCase()}"`)
    assert.equal(chosen.steps[2].check.says, `Contains {${left}} and {${right}}`)
    assert.equal(chosen.steps[3].prompt, `Compare {${left}} and {${right}}.`)
    assert.deepEqual(chosen.args, {
      [left]: { default: 'https://saved-alpha.example', label: 'First site' },
      [right]: { default: 'https://saved-beta.example', label: 'Second site' },
    })
    assert.equal(workflowSchema.safeParse(chosen).success, true)
    assert.deepEqual(original, before)

    const opened = []
    const result = await startRun({ name: 'compare-sites', botId: 'lead', threadId: 'comparison', sha256: 'fixture', workflow: chosen, args: {
      [left]: 'https://current-alpha.example', [right]: 'https://current-beta.example',
    } }, {
      exec: {
        browser: async ({ url }) => { opened.push(url); return { ok: true, output: url } },
        shell: async () => ({ ok: true, output: 'Both sites recorded' }),
      },
      events: { started() {}, ended() {} },
      save() {},
    })
    assert.deepEqual(opened, ['https://current-alpha.example', 'https://current-beta.example'])
    assert.equal(result.requiresInput.type, 'ai_step')
    assert.match(result.requiresInput.prompt, /Compare https:\/\/current-alpha\.example and https:\/\/current-beta\.example/)
  })
}

test('workflow choices reject duplicate final names', () => {
  assert.deepEqual(applyChoices(original, { inputs: { url: { name: 'target' }, url_2: { name: 'target' } } }), { error: 'There is already an input named target.' })
})

test('swapping workflow input names keeps their typed defaults', () => {
  const typed = workflowSchema.parse({ version: 1, summary: 'Keep typed inputs', args: { count: { default: 3 }, options: { default: { enabled: true } } }, steps: [
    { id: 'call', kind: 'app', app: 'fixture', tool: 'fixture', label: 'Use both inputs', args: { count: { $arg: 'count' }, options: { $arg: 'options' } } },
  ] })
  const chosen = applyChoices(typed, { inputs: { count: { name: 'options' }, options: { name: 'count' } } })
  assert.deepEqual(chosen.args, { options: { default: 3 }, count: { default: { enabled: true } } })
  assert.deepEqual(chosen.steps[0].args, { count: { $arg: 'options' }, options: { $arg: 'count' } })
})
