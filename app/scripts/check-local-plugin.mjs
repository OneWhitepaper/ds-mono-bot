import { execFile } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, posix, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const exec = promisify(execFile)
const PACK_ARGS = ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline']

async function runNpm(directory, args) {
  const npm = process.env.npm_execpath
  return exec(
    npm ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm',
    npm ? [npm, ...args] : args,
    { cwd: directory, maxBuffer: 8 * 1024 * 1024, shell: !npm && process.platform === 'win32' },
  )
}

async function packageFiles(directory) {
  const { stdout } = await runNpm(directory, PACK_ARGS)
  const [manifest] = JSON.parse(stdout)
  return new Map(manifest.files.map(file => [file.path, file.mode & 0o111]))
}

function installedBinMatches(expected, actual) {
  const newline = expected.indexOf(0x0a)
  if (expected[0] !== 0x23 || expected[1] !== 0x21 || newline <= 3 || expected[newline - 1] !== 0x0d) return false
  // npm removes the CR from a declared bin's shebang without changing its body.
  return expected.length === actual.length + 1
    && expected.subarray(0, newline - 1).equals(actual.subarray(0, newline - 1))
    && expected.subarray(newline).equals(actual.subarray(newline - 1))
}

async function pinnedRuntimePackage(ownerManifest, name, version) {
  try {
    const lookup = createRequire(ownerManifest)
    lookup.resolve(name)
    const path = lookup.resolve(`${name}/package.json`)
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    if (manifest.version !== version) throw new Error(`Found ${manifest.version}, expected ${version}`)
    return { path, manifest }
  } catch (cause) {
    const error = new Error(`Missing or incompatible workflow dependency ${name}@${version}. Run \`npm ci\` in app/ before starting or packaging.`, { cause })
    error.code = 'MOMO_WORKFLOW_DEPENDENCY'
    throw error
  }
}

/** npm may copy a file dependency once and keep shipping it after its source changes. */
export async function checkLocalPlugin(appDir, installedDir) {
  const manifest = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
  const dependency = manifest.dependencies?.['ds-bot']
  if (typeof dependency !== 'string' || !dependency.startsWith('file:')) return
  const source = resolve(appDir, dependency.slice(5))
  const installed = installedDir ?? join(appDir, 'node_modules', 'ds-bot')
  const refresh = 'Run `node scripts/check-local-plugin.mjs --refresh` in app/ before starting or packaging.'
  let sourceFiles, installedFiles, binPaths, interpreterVersion
  try {
    const { bin, dependencies } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    interpreterVersion = dependencies?.psychoscript
    const bins = typeof bin === 'string' ? [bin] : bin && typeof bin === 'object' ? Object.values(bin) : []
    binPaths = new Set(bins.filter(path => typeof path === 'string').map(path => posix.normalize(path.replace(/\\/gu, '/'))))
    // Let npm apply its files, exports and ignore rules rather than maintaining a second list.
    // A failed probe must not leave npm running in a directory the caller may clean up.
    const [sourceResult, installedResult] = await Promise.allSettled([packageFiles(source), packageFiles(installed)])
    if (sourceResult.status === 'rejected') throw sourceResult.reason
    if (installedResult.status === 'rejected') throw installedResult.reason
    sourceFiles = sourceResult.value
    installedFiles = installedResult.value
  } catch (error) {
    throw new Error(`Could not verify the local ds-bot dependency. ${refresh}`, { cause: error })
  }
  for (const path of new Set([...sourceFiles.keys(), ...installedFiles.keys()])) {
    let same = sourceFiles.has(path) && installedFiles.has(path) && sourceFiles.get(path) === installedFiles.get(path)
    if (same) {
      const [expected, actual] = await Promise.all([readFile(join(source, path)), readFile(join(installed, path))])
      same = expected.equals(actual) || binPaths.has(path) && installedBinMatches(expected, actual)
    }
    if (!same) throw new Error(`The installed ds-bot dependency is stale (${path}). ${refresh}`)
  }
  if (interpreterVersion) {
    const interpreter = await pinnedRuntimePackage(join(installed, 'package.json'), 'psychoscript', interpreterVersion)
    await pinnedRuntimePackage(interpreter.path, 'acorn', interpreter.manifest.dependencies?.acorn)
  }
}

export async function refreshLocalPlugin(appDir) {
  try { await checkLocalPlugin(appDir); return false } catch (error) {
    if (error.code === 'MOMO_WORKFLOW_DEPENDENCY') throw error
  }
  const manifest = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
  const dependency = manifest.dependencies?.['ds-bot']
  if (typeof dependency !== 'string' || !dependency.startsWith('file:')) return false
  const source = resolve(appDir, dependency.slice(5))
  const installed = join(appDir, 'node_modules', 'ds-bot')
  const sourceManifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  let installedManifest
  try {
    if (!(await lstat(installed)).isDirectory()) throw new Error('Not an installed package directory')
    installedManifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  } catch (error) {
    throw new Error('Run `npm ci` in app/ before refreshing a missing local ds-bot installation.', { cause: error })
  }
  const installationFields = ['name', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundleDependencies', 'bundledDependencies', 'bin']
  if (sourceManifest.name !== 'ds-bot' || installationFields.some(field => !isDeepStrictEqual(sourceManifest[field], installedManifest[field]))) {
    throw new Error('Local ds-bot dependencies or CLI entries changed. Run `npm ci` in app/ before starting.')
  }
  const temporary = await mkdtemp(join(appDir, 'node_modules', '.momo-plugin-refresh-'))
  const staged = join(temporary, 'package')
  const backup = join(temporary, 'previous')
  let backedUp = false, replaced = false, retainBackup = false
  try {
    // A fresh archive avoids npm's unchanged file-dependency cache and never resolves other packages.
    const { stdout } = await runNpm(source, ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', temporary])
    const [archive] = JSON.parse(stdout)
    const { x: extractTar } = await import('tar')
    await mkdir(staged)
    await extractTar({ file: join(temporary, archive.filename), cwd: staged, strip: 1 })
    const bins = typeof sourceManifest.bin === 'string' ? [sourceManifest.bin] : Object.values(sourceManifest.bin ?? {})
    for (const bin of bins) {
      const path = join(staged, bin)
      const contents = await readFile(path)
      const newline = contents.indexOf(0x0a)
      if (contents[0] === 0x23 && contents[1] === 0x21 && newline > 3 && contents[newline - 1] === 0x0d) {
        await writeFile(path, Buffer.concat([contents.subarray(0, newline - 1), contents.subarray(newline)]))
      }
    }
    let nestedDependencies
    try { nestedDependencies = await lstat(join(installed, 'node_modules')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (nestedDependencies) await cp(join(installed, 'node_modules'), join(staged, 'node_modules'), { recursive: true, preserveTimestamps: true })
    await checkLocalPlugin(appDir, staged)
    await rename(installed, backup)
    backedUp = true
    await rename(staged, installed)
    replaced = true
    await checkLocalPlugin(appDir)
    return true
  } catch (error) {
    if (backedUp) {
      try {
        if (replaced) await rm(installed, { recursive: true, force: true })
        await rename(backup, installed)
      } catch (rollbackError) {
        retainBackup = true
        throw new AggregateError([error, rollbackError], `Local ds-bot refresh failed. Its previous installation remains at ${backup}.`)
      }
    }
    throw error
  } finally {
    if (!retainBackup) await rm(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const refresh = process.argv[2] === '--refresh'
  const appDir = process.argv[refresh ? 3 : 2] ?? fileURLToPath(new URL('..', import.meta.url))
  await (refresh ? refreshLocalPlugin(appDir) : checkLocalPlugin(appDir))
}
