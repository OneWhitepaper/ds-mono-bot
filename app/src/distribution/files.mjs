import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { failure } from './catalog.mjs'
import { matchesReleaseFile, sayHandExecutable, sayHandFiles, sayHandVersion } from '../sayhand-release.mjs'

export async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  }
}

export async function saveJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function fileHash(path, algorithm = 'sha256', signal) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest(algorithm === 'sha512' ? 'base64' : 'hex')
}

async function isDirectory(directory) {
  try {
    return (await lstat(directory)).isDirectory()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

// Older builds copied the runtime into a writable directory alongside user
// preferences. Only compare the shipped files against a trusted build digest.
export async function existingGoFiles(directory, executable) {
  if (!executable || !await isDirectory(directory)) return 0
  let size = 0
  for (const name of sayHandFiles) {
    const file = join(directory, name)
    if (!await matchesReleaseFile(file, name, executable)) return 0
    size += (await lstat(file)).size
  }
  return size
}

export async function removeGoFiles(directory, executable) {
  if (!await isDirectory(directory)) return
  for (const name of sayHandFiles) {
    const file = join(directory, name)
    if (await matchesReleaseFile(file, name, executable)) await rm(file, { force: true })
  }
}

export async function inventory(root, signal) {
  const hash = createHash('sha256')
  let unpacked = 0
  async function walk(folder) {
    const names = (await readdir(join(root, folder))).sort()
    for (const name of names) {
      signal?.throwIfAborted()
      const path = folder + name
      const file = join(root, path)
      const info = await lstat(file)
      if (info.isDirectory()) await walk(path + '/')
      else {
        if (!info.isFile()) throw failure('archive')
        unpacked += info.size
        hash.update(JSON.stringify([path, info.size, await fileHash(file, 'sha256', signal)]))
      }
    }
  }
  if (!(await lstat(root)).isDirectory()) throw failure('archive')
  await walk('')
  return { tree: hash.digest('hex'), unpacked }
}

export const flowFiles = [
  process.platform === 'win32' ? 'bun.exe' : 'bun', 'LICENSE', 'BUN-LICENSE.md', 'THIRD-PARTY-NOTICES.txt',
  'build/web/index.html', 'build/web/locales/keys.json', 'logo.ico', 'upstream.json', 'Toonflow-app.tar.gz',
  'build/server/index.js', 'build/server/momo-host.js', 'build/server/ffmpegWorker.js',
  'build/server/localModelProcess.js', 'build/server/sandboxProcess.js',
  'build/server/node_modules/@firecrawl/anydoc-wasm/anydoc_wasm_bg.wasm',
  'build/mcp/stdio.js', 'build/nodes/textNode.umd.js', 'build/tools/canvas.tool.js',
  'build/ext/canvasNode.ext.js', 'build/skills/canvas', 'build/multiTenant/installed.json',
  ...['ecommerceStudio', 'shortDramaStudio', 'videoRemake'].map(name => 'build/panel/' + name + '.panel.js'),
]

export async function componentVersion(id, directory) {
  try {
    if (id === 'momo-go') {
      const executable = await sayHandExecutable(directory)
      return await existingGoFiles(directory, executable) ? sayHandVersion : null
    }
    for (const name of flowFiles) {
      const info = await lstat(join(directory, name))
      if (name === 'build/skills/canvas' ? !info.isDirectory() : !info.isFile()) return null
    }
    const source = await readJson(join(directory, 'upstream.json'))
    return source?.version ?? null
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

// Only regular files and directories may enter a new, empty staging directory.
// Reject both POSIX and Windows path syntax before tar can normalize the name.
export async function extractComponent(archive, stage, entry, signal) {
  const { extract } = await import('tar')
  let invalid = false
  let remaining = entry.unpacked
  let count = 0
  await extract({
    cwd: stage, file: archive, strict: true, preserveOwner: false, noMtime: true,
    filter(path, header) {
      const name = path.replace(/^\.\//u, '').replace(/\/$/u, '')
      if (!name && header.type === 'Directory') return false
      remaining -= header.size
      if (++count > 100000 || remaining < 0 || signal?.aborted ||
          !['File', 'Directory'].includes(header.type) || /[\\:\0]/u.test(name) ||
          name.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part))) invalid = true
      return !invalid
    },
  }).catch(error => {
    if (['ENOSPC', 'EACCES', 'EPERM', 'EBUSY', 'EROFS'].includes(error.code)) throw error
    throw failure('archive')
  })
  signal?.throwIfAborted()
  if (invalid || remaining !== 0 || (await inventory(stage, signal)).tree !== entry.tree ||
      (entry.id === 'momo-go' && await sayHandExecutable(stage) !== entry.goExecutable) ||
      await componentVersion(entry.id, stage) !== entry.version) throw failure('archive')
  if (entry.id === 'momo-flow' && process.platform !== 'win32') await chmod(join(stage, 'bun'), 0o755)
}
