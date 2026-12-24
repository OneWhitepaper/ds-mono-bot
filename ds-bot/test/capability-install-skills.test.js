import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseInstallInput } from '../src/host/capability-install-input.js'
import { prepareSkill } from '../src/host/capability-install-skills.js'
import { directoryLinkType } from './fixtures/filesystem-links.js'

const document = '# Instructions\n\nRead [the guide](references/guide.md).\n'
const skill = name => `---\nname: ${name}\ndescription: >-\n  Read local resources\n  before performing work.\nmetadata:\n  name: other\n---\n${document}`

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(), 'momo-install-fixture-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const folder = join(path, 'source')
  const root = join(path, 'staging')
  await mkdir(folder)
  await mkdir(root)
  return { folder, root, source: { kind: 'skill', sourceType: 'local', path: folder } }
}

async function put(folder, files) {
  for (const [path, body] of files) {
    const base = path.slice(0, path.lastIndexOf('/'))
    if (base) await mkdir(join(folder, base), { recursive: true })
    await writeFile(join(folder, path), body)
  }
}

test('stages a complete local skill, including hidden files and binary resources', async t => {
  const { folder, root, source } = await fixture(t)
  const bytes = Buffer.from([0, 174, 223, 255])
  const raw = skill('fixture')
  await put(folder, [
    ['SKILL.md', raw], ['references/guide.md', 'fixture guide'], ['assets/demo.bin', bytes], ['.defaults', 'example'],
  ])
  const result = await prepareSkill(source, { root })
  assert.equal(result.name, 'fixture')
  assert.equal(result.description, 'Read local resources before performing work.')
  assert.equal(result.content, document.trim())
  assert.equal(await readFile(join(result.directory, 'SKILL.md'), 'utf8'), raw)
  assert.equal(await readFile(join(result.directory, 'references/guide.md'), 'utf8'), 'fixture guide')
  assert.deepEqual(await readFile(join(result.directory, 'assets/demo.bin')), bytes)
  assert.equal(await readFile(join(result.directory, '.defaults'), 'utf8'), 'example')
  assert.match(result.digest, /^[a-f0-9]{64}$/)
  assert.equal(result.fileCount, 4)
  const repeated = await prepareSkill(source, { root })
  assert.equal(repeated.digest, result.digest)
  await repeated.cleanup()
  await result.cleanup()
  await assert.rejects(readFile(join(result.directory, 'SKILL.md')), { code: 'ENOENT' })
})

test('requires path selection for duplicate names and rejects a changed local source', async t => {
  const { folder, root, source } = await fixture(t)
  await put(folder, [['first/SKILL.md', skill('duplicate')], ['second/SKILL.md', skill('duplicate')], ['second/guide.md', 'second']])
  const review = await prepareSkill(source, { root })
  assert.deepEqual(review.candidates.map(({ path, name }) => [path, name]), [['first', 'duplicate'], ['second', 'duplicate']])
  assert.deepEqual(await readdir(root), [])
  const selected = await prepareSkill(review.source, { root, skillPath: 'second' })
  assert.equal(await readFile(join(selected.directory, 'guide.md'), 'utf8'), 'second')
  await selected.cleanup()
  await assert.rejects(prepareSkill(review.source, { root, skillPath: '../second' }), /path/i)
  await writeFile(join(folder, 'second/guide.md'), 'edited')
  await assert.rejects(prepareSkill(review.source, { root, skillPath: 'second' }), /changed/i)
})

test('rejects symlinks, oversized resources, and cancellation without leaving staged files', async t => {
  const { folder, root, source } = await fixture(t)
  await put(folder, [['SKILL.md', skill('fixture')]])
  const linked = join(folder, 'linked')
  await symlink(root, linked, directoryLinkType)
  await assert.rejects(prepareSkill(source, { root }), /symlink/i)
  await rm(linked, { recursive: true })
  await put(folder, [['large.bin', '']])
  await truncate(join(folder, 'large.bin'), 16 * 1024 * 1024)
  await assert.rejects(prepareSkill(source, { root }), /size/i)
  await rm(join(folder, 'large.bin'))
  await assert.rejects(prepareSkill(source, { root, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual(await readdir(root), [])
})

const rev = '1'.repeat(40)
const next = '2'.repeat(40)
const tree = '3'.repeat(40)
const hash = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

function githubFixture(paths, additions = [], { branches } = {}) {
  const blobs = new Map(paths.map(([path, text]) => [path, Buffer.from(text)]))
  let head = rev
  const fetched = []
  const fetch = async (url, init) => {
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal instanceof AbortSignal)
    fetched.push(url)
    const { origin, pathname } = new URL(url)
    const parts = pathname.split('/').slice(1).map(decodeURIComponent)
    if (origin === 'https://api.github.com') {
      if (parts.length === 3) return Response.json({ default_branch: 'main' })
      if (parts[3] === 'commits') {
        const sha = parts[4] === 'main' ? head : branches?.[parts[4]] ?? parts[4]
        return /^[a-f0-9]{40}$/.test(sha)
          ? Response.json({ sha, commit: { tree: { sha: tree } } })
          : new Response(null, { status: 404 })
      }
      if (parts[3] === 'git' && parts[4] === 'trees') return Response.json({ sha: tree, truncated: false, tree: [
        ...Array.from(blobs, ([path, bytes]) => ({ path, type: 'blob', mode: '100644', size: bytes.length, sha: hash(bytes) })), ...additions,
      ] })
    } else if (origin === 'https://raw.githubusercontent.com' && parts[2] === rev) {
      const bytes = blobs.get(parts.slice(3).join('/'))
      if (bytes) return new Response(bytes)
    }
    return new Response(null, { status: 404 })
  }
  return { fetch, fetched, advance: () => { head = next } }
}

test('keeps a selected GitHub directory tied to the reviewed commit when a branch moves', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools/tree/main/skills')
  const remote = githubFixture([['skills/one/SKILL.md', skill('one')], ['skills/two/SKILL.md', skill('two')], ['skills/two/references/guide.md', 'remote guide']])
  const review = await prepareSkill(source, { root, fetch: remote.fetch })
  assert.deepEqual(review.candidates.map(({ path }) => path), ['skills/one', 'skills/two'])
  remote.advance()
  const result = await prepareSkill(review.source, { root, fetch: remote.fetch, skillPath: 'skills/two' })
  assert.equal(result.revision, rev)
  assert.equal(await readFile(join(result.directory, 'references', 'guide.md'), 'utf8'), 'remote guide')
  assert.equal(remote.fetched.filter(url => url.endsWith('/commits/main')).length, 1)
  await result.cleanup()
})

test('rejects unsafe GitHub tree paths, symlinks, and submodules before fetching their bytes', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools')
  for (const entry of [
    ['../hidden', '100644', 'blob'], ['linked.md', '120000', 'blob'], ['submodule', '160000', 'commit'],
  ]) {
    const [path, mode, type] = entry
    const remote = githubFixture([['SKILL.md', skill('fixture')]], [{ path, mode, type, size: 3, sha: rev }])
    await assert.rejects(prepareSkill(source, { root, fetch: remote.fetch }), /path|symlink|submodule/i)
    assert.ok(remote.fetched.every(url => url.startsWith('https://api.github.com/')))
  }
  assert.deepEqual(await readdir(root), [])
})


test('resolves normal GitHub tree links whose branch contains a slash', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools/tree/release/v2/docs')
  const remote = githubFixture([['docs/SKILL.md', skill('docs')]], [], { branches: { 'release/v2': rev } })
  const result = await prepareSkill(source, { root, fetch: remote.fetch })
  assert.equal(result.source.ref, 'release/v2')
  assert.equal(result.source.path, 'docs')
  assert.equal(result.revision, rev)
  await result.cleanup()
})

test('requires an explicit choice when both root and nested folders are skills', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools')
  const remote = githubFixture([['SKILL.md', skill('root')], ['nested/SKILL.md', skill('nested')]])
  const review = await prepareSkill(source, { root, fetch: remote.fetch })
  assert.deepEqual(review.candidates.map(({ path }) => path), ['.', 'nested'])
  const result = await prepareSkill(review.source, { root, fetch: remote.fetch, skillPath: '.' })
  assert.equal(result.name, 'root')
  await result.cleanup()
})


test('removes the staged directory when a downloaded resource does not match its Git blob', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools')
  const remote = githubFixture([['SKILL.md', skill('fixture')], ['references/guide.md', 'guide']])
  const fetch = (url, options) => url.endsWith('/references/guide.md') ? new Response('other') : remote.fetch(url, options)
  await assert.rejects(prepareSkill(source, { root, fetch }), /Git object/i)
  assert.deepEqual(await readdir(root), [])
})

test('an explicit SKILL.md link fails when only a nested manifest exists', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools/blob/main/skills/SKILL.md')
  const remote = githubFixture([['skills/nested/SKILL.md', skill('nested')]])
  await assert.rejects(prepareSkill(source, { root, fetch: remote.fetch }), /SKILL\.md/i)
  assert.deepEqual(await readdir(root), [])
})

test('an explicit SKILL.md link selects that skill even when nested skills also exist', async t => {
  const { root } = await fixture(t)
  const source = parseInstallInput('https://github.com/example/tools/blob/main/skills/SKILL.md')
  const remote = githubFixture([['skills/SKILL.md', skill('exact')], ['skills/nested/SKILL.md', skill('nested')]])
  const result = await prepareSkill(source, { root, fetch: remote.fetch })
  assert.equal(result.name, 'exact')
  assert.equal(result.source.file, 'SKILL.md')
  assert.equal(result.skillPath, 'skills')
  assert.equal(result.source.source, source.source)
  await result.cleanup()
  await assert.rejects(prepareSkill(source, { root, fetch: remote.fetch, skillPath: 'skills/nested' }), /SKILL\.md/i)
})

test('requires an encoded ref or commit when a GitHub URL could resolve to multiple refs', async t => {
  const { root } = await fixture(t)
  const raw = 'https://github.com/example/tools/tree/'
  const remote = githubFixture([['docs/SKILL.md', skill('docs')], ['v2/docs/SKILL.md', skill('other')]], [], { branches: { release: next, 'release/v2': rev } })
  await assert.rejects(prepareSkill(parseInstallInput(`${raw}release/v2/docs`), { root, fetch: remote.fetch }), /ambiguous|encode.*ref/i)
  const result = await prepareSkill(parseInstallInput(`${raw}release%2Fv2/docs`), { root, fetch: remote.fetch })
  assert.equal(result.name, 'docs')
  assert.equal(result.revision, rev)
  await result.cleanup()
})

test('preserves text in a multiline plain YAML description', async t => {
  const { folder, root, source } = await fixture(t)
  await put(folder, [['SKILL.md', '---\nname: fixture\ndescription: First line\n  continues on the second line.\n\n  The next paragraph.\n---\nRead the guide.']])
  const result = await prepareSkill(source, { root })
  assert.equal(result.description, 'First line continues on the second line.\nThe next paragraph.')
  await result.cleanup()
})

test('checks a longer GitHub ref containing a plus sign before choosing a short ref', async t => {
  const { root } = await fixture(t)
  const raw = 'https://github.com/example/tools/blob/'
  const remote = githubFixture([
    ['docs/SKILL.md', skill('long-ref')], ['v+2/docs/SKILL.md', skill('short-ref')],
  ], [], { branches: { release: rev, 'release/v+2': rev } })
  await assert.rejects(prepareSkill(parseInstallInput(`${raw}release/v+2/docs/SKILL.md`), { root, fetch: remote.fetch }), /ambiguous/i)
  const result = await prepareSkill(parseInstallInput(`${raw}release%2Fv%2B2/docs/SKILL.md`), { root, fetch: remote.fetch })
  assert.equal(result.source.ref, 'release/v+2')
  assert.equal(result.name, 'long-ref')
  await result.cleanup()
})
