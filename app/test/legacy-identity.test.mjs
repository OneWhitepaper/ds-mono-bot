import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { parse } from 'yaml'
import { UUID } from 'builder-util-runtime'
import { APP_ID, configureIdentity, legacyLocations, LEGACY_PRODUCT_NAMES, mockKeychainArgs, PRODUCT_NAME, SOURCE_APP_ID } from '../src/legacy.mjs'

function fixture({ packaged = true, initialSwitches = [] } = {}) {
  const app = new EventEmitter()
  const appData = join(tmpdir(), 'momo-identity-fixture')
  const current = join(appData, PRODUCT_NAME)
  const paths = { appData, userData: current }
  const names = []
  const switches = [...initialSwitches]
  Object.assign(app, {
    isPackaged: packaged,
    getPath: name => paths[name],
    setPath: (name, value) => { paths[name] = value },
    setName: name => names.push(name),
    setAppUserModelId: id => { app.id = id },
    commandLine: { appendSwitch: name => switches.push(name), hasSwitch: name => switches.includes(name) },
  })
  return { app, paths, names, switches, current }
}

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`${platform}: MoMo retains its own shell and identity even when DS Bot is installed`, () => {
    const f = fixture()
    let created
    const actual = configureIdentity(f.app, { env: {}, platform, mkdir: path => { created = path }, exists: () => { throw new Error('must not inspect another shell') } })
    assert.deepEqual(actual, { userData: f.current, legacy: false })
    assert.equal(f.paths.sessionData, f.current)
    assert.equal(created, f.current)
    assert.deepEqual(f.names, [PRODUCT_NAME])
    if (platform === 'win32') assert.equal(f.app.id, APP_ID)
    f.app.emit('ready')
    assert.deepEqual(f.names, [PRODUCT_NAME])
  })
}

test('explicit development directories preserve the existing team shell', () => {
  const f = fixture({ packaged: false })
  const explicit = join(tmpdir(), 'momo-existing-dev-shell')
  const actual = configureIdentity(f.app, { env: { DS_BOT_SHELL_DATA: explicit }, platform: 'darwin', mkdir: () => {} })
  assert.equal(actual.userData, explicit)
  assert.equal(f.paths.sessionData, explicit)
  assert.deepEqual(f.switches, ['use-mock-keychain'])
})

test('Windows source launches use a separate taskbar group from the installer', () => {
  const f = fixture({ packaged: false })
  configureIdentity(f.app, { env: {}, platform: 'win32', mkdir: () => {} })
  assert.equal(f.app.id, SOURCE_APP_ID)
  assert.notEqual(f.app.id, APP_ID)
})

test('mock keychain is limited to explicitly isolated unpackaged macOS runs', () => {
  assert.deepEqual(mockKeychainArgs('darwin'), ['--use-mock-keychain'])
  assert.deepEqual(mockKeychainArgs('win32'), [])
  assert.deepEqual(mockKeychainArgs('linux'), [])
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const packaged of [false, true]) {
      const f = fixture({ packaged })
      configureIdentity(f.app, { env: { DS_BOT_SHELL_DATA: '/tmp/momo-shell' }, platform, mkdir: () => {} })
      assert.deepEqual(f.switches, platform === 'darwin' && !packaged ? ['use-mock-keychain'] : [])
    }
  }
  const f = fixture({ packaged: false, initialSwitches: ['use-mock-keychain'] })
  configureIdentity(f.app, { env: { DS_BOT_SHELL_DATA: '/tmp/momo-shell' }, platform: 'darwin', mkdir: () => {} })
  assert.deepEqual(f.switches, ['use-mock-keychain'])
  const standard = fixture({ packaged: false })
  configureIdentity(standard.app, { env: {}, platform: 'darwin', mkdir: () => {} })
  assert.deepEqual(standard.switches, [])
})

test('isolated account acceptance can explicitly use the native keychain without changing its folders', () => {
  const shell = '/tmp/.dsh-test-momo-native-keychain/shell'
  const native = fixture({ packaged: false })
  configureIdentity(native.app, { env: { DS_BOT_SHELL_DATA: shell, DS_BOT_NATIVE_KEYCHAIN: '1' }, platform: 'darwin', mkdir: () => {} })
  assert.deepEqual(native.switches, [])
  assert.equal(native.paths.userData, shell)
  assert.equal(native.paths.sessionData, shell)
  for (const value of [undefined, '', '0', 'true']) {
    const ordinary = fixture({ packaged: false })
    configureIdentity(ordinary.app, { env: { DS_BOT_SHELL_DATA: shell, DS_BOT_NATIVE_KEYCHAIN: value }, platform: 'darwin', mkdir: () => {} })
    assert.deepEqual(ordinary.switches, ['use-mock-keychain'])
  }
  const explicitMock = fixture({ packaged: false, initialSwitches: ['use-mock-keychain'] })
  configureIdentity(explicitMock.app, { env: { DS_BOT_SHELL_DATA: shell, DS_BOT_NATIVE_KEYCHAIN: '1' }, platform: 'darwin', mkdir: () => {} })
  assert.deepEqual(explicitMock.switches, ['use-mock-keychain'])
})

test('legacy discovery reads only location metadata and keeps configured team paths', () => {
  const appData = join(tmpdir(), 'momo-legacy-locations')
  const saved = { dataDir: join(tmpdir(), 'existing-team-data'), workspace: join(tmpdir(), 'existing-team-files'), cookie: 'not-copied' }
  const reads = []
  const result = legacyLocations(appData, { read: (file) => { reads.push(file); return JSON.stringify(saved) } })
  assert.deepEqual(result, { dataDir: saved.dataDir, workspace: saved.workspace })
  assert.deepEqual(reads, [join(appData, 'DS Bot', 'locations.json')])
})

test('legacy discovery falls back to DeepSeek Bot and ignores malformed locations', () => {
  const appData = join(tmpdir(), 'momo-legacy-locations')
  const dataDir = join(tmpdir(), 'old-team')
  const result = legacyLocations(appData, { read: file => {
    if (file === join(appData, LEGACY_PRODUCT_NAMES[0], 'locations.json')) return '{bad json'
    return JSON.stringify({ dataDir })
  } })
  assert.deepEqual(result, { dataDir, workspace: undefined })
  for (const invalid of [{ dataDir: 'relative' }, { dataDir, workspace: 17 }, { dataDir, workspace: 'relative' }, {}]) {
    assert.equal(legacyLocations(appData, { read: () => JSON.stringify(invalid) }), undefined)
  }
  assert.equal(legacyLocations(undefined), undefined)
})

for (const suffix of ['mac-arm64.zip', 'mac-x64.zip', 'linux-amd64.deb']) {
  test(`MoMo never publishes another product's installer alias: ${suffix}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'momo-release-'))
    try {
      const name = `MoMo-Bot-1.2.3-${suffix}`
      const source = join(root, name)
      writeFileSync(source, 'MoMo package')
      const result = spawnSync(process.execPath, ['scripts/legacy-release-assets.mjs', source], { cwd: new URL('../', import.meta.url), encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(readdirSync(root), [name])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

test('MoMo installer and Linux package do not replace DS Bot installations', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const namespace = UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3')
  const momo = config.nsis.guid ?? UUID.v5(config.appId, namespace)
  assert.equal(config.appId, APP_ID)
  assert.notEqual(momo, UUID.v5('io.github.fei2411.deepseekbot', namespace))
  assert.notEqual(momo, UUID.v5('io.github.fei2411.dsbot', namespace))
  assert.equal(config.deb?.fpm, undefined)
  assert.equal(config.linux.executableName, 'momobot')
})
