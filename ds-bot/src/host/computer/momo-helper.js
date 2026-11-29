// The separately signed MoMo helper is kept outside MoMo bot.app so Screen Recording and
// Accessibility consent are attached to the helper's stable bundle identity across app updates.
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const APP_NAME = 'MoMo Computer Use.app'
const BUNDLE_ID = 'io.github.onewhitepaper.momocomputeruse'
const EXECUTABLE = join(APP_NAME, 'Contents', 'MacOS', 'momo-computer-use')
const QUARANTINE = 'com.apple.quarantine'

const copyApplication = async (from, to) => {
  await run('/usr/bin/ditto', [from, to])
  await run('/usr/bin/xattr', ['-dr', QUARANTINE, to]).catch(error => {
    if (error.code !== 1 || !/no such (?:xattr|attribute)/iu.test(String(error.stderr ?? ''))) throw error
  })
}

const infoValue = async (bundle, key) => {
  const { stdout } = await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Contents', 'Info.plist')])
  return stdout.trim()
}

const signature = async bundle => {
  const requirement = `anchor apple generic and identifier "${BUNDLE_ID}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`
  await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, bundle])
  const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=4', bundle])
  const team = stderr.match(/^TeamIdentifier=([A-Z0-9]+)/mu)?.[1]
  if (team === undefined || team === 'not set') throw new Error(`${APP_NAME} must have a Developer ID signature to preserve macOS permissions across updates`)
  const bundleId = await infoValue(bundle, 'CFBundleIdentifier')
  if (bundleId !== BUNDLE_ID) throw new Error(`${APP_NAME} has an unexpected bundle identifier: ${bundleId}`)
  return team
}

async function digestTree(root) {
  const hash = createHash('sha256')
  async function visit(directory, prefix = '') {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error(`${APP_NAME} contains an unexpected symbolic link`)
      hash.update(`${name}\0${info.isDirectory() ? 'directory' : info.size}\0${info.mode & 0o777}\0`)
      if (info.isDirectory()) await visit(path, name)
      else if (info.isFile()) hash.update(await readFile(path))
      else throw new Error(`${APP_NAME} contains an unsupported file type`)
    }
  }
  await visit(root)
  return hash.digest('hex')
}

async function secureHome(home, uid) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const info = await lstat(home)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid) throw new Error('The MoMo helper cache must be a real directory owned by this user')
  if ((info.mode & 0o077) !== 0) await chmod(home, 0o700)
}

async function validCopy(source, target, expectedTeam, verify) {
  try {
    if ((await digestTree(source)) !== (await digestTree(target))) return false
    return (await verify(target)) === expectedTeam
  } catch {
    return false
  }
}

async function cachedGeneration(source, home, contentId, expectedTeam, verify) {
  const validGeneration = async path => {
    for (const directory of [path, join(path, APP_NAME)]) {
      const info = await lstat(directory).catch(() => undefined)
      if (!info?.isDirectory() || info.isSymbolicLink()) return false
    }
    return validCopy(source, join(path, APP_NAME), expectedTeam, verify)
  }
  const generation = join(home, contentId)
  if (await validGeneration(generation)) return generation
  const repairs = (await readdir(home)).filter(name => name.startsWith(`${contentId}-repair-`)).sort()
  for (const name of repairs) {
    const repair = join(home, name)
    if (await validGeneration(repair)) return repair
  }
}

/** Copy and verify the signed helper at a stable, private location outside MoMo bot.app. */
export async function prepareMomoComputerHelper({ bundle, home, uid = process.getuid?.() ?? 0, copy = copyApplication, verify = signature }) {
  if (typeof bundle !== 'string' || bundle.trim() === '' || resolve(bundle).split(/[\\/]/u).at(-1) !== APP_NAME) throw new Error(`Invalid MoMo Computer Use bundle path: ${String(bundle)}`)
  if (typeof home !== 'string' || home.trim() === '') throw new Error('The MoMo Computer Use helper cache path is missing')
  const source = resolve(bundle)
  const sourceExecutable = join(source, 'Contents', 'MacOS', 'momo-computer-use')
  const sourceInfo = await lstat(source)
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error('MoMo Computer Use is not an application bundle')
  const sourceTeam = await verify(source)
  const contentId = await digestTree(source)
  await secureHome(home, uid)
  let generation = await cachedGeneration(source, home, contentId, sourceTeam, verify)
  if (generation === undefined) {
    const partial = await mkdtemp(join(home, `.${contentId}-`))
    try {
      await copy(source, join(partial, APP_NAME))
      if ((await verify(join(partial, APP_NAME))) !== sourceTeam) throw new Error('The copied helper has a different signing identity')
      if ((await digestTree(source)) !== contentId || (await digestTree(join(partial, APP_NAME))) !== contentId) throw new Error('The copied MoMo helper differs from the packaged helper')
      generation = join(home, contentId)
      try {
        await rename(partial, generation)
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error
        const winner = await cachedGeneration(source, home, contentId, sourceTeam, verify)
        if (winner !== undefined) generation = winner
        else {
          // Do not remove an occupied generation: another caller may have just
          // installed it, or a running helper may still use its bundle path.
          generation = join(home, `${contentId}-repair-${randomUUID()}`)
          await rename(partial, generation)
        }
      }
    } finally {
      await rm(partial, { recursive: true, force: true })
    }
  }
  const executable = join(generation, EXECUTABLE)
  await lstat(sourceExecutable)
  const info = await lstat(executable)
  if (!info.isFile() || (info.mode & 0o111) === 0) throw new Error('The signed MoMo Computer Use executable is missing or not executable')
  return executable
}

