import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FileMatcher, getMainFileMatchers, getNodeModuleFileMatcher } from 'app-builder-lib/out/fileMatcher.js'
import { getConfig } from 'app-builder-lib/out/util/config/config.js'
import { AppFileWalker } from 'app-builder-lib/out/util/AppFileWalker.js'
import { WinPackager } from 'electron-builder'
import { parse } from 'yaml'

test('packaged auto-updates use the MoMo distribution feed', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.deepEqual(config.publish, { provider: 'generic', url: 'https://download.agentera.com.cn/desktop/' })
})

const linkedPackagePath = (packages, location) => {
  let path = location
  while (packages[path]?.link === true) path = packages[path].resolved
  return path
}

const resolveLockedDependency = (packages, ownerPath, name) => {
  let owner = linkedPackagePath(packages, ownerPath)
  while (true) {
    const candidate = owner ? `${owner}/node_modules/${name}` : `node_modules/${name}`
    if (packages[candidate] !== undefined) return candidate
    if (!owner) return undefined
    owner = posix.dirname(owner)
    if (owner === '.') owner = ''
  }
}

const productionClosure = (packages) => {
  const root = packages['']
  const queue = []
  const visited = new Set()
  for (const name of Object.keys(root.dependencies ?? {})) {
    const path = resolveLockedDependency(packages, '', name)
    assert.ok(path !== undefined, `missing production dependency ${name}`)
    queue.push(path)
  }
  for (const name of Object.keys(root.optionalDependencies ?? {})) {
    const path = resolveLockedDependency(packages, '', name)
    if (path !== undefined) queue.push(path)
  }
  while (queue.length > 0) {
    const requestedPath = queue.pop()
    const path = linkedPackagePath(packages, requestedPath)
    if (visited.has(path)) continue
    visited.add(path)
    const entry = packages[path]
    assert.ok(entry !== undefined, `missing linked package ${path}`)
    for (const name of Object.keys(entry.dependencies ?? {})) {
      const dependency = resolveLockedDependency(packages, path, name)
      if (dependency === undefined && entry.optional) continue
      assert.ok(dependency !== undefined, `${path} is missing production dependency ${name}`)
      queue.push(dependency)
    }
    for (const name of Object.keys(entry.optionalDependencies ?? {})) {
      const dependency = resolveLockedDependency(packages, path, name)
      if (dependency !== undefined) queue.push(dependency)
    }
  }
  return visited
}

const peerOnlyPackages = (packages) => {
  const production = productionClosure(packages)
  return Object.entries(packages)
    .filter(([path, entry]) => path !== '' && entry.peer && !entry.dev && !entry.devOptional && !production.has(linkedPackagePath(packages, path)))
    .map(([path, entry]) => `${path.replace(/^.*node_modules\//u, '')}@${entry.version}`)
    .sort()
}

test('peer-only packages are excluded from the packaged production dependency graph', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(peerOnlyPackages(lock.packages), [], 'add these to "dependencies" in app/package.json')
})

test('the desktop production graph ships the same interpreter and parser as the plugin', () => {
  const { packages } = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const pluginLock = JSON.parse(readFileSync(new URL('../../ds-bot/package-lock.json', import.meta.url), 'utf8'))
  const plugin = resolveLockedDependency(packages, '', 'ds-bot')
  const interpreter = resolveLockedDependency(packages, plugin, 'psychoscript')
  assert.equal(packages[plugin].dependencies.psychoscript, pluginLock.packages[''].dependencies.psychoscript)
  assert.ok(interpreter, 'desktop is missing the workflow interpreter')
  const parser = resolveLockedDependency(packages, interpreter, 'acorn')
  const production = productionClosure(packages)
  for (const [path, name] of [[interpreter, 'psychoscript'], [parser, 'acorn']]) {
    const reference = pluginLock.packages[resolveLockedDependency(pluginLock.packages, name === 'acorn' ? 'node_modules/psychoscript' : '', name)]
    assert.ok(production.has(path), `${name} must be a production dependency`)
    assert.equal(packages[path].version, reference.version)
    assert.equal(packages[path].integrity, reference.integrity)
  }
})

test('the copied desktop plugin starts its shipped workflow worker', async () => {
  const path = new URL('../node_modules/ds-bot/src/host/workflows/script-runtime.js', import.meta.url)
  const { runScript } = await import(path)
  const result = await runScript({ source: 'let count = 0; for (const value of [1, 2, 3]) count += value; return count;' })
  assert.equal(result.status, 'done', JSON.stringify(result.error))
  assert.equal(result.output, 6)
})

test('peer-only check distinguishes packages also present in the production graph', () => {
  const packages = {
    '': { dependencies: { consumer: '1.0.0' } },
    'node_modules/consumer': { version: '1.0.0', peerDependencies: { runtime: '*' } },
    'node_modules/runtime': { version: '1.0.0', peer: true },
  }
  assert.deepEqual(peerOnlyPackages(packages), ['runtime@1.0.0'])

  packages[''].dependencies.runtime = '1.0.0'
  assert.deepEqual(peerOnlyPackages(packages), [])
})

test('production dependency check keeps missing required dependencies visible', () => {
  const packages = {
    '': { dependencies: { runtime: '1.0.0' } },
    'node_modules/runtime': { version: '1.0.0', dependencies: { native: '1.0.0' } },
  }
  assert.throws(() => peerOnlyPackages(packages), /missing production dependency native/u)
  packages['node_modules/runtime'].optional = true
  assert.deepEqual(peerOnlyPackages(packages), [])
})

test('production dependency check allows unavailable root optional packages but requires root dependencies', () => {
  const packages = { '': { optionalDependencies: { unavailable: '1.0.0' } } }
  assert.deepEqual(peerOnlyPackages(packages), [])
  packages[''].dependencies = { required: '1.0.0' }
  assert.throws(() => peerOnlyPackages(packages), /missing production dependency required/u)
})

test('sharp native modules and versioned libvips libraries are unpacked together', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const filter = new FileMatcher(root, root, value => value, config.asarUnpack).createFilter()
  const stat = { isDirectory: () => false }
  for (const file of [
    '@img/sharp-linux-x64/lib/sharp-linux-x64-0.35.5.node',
    '@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-linux-arm64/lib/sharp-linux-arm64.node',
    '@img/sharp-libvips-linux-arm64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-libvips-linuxmusl-x64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.7.dylib',
    '@img/sharp-win32-x64/lib/libvips-42.dll',
    'pnpm/bin/pnpm.cjs',
    'ds-bot/src/host/skills/ds-bot-maintenance/references/online-inspection.md',
    'ds-bot/src/host/skills/ds-bot-plugin-dev/references/capabilities-and-mcp.md',
    'ds-bot/src/host/skills/ds-bot-manual/SKILL.md',
    'ds-bot/src/host/skills/ds-bot-manual/references/settings.md',
  ]) assert.equal(filter(join(root, 'node_modules', file), stat), true, file)
  assert.equal(filter(join(root, 'node_modules/yaml/dist/index.js'), stat), false)
})

// The kit resolves its engine package and starts the program in it. Electron cannot start a
// program by a path inside the asar, so every file preview failed (#679).
test('the LibreOffice engine ships as plain files beside the asar, the kit inside it', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const stat = { isDirectory: () => false }
  const modules = getNodeModuleFileMatcher(root, root, value => value, {}, { config, debugLogger: { isEnabled: false } }).createFilter()
  const packed = file => modules(join(root, 'node_modules', file), { ...stat, moduleFullFilePath: join('node_modules', file) })
  for (const engine of ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'wasm']) {
    assert.equal(packed(`@deepseek-ai/libreoffice-kit-${engine}/package.json`), false, engine)
  }
  assert.equal(packed('@deepseek-ai/libreoffice-kit/lib/index.js'), true)
  assert.equal(packed('yaml/dist/index.js'), true)

  const beside = config.extraResources.find(set => set.to === 'node_modules/@deepseek-ai')
  const extra = new FileMatcher(join(root, beside.from), beside.to, value => value, beside.filter).createFilter()
  assert.equal(extra(join(root, beside.from, 'libreoffice-kit-win32-x64/bin/libreoffice-kit.exe'), stat), true)
  assert.equal(extra(join(root, beside.from, 'libreoffice-kit/lib/index.js'), stat), false)
})

// The Cua Driver SDK passes its DLL's path, derived from its own module, to Windows' loader,
// which cannot open a file inside the asar (#1025).
test('on Windows the Cua Driver SDK and its runtime ship as plain files beside the asar', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const stat = { isDirectory: () => false }
  const modules = getNodeModuleFileMatcher(root, root, value => value, config.win, { config, debugLogger: { isEnabled: false } }).createFilter()
  const packed = file => modules(join(root, 'node_modules', file), { ...stat, moduleFullFilePath: join('node_modules', file) })
  for (const file of ['@trycua/cua-driver/dist/native/node-runtime.js', '@trycua/cua-driver-win32-x64-msvc/cua_driver_sdk.dll', '@ubjs/node/index.js', '@ubjs/core/package.json']) {
    assert.equal(packed(file), false, file)
  }
  assert.equal(packed('@deepseek-ai/dsh-experimental-computer-use-cua-driver-native/lib/index.js'), true)
  for (const scope of ['@trycua', '@ubjs']) {
    const beside = config.win.extraResources.find(set => set.to === `node_modules/${scope}`)
    assert.equal(beside?.from, `node_modules/${scope}`, scope)
  }
})

// With only exclusions as plain patterns in win.files or mac.files electron-builder put `**/*` in
// front of them: the asar took all of app/, and the update build, which writes to another output
// folder, also took the first build's output and passed the 2 GB an NSIS installer can hold.
test('every platform packs only the listed app files, whatever the output folder', async () => {
  // No trailing separator: electron-builder adds its default patterns only for the app folder itself.
  const appDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const stat = { isDirectory: () => false }
  for (const output of ['dist-pack', 'dist-next']) {
    const config = await getConfig(appDir, null, { directories: { output } })
    for (const platform of ['win', 'mac', 'linux']) {
      const outDir = join(appDir, output)
      const packager = { info: { projectDir: appDir, buildResourcesDir: 'build', config, isPrepackedAppAsar: false, debugLogger: { isEnabled: false } } }
      const matchers = getMainFileMatchers(appDir, join(outDir, 'resources', 'app'), value => value, config[platform] ?? {}, packager, outDir, false)
      // The walker can prepend **/* even after getMainFileMatchers has returned.
      const filters = matchers.map(matcher => new AppFileWalker(matcher, packager).matcherFilter)
      const packed = file => filters.some(filter => filter(join(appDir, file), stat))
      const where = `${platform}, output ${output}`
      for (const matcher of matchers) assert.equal(matcher.patterns.includes('**/*'), false, `${where}: ${JSON.stringify(matcher.patterns)}`)
      for (const file of ['package.json', 'src/main.mjs', 'ui/dist/index.html', 'assets/icon.ico']) {
        assert.equal(packed(file), true, `${where}: ${file}`)
      }
      for (const file of [
        'test/package.test.mjs', 'scripts/dist.mjs', 'ui/src/main.js', 'native/README.md', 'flow/BUN-LICENSE.md',
        'vite.config.js', '.npmrc', '.toonflow/work/cache/bun.zip', 'build/runtime-cache/archive.tar.gz',
        'dist-pack/MoMo-Bot-0.4.7-win-x64.exe', 'dist-pack/win-unpacked/resources/app.asar',
        'dist-next/MoMo-Bot-0.4.8-win-x64.exe', 'dist-next/win-unpacked/resources/app.asar',
      ]) assert.equal(packed(file), false, `${where}: ${file}`)
    }
  }
})

test('the desktop installer bundles Flow and downloads Go separately', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const runtime = config.win.extraResources.find(set => set.to === 'sayhand')
  assert.equal(runtime, undefined)
  assert.deepEqual(config.extraResources.find(set => set.to === 'momo-flow'), { from: 'build/momo-flow', to: 'momo-flow' })
  assert.equal(config.extraResources.some(set => set.to === 'sayhand'), false)
  const shouldSign = WinPackager.prototype.shouldSignFile.bind({ platformSpecificBuildOptions: config.win })
  assert.deepEqual(config.win.signExts, ['!sayhand.exe', '!sayhand.com'])
  assert.equal(shouldSign(join('resources', 'sayhand', 'sayhand.exe'), true), false)
  assert.equal(shouldSign(join('resources', 'sayhand', 'sayhand.com'), true), false)
  assert.equal(shouldSign('MoMo bot.exe'), true)
  assert.equal(shouldSign(join('resources', 'momo-flow', 'bun.exe')), true)
})

test('the mac package ships only the separately signed MoMo helper', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const stat = { isDirectory: () => false }
  const modules = getNodeModuleFileMatcher(root, root, value => value, config.mac, { config, debugLogger: { isEnabled: false } }).createFilter()
  const packed = file => modules(join(root, 'node_modules', file), { ...stat, moduleFullFilePath: join('node_modules', file) })
  assert.equal(packed('@deepseek-ai/dsh-cua-macos/package.json'), false)
  assert.equal(packed('@deepseek-ai/dsh-cua-macos/DSH Computer Use.app/Contents/MacOS/dsh-cua-native'), false)
  assert.equal(packed('@deepseek-ai/dsh-cua/lib/index.js'), true)
  const helper = config.mac.extraResources.find(set => set.to === 'momo-computer-use/MoMo Computer Use.app')
  assert.equal(helper?.from, 'build/momo-computer-use/MoMo Computer Use.app')
  const ignored = path => config.mac.signIgnore.some(pattern => new RegExp(pattern).test(path))
  const bundle = '/MoMo bot.app/Contents/Resources/momo-computer-use/MoMo Computer Use.app'
  assert.equal(ignored(bundle), true)
  assert.equal(ignored(`${bundle}/Contents/MacOS/momo-computer-use`), true)
  assert.equal(ignored('/MoMo bot.app/Contents/MacOS/MoMo bot'), false)
  assert.equal(config.mac.forceCodeSigning, true)
  assert.equal(config.mac.hardenedRuntime, true)
  assert.equal(config.mac.sign, './scripts/sign-macos.mjs')
  assert.equal(config.mac.identity, undefined)
  assert.equal(config.afterSign, './scripts/notarize-macos.mjs')
})

test('development startup builds the signed MoMo helper', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(scripts['build:computer-helper'], 'node scripts/build-computer-helper.mjs')
  assert.match(scripts.prestart, /npm run build:computer-helper/u)
})

test('development startup builds and synchronizes the local host plugin before building the frontend', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(scripts.prestart, /^npm --prefix \.\.\/ds-bot run build && node scripts\/check-local-plugin\.mjs --refresh && npm run build/u)
})

test('Linux leaves the Host and its dependencies readable by plain Node', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.equal(config.linux.asar, false)
  assert.notEqual(config.mac.asar, false)
  assert.notEqual(config.win.asar, false)
})

// A release is tagged with the version of ds-bot, and the installed apps compare their own
// version with the one in the release's latest.yml.
test('the app has the version of ds-bot', () => {
  const version = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8')).version
  assert.equal(version('../package.json'), version('../../ds-bot/package.json'))
})

// Tool processes (bash, scripts a Bot runs) connect to devices on the local network;
// macOS blocks them outright when Info.plist has no NSLocalNetworkUsageDescription.
test('the mac package asks macOS for local network access', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.equal(typeof config.mac?.extendInfo?.NSLocalNetworkUsageDescription, 'string')
  assert.notEqual(config.mac.extendInfo.NSLocalNetworkUsageDescription.trim(), '')
})


test('the mac package identifies MoMo bot and dictation in the system microphone prompt', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.match(config.mac?.extendInfo?.NSMicrophoneUsageDescription ?? '', /MoMo bot.*microphone.*dictate/u)
})
