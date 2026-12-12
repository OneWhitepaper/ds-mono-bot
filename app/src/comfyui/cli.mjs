import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { materializeArchive } from './archives.mjs'
import { prepareProcessHome, processEnvironment, runProcess } from './processes.mjs'

const CLI_VERSION = '1.30.0'
const REQUIREMENTS = new URL('./requirements.lock.txt', import.meta.url)
const PYTHON_VERSION = '3.12.14'
const PYTHON_RELEASE = '20260901'
// Fallback for development installs without the bundled Office payload.
const pythonAssets = {
  'darwin-arm64': ['aarch64-apple-darwin', 24981445, '81a359f1cfadd4da11766534c5913791cea55f26e1bb902cacd2a531bb1e4b2b'],
  'darwin-x64': ['x86_64-apple-darwin', 24686153, '65b195c9cedc1fef6767f044f9822069adbd1bd9204d424ece4628776fdc04bb'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', 29199399, '577b4bec0793ad1ff0cbff9adbd0df078eddde38a4c41bf5d83ad381a85ee39d'],
  'linux-x64': ['x86_64-unknown-linux-gnu', 34143368, '72748da13197c1fb161e3afeef20a6a385ff24f2165e6e2758e47008e7faba4c'],
  'win32-x64': ['x86_64-pc-windows-msvc', 21980728, '7c45c9622400d578709a9b2cddbe8124cc21d382409d9f13406d706d28e31b14'],
}

const windows = process.platform === 'win32'
const standalonePython = root => join(root, ...(windows ? ['python.exe'] : ['bin', 'python3']))
export const venvPython = root => join(root, ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']))
const accessible = async path => path !== undefined && await access(path, constants.X_OK).then(() => true, () => false)

export function createComfyCli({ root, runtimeDir, pythonPath, fetchImpl, run = runProcess }) {
  const home = join(root, 'cli-state')
  const requirementsPath = join(root, 'cli-requirements.txt')
  const venv = join(root, `cli-${CLI_VERSION}`)
  const marker = join(venv, 'momo-install.json')

  async function command() {
    const [lock, installed] = await Promise.all([
      readFile(REQUIREMENTS),
      readFile(marker, 'utf8').then(JSON.parse, () => null),
    ])
    const executable = venvPython(venv)
    if (installed?.version !== CLI_VERSION || installed?.sha256 !== digest(lock) || !await accessible(executable)) {
      throw new Error('Install the ComfyUI command-line tools from the plugin first.')
    }
    return { executable, args: ['-I', '-m', 'comfy_cli'], cwd: home, env: processEnvironment(home) }
  }

  async function interpreter({ env, signal }) {
    const bundled = runtimeDir && standalonePython(join(runtimeDir, 'primary-runtime', 'dependencies', 'python'))
    if (await accessible(pythonPath)) return pythonPath
    if (await accessible(bundled)) return bundled
    const assets = pythonAssets[`${process.platform}-${process.arch}`]
    if (!assets) throw new Error('No pinned Python runtime is available for this platform.')
    const [target, size, sha256] = assets
    const destination = join(root, `python-${PYTHON_VERSION}-${PYTHON_RELEASE}`)
    const executable = standalonePython(join(destination, 'python'))
    if (await accessible(executable)) return executable
    const filename = `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-${target}-install_only_stripped.tar.gz`
    const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/${encodeURIComponent(filename)}`
    const archive = await materializeArchive({ url, size, sha256 }, { directory: join(root, 'downloads'), signal, fetchImpl })
    const temporary = join(root, `python-unpack-${randomUUID()}`)
    await mkdir(temporary, { mode: 0o700 })
    try {
      const tar = windows ? join(env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar'
      await run(tar, ['-xf', archive, '-C', temporary], { env, cwd: root, signal, label: 'Python archive extraction' })
      await run(standalonePython(join(temporary, 'python')), ['-I', '--version'], { env, cwd: root, signal, label: 'Bundled Python' })
      await rename(temporary, destination)
      return executable
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  async function install(signal) {
    if (await ready()) return
    const env = await prepareProcessHome(home)
    const opts = { env, cwd: home, signal }
    const python = await interpreter(opts)
    const lock = await readFile(REQUIREMENTS)
    await writeFile(requirementsPath, lock, { mode: 0o600 })
    await rm(venv, { recursive: true, force: true })
    try {
      await run(python, ['-I', '-m', 'venv', venv], { ...opts, label: 'ComfyUI command-line environment' })
      const executable = venvPython(venv)
      await run(executable, [
        '-I', '-m', 'pip', '--isolated', '--no-input', '--disable-pip-version-check',
        'install', '--index-url', 'https://pypi.org/simple', '--require-hashes', '--only-binary', ':all:',
        '-r', requirementsPath,
      ], { ...opts, label: 'Installing the ComfyUI command-line tools', timeout: 600_000 })
      await run(executable, ['-I', '-m', 'pip', '--isolated', 'check'], { ...opts, label: 'ComfyUI command-line dependency check' })
      const version = await run(executable, ['-I', '-m', 'comfy_cli', '--version'], { ...opts, label: 'ComfyUI command-line self-test' })
      if (!version.includes(CLI_VERSION)) throw new Error('The ComfyUI command-line tool reported an unexpected version.')
      signal?.throwIfAborted()
      await writeFile(marker, JSON.stringify({ version: CLI_VERSION, sha256: digest(lock) }), { mode: 0o600 })
    } catch (error) {
      await rm(venv, { recursive: true, force: true })
      throw error
    }
  }

  const ready = () => command().then(() => true, () => false)
  return { install, ready, command, interpreter, version: CLI_VERSION }
}

const digest = value => createHash('sha256').update(value).digest('hex')
