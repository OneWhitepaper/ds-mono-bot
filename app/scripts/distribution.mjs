import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogPath, defaultOrigin, trustConfig, verifyCatalog } from '../src/distribution/catalog.mjs'
import { componentVersion, extractComponent, fileHash, inventory, readJson, saveJson } from '../src/distribution/files.mjs'
import { parseVersion } from '../src/update-feed-helpers.mjs'
import { sayHandExecutable } from '../src/sayhand-release.mjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const packages = join(app, '.build/component-packages')
const site = join(app, '.build/distribution')
const desktop = (await readJson(join(app, 'package.json'))).version
let localPreviewKey

export function signCatalog(artifacts, privateKey) {
  const payload = JSON.stringify({ schema: 1, artifacts })
  const signature = sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return { payload, signature: signature.toString('base64') }
}

export function publicConfig(privateKey, origin = defaultOrigin) {
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64')
  return { publicKey, origin }
}

const buildNumber = (env = process.env) => Number(env.GITHUB_RUN_ID || Date.now())

function componentConfig(artifacts, build) {
  const { version, tree, unpacked } = artifacts.find(entry => entry.id === 'momo-flow')
  return { bundledFlow: { version, tree, unpacked, build }, goExecutable: artifacts.find(entry => entry.id === 'momo-go')?.goExecutable }
}

async function bundle(id, root, output) {
  const { create } = await import('tar')
  const { isSayHandRelease } = await import('./prepare-sayhand.mjs')
  const version = await componentVersion(id, root)
  if (!version || (id === 'momo-go' && !await isSayHandRelease(root))) throw new Error('Invalid ' + id + ' build')
  const { tree, unpacked } = await inventory(root)
  const platform = process.platform
  const arch = process.arch
  const name = [id, version, platform, arch, tree.slice(0, 16)].join('-') + '.tgz'
  const archive = join(output, name)
  await create({ file: archive, cwd: root, gzip: { level: 6 }, portable: true, noMtime: true },
    (await readdir(root)).sort())
  const entry = {
    id, version, platform, arch, tree, unpacked,
    ...(id === 'momo-go' ? { goExecutable: await sayHandExecutable(root) } : {}),
    sha256: await fileHash(archive), size: (await stat(archive)).size,
    path: '/components/' + id + '/' + version + '/' + name,
  }
  const check = await mkdtemp(join(output, 'check-'))
  try { await extractComponent(archive, check, entry) } finally {
    await rm(check, { recursive: true, force: true, maxRetries: 3 })
  }
  console.log(id, version, platform, arch, entry.size, 'bytes, extracted and verified')
  return entry
}

export async function bundleComponents(output = packages) {
  await mkdir(output, { recursive: true })
  const artifacts = [await bundle('momo-flow', join(app, 'build/momo-flow'), output)]
  if (process.platform === 'win32' && process.arch === 'x64') {
    artifacts.push(await bundle('momo-go', join(app, 'build/sayhand-x64'), output))
  }
  await saveJson(join(output, 'components.json'), { desktop, artifacts })
  return artifacts
}

function baseEntry(version, channel, build, notes) {
  return {
    minDesktop: version, build, channel, notes, publishedAt: new Date().toISOString(),
  }
}

export async function desktopEntry(file, platform, arch, version, metadata) {
  const name = basename(file)
  if (!installerNames(platform, arch, version).includes(name)) {
    throw new Error('Unexpected desktop filename')
  }
  return {
    ...metadata, id: 'desktop', version, minDesktop: '0.4.5', platform, arch,
    size: (await stat(file)).size, sha256: await fileHash(file), sha512: await fileHash(file, 'sha512'),
    path: '/desktop/' + metadata.channel + '/' + version + '/' + metadata.build + '/' + name,
  }
}

function installerNames(platform, arch, version) {
  const prefix = 'MoMo-Bot-' + version + '-'
  if (platform === 'win32') return [prefix + 'win-' + arch + '.exe']
  if (platform === 'darwin') return [prefix + 'mac-' + arch + '.zip']
  if (platform !== 'linux') throw new Error('Unsupported platform')
  return [
    prefix + 'linux-' + (arch === 'x64' ? 'x86_64' : arch) + '.AppImage',
    prefix + 'linux-' + (arch === 'x64' ? 'amd64' : arch) + '.deb',
  ]
}

async function copyVerified(file, directory, entry) {
  const target = join(directory, entry.path)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(file, target)
  if (await fileHash(target) !== entry.sha256) throw new Error('Artifact verification failed: ' + basename(target))
}

export async function renderSite(directory, config) {
  const source = await readFile(join(app, '../website/index.html'), 'utf8')
  const marker = '<script id="distribution" type="application/json">'
  const start = source.indexOf(marker) + marker.length
  const end = source.indexOf('</script>', start)
  if (start < marker.length || end < start) throw new Error('Missing website distribution config')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'index.html'), source.slice(0, start) +
    JSON.stringify({ origin: config.origin, publicKey: config.publicKey }) + source.slice(end))
}

// The preview key exists only in this process. The client and website receive
// the public part. A production signing job never runs the application builds.
export async function preview({
  input = packages, directory = site, origin = 'http://127.0.0.1:43890', installers = [],
  privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey,
} = {}) {
  const metadata = baseEntry(desktop, parseVersion(desktop).pre ? 'alpha' : 'stable', buildNumber(), 'Local preview')
  const { artifacts, desktop: version } = await readJson(join(input, 'components.json'))
  if (version !== desktop) throw new Error('Stale component metadata')
  const config = { ...publicConfig(privateKey, origin), ...componentConfig(artifacts, metadata.build) }
  const entries = []
  for (const artifact of artifacts) {
    await copyVerified(join(input, basename(artifact.path)), directory, artifact)
    entries.push({ ...artifact, ...metadata })
  }
  for (const file of installers) {
    const entry = await desktopEntry(file, process.platform, process.arch, desktop, metadata)
    await copyVerified(file, directory, entry)
    entries.push(entry)
  }
  const envelope = signCatalog(entries, privateKey)
  verifyCatalog(trustConfig(config, { development: true }), envelope)
  await saveJson(join(directory, catalogPath), envelope)
  await saveJson(join(directory, 'distribution.json'), config)
  await renderSite(directory, config)
  return config
}

export async function prepareDistribution(env = process.env) {
  localPreviewKey = undefined
  const artifacts = await bundleComponents()
  let config
  if (env.MOMO_DISTRIBUTION_PUBLIC_KEY) {
    config = { origin: env.MOMO_DISTRIBUTION_ORIGIN || defaultOrigin, publicKey: env.MOMO_DISTRIBUTION_PUBLIC_KEY,
      ...componentConfig(artifacts, buildNumber(env)) }
    trustConfig(config)
  } else {
    if (env.MOMO_DISTRIBUTION_RELEASE === '1') throw new Error('Missing release distribution public key')
    localPreviewKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
    config = await preview({ privateKey: localPreviewKey })
    config.preview = true
  }
  config.nightly = env.MOMO_DISTRIBUTION_CHANNEL === 'nightly'
  await saveJson(join(app, 'ui/dist/distribution.json'), config)
}

// The installer only exists after packaging. Reuse the ephemeral key from
// beforePack so the preview website and the embedded trust anchor still match.
export async function afterAllArtifactBuild({ artifactPaths }) {
  const privateKey = localPreviewKey
  localPreviewKey = undefined
  if (!privateKey) return []
  const expected = installerNames(process.platform, process.arch, desktop)
  const installers = artifactPaths.filter(file => expected.includes(basename(file)))
  if (installers.length) await preview({ installers, privateKey })
  return []
}

export async function stagePlatform({
  directory = join(app, '.build/publish'), dist = join(app, 'dist-pack'),
  configFile = join(app, 'ui/dist/distribution.json'),
} = {}) {
  const config = await readJson(configFile)
  trustConfig(config)
  const { artifacts, desktop: version } = await readJson(join(packages, 'components.json'))
  if (version !== desktop) throw new Error('Stale component metadata')
  const channel = process.env.MOMO_DISTRIBUTION_CHANNEL || (parseVersion(version).pre ? 'alpha' : 'stable')
  const minimum = process.env.MOMO_COMPONENT_MIN_DESKTOP || '0.4.7'
  const metadata = baseEntry(minimum, channel, config.bundledFlow?.build ?? buildNumber(), '')
  if (!artifacts.some(entry => entry.id === 'momo-flow') ||
      (process.platform === 'win32' && process.arch === 'x64' && !artifacts.some(entry => entry.id === 'momo-go'))) {
    throw new Error('Missing platform component')
  }
  const entries = []
  for (const asset of artifacts) {
    await copyVerified(join(packages, basename(asset.path)), directory, asset)
    entries.push({ ...asset, ...metadata })
  }
  const names = installerNames(process.platform, process.arch, version)
  for (const name of names) {
    const file = join(dist, name)
    const entry = await desktopEntry(file, process.platform, process.arch, version, metadata)
    await copyVerified(file, directory, entry)
    entries.push(entry)
  }
  await saveJson(join(directory, 'platform-' + process.platform + '-' + process.arch + '.json'), { entries, config })
}

export async function assemble(directory, previousFile, env = process.env) {
  const key = createPrivateKey({ key: Buffer.from(env.MOMO_DISTRIBUTION_PRIVATE_KEY, 'base64'), type: 'pkcs8', format: 'der' })
  const config = publicConfig(key, env.MOMO_DISTRIBUTION_ORIGIN || defaultOrigin)
  const trust = trustConfig(config)
  const previous = previousFile ? verifyCatalog(trust, JSON.parse(await readFile(previousFile, 'utf8'))) : []
  const artifacts = []
  const files = (await readdir(directory)).filter(file => /^platform-[a-z0-9]+-(?:arm64|x64)\.json$/u.test(file))
  if (!files.length) throw new Error('No platform indexes')
  for (const file of files) {
    const index = await readJson(join(directory, file))
    if (index.config.publicKey !== config.publicKey || index.config.origin !== config.origin) throw new Error('Release trust mismatch')
    const installer = index.entries.find(entry => entry.id === 'desktop')
    if (!installer || !index.entries.some(entry => entry.id === 'momo-flow') ||
        (file === 'platform-win32-x64.json' && !index.entries.some(entry => entry.id === 'momo-go'))) {
      throw new Error('Incomplete platform index')
    }
    const names = installerNames(installer.platform, installer.arch, desktop)
    for (const entry of index.entries) {
      if (file !== 'platform-' + entry.platform + '-' + entry.arch + '.json') throw new Error('Wrong platform index')
      if (entry.id === 'desktop' && (!names.includes(basename(entry.path)) || entry.version !== desktop)) {
        throw new Error('Wrong desktop installer')
      }
      if (entry.channel !== installer.channel || entry.build !== installer.build) throw new Error('Inconsistent build')
      const notes = entry.id === 'desktop' ? env.MOMO_RELEASE_NOTES : env.MOMO_COMPONENT_NOTES
      artifacts.push({ ...entry, notes: (notes || entry.notes).slice(0, 2048) })
    }
  }
  const history = previous.filter(entry => !artifacts.some(candidate =>
    candidate.path === entry.path && candidate.channel === entry.channel && candidate.minDesktop === entry.minDesktop))
  const envelope = signCatalog([...artifacts, ...history], key)
  if (Buffer.byteLength(JSON.stringify(envelope)) > 4 * 1024 * 1024) throw new Error('Catalog exceeds the client size limit')
  verifyCatalog(trust, envelope)
  for (const entry of artifacts) {
    const asset = join(directory, entry.path)
    if ((await stat(asset)).size !== entry.size || await fileHash(asset) !== entry.sha256 ||
        (entry.id === 'desktop' && await fileHash(asset, 'sha512') !== entry.sha512)) throw new Error('Invalid ' + basename(asset))
    if (previous.some(old => old.path === entry.path && old.sha256 !== entry.sha256)) throw new Error('Immutable artifact conflict')
  }
  await renderSite(directory, config)
  await saveJson(join(directory, catalogPath), envelope)
  for (const file of files) await rm(join(directory, file))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'bundle') await bundleComponents()
  else if (command === 'preview') await preview({ installers: args })
  else if (command === 'stage') await stagePlatform()
  else if (command === 'assemble') await assemble(args[0], args[1])
  else throw new Error('Expected bundle, preview, stage or assemble')
}
