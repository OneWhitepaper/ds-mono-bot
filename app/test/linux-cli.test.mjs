import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createLinuxCli, linuxCliScript } from '../src/linux-cli.mjs'
import { linuxCliMenuItem } from '../src/linux-cli-menu.mjs'

test('Linux CLI command protects unrelated commands and keeps its own data directory', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'momo-cli-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const executable = join(home, 'MoMo bot')
  const userData = join(home, 'data')
  await writeFile(executable, '', { mode: 0o700 })
  const cli = createLinuxCli({ home, userData, executable })
  assert.equal(await cli.status(), 'absent')
  await mkdir(join(home, '.local', 'bin'), { recursive: true })
  await writeFile(cli.destination, 'another launcher')
  assert.equal(await cli.status(), 'occupied')
  await assert.rejects(cli.install(), /another program/)
  await cli.remove()
  assert.equal(await readFile(cli.destination, 'utf8'), 'another launcher')
  await unlink(cli.destination)
  await cli.install()
  assert.equal(await cli.status(), 'installed')
  await chmod(cli.destination, 0o600)
  assert.equal(await cli.status(), 'repair')
  await cli.install()
  assert.equal(await cli.status(), 'installed')
  const movedDir = join(home, 'moved')
  await mkdir(movedDir)
  const moved = join(movedDir, 'MoMo bot')
  await writeFile(moved, '', { mode: 0o700 })
  const replacement = createLinuxCli({ home, userData, executable: moved })
  assert.equal(await replacement.status(), 'repair')
  await replacement.install()
  assert.equal(await replacement.status(), 'installed')
  assert.match(await readFile(cli.destination, 'utf8'), /DSH_HOME='[^']*cli-data'/u)
  await replacement.remove()
  assert.equal(await cli.status(), 'absent')
})

test('CLI AppImage launcher keeps the mount alive and passes arguments as distinct values', () => {
  const script = linuxCliScript({ appImage: "/apps/MoMo 'stable'.AppImage", cliHome: '/data/MoMo CLI' })
  assert.ok(script.includes("image='/apps/MoMo '\\''stable'\\''.AppImage'"))
  assert.ok(script.includes('--pdeathsig TERM -- "$image" --appimage-mount'))
  assert.ok(script.includes('export DSH_HOME=\'/data/MoMo CLI\''))
  assert.ok(script.endsWith('exec "$node" --expose-internals "$cli" "$@"\n'))
})

test('menu only changes the command when a choice is confirmed and reports an occupied path', async () => {
  const operations = []
  const prompts = []
  const choices = [1, 0, 1, undefined]
  let state = 'absent'
  const item = linuxCliMenuItem({
    status: async () => state,
    install: async () => operations.push('install'),
    remove: async () => operations.push('remove'),
    destination: '/home/user/.local/bin/momo-dsh',
  }, 'zh', async options => { prompts.push(options); return choices.shift() }, { cancel: '取消', ok: '好' })
  await item.click()
  assert.deepEqual(operations, [])
  await item.click()
  state = 'repair'
  await item.click()
  state = 'occupied'
  await item.click()
  assert.deepEqual(operations, ['install', 'remove'])
  assert.equal(prompts[3].message, '命令路径已被占用。')
})
