import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { app, paths } from './helpers/fake-electron.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()
const { chooseLocations, defaultPlaces } = await import('../src/first-run.mjs')
const saved = join(paths.userData, 'locations.json')
const legacy = join(app.getPath('appData'), 'DS Bot', 'locations.json')
const homeBefore = process.env.DS_BOT_HOME
const shellBefore = process.env.DS_BOT_SHELL_DATA

beforeEach(() => {
  delete process.env.DS_BOT_HOME
  delete process.env.DS_BOT_SHELL_DATA
  rmSync(saved, { force: true })
  rmSync(app.getPath('appData'), { recursive: true, force: true })
  rmSync(join(paths.root, '.momo-bot'), { recursive: true, force: true })
})

after(() => {
  if (homeBefore === undefined) delete process.env.DS_BOT_HOME
  else process.env.DS_BOT_HOME = homeBefore
  if (shellBefore === undefined) delete process.env.DS_BOT_SHELL_DATA
  else process.env.DS_BOT_SHELL_DATA = shellBefore
  rmSync(paths.root, { recursive: true, force: true })
})

const oldPlaces = () => {
  const value = { dataDir: join(paths.root, 'existing-team-data'), workspace: join(paths.root, 'existing-team-files') }
  mkdirSync(join(app.getPath('appData'), 'DS Bot'), { recursive: true })
  writeFileSync(legacy, JSON.stringify(value))
  return value
}

test('new installations use MoMo defaults', () => {
  assert.deepEqual(defaultPlaces(), { dataDir: join(homedir(), '.momo-bot'), workspace: join(homedir(), 'MoMo bot') })
})

test('the first MoMo launch retains an existing team using read-only legacy metadata', () => {
  const previous = oldPlaces()
  const original = readFileSync(legacy, 'utf8')
  assert.deepEqual(chooseLocations({ home: paths.root }), previous)
  assert.equal(readFileSync(legacy, 'utf8'), original)
  const current = JSON.parse(readFileSync(saved, 'utf8'))
  assert.equal(current.dataDir, previous.dataDir)
  assert.equal(current.workspace, previous.workspace)
  assert.notEqual(paths.userData, join(app.getPath('appData'), 'DS Bot'))
})

test('MoMo saved locations take precedence over legacy metadata', () => {
  oldPlaces()
  const own = { dataDir: join(paths.root, 'momo-team'), workspace: join(paths.root, 'momo-files') }
  writeFileSync(saved, JSON.stringify(own))
  assert.deepEqual(chooseLocations({ home: paths.root }), { ...own, freeAtStart: undefined })
})

test('an explicit development home never imports installed app locations', () => {
  oldPlaces()
  process.env.DS_BOT_HOME = join(paths.root, 'explicit-data')
  assert.deepEqual(chooseLocations({ home: paths.root }), { dataDir: process.env.DS_BOT_HOME, workspace: process.env.DS_BOT_WORKSPACE || undefined })
})


test('a retained MoMo default team takes precedence when only its shell metadata was removed', () => {
  oldPlaces()
  const own = { dataDir: join(paths.root, '.momo-bot'), workspace: join(paths.root, 'MoMo bot') }
  mkdirSync(join(own.dataDir, 'bot'), { recursive: true })
  const teamFile = join(own.dataDir, 'bot', 'state.json')
  const team = JSON.stringify({ bots: { momo: { id: 'momo', name: 'MoMo' } }, rooms: {} })
  writeFileSync(teamFile, team)
  const oldMetadata = readFileSync(legacy, 'utf8')
  assert.deepEqual(chooseLocations({ home: paths.root }), own)
  const stored = JSON.parse(readFileSync(saved, 'utf8'))
  assert.equal(stored.dataDir, own.dataDir)
  assert.equal(stored.workspace, own.workspace)
  assert.equal(readFileSync(teamFile, 'utf8'), team)
  assert.equal(readFileSync(legacy, 'utf8'), oldMetadata)
})

test('an empty MoMo default folder does not hide a legacy team', () => {
  const previous = oldPlaces()
  mkdirSync(join(paths.root, '.momo-bot'), { recursive: true })
  assert.deepEqual(chooseLocations({ home: paths.root }), previous)
})
