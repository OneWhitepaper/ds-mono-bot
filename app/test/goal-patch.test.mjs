import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { GOAL_PATCH_NAME, reconcileGoal } from '../src/goal-patch.mjs'

const upstreamPresets = fileURLToPath(new URL('presets/', import.meta.resolve('@deepseek-ai/dsh-web-app/package.json')))
const engineDir = fileURLToPath(new URL('../engine/', import.meta.url))
const rows = file => parseEntryYaml(readFileSync(file, 'utf8')).flatMap(patch => patch.insert ?? [])
const pluginsOf = entries => entries.flatMap(entry => [entry, ...pluginsOf(
  Array.isArray(entry.config) ? entry.config : entry.config?.plugins ?? [],
)])

test('built-in MoMo Agent presets preserve the pinned DSH Agent preset tools and settings', () => {
  const files = readdirSync(engineDir).filter(name => name.startsWith('preset-') && name.endsWith('.patch.yml'))
  assert.deepEqual(files.sort(), ['preset-chat', 'preset-cordis', 'preset-minimal', 'preset-ptc', 'preset-standard'].map(name => `${name}.patch.yml`))
  for (const file of files) {
    const desktop = rows(join(engineDir, file))
    const upstream = rows(join(upstreamPresets, file.slice('preset-'.length)))
    // MoMo exposes both options in shared settings, with quiet todo reminders
    // and explicit subagent interruption available in newly created sessions.
    for (const entry of pluginsOf(desktop)) {
      const expected = pluginsOf(upstream).find(row => row.id === entry.id)
      if (entry.id === 'tool-subagent-control') {
        assert.equal(entry.config.interrupt, true)
        expected.config = { ...expected.config, interrupt: true }
      } else if (entry.id === 'tool-todo') {
        assert.deepEqual(entry.config.reminder, { enabled: false })
        expected.config = { ...expected.config, reminder: { enabled: false } }
      }
    }
    if (file === 'preset-cordis.patch.yml') {
      const desktopPersona = desktop[0].config.plugins.find(row => row.id === 'persona')
      const upstreamPersona = upstream[0].config.plugins.find(row => row.id === 'persona')
      assert.match(desktopPersona.config.prefix, /You are a coding agent powered by the \{\{model\}\} model/u)
      assert.match(desktopPersona.config.prefix, /DSH Web frontend plugins \(`dsh\.client`\) are not mounted/u)
      assert.match(desktopPersona.config.prefix, /<DSH_HOME>\/ui-plugins\/|dsBot\.ui/u)
      desktopPersona.config.prefix = upstreamPersona.config.prefix
    }
    if (file === 'preset-chat.patch.yml') {
      const config = desktop[0].config
      assert.ok(config.name)
      assert.ok(config.description)
      assert.equal(config.plugins[0].config.prefix, 'You are a conversational assistant in MoMo bot.')
      delete config.name
      delete config.description
      config.plugins[0].config.prefix = upstream[0].config.plugins[0].config.prefix
    }
    // Retain the original group id for saved MoMo preset overrides.
    desktop[0].config.plugins = desktop[0].config.plugins.flatMap(row => row.id === 'delegation' ? row.config : [row])
    assert.deepEqual(desktop, upstream, file)
  }
})

test('desktop launch removes the retired overlay without touching profile settings', () => {
  const parent = mkdtempSync(join(tmpdir(), 'ds-bot-goal-patch-'))
  try {
    const file = join(parent, GOAL_PATCH_NAME)
    const settings = join(parent, 'other-profile.yml')
    writeFileSync(file, 'old goal overrides')
    writeFileSync(settings, 'other settings')
    const profile = { dir: join(parent, 'ds-bot') }
    assert.deepEqual(reconcileGoal(profile), [])
    assert.equal(existsSync(file), false)
    assert.equal(readFileSync(settings, 'utf8'), 'other settings')
    assert.deepEqual(reconcileGoal(profile), [])
  } finally { rmSync(parent, { recursive: true, force: true }) }
})
