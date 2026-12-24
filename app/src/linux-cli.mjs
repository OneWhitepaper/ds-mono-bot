import { access, lstat, mkdir, mkdtemp, readFile, readlink, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

const name = 'momo-dsh'
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export function linuxCliScript({ appImage, executable, cliHome }) {
  const resources = appImage
    ? [
        `image=${quote(appImage)}`,
        'coproc { exec /usr/bin/env -u APPIMAGE_EXTRACT_AND_RUN -u TARGET_APPIMAGE --default-signal=TERM /usr/bin/setsid /usr/bin/setpriv --pdeathsig TERM -- "$image" --appimage-mount; }',
        'if ! IFS= read -r -t 10 mount <&"${COPROC[0]}" || [[ "$mount" != /* ]]; then',
        '  echo "momo-dsh: Could not mount MoMo bot. Check FUSE and util-linux." >&2',
        '  exit 126',
        'fi',
        'resources="$mount/resources"',
      ]
    : [`resources=${quote(join(dirname(executable), 'resources'))}`]
  return [
    '#!/bin/bash',
    '# MoMo bot managed launcher',
    ...resources,
    'node="$resources/primary-runtime/dependencies/node/bin/node"',
    'resolver="$resources/app/src/linux-cli-entry.mjs"',
    'if [[ ! -x "$node" || ! -f "$resolver" ]]; then',
    '  echo "momo-dsh: MoMo bot moved or is unavailable. Repair the command from the app menu." >&2',
    '  exit 127',
    'fi',
    'unset ELECTRON_RUN_AS_NODE',
    `export DSH_HOME=${quote(cliHome)}`,
    'export PATH="${node%/*}:$PATH"',
    'cli=$("$node" "$resolver") || exit 126',
    'exec "$node" --expose-internals "$cli" "$@"',
    '',
  ].join('\n')
}

export function createLinuxCli({ home, userData, executable, appImage }) {
  const destination = join(home, '.local', 'bin', name)
  const directory = join(userData, 'terminal-command')
  const launcher = join(directory, name)
  const script = linuxCliScript({ appImage, executable, cliHome: join(userData, 'cli-data') })

  async function ownership() {
    try {
      const entry = await lstat(destination)
      return entry.isSymbolicLink() && await readlink(destination) === launcher ? 'managed' : 'occupied'
    } catch (error) {
      if (error.code === 'ENOENT') return 'absent'
      throw error
    }
  }

  async function status() {
    const command = await ownership()
    if (command !== 'managed') return command
    try {
      const current = await readFile(launcher, 'utf8')
      await access(launcher, constants.X_OK)
      return current === script ? 'installed' : 'repair'
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EACCES') return 'repair'
      throw error
    }
  }

  async function install() {
    if (await ownership() === 'occupied') throw new Error('The command path already belongs to another program.')
    if (appImage !== undefined && !isAbsolute(appImage)) throw new Error('The AppImage path is invalid.')
    await access(appImage ?? executable, constants.X_OK)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await mkdir(dirname(destination), { recursive: true })
    const stage = await mkdtemp(join(directory, 'stage-'))
    const pending = join(stage, name)
    try {
      await writeFile(pending, script, { flag: 'wx', mode: 0o700 })
      const command = await ownership()
      if (command === 'absent') await symlink(launcher, destination)
      else if (command === 'occupied') throw new Error('The command path already belongs to another program.')
      try {
        await rename(pending, launcher)
      } catch (error) {
        if (command === 'absent' && await ownership() === 'managed') await unlink(destination)
        throw error
      }
    } finally {
      await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error })
      await rmdir(stage)
    }
  }

  async function remove() {
    if (await ownership() === 'managed') await unlink(destination)
  }

  return { destination, status, install, remove }
}
