import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkLocalPlugin, refreshLocalPlugin } from '../scripts/check-local-plugin.mjs'

function installFixture(app) {
  const args = ['install', '--install-links', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']
  const npm = process.env.npm_execpath
  execFileSync(npm ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm', npm ? [npm, ...args] : args, {
    cwd: app,
    shell: !npm && process.platform === 'win32',
    stdio: 'pipe',
  })
}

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
  await assert.rejects(checkLocalPlugin(app), /stale \(src\/host\/provider\.js\).*--refresh/u)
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
  await assert.rejects(checkLocalPlugin(app), /Could not verify.*--refresh/u)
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
      return /Could not verify.*--refresh/u.test(error.message)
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

test('npm-installed CLI shebang normalization keeps the copied plugin current while body changes remain stale', async t => {
  const { app, source, installed } = fixture(t)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  manifest.bin = { 'momo-fixture': './bin/cli.mjs' }
  manifest.files.push('bin/')
  writeFileSync(join(source, 'package.json'), JSON.stringify(manifest))
  mkdirSync(join(source, 'bin'))
  const content = '#!/usr/bin/env node\r\nconsole.log("MoMo fixture")\r\n'
  writeFileSync(join(source, 'bin', 'cli.mjs'), content)
  chmodSync(join(source, 'bin', 'cli.mjs'), 0o755)
  rmSync(installed, { recursive: true, force: true })
  const args = ['install', '--install-links', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']
  const npm = process.env.npm_execpath
  execFileSync(npm ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm', npm ? [npm, ...args] : args, {
    cwd: app,
    shell: !npm && process.platform === 'win32',
    stdio: 'pipe',
  })
  assert.equal(readFileSync(join(installed, 'bin', 'cli.mjs'), 'utf8'), '#!/usr/bin/env node\nconsole.log("MoMo fixture")\r\n')
  await checkLocalPlugin(app)

  for (const stale of [
    '#!/usr/bin/env node\nconsole.log("MoMo fixture")\n',
    '#!/usr/bin/env node\nconsole.log("changed fixture")\r\n',
  ]) {
    writeFileSync(join(installed, 'bin', 'cli.mjs'), stale)
    await assert.rejects(checkLocalPlugin(app), /stale \(bin\/cli\.mjs\)/u)
  }
})

test('shebang normalization is not accepted for files outside the declared package bins', async t => {
  const { app, source, installed } = fixture(t)
  writeFileSync(join(source, 'index.js'), '#!/usr/bin/env node\r\nexport const current = true\r\n')
  writeFileSync(join(installed, 'index.js'), '#!/usr/bin/env node\nexport const current = true\r\n')
  await assert.rejects(checkLocalPlugin(app), /stale \(index\.js\)/u)
})

test('development preparation refreshes changed, new and removed host files without changing manifests', async t => {
  const { app, source, installed } = fixture(t)
  const manifestFile = join(app, 'package.json')
  const manifest = readFileSync(manifestFile)
  rmSync(installed, { recursive: true })
  installFixture(app)
  const lockFile = join(app, 'package-lock.json')
  const hiddenLockFile = join(app, 'node_modules', '.package-lock.json')
  const lock = readFileSync(lockFile)
  const hiddenLock = readFileSync(hiddenLockFile)
  mkdirSync(join(installed, 'node_modules', 'nested-fixture'), { recursive: true })
  writeFileSync(join(installed, 'node_modules', 'nested-fixture', 'index.js'), 'module.exports = "preserved"\n')
  mkdirSync(join(app, 'node_modules', 'unrelated-fixture'))
  writeFileSync(join(app, 'node_modules', 'unrelated-fixture', 'index.js'), 'module.exports = "untouched"\n')
  const pluginManifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  pluginManifest.type = 'module'
  pluginManifest.main = 'index.js'
  pluginManifest.dsh = { bundle: { patch: './src/host/fixture.patch.yml' } }
  writeFileSync(join(source, 'package.json'), JSON.stringify(pluginManifest))
  writeFileSync(join(source, 'src', 'host', 'fixture.patch.yml'), '- insert:\n    - id: fixture\n      name: ds-bot\n')
  writeFileSync(join(source, 'index.js'), `export const name = 'momo-plugin-fixture'\nexport function apply(ctx) { ctx.provide('momoFixture'); ctx.momoFixture = { revision: 'current', root: import.meta.url } }\n`)
  writeFileSync(join(installed, 'src', 'host', 'removed-helper.js'), 'export const old = true\n')
  writeFileSync(join(source, 'src', 'host', 'provider.js'), 'export const provider = "current MoMo"\n')
  writeFileSync(join(source, 'src', 'host', 'new-helper.js'), 'export const current = true\n')
  const script = fileURLToPath(new URL('../scripts/check-local-plugin.mjs', import.meta.url))
  execFileSync(process.execPath, [script, '--refresh', app], { encoding: 'utf8', stdio: 'pipe' })
  assert.deepEqual(readFileSync(join(installed, 'src', 'host', 'provider.js')), readFileSync(join(source, 'src', 'host', 'provider.js')))
  assert.ok(existsSync(join(installed, 'src', 'host', 'new-helper.js')))
  assert.equal(existsSync(join(installed, 'src', 'host', 'removed-helper.js')), false)
  assert.deepEqual(readFileSync(manifestFile), manifest)
  assert.deepEqual(readFileSync(lockFile), lock)
  assert.deepEqual(readFileSync(hiddenLockFile), hiddenLock)
  assert.equal(readFileSync(join(installed, 'node_modules', 'nested-fixture', 'index.js'), 'utf8'), 'module.exports = "preserved"\n')
  assert.equal(readFileSync(join(app, 'node_modules', 'unrelated-fixture', 'index.js'), 'utf8'), 'module.exports = "untouched"\n')
  await checkLocalPlugin(app)
  const home = join(app, 'fixture-home')
  const code = `
    import { join } from 'node:path'
    import { initProfile, loadProfileDirectory, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
    import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
    import { runProfile } from '@deepseek-ai/dsh/profile-boot'
    const app = process.argv[1]
    const home = process.env.DSH_HOME
    const profileDir = resolveProfileDir('momo-fixture', home)
    initProfile(profileDir, ['ds-bot'])
    const installAnchor = join(app, 'package.json')
    const profile = loadProfileDirectory('dsh', profileDir, installAnchor)
    const { ctx } = await runProfile({ environment: createLaunchEnvironmentSnapshot([]), profile: 'momo-fixture', resolvedProfile: { profile, installAnchor }, patchFiles: [], args: ['--no-open'] })
    const actual = ctx.get('momoFixture')
    await ctx.fiber.dispose()
    if (!actual) throw new Error('The refreshed local plugin did not mount')
    process.stdout.write('MOMO_PLUGIN_FIXTURE=' + JSON.stringify(actual) + '\\n')
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', code, app], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
  })
  const booted = JSON.parse(output.split('\n').find(line => line.startsWith('MOMO_PLUGIN_FIXTURE=')).slice('MOMO_PLUGIN_FIXTURE='.length))
  assert.equal(booted.revision, 'current')
  // The loader reports the file by its canonical name. On Windows the temporary folder can be given
  // by its short name (RUNNER~1), which only the native realpath expands to that canonical name.
  assert.equal(booted.root, pathToFileURL(realpathSync.native(join(installed, 'index.js'))).href)
})

test('matching plugin files still require the installed interpreter and its pinned parser', async t => {
  const { app, source, installed } = fixture(t)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  manifest.dependencies = { psychoscript: '0.12.0' }
  for (const directory of [source, installed]) writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
  await assert.rejects(refreshLocalPlugin(app), /psychoscript.*npm ci/u)
  const interpreter = join(app, 'node_modules', 'psychoscript')
  const parser = join(interpreter, 'node_modules', 'acorn')
  mkdirSync(parser, { recursive: true })
  writeFileSync(join(interpreter, 'package.json'), JSON.stringify({ version: '0.12.0', dependencies: { acorn: '8.16.0' } }))
  writeFileSync(join(interpreter, 'index.js'), '')
  writeFileSync(join(parser, 'package.json'), JSON.stringify({ version: '8.19.0' }))
  writeFileSync(join(parser, 'index.js'), '')
  await assert.rejects(checkLocalPlugin(app), /acorn.*npm ci/u)
  writeFileSync(join(parser, 'package.json'), JSON.stringify({ version: '8.16.0' }))
  assert.equal(await refreshLocalPlugin(app), false)
})

test('refresh refuses dependency and CLI declaration changes without modifying the installed package', async t => {
  const { app, source, installed } = fixture(t)
  const original = readFileSync(join(installed, 'package.json'))
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bin']) {
    const changed = JSON.parse(original)
    changed[field] = { changed: '1.0.0' }
    writeFileSync(join(source, 'package.json'), JSON.stringify(changed))
    await assert.rejects(refreshLocalPlugin(app), /Run `npm ci`/u)
    assert.deepEqual(readFileSync(join(installed, 'package.json')), original)
  }
})

test('archive preparation failure preserves the installed plugin and removes staging files', async t => {
  const { app, source, installed } = fixture(t)
  writeFileSync(join(source, 'src', 'host', 'provider.js'), 'export const provider = "current"\n')
  const npm = join(source, 'mock-npm.mjs')
  writeFileSync(npm, `
    if (process.argv.includes('--dry-run')) {
      process.stdout.write(JSON.stringify([{ files: [{ path: 'src/host/provider.js', mode: 420 }] }]))
    } else { throw new Error('fixture archive failure') }
  `)
  const originalNpm = process.env.npm_execpath
  process.env.npm_execpath = npm
  try {
    await assert.rejects(refreshLocalPlugin(app), /fixture archive failure/u)
  } finally {
    if (originalNpm === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = originalNpm
  }
  assert.equal(readFileSync(join(installed, 'src', 'host', 'provider.js'), 'utf8'), 'export const provider = "MoMo"\n')
  const { readdirSync } = await import('node:fs')
  assert.deepEqual(readdirSync(join(app, 'node_modules')), ['ds-bot'])
})

test('failed final parity restores the complete previous plugin after an atomic replacement', async t => {
  const { app, source, installed } = fixture(t)
  const provider = join('src', 'host', 'provider.js')
  writeFileSync(join(source, provider), 'export const provider = "current"\n')
  mkdirSync(join(installed, 'node_modules', 'nested-fixture'), { recursive: true })
  writeFileSync(join(installed, 'node_modules', 'nested-fixture', 'index.js'), 'preserved nested dependency')
  const npm = join(source, 'mock-npm.mjs')
  const actualNpm = process.env.npm_execpath
  const command = actualNpm ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm'
  writeFileSync(npm, `
    import { execFileSync } from 'node:child_process'
    import { existsSync, realpathSync, writeFileSync } from 'node:fs'
    const source = ${JSON.stringify(source)}
    const installed = ${JSON.stringify(installed)}
    const args = process.argv.slice(2)
    const prepared = ${JSON.stringify(join(source, 'archive-prepared'))}
    if (!args.includes('--dry-run')) writeFileSync(prepared, 'yes')
    if (args.includes('--dry-run') && realpathSync(process.cwd()) === realpathSync(installed) && existsSync(prepared)) {
      writeFileSync(${JSON.stringify(join(installed, provider))}, 'changed during final parity')
    }
    process.stdout.write(execFileSync(${JSON.stringify(command)}, ${JSON.stringify(actualNpm ? [actualNpm] : [])}.concat(args), { cwd: process.cwd(), encoding: 'utf8', shell: ${JSON.stringify(!actualNpm && process.platform === 'win32')} }))
  `)
  process.env.npm_execpath = npm
  try {
    await assert.rejects(refreshLocalPlugin(app), /stale.*provider/u)
  } finally {
    if (actualNpm === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = actualNpm
  }
  assert.equal(readFileSync(join(installed, provider), 'utf8'), 'export const provider = "MoMo"\n')
  assert.equal(readFileSync(join(installed, 'node_modules', 'nested-fixture', 'index.js'), 'utf8'), 'preserved nested dependency')
  const { readdirSync } = await import('node:fs')
  assert.deepEqual(readdirSync(join(app, 'node_modules')), ['ds-bot'])
})
