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

test('built-in MoMo Agent presets preserve the pinned DSH Agent preset tools and settings', () => {
  const files = readdirSync(engineDir).filter(name => name.startsWith('preset-') && name.endsWith('.patch.yml'))
  assert.deepEqual(files.sort(), ['preset-cordis', 'preset-minimal', 'preset-ptc', 'preset-standard'].map(name => `${name}.patch.yml`))
  for (const file of files) {
    assert.deepEqual(rows(join(engineDir, file)), rows(join(upstreamPresets, file.slice('preset-'.length))), file)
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
