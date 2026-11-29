import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { codeSigningIgnore, signMacApp } from '../scripts/sign-macos.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'momo-sign-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return (name, content) => {
    const path = join(root, name)
    mkdirSync(join(path, '..'), { recursive: true })
    if (content === undefined) mkdirSync(path)
    else writeFileSync(path, content)
    return path
  }
}

test('all thin and universal Mach-O formats are signed regardless of filename', t => {
  const file = fixture(t)
  const ignore = codeSigningIgnore()
  for (const magic of ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']) {
    assert.equal(ignore(file(`resources/${magic}.pak`, Buffer.from(magic, 'hex'))), false, magic)
  }
  for (const name of ['bin/python3', 'numpy/.dylibs/libopenblas.dylib', 'lib/python/site-packages/module.so', 'node_modules/addon.node']) {
    assert.equal(ignore(file(name, Buffer.from('cffaedfe00000000', 'hex'))), false, name)
  }
})

test('static binary resources are sealed by their parent bundles', t => {
  const file = fixture(t)
  const ignore = codeSigningIgnore()
  for (const name of ['locales/zh-CN.pak', 'app.asar', 'tzdata/Africa/Abidjan', 'assets/cat.png', 'bin/python-script']) {
    assert.equal(ignore(file(name, Buffer.from([0x54, 0x5a, 0, 0, 0, 0, 0]))), true, name)
  }
  assert.equal(ignore(file('empty', '')), true)
  assert.equal(ignore(file('MoMo bot.app')), false)
  assert.equal(ignore(file('Electron Framework.framework')), false)
})

test('existing exclusions and explicitly requested binaries keep their signing policy', t => {
  const file = fixture(t)
  const helper = file('MoMo Computer Use.app')
  const explicit = file('explicit-script', '#!/bin/sh\n')
  const ignore = codeSigningIgnore({ ignore: path => path.startsWith(helper), binaries: [explicit] })
  assert.equal(ignore(helper), true)
  assert.equal(ignore(`${helper}/Contents/MacOS/momo-computer-use`), true)
  assert.equal(ignore(explicit), false)
  assert.equal(codeSigningIgnore({ ignore: [/Computer Use\.app/] })(helper), true)
})

test('the custom hook preserves the builder identity, entitlements and strict verification', async () => {
  const options = {
    app: '/fixture/MoMo bot.app', identity: 'certificate-sha', strictVerify: true,
    platform: 'darwin', keychain: '/fixture/keychain', optionsForFile: () => ({ hardenedRuntime: true }),
    ignore: () => false,
  }
  let received
  await signMacApp(options, async value => { received = value })
  assert.deepEqual({ ...received, ignore: options.ignore }, options)
  assert.equal(typeof received.ignore, 'function')
  assert.throws(() => received.ignore('/missing/resource'), /ENOENT/u)
})
