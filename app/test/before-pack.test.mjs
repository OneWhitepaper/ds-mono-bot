import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Arch } from 'electron-builder'
import { archProblem, beforePack as runBeforePack, officeRuntimeRequest } from '../scripts/before-pack.mjs'
import { runtimeTarget } from '../scripts/prepare-runtime.mjs'
import { prepareSayHand } from '../scripts/prepare-sayhand.mjs'

function beforePack(context, prepare, exists, options) {
  return runBeforePack(context, prepare, exists, {
    checkPlugin: async () => {}, distribute: async () => {}, prepareFlow: async () => {}, prepareSayHand: async () => {}, ...options,
  })
}

test('only Windows x64 builds prepare SayHand', async () => {
  const platforms = []
  const packager = { projectDir: 'app-dir', appInfo: { version: '1.0.0' } }
  for (const platform of ['win32', 'linux', 'darwin']) {
    await beforePack({ arch: Arch[process.arch], electronPlatformName: platform, packager }, async () => {}, () => true, {
      prepareSayHand: async () => { platforms.push(platform) },
      buildHelper: async () => ({ bundle: 'MoMo Computer Use.app' }),
      notarizeHelper: async () => {},
      env: { MOMO_NOTARY_PROFILE: 'momo-test' },
    })
  }
  assert.deepEqual(platforms, process.arch === 'x64' ? ['win32'] : [])
})

test('a bad SayHand cache and replacement leave the prepared runtime intact', async t => {
  const cache = mkdtempSync(join(tmpdir(), 'momo-sayhand-'))
  t.after(() => rmSync(cache, { recursive: true, force: true }))
  const output = join(cache, 'sayhand-x64')
  mkdirSync(output)
  writeFileSync(join(output, 'sayhand.exe'), 'previous')
  writeFileSync(join(cache, 'sayhand-0.2.0-windows-x64.zip'), 'incomplete')
  let downloads = 0
  await assert.rejects(prepareSayHand({
    cache, output,
    fetchImpl: async () => { downloads++; return new Response('invalid') },
  }), /SayHand release checksum mismatch/u)
  assert.equal(downloads, 1)
  assert.equal(readFileSync(join(output, 'sayhand.exe'), 'utf8'), 'previous')
})

test('a build for the architecture of this Node goes on', async () => {
  assert.equal(archProblem({ target: 'arm64', platform: 'darwin', host: 'arm64' }), undefined)
  assert.equal(archProblem({ target: 'x64', platform: 'win32', host: 'x64' }), undefined)
  const asked = []
  const packager = { projectDir: 'app-dir', appInfo: { version: '0.0.0' } }
  const helpers = []
  let flowBuilt = false
  await beforePack({ arch: Arch[process.arch], electronPlatformName: process.platform, packager }, async (request) => { asked.push(request) }, () => true, {
    prepareFlow: async () => { flowBuilt = true },
    buildHelper: async request => { helpers.push(request); return { bundle: 'MoMo Computer Use.app' } },
    notarizeHelper: async () => {},
    env: { MOMO_SKIP_NOTARIZATION: '1' },
  })
  assert.equal(asked.length, 1)
  assert.equal(flowBuilt, true)
  assert.equal(asked[0].target, runtimeTarget(process.platform, process.arch))
  assert.equal(asked[0].output, join('app-dir', 'build', 'runtime'))
  assert.deepEqual(helpers, process.platform === 'darwin' ? [{ platform: 'darwin', arch: process.arch, version: '0.0.0' }] : [])
  await assert.rejects(
    beforePack({ arch: Arch[process.arch], electronPlatformName: process.platform, packager }, async () => {}, () => false),
    /ui\/dist\/index\.html.*missing/,
  )
})

test('the mac package builds its own helper at the package version', async () => {
  const calls = []
  const packager = { projectDir: 'app-dir', appInfo: { version: '9.9.9' } }
  await beforePack(
    { arch: Arch[process.arch], electronPlatformName: 'darwin', packager },
    async request => { calls.push(['runtime', request.version]) },
    () => true,
    {
      buildHelper: async request => { calls.push(['helper', request]); return { bundle: '/MoMo Computer Use.app' } },
      notarizeHelper: async (...args) => { calls.push(['notarize', ...args]) },
      env: { MOMO_NOTARY_PROFILE: 'momo-test' },
    },
  )
  assert.deepEqual(calls, [
    ['helper', { platform: 'darwin', arch: process.arch, version: '9.9.9' }],
    ['notarize', '/MoMo Computer Use.app', { profile: 'momo-test' }],
    ['runtime', '9.9.9'],
  ])
})

test('a helper build failure prevents a mac package', async () => {
  await assert.rejects(beforePack(
    { arch: Arch[process.arch], electronPlatformName: 'darwin', packager: { projectDir: 'app-dir', appInfo: { version: '1.0.0' } } },
    async () => {},
    () => true,
    { buildHelper: async () => { throw new Error('The MoMo helper could not be signed') }, env: { MOMO_SKIP_NOTARIZATION: '1' } },
  ), /MoMo helper could not be signed/u)
})

test('other platforms do not build a mac helper', async () => {
  let helpers = 0
  await beforePack(
    { arch: Arch[process.arch], electronPlatformName: 'linux', packager: { projectDir: 'app-dir', appInfo: { version: '1.0.0' } } },
    async () => {},
    () => true,
    { buildHelper: async () => { helpers++ }, env: {} },
  )
  assert.equal(helpers, 0)
})

test('a failed helper notarization prevents distribution', async () => {
  await assert.rejects(beforePack(
    { arch: Arch[process.arch], electronPlatformName: 'darwin', packager: { projectDir: 'app-dir', appInfo: { version: '1.0.0' } } },
    async () => {},
    () => true,
    {
      buildHelper: async () => ({ bundle: '/MoMo Computer Use.app' }),
      notarizeHelper: async () => { throw new Error('Apple notarization is not configured') },
      env: { MOMO_NOTARY_PROFILE: 'momo-test' },
    },
  ), /Apple notarization is not configured/u)
})

test('an explicit local build opt-out skips helper notarization', async () => {
  let notarizations = 0
  await beforePack(
    { arch: Arch[process.arch], electronPlatformName: 'darwin', packager: { projectDir: 'app-dir', appInfo: { version: '1.0.0' } } },
    async () => {},
    () => true,
    {
      buildHelper: async () => ({ bundle: '/MoMo Computer Use.app' }),
      notarizeHelper: async () => { notarizations++ },
      env: { MOMO_SKIP_NOTARIZATION: '1' },
    },
  )
  assert.equal(notarizations, 0)
})

test('a build for another architecture stops and says where to build it', async () => {
  assert.equal(archProblem({ target: 'x64', platform: 'darwin', host: 'arm64' }),
    'This Node runs on arm64, so npm installed arm64 native modules, and an x64 app with them would not start. Install the dependencies and build on an Intel Mac, or under Rosetta with an x64 Node.')
  assert.match(archProblem({ target: 'arm64', platform: 'darwin', host: 'x64' }), /build on a Mac with Apple silicon\.$/)
  assert.match(archProblem({ target: 'x64', platform: 'win32', host: 'arm64' }), /build with an x64 Node\.$/)
  assert.match(archProblem({ target: 'universal', platform: 'darwin', host: 'arm64' }), /Build one app per architecture\./)
  const other = process.arch === 'x64' ? 'arm64' : 'x64'
  await assert.rejects(beforePack({ arch: Arch[other], electronPlatformName: process.platform }), new RegExp(`an ${other} app with them would not start`))
})

test('a requested universal build stops before packing either architecture', async () => {
  // electron-builder's MacPackager.doUniversalPack packs x64 then arm64: the hook sees a concrete
  // arch each time, and the universal request only shows in packager.packagerOptions.targets.
  const packager = { packagerOptions: { targets: new Map([[{ nodeName: 'darwin' }, new Map([[Arch.universal, ['dmg']]])]]) } }
  await assert.rejects(beforePack({ arch: Arch.x64, electronPlatformName: 'darwin', packager }), /Build one app per architecture\./)
  await assert.rejects(beforePack({ arch: Arch.arm64, electronPlatformName: 'darwin', packager }), /Build one app per architecture\./)
})

test('electron-builder runs the check before it packs', () => {
  assert.match(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'), /^beforePack: \.\/scripts\/before-pack\.mjs$/m)
})

test('the Office payload goes next to the asar for a platform the lock pins', () => {
  const request = officeRuntimeRequest({ arch: Arch.x64, electronPlatformName: 'win32', packager: { projectDir: 'app-dir', appInfo: { version: '9.9.9' } } })
  assert.equal(request.target, 'win-x64')
  assert.equal(request.version, '9.9.9')
  assert.equal(request.output, join('app-dir', 'build', 'runtime'))
  const arm = officeRuntimeRequest({ arch: Arch.arm64, electronPlatformName: 'win32', packager: { projectDir: 'app-dir' } })
  assert.equal(arm.target, 'win-arm64')
  assert.match(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'), /from: build\/runtime\/primary-runtime\r?\n\s+to: primary-runtime/u)
})


test('a stale plugin stops before helper signing or runtime preparation', async () => {
  let work = 0
  await assert.rejects(runBeforePack(
    { arch: Arch[process.arch], electronPlatformName: 'darwin', packager: { projectDir: 'app-dir', appInfo: { version: '1.0.0' } } },
    async () => { work++ },
    () => true,
    {
      checkPlugin: async path => { assert.equal(path, 'app-dir'); throw new Error('The installed ds-bot dependency is stale') },
      buildHelper: async () => { work++; return { bundle: '/MoMo Computer Use.app' } },
      notarizeHelper: async () => { work++ },
      env: { MOMO_NOTARY_PROFILE: 'momo-test' },
    },
  ), /ds-bot dependency is stale/u)
  assert.equal(work, 0)
})
