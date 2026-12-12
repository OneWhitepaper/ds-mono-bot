import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { comfyDesktopAddresses } from '../src/comfyui/external-discovery.mjs'

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'momo-comfy-desktop-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function writeLock(directory, port, pid) {
  await writeFile(join(directory, `port-${port}.json`), JSON.stringify({ pid, installationName: 'Build', timestamp: 1 }))
}

test('uses Comfy Desktop runtime paths on each operating system', async t => {
  const home = await scratch(t)
  const appData = join(home, 'AppData', 'Roaming')
  const xdgState = join(home, 'custom state')
  const cases = [
    ['darwin', {}, join(home, 'Library', 'Application Support', 'Comfy Desktop', 'port-locks')],
    ['win32', { APPDATA: appData }, join(appData, 'Comfy Desktop', 'port-locks')],
    ['linux', { XDG_STATE_HOME: xdgState }, join(xdgState, 'comfyui-desktop-2', 'port-locks')],
    ['linux', {}, join(home, '.local', 'state', 'comfyui-desktop-2', 'port-locks')],
  ]
  for (const [platform, env, directory] of cases) {
    await mkdir(directory, { recursive: true })
    await writeLock(directory, 8245, process.pid)
    assert.deepEqual(await comfyDesktopAddresses({ platform, home, env }), ['http://127.0.0.1:8245'])
  }
  assert.deepEqual(await comfyDesktopAddresses({ platform: 'win32', home, env: {} }), [])
  assert.deepEqual(await comfyDesktopAddresses({ platform: 'linux', home: join(home, 'missing'), env: {} }), [])
})

test('returns all live candidates and skips stale, malformed and oversized locks', async t => {
  const home = await scratch(t)
  const directory = join(home, '.local', 'state', 'comfyui-desktop-2', 'port-locks')
  await mkdir(directory, { recursive: true })
  await writeLock(directory, 8195, 21)
  await writeLock(directory, 8190, 21)
  await writeLock(directory, 8188, 22)
  await writeLock(directory, 65536, 21)
  await writeLock(directory, '00080', 21)
  await writeLock(directory, 8191, '21')
  await writeLock(directory, 8192, 0)
  await writeFile(join(directory, 'port-8193.json'), 'not JSON')
  await writeFile(join(directory, 'port-8194.json'), `${' '.repeat(4096)}{"pid":21}`)
  await mkdir(join(directory, 'port-8196.json'))
  const checked = []
  const urls = await comfyDesktopAddresses({
    platform: 'linux', home, env: {},
    pidIsAlive(pid) { checked.push(pid); return pid === 21 },
  })
  assert.deepEqual(urls, ['http://127.0.0.1:8190', 'http://127.0.0.1:8195'])
  assert.deepEqual(checked.sort(), [21, 21, 22])
  assert.match(await readFile(join(directory, 'port-8188.json'), 'utf8'), /"pid":22/u)
})

test('does not read a symlinked port lock', { skip: process.platform === 'win32' }, async t => {
  const home = await scratch(t)
  const directory = join(home, '.local', 'state', 'comfyui-desktop-2', 'port-locks')
  await mkdir(directory, { recursive: true })
  const target = join(home, 'outside.json')
  await writeFile(target, JSON.stringify({ pid: process.pid }))
  await symlink(target, join(directory, 'port-8190.json'))
  assert.deepEqual(await comfyDesktopAddresses({ platform: 'linux', home, env: {} }), [])
})

test('bounds the number of records read from the runtime directory', async t => {
  const home = await scratch(t)
  const directory = join(home, '.local', 'state', 'comfyui-desktop-2', 'port-locks')
  await mkdir(directory, { recursive: true })
  await Promise.all(Array.from({ length: 132 }, (_, index) => writeLock(directory, 8000 + index, 21)))
  const urls = await comfyDesktopAddresses({ platform: 'linux', home, env: {}, pidIsAlive: () => true })
  assert.equal(urls.length, 128)
})
