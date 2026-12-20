import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile, cp } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hostPort } from '../host-port.mjs'
import { materializeArchive, partialArchiveProgress, removeCachedArchive, verifySpace } from './archives.mjs'
import { venvPython } from './cli.mjs'
import { createModelDirectories } from './model-directories.mjs'
import { ownedProcess, prepareProcessHome, runProcess } from './processes.mjs'

const release = {
  id: 'mac-mps',
  version: 'v0.42.1-env1',
  archiveName: 'comfyui-standalone-mac-mps-v0.42.1-env1.tar.gz',
  size: 810109512,
  sha256: '38c6647f558d739083d4a400ab261b7fbaf548b869f9820acb026b0899cb7ecb',
  url: 'https://desktop-assets.comfy.org/standalone-environments/mac-mps/v0.42.1-env1/comfyui-standalone-mac-mps-v0.42.1-env1.tar.gz',
  requiredBytes: 6 * 1024 ** 3,
}
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u
const NO_MODEL = {
  1: { class_type: 'EmptyImage', inputs: { width: 16, height: 16, batch_size: 1, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'momo-runtime-check' } },
}

// macOS may reject pages of pre-signed binaries after they are unpacked or copied.
// Only regular Mach-O files in our verified archive are eligible for local signing.
const SIGN_MACH_O = `
import os, stat, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

def candidates(directory):
    for root, _, files in os.walk(directory, followlinks=False):
        for name in files:
            path = os.path.join(root, name)
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode):
                continue
            if not (info.st_mode & stat.S_IXUSR or name.endswith((".dylib", ".so"))):
                continue
            with open(path, "rb") as src:
                magic = int.from_bytes(src.read(4), "big")
            if magic in (0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca):
                yield path

def sign(path):
    subprocess.run(("/usr/bin/codesign", "--force", "--sign", "-", path), check=True)

with ThreadPoolExecutor(max_workers=4) as executor:
    for _ in executor.map(sign, candidates(sys.argv[1])):
        pass
`

async function getPort() {
  const server = createServer()
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

export function createManagedComfy({ root, fetchImpl, cli }) {
  const supported = process.platform === 'darwin' && process.arch === 'arm64'
  const registry = join(root, 'managed.json')
  const pendingInstall = join(root, 'managed-install.json')
  const downloads = join(root, 'downloads')
  const home = join(root, 'engine-home')
  const userData = join(root, 'engine-user')
  const models = createModelDirectories(root)
  const liveOrigins = new Set()
  let current = null
  let address = null
  let transient = null

  function assertSupported() {
    if (!supported) throw new Error('MoMo-managed ComfyUI is currently available on Apple Silicon.')
  }

  async function record() {
    const found = await readJson(registry).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (found && (typeof found.directory !== 'string' || !isAbsolute(found.directory)
      || !idPattern.test(found.active) || (found.previous !== undefined && !idPattern.test(found.previous)))) {
      throw new Error('The managed ComfyUI installation record is invalid.')
    }
    return found
  }

  async function save(record, destination = registry) {
    const pending = join(root, `managed-${randomUUID()}.json`)
    try {
      await writeFile(pending, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      await rename(pending, destination)
    } finally {
      await rm(pending, { force: true })
    }
  }

  async function checkRevision(directory, id) {
    const parent = join(directory, 'momo-comfyui-runtimes')
    const version = join(parent, id)
    const [realDirectory, realParent, realVersion] = await Promise.all([realpath(directory), realpath(parent), realpath(version)])
    if (relative(realDirectory, realParent) !== 'momo-comfyui-runtimes' || relative(realParent, realVersion) !== id) {
      throw new Error('The managed ComfyUI runtime has moved.')
    }
    const marker = await readJson(join(version, '.momo-runtime.json'))
    if (marker.id !== id || marker.owner !== root) throw new Error('The ComfyUI runtime is owned by another installation.')
    return version
  }

  async function deleteRevision(directory, id) {
    if (!id) return
    const version = await checkRevision(directory, id).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (version !== null) await rm(version, { recursive: true })
  }

  async function status() {
    const [installed, modelDirectories, partialDownload] = await Promise.all([
      record(), models.list(), supported ? partialArchiveProgress(downloads, release) : null,
    ])
    return {
      supported,
      installed: Boolean(installed),
      modelDirectories,
      ...(supported ? { name: 'Apple Silicon (MPS)', version: release.version, archiveName: release.archiveName, size: release.size, requiredBytes: release.requiredBytes } : {}),
      canRollback: Boolean(installed?.previous),
      state: address ? 'running' : installed ? 'stopped' : partialDownload ? 'paused' : 'missing',
      ...(address ? { address, generation: current.generation } : {}),
      ...(partialDownload ? { partialDownload: true, ...partialDownload } : {}),
      ...transient,
    }
  }

  async function stats(origin, signal) {
    const timeout = AbortSignal.any([AbortSignal.timeout(3000), ...(signal ? [signal] : [])])
    const response = await fetchImpl(`${origin}/system_stats`, { signal: timeout, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('The managed ComfyUI server did not pass its API check.')
    }
    const value = await response.json()
    if (!value.system || !value.devices?.some(device => device.type === 'mps')) {
      throw new Error('ComfyUI did not start with an Apple Metal device.')
    }
  }

  async function launch(version, base, signal, { checking = false } = {}) {
    signal?.throwIfAborted()
    await mkdir(join(base, 'custom_nodes'), { recursive: true, mode: 0o700 })
    const env = await prepareProcessHome(home)
    const port = checking ? await getPort() : await hostPort(join(root, 'editor-port.json'))
    const origin = `http://127.0.0.1:${port}`
    const core = join(version, 'ComfyUI')
    const executable = venvPython(join(core, '.venv'))
    const extraPaths = checking ? null : await models.prepare()
    const args = [
      '-u', join(core, 'main.py'), '--listen', '127.0.0.1', '--port', String(port),
      '--base-directory', base, '--enable-manager', '--enable-assets',
      ...(checking ? ['--offline', '--disable-all-custom-nodes'] : []),
      ...(extraPaths ? ['--extra-model-paths-config', extraPaths] : []),
    ]
    let found = false
    let stopped = false
    let tail = ''
    const task = ownedProcess(executable, args, { cwd: core, env, onOutput(text) {
      if (found) return
      tail = (tail + text).slice(-4096)
      found = tail.includes(`To see the GUI go to: ${origin}`)
    } })
    liveOrigins.add(origin)
    void task.finished.then(() => {
      stopped = true
      liveOrigins.delete(origin)
    })
    const timeout = AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])])
    try {
      while (!stopped && !found) await delay(150, undefined, { signal: timeout })
      if (stopped) throw new Error('The managed ComfyUI process exited while starting.')
      await stats(origin, timeout)
      const editor = await fetchImpl(origin, { method: 'HEAD', signal: timeout, redirect: 'error' })
      if (!editor.ok || !editor.headers.get('content-type')?.startsWith('text/html')) {
        throw new Error('The official ComfyUI editor could not be loaded.')
      }
      return { task, origin, generation: randomUUID() }
    } catch (error) {
      await task.stop()
      throw error
    }
  }

  async function verifyGraph(origin, signal) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
    const response = await fetchImpl(`${origin}/prompt`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: NO_MODEL }),
      signal: timeout, redirect: 'error',
    })
    const { prompt_id: promptId } = await response.json()
    if (!response.ok || typeof promptId !== 'string' || !idPattern.test(promptId)) {
      throw new Error('The ComfyUI self-test did not return an execution ID.')
    }
    let result
    do {
      const history = await fetchImpl(`${origin}/history/${promptId}`, { signal: timeout, redirect: 'error' })
      if (!history.ok) {
        await history.body?.cancel()
        throw new Error('The ComfyUI self-test did not produce an image.')
      }
      result = (await history.json())?.[promptId]
      if (!result) await delay(150, undefined, { signal: timeout })
    } while (!result)
    const image = result.outputs?.['2']?.images?.[0]
    if (typeof image?.filename !== 'string' || !image.filename.endsWith('.png')) {
      throw new Error('The ComfyUI self-test did not produce an image.')
    }
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: 'output' })
    const view = await fetchImpl(`${origin}/view?${query}`, { signal: timeout, redirect: 'error' })
    const bytes = Buffer.from(await view.arrayBuffer())
    const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    if (!view.ok || bytes.length < 24 || !bytes.subarray(0, 8).equals(pngHeader)
      || bytes.readUInt32BE(16) !== 16 || bytes.readUInt32BE(20) !== 16) {
      throw new Error('The ComfyUI self-test output is not a PNG.')
    }
  }

  async function provision(version, archive, signal) {
    const env = await prepareProcessHome(home)
    const opts = { env, cwd: version, signal }
    const python = await cli.interpreter(opts)
    transient = { state: 'extracting' }
    await runProcess(python, ['-I', '-c',
      'import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter="data")',
      archive, version,
    ], { ...opts, label: 'ComfyUI archive extraction' })
    const manifest = await readJson(join(version, 'manifest.json'))
    if (manifest.id !== release.id || manifest.version !== release.version) throw new Error('The ComfyUI archive manifest does not match.')
    transient = { state: 'initializing' }
    const master = join(version, 'standalone-env')
    const masterPython = join(master, 'bin', 'python3')
    const venv = join(version, 'ComfyUI', '.venv')
    await runProcess(python, ['-I', '-c', SIGN_MACH_O, master], { ...opts, label: 'ComfyUI macOS runtime signing' })
    await runProcess(join(master, 'bin', 'uv'), ['venv', '--offline', '--python', masterPython, venv], {
      ...opts, label: 'ComfyUI Python initialization',
    })
    const pythonSource = 'import sysconfig; print(sysconfig.get_path("purelib"))'
    const packagePath = async (python, label) => realpath((await runProcess(python, ['-I', '-c', pythonSource], { ...opts, label })).trim())
    const [source, destination, realMaster, realVenv] = await Promise.all([
      packagePath(masterPython, 'ComfyUI package source'), packagePath(venvPython(venv), 'ComfyUI package destination'),
      realpath(master), realpath(venv),
    ])
    if (!source.startsWith(realMaster + sep) || !destination.startsWith(realVenv + sep)) throw new Error('ComfyUI reported an invalid package directory.')
    await cp(source, destination, { recursive: true, verbatimSymlinks: true })
    await runProcess(python, ['-I', '-c', SIGN_MACH_O, destination], { ...opts, label: 'ComfyUI macOS package signing' })
    signal?.throwIfAborted()
    await runProcess(venvPython(venv), [
      '-I', '-c', 'import torch; assert torch.backends.mps.is_available(); torch.ones(1, device="mps")',
    ], { ...opts, label: 'ComfyUI Apple Metal validation' })
  }

  async function install(payload, signal, { repair = false } = {}) {
    transient = { state: 'installing' }
    try {
      assertSupported()
      const before = await record()
      if (current) throw new Error('Stop the managed ComfyUI instance before repairing or replacing its environment.')
      if (before && !repair) throw new Error('A managed ComfyUI environment is already installed. Choose Repair to replace it.')
      const { archive } = payload
      const pending = !before && !payload.directory && archive === undefined
        ? await readJson(pendingInstall).catch(error => { if (error.code !== 'ENOENT') throw error })
        : undefined
      const directory = payload.directory ?? before?.directory ?? (pending?.release === release.sha256 ? pending.directory : root)
      if (!isAbsolute(directory) || (archive !== undefined && (typeof archive !== 'string' || !isAbsolute(archive)))) {
        throw new Error('Choose an absolute ComfyUI installation location and archive.')
      }
      if (before && directory !== before.directory) throw new Error('Repair uses the existing ComfyUI installation location.')
      const id = randomUUID()
      const parent = join(directory, 'momo-comfyui-runtimes')
      const version = join(parent, id)
      await mkdir(parent, { recursive: true, mode: 0o700 })
      await verifySpace(directory, release.requiredBytes)
      if (directory !== root) {
        await mkdir(root, { recursive: true, mode: 0o700 })
        await verifySpace(root, release.size)
      }
      if (!before && archive === undefined) await save({ directory, release: release.sha256 }, pendingInstall)
      const saved = archive === undefined ? await partialArchiveProgress(downloads, release) : null
      transient = { state: 'downloading', completedBytes: saved?.completedBytes ?? 0, totalBytes: release.size }
      const packagePath = await materializeArchive(release, {
        directory: downloads, localArchive: archive, signal, fetchImpl,
        report(completedBytes, totalBytes) { transient = { state: 'downloading', completedBytes, totalBytes } },
      })
      await mkdir(version, { mode: 0o700 })
      let activated = false
      try {
        await provision(version, packagePath, signal)
        transient = { state: 'checking' }
        const scratch = join(version, 'momo-runtime-check')
        await mkdir(scratch, { mode: 0o700 })
        const process = await launch(version, scratch, signal, { checking: true })
        try {
          await verifyGraph(process.origin, signal)
        } finally {
          await process.task.stop()
        }
        signal.throwIfAborted()
        await rm(scratch, { recursive: true })
        await writeFile(join(version, '.momo-runtime.json'), JSON.stringify({ id, owner: root, version: release.version }), { flag: 'wx', mode: 0o600 })
        await save({ directory, active: id, ...(before ? { previous: before.active } : {}) })
        activated = true
        transient = null
        await rm(pendingInstall, { force: true }).catch(() => {})
        await deleteRevision(directory, before?.previous).catch(() => {})
      } finally {
        if (!activated) await rm(version, { recursive: true, force: true })
      }
    } catch (error) {
      transient = signal.aborted ? { state: 'cancelled' } : { state: 'error', error: error.message }
    }
  }

  async function start(signal) {
    if (current) return
    const installed = await record()
    if (!installed) throw new Error('Install a managed ComfyUI environment first.')
    transient = { state: 'starting' }
    try {
      const version = await checkRevision(installed.directory, installed.active)
      await mkdir(userData, { recursive: true, mode: 0o700 })
      const process = await launch(version, userData, signal)
      current = process
      address = process.origin
      transient = null
      void process.task.finished.then(() => {
        if (current !== process) return
        current = null
        address = null
        transient = process.stopping ? null : { state: 'error', error: 'The managed ComfyUI process stopped.' }
      })
    } catch (error) {
      transient = signal.aborted ? { state: 'cancelled' } : { state: 'error', error: error.message }
      throw error
    }
  }

  async function stop() {
    const process = current
    if (!process) return
    process.stopping = true
    try {
      await process.task.stop()
      if (current === process) {
        current = null
        address = null
      }
      transient = null
    } catch (error) {
      process.stopping = false
      throw error
    }
  }

  async function check() {
    if (!address) throw new Error('Start the managed ComfyUI instance first.')
    await stats(address)
  }

  async function remove() {
    await stop()
    const installed = await record()
    if (!installed) return
    await deleteRevision(installed.directory, installed.active)
    await deleteRevision(installed.directory, installed.previous)
    await removeCachedArchive(downloads, release)
    await rm(pendingInstall, { force: true })
    await rm(registry, { force: true })
    transient = null
  }

  async function rollback() {
    if (current) throw new Error('Stop the managed ComfyUI instance before rolling back.')
    const installed = await record()
    if (!installed?.previous) throw new Error('There is no previous ComfyUI environment.')
    await checkRevision(installed.directory, installed.previous)
    await save({ ...installed, active: installed.previous, previous: installed.active })
    transient = null
  }

  return {
    status, assertSupported, install, start, stop, check, remove, rollback, models,
    running: () => current !== null,
    localAddresses: () => [...liveOrigins],
  }
}
