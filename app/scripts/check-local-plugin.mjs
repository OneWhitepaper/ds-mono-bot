import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const PACK_ARGS = ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline']

async function packageFiles(directory) {
  const npm = process.env.npm_execpath
  const { stdout } = await exec(
    npm ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm',
    npm ? [npm, ...PACK_ARGS] : PACK_ARGS,
    { cwd: directory, maxBuffer: 8 * 1024 * 1024, shell: !npm && process.platform === 'win32' },
  )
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

/** npm may copy a file dependency once and keep shipping it after its source changes. */
export async function checkLocalPlugin(appDir) {
  const manifest = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
  const dependency = manifest.dependencies?.['ds-bot']
  if (typeof dependency !== 'string' || !dependency.startsWith('file:')) return
  const source = resolve(appDir, dependency.slice(5))
  const installed = join(appDir, 'node_modules', 'ds-bot')
  const refresh = 'Run `npm install --force --ignore-scripts --no-audit --no-fund --no-save ds-bot@file:../ds-bot` in app/ before packaging.'
  let sourceFiles, installedFiles, binPaths
  try {
    const { bin } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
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
}
