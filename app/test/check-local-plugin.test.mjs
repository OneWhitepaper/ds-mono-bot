import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkLocalPlugin } from '../scripts/check-local-plugin.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'momo-local-plugin-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const app = join(root, 'app')
  const source = join(root, 'ds-bot')
  const installed = join(app, 'node_modules', 'ds-bot')
  mkdirSync(join(source, 'src', 'host'), { recursive: true })
  mkdirSync(join(app, 'node_modules'), { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'ds-bot': 'file:../ds-bot' } }))
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'ds-bot', version: '1.0.0', files: ['index.js', 'src/host/'] }))
  writeFileSync(join(source, 'index.js'), 'export const current = true\n')
  writeFileSync(join(source, 'src', 'host', 'provider.js'), 'export const provider = "MoMo"\n')
  cpSync(source, installed, { recursive: true })
  return { app, source, installed }
}

test('packaging compares shipped plugin content while ignoring unpublished development files', async t => {
  const { app, source } = fixture(t)
  mkdirSync(join(source, 'test'))
  writeFileSync(join(source, 'test', 'new.test.js'), 'unpublished development file')
  await checkLocalPlugin(app)
  writeFileSync(join(source, 'src', 'host', 'provider.js'), 'export const provider = "MoMo Computer Use"\n')
  await assert.rejects(checkLocalPlugin(app), /stale \(src\/host\/provider\.js\).*npm install/u)
})

test('new and removed runtime modules cannot be silently packaged from an old local copy', async t => {
  const { app, source, installed } = fixture(t)
  const module = join('src', 'host', 'new-helper.js')
  writeFileSync(join(source, module), 'export const helper = true\n')
  await assert.rejects(checkLocalPlugin(app), /stale \(src\/host\/new-helper\.js\)/u)
  cpSync(join(source, module), join(installed, module))
  await checkLocalPlugin(app)
  rmSync(join(source, module))
  await assert.rejects(checkLocalPlugin(app), /stale \(src\/host\/new-helper\.js\)/u)
})

test('missing local dependencies fail with the refresh command before packaging', async t => {
  const { app, installed } = fixture(t)
  rmSync(installed, { recursive: true })
  await assert.rejects(checkLocalPlugin(app), /Could not verify.*npm install/u)
})

test('failed packaging waits for the other package-file probe to finish', async t => {
  const { app, source, installed } = fixture(t)
  const npm = join(source, 'mock-npm.mjs')
  const finished = join(source, 'pack-finished')
  writeFileSync(npm, `
    import { writeFileSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    await setTimeout(100)
    writeFileSync('pack-finished', 'done')
    process.stdout.write(JSON.stringify([{ files: [] }]))
  `)
  rmSync(installed, { recursive: true })
  const originalNpm = process.env.npm_execpath
  process.env.npm_execpath = npm
  let finishedOnFailure
  try {
    await assert.rejects(checkLocalPlugin(app), error => {
      finishedOnFailure = existsSync(finished)
      return /Could not verify.*npm install/u.test(error.message)
    })
  } finally {
    if (originalNpm === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = originalNpm
    // A failing implementation leaves the source probe alive; let it exit before cleanup.
    for (let tries = 0; tries < 500 && !existsSync(finished); tries += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  assert.equal(finishedOnFailure, true, 'reporting failure must leave no package probe using the source directory')
})

test('copied CLI executable bits must match the source package', { skip: process.platform === 'win32' }, async t => {
  const { app, source } = fixture(t)
  chmodSync(join(source, 'index.js'), 0o755)
  await assert.rejects(checkLocalPlugin(app), /stale \(index\.js\)/u)
})
