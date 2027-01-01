import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import extractZip from 'extract-zip'
import { downloadArchive, downloadPrimaryRuntimeAsset } from './prepare-runtime.mjs'
import { digest, matchesReleaseFile, sayHandExecutable, sayHandFiles, sayHandManifest, sayHandSource, sayHandVersion as version, upstreamFiles, wakeFiles } from '../src/sayhand-release.mjs'

const build = fileURLToPath(new URL('../build/', import.meta.url))
const upstream = fileURLToPath(new URL('../../plugins/SayHand/', import.meta.url))
const native = fileURLToPath(new URL('../native/sayhand/', import.meta.url))
const rustFiles = ['relay.rs', 'keyword.rs', 'wake.rs']
const inputs = ['integration.patch', ...rustFiles, 'relay.js', 'relay.css']
const defaultCache = process.env.DS_BOT_RUNTIME_CACHE ?? join(build, 'runtime-cache')
const directory = `sayhand-${version}-windows-x64`
const release = `https://github.com/Lenfaa/SayHand/releases/download/v${version}/${directory}.zip`
const asset = 'https://api.github.com/repos/Lenfaa/SayHand/releases/assets/952421705'
const sha256 = '59c0d8221025fcfe705906bcbf576a2aae2188c1fdfe162b82bfef6231e2258c'

async function extensionDigest() {
  const contents = await Promise.all(inputs.map(name => readFile(join(native, name), 'utf8')))
  return digest(JSON.stringify(contents))
}

// SayHand writes settings beside its executable. Reject any extra files.
async function verifiedFiles(root, executable) {
  try {
    const files = await readdir(root)
    const expected = executable ? sayHandFiles : upstreamFiles
    if (files.length !== expected.length + (executable ? 1 : 0)) return false
    for (const name of expected) if (!await matchesReleaseFile(join(root, name), name, executable)) return false
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export async function isSayHandRelease(root) {
  const executable = await sayHandExecutable(root, await extensionDigest())
  return !!executable && verifiedFiles(root, executable)
}

// The native executable embeds its settings page. Apply the extension in a
// disposable checkout, keeping the pinned submodule clean.
async function prepareNative(scratch) {
  if (!existsSync(join(upstream, '.git'))) {
    throw new Error('Initialize SayHand with git submodule update --init plugins/SayHand')
  }
  const source = join(scratch, 'source')
  const options = { windowsHide: true, stdio: 'inherit' }
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', upstream, source], options)
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { ...options, cwd: source })
  git('checkout', '--quiet', '--detach', sayHandSource)
  git('apply', '--index', '--whitespace=error', join(native, 'integration.patch'))
  for (const file of rustFiles) await copyFile(join(native, file), join(source, 'src', file))
  const page = join(source, 'assets', 'settings.html')
  let html = await readFile(page, 'utf8')
  for (const type of ['css', 'js']) {
    const content = await readFile(join(native, 'relay.' + type), 'utf8')
    const marker = '/* momo-relay-' + type + ' */'
    if (!html.includes(marker)) throw new Error('Missing SayHand extension point for ' + type)
    html = html.replace(marker, () => content)
  }
  await writeFile(page, html)
  return source
}

function cargo(source, command, env) {
  const target = resolve(process.env.CARGO_TARGET_DIR || join(build, '..', '.build', 'sayhand-target'))
  const args = ['--locked', '--release', '--bin', 'sayhand', '--target-dir', target]
  try {
    const options = { cwd: source, env, windowsHide: true, stdio: 'inherit' }
    if (command === 'test') {
      const output = execFileSync('cargo', [command, ...args, '--no-run', '--message-format=json-render-diagnostics'],
        { ...options, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      const test = output.trim().split('\n').map(line => JSON.parse(line)).find(record =>
        record.target?.name === 'sayhand' && record.profile?.test && record.executable)
      if (!test) throw new Error('Missing native MoMo Go test executable')
      return test.executable
    }
    execFileSync('cargo', [command, ...args], options)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Building SayHand requires Rust for Windows MSVC, Visual Studio C++ Build Tools and CMake.')
    throw error
  }
  return join(target, 'release', 'sayhand.exe')
}

// Resolve only at build time. Standby never has to fetch a model or load it from a user profile cache.
async function prepareWake(root, cache) {
  const runtime = join(build, '..', 'node_modules', 'sherpa-onnx-win-x64')
  const repo = 'https://modelscope.cn/models/pkufool/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01/resolve'
  for (const [name, hash] of Object.entries(wakeFiles)) {
    const revision = name === 'tokens.txt' ? 'c7f531779e2324b104e58899d2d7727ea98e0b19' : 'f360c3af05b218887669bf03d69d63042a1cd4e6'
    const file = name.endsWith('.dll') ? join(runtime, name)
      : await downloadPrimaryRuntimeAsset(`${repo}/${revision}/${name}`, hash, cache)
    if (!await matchesReleaseFile(file, name)) throw new Error('Missing or invalid MoMo Go wake file ' + name)
    await copyFile(file, join(root, name))
  }
}

async function testNative() {
  await mkdir(build, { recursive: true })
  const scratch = await mkdtemp(join(build, '.sayhand-test-'))
  try {
    const source = await prepareNative(scratch)
    await prepareWake(scratch, defaultCache)
    const profile = join(scratch, 'profile')
    const env = { ...process.env, USERPROFILE: profile, LOCALAPPDATA: join(profile, 'Local'), APPDATA: join(profile, 'Roaming') }
    // Windows loads System32 before PATH. Run next to the same ONNX Runtime as the packaged executable.
    const tests = join(scratch, 'native-tests.exe')
    await copyFile(cargo(source, 'test', env), tests)
    execFileSync(tests, ['keyword::', 'agent::wake::', 'agent::tests::wake_', 'app::tests::', 'accounts::', 'config::',
      'settings_window::', 'conversation::', 'vision::tests::asked_plainly', 'listener::', 'agent::tests::live_calls_for_words_nobody_has_acted_on_yet'],
    { cwd: source, env, windowsHide: true, stdio: 'inherit' })
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function buildNative(scratch, stage, extension) {
  const source = await prepareNative(scratch)
  const binary = cargo(source, 'build', process.env)
  const executable = join(stage, 'sayhand.exe')
  await copyFile(binary, executable)
  await writeFile(join(stage, sayHandManifest), JSON.stringify({ source: sayHandSource, extension, exe: digest(await readFile(executable)) }))
}

async function verifiedArchive(cache, fetchImpl) {
  const file = join(cache, directory + '.zip')
  if (existsSync(file) && digest(await readFile(file)) === sha256) return file

  let first = true
  const bytes = await downloadArchive(release, 600_000, {
    fetchImpl(url, options) {
      const source = first ? url : asset
      first = false
      return fetchImpl(source, { ...options, headers: { Accept: 'application/octet-stream' } })
    },
  })
  if (digest(bytes) !== sha256) throw new Error('SayHand release checksum mismatch')
  await mkdir(cache, { recursive: true })
  const temporary = join(cache, '.' + randomUUID())
  try {
    await writeFile(temporary, bytes)
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
  return file
}

export async function prepareSayHand({
  cache = defaultCache,
  output = join(build, 'sayhand-x64'),
  fetchImpl = fetch,
} = {}) {
  if (await isSayHandRelease(output)) return output
  const archive = await verifiedArchive(cache, fetchImpl)
  await mkdir(dirname(output), { recursive: true })
  const scratch = await mkdtemp(join(dirname(output), '.sayhand-'))
  const stage = join(scratch, directory)
  const previous = join(scratch, 'previous')
  try {
    // Windows includes bsdtar. extract-zip can stall on the large executable with Node 26.
    if (process.platform === 'win32') {
      const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
      execFileSync(tar, ['-xf', archive, '-C', scratch], { windowsHide: true })
    } else {
      await extractZip(archive, { dir: scratch })
    }
    if (!await verifiedFiles(stage)) throw new Error('Incomplete SayHand runtime')
    await prepareWake(stage, cache)
    await buildNative(scratch, stage, await extensionDigest())
    if (!await isSayHandRelease(stage)) throw new Error('Invalid SayHand build')
    if (await isSayHandRelease(output)) return output
    try {
      if (existsSync(output)) await rename(output, previous)
      await rename(stage, output)
    } catch (error) {
      if (await isSayHandRelease(output)) return output
      if (existsSync(previous) && !existsSync(output)) await rename(previous, output)
      throw error
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform === 'win32' && process.arch === 'x64') {
    if (process.argv.includes('--test')) await testNative()
    else {
      await prepareSayHand()
      console.log('SayHand ' + version + ' ready for Windows x64')
    }
  }
}
