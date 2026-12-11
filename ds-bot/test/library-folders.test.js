import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { within } from '../src/host/folders.js'
import { createLibraryFolders } from '../src/host/library-folders.js'

const project = { kind: 'workspace', id: 'project' }
const bot = { kind: 'bot', id: 'writer' }
const room = { kind: 'room', id: 'sales' }

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-library-test-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'home')
  const folder = join(root, '资料 Library')
  const other = join(root, 'other')
  await Promise.all([home, folder, other].map(path => mkdir(path)))
  const protectedPath = join(other, 'protected')
  await mkdir(protectedPath)
  const guards = [home, protectedPath]
  const rt = {
    home,
    inData: async path => guards.some(dir => within(path, dir)),
    guarded: async path => guards.some(dir => within(path, dir) || within(dir, path)),
  }
  const service = createLibraryFolders(rt)
  t.after(() => service.dispose())
  return { service, rt, home, folder, other, protectedPath }
}

test('only explicitly authorized scopes use the same library, with in-flight reads rechecked', async t => {
  const { folder, service } = await fixture(t)
  const path = '品牌 手册.md'
  await writeFile(join(folder, path), 'Read from one source.')
  assert.deepEqual(await service.info(), { name: null, path: null, grants: [], available: false, folders: [] })
  await service.configure({ path: folder })
  await assert.rejects(service.list({}, project), { code: 'bot/forbidden' })
  await service.configure({ grants: [project, bot, room] })
  for (const scope of [project, room, bot]) {
    assert.equal(await service.canRead(scope), true)
    assert.equal((await service.read({ path }, scope)).text, 'Read from one source.')
  }
  await assert.rejects(service.read({ path }, { kind: 'room', id: bot.id }), { code: 'bot/forbidden' })
  await assert.rejects(service.read({ path }, null), { code: 'bot/forbidden' })
  let scopeCalls = 0
  await assert.rejects(service.read({ path }, () => ++scopeCalls === 1 ? room : null), { code: 'bot/forbidden' })
  await service.configure({ grants: [project, bot] })
  assert.equal(await service.canRead(room), false)
  assert.equal((await service.read({ path })).text, 'Read from one source.')
})

test('a root and its grants survive reopening, and replacing the directory makes old grants invalid', async t => {
  const { folder, other, rt, service } = await fixture(t)
  await service.configure({ path: folder })
  await service.configure({ grants: [room] })
  const reloaded = createLibraryFolders(rt)
  t.after(() => reloaded.dispose())
  const { folders, ...summary } = await reloaded.info()
  assert.deepEqual(summary, { name: '资料 Library', path: folder, grants: [room], available: true })
  assert.deepEqual(folders, [{ id: (await service.info()).folders[0].id, ...summary }])
  await rename(folder, join(other, 'original'))
  await mkdir(folder)
  assert.equal((await reloaded.info()).available, false)
  await assert.rejects(reloaded.list({}, room), { code: 'bot/not-found' })
  await assert.rejects(reloaded.configure({ grants: [room] }), { code: 'bot/not-found' })
  assert.deepEqual((await reloaded.configure({ path: folder, grants: [room] })).grants, [])
  await assert.rejects(reloaded.list({}, room), { code: 'bot/forbidden' })
  assert.equal((await reloaded.configure({ path: null })).path, null)
})

test('migrates v1 without losing grants or retargeting queued references, and adds folders atomically', async t => {
  const { folder, other, home, protectedPath, rt, service } = await fixture(t)
  const config = join(home, 'shared-library.json')
  const path = 'guide.md'
  const originFile = join(folder, path)
  await writeFile(originFile, '# Original guide')
  const info = await lstat(folder, { bigint: true })
  await writeFile(config, JSON.stringify({ version: 1, library: {
    path: folder, stamp: [info.dev, info.ino, info.birthtimeNs].join(':'), grants: [bot],
  } }))
  const second = join(other, 'materials')
  await mkdir(second)
  // Same inode and raw revision in both libraries, but different access decisions.
  await link(originFile, join(second, path))
  const file = await lstat(originFile)
  const oldRevision = createHash('sha256')
    .update([file.dev, file.ino, file.size, file.birthtimeMs, file.mtimeMs, file.ctimeMs].join(':')).digest('base64url')
  const [original] = (await service.info()).folders
  assert.deepEqual(original.grants, [bot])
  assert.equal((await service.read({ path, revision: oldRevision, legacy: true }, bot)).folderId, original.id)
  await assert.rejects(service.configure({ paths: [second, protectedPath] }), { code: 'bot/forbidden' })
  assert.equal((await service.info()).folders.length, 1)
  assert.equal(JSON.parse(await readFile(config, 'utf8')).version, 1)
  const [retained, added] = (await service.configure({ paths: [folder, second, second] })).folders
  assert.deepEqual(retained, original)
  assert.deepEqual(added.grants, [])
  assert.deepEqual(await service.info(bot), { folders: [{ id: original.id, name: original.name, available: true }] })
  await service.configure({ folderId: added.id, grants: [bot] })
  const firstSelection = await service.read({ folderId: original.id, path }, bot)
  await assert.rejects(service.read({ folderId: added.id, path, revision: firstSelection.revision }, bot), { code: 'bot/stale' })
  await assert.rejects(service.read({ folderId: added.id, path, revision: oldRevision }, bot), { code: 'bot/stale' })
  const saved = createLibraryFolders(rt)
  t.after(() => saved.dispose())
  assert.deepEqual((await saved.info()).folders.map(root => root.id), [original.id, added.id])
  assert.equal((await saved.read({ path, revision: oldRevision, legacy: true }, bot)).folderId, original.id)
  await saved.configure({ folderId: original.id, remove: true })
  await assert.rejects(saved.read({ path, revision: oldRevision, legacy: true }, bot), { code: 'bot/forbidden' })
  await assert.rejects(saved.read({ path }, bot), { code: 'bot/forbidden' })
  assert.equal(await saved.canRead(bot), true)
  assert.equal((await saved.read({ folderId: added.id, path }, bot)).folderId, added.id)
})

test('browses, searches, saves and revokes the selected root independently', async t => {
  const { folder, other, service } = await fixture(t)
  const second = join(other, '资料 Library')
  await mkdir(second)
  await Promise.all([folder, second].flatMap((root, index) => ['guide.txt', 'guide-extra.txt']
    .map(name => writeFile(join(root, name), `Guide from root ${index}`))))
  const [first, extra] = (await service.configure({ paths: [folder, second] })).folders
  assert.equal(first.name, extra.name)
  await Promise.all([
    service.configure({ folderId: first.id, grants: [project, bot] }),
    service.configure({ folderId: extra.id, grants: [room, bot] }),
  ])
  await assert.rejects(service.list({ folderId: extra.id }, project), { code: 'bot/forbidden' })
  await assert.rejects(service.read({ folderId: first.id, path: 'guide.txt' }, room), { code: 'bot/forbidden' })
  assert.equal((await service.read({ folderId: extra.id, path: 'guide.txt' }, room)).text, 'Guide from root 1')
  const page = await service.list({ folderId: first.id, query: 'guide', limit: 1 }, bot)
  assert.ok(page.nextCursor)
  await assert.rejects(service.list({ folderId: extra.id, query: 'guide', cursor: page.nextCursor }, bot), { code: 'bot/stale' })
  const textPage = await service.read({ folderId: first.id, path: 'guide.txt', textBytes: 4 }, bot)
  assert.ok(textPage.nextCursor)
  await assert.rejects(service.read({ folderId: extra.id, path: 'guide.txt', cursor: textPage.nextCursor }, bot), { code: 'bot/stale' })
  await service.configure({ folderId: extra.id, grants: [room] })
  assert.equal((await service.list({ folderId: first.id, query: 'guide', cursor: page.nextCursor }, bot)).entries.length, 1)
  assert.deepEqual(await service.info(bot), { folders: [{ id: first.id, name: first.name, available: true }] })
  await service.save({ folderId: extra.id, name: 'copy.txt', bytes: Buffer.from('Saved to selected root') })
  assert.equal(await readFile(join(second, 'copy.txt'), 'utf8'), 'Saved to selected root')
  await assert.rejects(readFile(join(folder, 'copy.txt')), { code: 'ENOENT' })
  await rename(second, join(other, 'previous'))
  await mkdir(second)
  assert.equal(await service.canRead(room), false)
  await assert.rejects(service.configure({ folderId: extra.id, grants: [project] }), { code: 'bot/not-found' })
  const offline = (await service.configure({ folderId: extra.id, grants: [] })).folders[1]
  assert.equal(offline.available, false)
  assert.deepEqual(offline.grants, [])
  const [, replacement] = (await service.configure({ paths: [second] })).folders
  assert.notEqual(replacement.id, extra.id)
  assert.equal(replacement.available, true)
  assert.deepEqual(replacement.grants, [])
  assert.equal((await service.read({ folderId: first.id, path: 'guide.txt' }, project)).text, 'Guide from root 0')
})

test('browsing and name search paginate and bind cursors to scope, query and authorization', async t => {
  const { folder, service } = await fixture(t)
  await mkdir(join(folder, '项目'))
  await Promise.all([
    writeFile(join(folder, '目录.csv'), 'row'),
    writeFile(join(folder, 'brand.txt'), 'root'),
    writeFile(join(folder, '项目', 'brand.md'), '# brand'),
    writeFile(join(folder, '项目', 'unrelated.txt'), 'test content'),
  ])
  await service.configure({ path: folder })
  await service.configure({ grants: [room, bot] })
  const first = await service.list({ limit: 1 }, room)
  assert.equal(first.entries[0].kind, 'folder')
  assert.ok(first.nextCursor)
  await assert.rejects(service.list({ limit: 1, cursor: first.nextCursor }, bot), { code: 'bot/stale' })
  await assert.rejects(service.list({ query: 'brand', cursor: first.nextCursor }, room), { code: 'bot/stale' })
  const rest = await service.list({ limit: 5, cursor: first.nextCursor }, room)
  assert.deepEqual(new Set(rest.entries.map(entry => entry.path)), new Set(['brand.txt', '目录.csv']))
  const results = []
  let cursor
  do {
    const page = await service.list({ query: 'brand', cursor, limit: 1 }, room)
    results.push(...page.entries.map(entry => entry.path))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(new Set(results), new Set(['brand.txt', '项目/brand.md']))
  assert.deepEqual((await service.list({ query: 'test content' }, room)).entries, [])
  await service.configure({ grants: [room] })
  await assert.rejects(service.list({ cursor: first.nextCursor }, room), { code: 'bot/stale' })
})

test('traversal, links and protected data cannot reach the shared library', async t => {
  const { folder, home, other, protectedPath, service } = await fixture(t)
  await writeFile(join(protectedPath, 'private.txt'), 'private')
  await assert.rejects(service.configure({ path: home }), { code: 'bot/forbidden' })
  await assert.rejects(service.configure({ path: other }), { code: 'bot/forbidden' })
  await service.configure({ path: folder })
  await writeFile(join(folder, '.settings.json'), 'private')
  for (const path of ['../other/protected/private.txt', '/etc/passwd', 'C:\\Windows\\test', 'x/../y', 'x\\..\\private.txt', 'x:stream', '.settings.json']) {
    await assert.rejects(service.read({ path }), { code: 'bot/invalid' })
  }
  if (process.platform === 'win32') return
  await symlink(join(protectedPath, 'private.txt'), join(folder, 'shortcut.txt'))
  await symlink(protectedPath, join(folder, 'shortcut'))
  for (const path of ['shortcut.txt', 'shortcut/private.txt']) await assert.rejects(service.read({ path }))
  assert.deepEqual((await service.list({ query: 'shortcut' })).entries, [])
  assert.deepEqual((await service.list({})).entries, [])
})

test('read clips long UTF-8 excerpts and grants raw binary previews only to the owner', async t => {
  const { folder, service } = await fixture(t)
  await Promise.all([
    writeFile(join(folder, 'large.md'), '浅'.repeat(100_000)),
    writeFile(join(folder, 'manual.pdf'), '%PDF-1.6\ndocument'),
  ])
  await service.configure({ path: folder })
  await service.configure({ grants: [bot] })
  const snippet = await service.read({ path: 'large.md' }, bot)
  assert.equal(snippet.truncated, true)
  assert.ok(snippet.text.length > 1024 && snippet.text.length < 100_000)
  assert.match(snippet.text, /^浅+$/u)
  const model = await service.read({ path: 'manual.pdf', bytes: true }, bot)
  assert.equal(model.kind, 'file')
  assert.equal(model.mime, 'application/pdf')
  assert.equal(model.base64, undefined)
  const owner = await service.read({ path: 'manual.pdf', bytes: true })
  assert.equal(Buffer.from(owner.base64, 'base64').toString(), '%PDF-1.6\ndocument')
})

test('text continuation preserves UTF-8, line positions and the current revision and grant', async t => {
  const { folder, service } = await fixture(t)
  const path = 'manual.txt'
  await writeFile(join(folder, path), '\uFEFFAlpha\n你好🙂Tail\nThird\n')
  await service.configure({ path: folder })
  await service.configure({ grants: [bot, room] })
  const first = await service.read({ path, textBytes: 9 }, bot)
  assert.equal(first.text, 'Alpha\n')
  assert.equal(first.firstLine, 1)
  assert.ok(first.nextCursor)
  await assert.rejects(service.read({ path, cursor: first.nextCursor }, room), { code: 'bot/stale' })
  const second = await service.read({ path, textBytes: 9, cursor: first.nextCursor }, bot)
  assert.equal(second.text, '你好')
  assert.equal(second.firstLine, 2)
  assert.equal(second.startsMidLine, undefined)
  const third = await service.read({ path, textBytes: 9, cursor: second.nextCursor }, bot)
  assert.equal(third.text, '🙂Tail\n')
  assert.equal(third.firstLine, 2)
  assert.equal(third.startsMidLine, true)
  const last = await service.read({ path, textBytes: 9, cursor: third.nextCursor }, bot)
  assert.equal(last.text, 'Third\n')
  assert.equal(last.firstLine, 3)
  assert.equal(last.nextCursor, undefined)
  const stale = await service.read({ path, textBytes: 9 }, bot)
  await writeFile(join(folder, path), 'Replacement')
  await assert.rejects(service.read({ path, cursor: stale.nextCursor }, bot), { code: 'bot/stale' })
})

test('owner previews large text using an excerpt without trying to return all its bytes', async t => {
  const { folder, service } = await fixture(t)
  const path = 'long.txt'
  await writeFile(join(folder, path), Buffer.alloc(16 * 1024 * 1024 + 1, 'a'))
  await service.configure({ path: folder })
  const row = await service.read({ path, bytes: true, preview: true })
  assert.equal(row.text.length, 48 * 1024)
  assert.equal(row.truncated, true)
  assert.equal(row.base64, undefined)
  await assert.rejects(service.read({ path, bytes: true }), { code: 'bot/refused' })
})

test('an explicit app data root and its ancestors cannot be configured as a shared folder', async t => {
  const { folder, other, protectedPath, rt } = await fixture(t)
  const service = createLibraryFolders({ home: rt.home }, { protectedRoot: protectedPath })
  t.after(() => service.dispose())
  await assert.rejects(service.configure({ path: protectedPath }), { code: 'bot/forbidden' })
  await assert.rejects(service.configure({ path: other }), { code: 'bot/forbidden' })
  const child = join(protectedPath, 'child')
  await mkdir(child)
  await assert.rejects(service.configure({ path: child }), { code: 'bot/forbidden' })
  assert.equal((await service.configure({ path: folder })).available, true)
})

test('saving publishes one complete file and never overwrites an existing entry', async t => {
  const { folder, service } = await fixture(t)
  await mkdir(join(folder, '项目'))
  await service.configure({ path: folder })
  const result = await service.save({ directory: '项目', name: '报告.md', bytes: Buffer.from('Report body') })
  assert.equal(result.path, '项目/报告.md')
  assert.equal(await readFile(join(folder, '项目', '报告.md'), 'utf8'), 'Report body')
  await assert.rejects(service.save({ directory: '项目', name: '报告.md', bytes: Buffer.from('different') }), { code: 'bot/conflict' })
  await assert.rejects(service.save({ name: '../report.md', bytes: Buffer.from('different') }), { code: 'bot/invalid' })
  assert.deepEqual(await readdir(join(folder, '项目')), ['报告.md'])
  assert.equal(await readFile(join(folder, '项目', '报告.md'), 'utf8'), 'Report body')
})

test('saving aborts and removes staged data if the destination is replaced before publishing', async t => {
  const { folder, rt, service } = await fixture(t)
  const destination = join(folder, 'destination')
  const moved = join(folder, 'moved')
  await mkdir(destination)
  await service.configure({ path: folder })
  let checks = 0
  rt.readOnly = () => {
    if (++checks === 2) {
      renameSync(destination, moved)
      mkdirSync(destination)
    }
    return false
  }
  await assert.rejects(service.save({ directory: 'destination', name: 'report.md', bytes: Buffer.from('private') }), { code: 'bot/stale' })
  assert.deepEqual(await readdir(destination), [])
  assert.deepEqual(await readdir(moved), [])
  assert.deepEqual(new Set(await readdir(folder)), new Set(['destination', 'moved']))
})

test('detects replacement after preview and returns the full bytes for bounded text previews', async t => {
  const { folder, service } = await fixture(t)
  const path = 'same.txt'
  const original = 'First version'
  await writeFile(join(folder, path), original)
  await service.configure({ path: folder })
  await service.configure({ grants: [bot] })
  const selected = await service.read({ path, bytes: true })
  assert.equal(Buffer.from(selected.base64, 'base64').toString(), original)
  assert.equal((await service.list()).entries[0].revision, selected.revision)
  await rename(join(folder, path), join(folder, 'old.txt'))
  await writeFile(join(folder, path), 'Other version')
  await assert.rejects(service.read({ path, revision: selected.revision }, bot), { code: 'bot/stale' })
  assert.equal((await service.read({ path }, bot)).text, 'Other version')
})

test('Office previews reuse the desktop format for guarded bytes without changing the model read result', async t => {
  const { folder, rt, service } = await fixture(t)
  const path = '品牌手册.docx'
  await writeFile(join(folder, path), 'test-office-package')
  let calls = 0
  rt.convertOfficeToPdf = async (input, ext) => {
    calls += 1
    assert.ok(Buffer.isBuffer(input))
    assert.equal(input.toString(), 'test-office-package')
    assert.equal(ext, '.docx')
    return { status: 'ok', bytes: Buffer.from('%PDF-1.6\ntest') }
  }
  await service.configure({ path: folder })
  await service.configure({ grants: [room] })
  assert.equal((await service.read({ path, bytes: true, preview: true }, room)).kind, 'file')
  assert.equal((await service.read({ path, bytes: true })).kind, 'file')
  const preview = await service.read({ path, bytes: true, preview: true })
  assert.equal(calls, 1)
  assert.equal(preview.kind, 'pdf')
  assert.equal(preview.convertedFrom, '.docx')
  assert.equal(Buffer.from(preview.base64, 'base64').toString(), '%PDF-1.6\ntest')
})
