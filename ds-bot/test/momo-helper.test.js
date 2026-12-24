import assert from 'node:assert/strict'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { prepareMomoComputerHelper } from '../src/host/computer/momo-helper.js'
import { directoryLinkType } from './fixtures/filesystem-links.js'

const APP = 'MoMo Computer Use.app'
const executableOf = bundle => join(bundle, 'Contents', 'MacOS', 'momo-computer-use')
const copy = (a, b) => cp(a, b, { recursive: true })
const verify = () => 'TEAM123456'
const posixBundleOnly = { skip: process.platform === 'win32' && 'The macOS helper cache requires POSIX executable and private-directory modes' }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'momo-helper-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bundle = join(root, 'source', APP)
  await mkdir(dirname(executableOf(bundle)), { recursive: true })
  await writeFile(executableOf(bundle), 'signed native fixture', { mode: 0o755 })
  await writeFile(join(bundle, 'Contents', 'Info.plist'), 'fixture bundle info')
  return { bundle, home: join(root, 'private-cache'), copy, verify }
}

test('MoMo helper is copied outside its app and valid generations are reused', posixBundleOnly, async t => {
  const args = await fixture(t)
  let copies = 0
  const copying = async (a, b) => { copies++; await copy(a, b) }
  const first = await prepareMomoComputerHelper({ ...args, copy: copying })
  const second = await prepareMomoComputerHelper({ ...args, copy: copying })
  assert.equal(first, second)
  assert.equal(copies, 1)
  assert.ok(first.startsWith(args.home + '/'))
  assert.equal(await readFile(first, 'utf8'), 'signed native fixture')
  assert.equal((await lstat(args.home)).mode & 0o777, 0o700)
})

test('modified cached resources are repaired without deleting existing generations', posixBundleOnly, async t => {
  const args = await fixture(t)
  const first = await prepareMomoComputerHelper(args)
  await writeFile(first, 'tampered')
  const repaired = await prepareMomoComputerHelper(args)
  assert.notEqual(repaired, first)
  assert.equal(await prepareMomoComputerHelper(args), repaired)
  assert.equal(await readFile(repaired, 'utf8'), 'signed native fixture')
  assert.equal(await readFile(first, 'utf8'), 'tampered', 'a possibly running generation is never removed or overwritten')
  await writeFile(executableOf(args.bundle), 'signed native fixture v2')
  const next = await prepareMomoComputerHelper(args)
  assert.notEqual(repaired, next)
  assert.equal(await readFile(repaired, 'utf8'), 'signed native fixture')
  assert.equal((await readdir(args.home)).length, 3)
})

test('concurrent first installs revalidate and reuse the winning generation', posixBundleOnly, async t => {
  const args = await fixture(t)
  let arrivals = 0
  const both = Promise.withResolvers()
  const copying = async (a, b) => {
    if (++arrivals === 2) both.resolve()
    await both.promise
    await copy(a, b)
  }
  const [first, second] = await Promise.all([
    prepareMomoComputerHelper({ ...args, copy: copying }),
    prepareMomoComputerHelper({ ...args, copy: copying }),
  ])
  assert.equal(first, second)
  assert.equal(await readFile(first, 'utf8'), 'signed native fixture')
  assert.equal((await readdir(args.home)).length, 1, 'the losing staging copy is removed')
})

test('concurrent repairs preserve every installed valid generation', posixBundleOnly, async t => {
  const args = await fixture(t)
  const first = await prepareMomoComputerHelper(args)
  await writeFile(first, 'damaged')
  let arrivals = 0
  const both = Promise.withResolvers()
  const copying = async (a, b) => {
    if (++arrivals === 2) both.resolve()
    await both.promise
    await copy(a, b)
  }
  const repairs = await Promise.all([
    prepareMomoComputerHelper({ ...args, copy: copying }),
    prepareMomoComputerHelper({ ...args, copy: copying }),
  ])
  for (const repair of repairs) {
    assert.notEqual(repair, first)
    assert.equal(await readFile(repair, 'utf8'), 'signed native fixture')
  }
  assert.ok(repairs.includes(await prepareMomoComputerHelper(args)))
  assert.equal(await readFile(first, 'utf8'), 'damaged')
})

test('invalid source signatures fail before cache creation', async t => {
  const args = await fixture(t)
  await assert.rejects(prepareMomoComputerHelper({ ...args, verify: () => { throw new Error('invalid Developer ID') } }), /invalid Developer ID/)
  await assert.rejects(lstat(args.home), { code: 'ENOENT' })
})

test('a copy signed by another team is rejected and staging is removed', async t => {
  const args = await fixture(t)
  const check = path => path === args.bundle ? 'TEAM123456' : 'OTHER12345'
  await assert.rejects(prepareMomoComputerHelper({ ...args, verify: check }), /different signing identity/)
  assert.deepEqual(await readdir(args.home), [])
})

test('symlinks and non-executable helpers are refused', async t => {
  const args = await fixture(t)
  await chmod(executableOf(args.bundle), 0o644)
  await assert.rejects(prepareMomoComputerHelper(args), /not executable/)
  await chmod(executableOf(args.bundle), 0o755)
  await symlink(dirname(executableOf(args.bundle)), join(args.bundle, 'Contents', 'extra-link'), directoryLinkType)
  await assert.rejects(prepareMomoComputerHelper(args), /symbolic link/)
})

test('unsafe cache roots and unrelated bundle paths are refused', async t => {
  const args = await fixture(t)
  await writeFile(args.home, 'occupied')
  await assert.rejects(prepareMomoComputerHelper(args))
  await assert.rejects(prepareMomoComputerHelper({ ...args, bundle: args.bundle.replace(APP, 'Other.app') }), /Invalid MoMo/)
})
