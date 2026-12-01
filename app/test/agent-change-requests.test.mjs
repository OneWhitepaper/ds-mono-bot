import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as forge from '../ui/src/agent-change-requests-api.js'

const { followAgentChangeRequests, safeForgeLink } = forge

const encoder = new TextEncoder()
const ready = { checkout: { state: 'ready', checkout: { branch: 'dev' } } }

test('the MoMo renderer receives the loaded checkout after the pending frame', async () => {
  const signal = new AbortController().signal
  const frames = []
  const response = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode(': keepalive\n\nevent: frame\ndata: {"checkout":{"state":"pending"}}\n\n'))
    controller.enqueue(encoder.encode(`event: frame\ndata: ${JSON.stringify(ready)}\n`))
    controller.enqueue(encoder.encode('\n'))
    controller.close()
  } }))
  await followAgentChangeRequests('agent', signal, state => frames.push(state), async (path, options) => {
    assert.equal(path, 'api/bot/workspace-forge?id=agent')
    assert.equal(options.signal, signal)
    return response
  })
  assert.deepEqual(frames, [{ checkout: { state: 'pending' } }, ready])
})

test('the renderer distinguishes a disabled Forge bundle and refused host reads', async () => {
  const signal = new AbortController().signal
  await assert.rejects(followAgentChangeRequests('agent', signal, () => {}, async () => Response.json({ error: { code: 'bot/forge-off' } }, { status: 409 })), { code: 'bot/forge-off' })
  const body = 'event: error\ndata: {"code":"bot/refused","message":"Session closed"}\n\n'
  await assert.rejects(followAgentChangeRequests('agent', signal, () => {}, async () => new Response(body)), { code: 'bot/refused', message: 'Session closed' })
})

test('a forge website link cannot open a script, a local file or embed credentials', () => {
  assert.equal(safeForgeLink('https://git.example/project/merge_requests/4'), 'https://git.example/project/merge_requests/4')
  assert.equal(safeForgeLink('javascript:alert(1)'), null)
  assert.equal(safeForgeLink('https://user:password@git.example/'), null)
  assert.equal(safeForgeLink('file:///tmp/foo'), null)
})

const hunk = { oldStart: 12, newStart: 18, oldLines: 3, newLines: 4,
  lines: [' context', '-old', '+new', '+next', ' end', '\\ No newline at end of file'] }

test('diff references number each side independently and cannot span sides or hunks', () => {
  assert.equal(typeof forge.numberForgeHunk, 'function')
  const numbered = forge.numberForgeHunk(hunk)
  assert.deepEqual(numbered.map(({ old, next }) => [old, next]), [
    [12, 18], [13, null], [null, 19], [null, 20], [14, 21], [null, null],
  ])
  const line = (row, side) => ({ hunk: 0, side, line: numbered[row][side] })
  assert.deepEqual(forge.forgeLineRange(line(3, 'next'), line(2, 'next')),
    { side: 'next', startLine: 19, endLine: 20 })
  assert.equal(forge.forgeLineRange(line(2, 'next'), line(1, 'old')), null)
  assert.equal(forge.forgeLineRange(line(2, 'next'), { hunk: 1, side: 'next', line: 44 }), null)
  assert.equal(forge.forgeLineRange(line(5, 'next'), line(5, 'next')), null)
})

test('draft suggestions distinguish local comparisons and a PR diff at a specific head', () => {
  assert.equal(typeof forge.formatForgeDraft, 'function')
  const common = { path: 'src/main.js', anchor: { side: 'next', startLine: 19, endLine: 20 },
    comments: [{ body: 'Keep the boundary check.\nReturn early.' }] }
  const pull = forge.formatForgeDraft({ ...common, url: 'https://github.com/example/repo/pull/2', headSha: 'c'.repeat(40) })
  assert.match(pull, /https:\/\/github\.com\/example\/repo\/pull\/2 @ c{40}/)
  assert.match(pull, /src\/main\.js:19–20 \(After changes\)/)
  assert.match(pull, /\n> Keep the boundary check\.\n> Return early\.$/)

  const local = forge.formatForgeDraft({ ...common,
    checkout: { branch: 'feature/cache', commit: '3d4e5f6' }, scope: 'Changes since base', base: 'origin/main',
    anchor: { side: 'old', startLine: 54, endLine: 54 } })
  assert.match(local, /Local checkout: feature\/cache @ 3d4e5f6/)
  assert.match(local, /Changes since base\nCompared with origin\/main/)
  assert.match(local, /src\/main\.js:54 \(Before changes\)/)
})

test('a whole existing discussion preserves both comments and the original line commit', () => {
  assert.equal(typeof forge.formatForgeDraft, 'function')
  const output = forge.formatForgeDraft({ url: 'https://github.com/example/repo/pull/2', headSha: 'c'.repeat(40),
    path: 'src/renamed.js', anchor: { side: 'old', startLine: 23, endLine: 26, commit: 'b'.repeat(40) }, comments: [
      { author: { login: 'reviewer' }, body: 'This now relies on an optional value.' },
      { author: { login: 'author' }, body: 'Agreed, will add a guard.' },
    ] })
  assert.match(output, /src\/renamed\.js:23–26 \(Before changes\) @ b{40}/)
  assert.match(output, /> reviewer\n> This now relies on an optional value\.\n\n> author\n> Agreed, will add a guard\./)
  assert.equal(forge.formatForgeDraft({ path: 'src/a.js', comments: [{ body: '  ' }] }), null)
})

test('a PR details read changes on new same-head checks or review data, not duplicate frames', () => {
  assert.equal(typeof forge.forgeDetailsVersion, 'function')
  const entry = { reviewRevision: 0, snapshot: { headSha: 'a'.repeat(40), updatedAt: '2026-11-26T01:00:00Z',
    checksRollup: 'pending', checks: [{ name: 'build', state: 'pending', completedAt: null }], unresolvedThreads: 1 } }
  for (const view of ['checks', 'review']) {
    assert.equal(forge.forgeDetailsVersion(view, structuredClone(entry)), forge.forgeDetailsVersion(view, entry))
    const newer = { ...entry, snapshot: { ...entry.snapshot, updatedAt: '2026-11-26T01:15:00Z' } }
    assert.notEqual(forge.forgeDetailsVersion(view, newer), forge.forgeDetailsVersion(view, entry))
  }
  const finished = { ...entry, snapshot: { ...entry.snapshot,
    checksRollup: 'success', checks: [{ name: 'build', state: 'success', completedAt: '2026-11-26T01:17:00Z' }] } }
  assert.notEqual(forge.forgeDetailsVersion('checks', finished), forge.forgeDetailsVersion('checks', entry))
  assert.equal(forge.forgeDetailsVersion('review', finished), forge.forgeDetailsVersion('review', entry))
  assert.notEqual(forge.forgeDetailsVersion('review', { ...entry, reviewRevision: 1 }), forge.forgeDetailsVersion('review', entry))
  assert.equal(forge.forgeDetailsVersion('diff', finished), forge.forgeDetailsVersion('diff', entry))
})
