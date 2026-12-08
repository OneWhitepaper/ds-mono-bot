import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInThisContext } from 'node:vm'
import { build } from 'esbuild'
import { buildAgentTurnSections } from '../ui/src/agent-turn-presentation.js'

const nodeModules = fileURLToPath(new URL('../node_modules', import.meta.url))
const { outputFiles: [bundle] } = await build({
  stdin: {
    contents: `export { buildSessionRowParts, groupGeneratedImageRows } from './ui/src/session-transcript.js'`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  platform: 'browser', format: 'cjs', bundle: true, write: false, nodePaths: [nodeModules],
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'desktop-primitives',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'projection-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'projection-stub' }, () => ({
        contents: `export const MarkdownText = () => null; export const writeClipboard = async () => true;
          export const fileExtension = () => ''; export const fileSizeText = () => '';
          export const projectUserText = undefined, FileTypeIcon = undefined, JsonBlock = undefined;`,
        loader: 'js',
      }))
    },
  }],
})
const projection = { exports: {} }
runInThisContext(`(function(require, module, exports) { ${bundle.text}\n})`, 'image-gallery-projection.cjs')(
  createRequire(import.meta.url), projection, projection.exports,
)
const { buildSessionRowParts, groupGeneratedImageRows } = projection.exports

const row = (key, kind, turn = 1, rest) => ({ key, kind, turn, ...rest })
const image = (key, turn = 1, status = 'complete') => row(key, 'generated-image', turn, { status })

test('image galleries join committed and live output at the first image without reordering other rows', () => {
  const first = image('first')
  const reply = row('reply', 'assistant')
  const unrelated = row('lookup', 'tool', 1, { toolName: 'read_file' })
  const second = image('second', 1, 'running')
  const third = image('third', 1, 'failed')
  const final = row('final', 'assistant')
  const committed = [first, reply, unrelated]
  const live = [second, third, final]
  const result = groupGeneratedImageRows({ committed, live })
  assert.deepEqual(result.committed.map(row => row.key), ['first', 'reply', 'lookup'])
  assert.deepEqual(result.live, [final])
  assert.equal(result.committed[1], reply)
  assert.equal(result.committed[2], unrelated)
  const gallery = result.committed[0].galleryRows
  assert.deepEqual(gallery, [first, second, third])
  assert.equal(gallery[1], second)
  assert.equal(first.galleryRows, undefined)

  const committedWithImages = [...committed, ...live]
  const settled = groupGeneratedImageRows({ committed: committedWithImages, live: [] })
  assert.equal(settled.committed[0].key, result.committed[0].key)
  assert.deepEqual(settled.committed[0].galleryRows, gallery)
  assert.equal(groupGeneratedImageRows({ committed: committedWithImages, live: [final] }).committed, settled.committed)
})

test('galleries stop at same-turn human input and permission prompts, turn changes, and unknown image scopes', () => {
  const first = image('first')
  const second = image('second')
  const permission = row('allow', 'tool', 1, { toolName: 'write_file', block: { argsRaw: '{"sandbox_permissions":"danger-full-access"}' } })
  const third = image('third')
  const fourth = image('fourth')
  const user = row('user', 'user')
  const fifth = image('fifth')
  const unknown = row('unknown', 'generated-image', null)
  const sixth = image('sixth')
  const next = image('next', 2)
  const committed = [first, second, permission, third, fourth, user, fifth, unknown, sixth, next]
  const groups = groupGeneratedImageRows({ committed, live: [] }).committed
  assert.deepEqual(groups.map(row => row.key), ['first', 'allow', 'third', 'user', 'fifth', 'unknown', 'sixth', 'next'])
  assert.deepEqual(groups[0].galleryRows, [first, second])
  assert.deepEqual(groups[2].galleryRows, [third, fourth])
  assert.equal(groups[4], fifth)
  assert.equal(groups[5], unknown)
  assert.equal(groups[6], sixth)
  assert.equal(groups[7], next)
})

test('a nested permission prompt splits native and PTC image galleries at its dispatch, keeping results outside Agent trajectory', () => {
  const turn = { turn: 1, step: 1 }
  const prompt = { name: 'generate_image', arguments: { prompt: 'A flower' } }
  const nested = (subCallId, details) => ({ rootCallId: 'program', parentCallId: 'program', subCallId, ...details })
  const meta = attachmentId => ({ kind: 'momo-image-generation', source: 'cloud', image: { attachmentId, mediaType: 'image/png', width: 1, height: 1, bytes: 70 } })
  const success = id => ({ ...turn, message: { toolCallId: id }, meta: meta(id) })
  const events = [
    ['turn/start', turn], ['step/start', turn],
    ['tool/call', { ...turn, callId: 'program', name: 'run_code' }],
    ['tool/call', { ...turn, callId: 'first', ...prompt }],
    ['tool/ptc-dispatch-start', nested('second', prompt)],
    ['tool/ptc-dispatch', nested('second', { ...prompt, meta: meta('second') })],
    ['tool/result', success('first')],
    ['tool/ptc-dispatch-start', nested('question', { name: 'ask_user_question' })],
    ['tool/ptc-dispatch', nested('question', { name: 'ask_user_question' })],
    ['tool/call', { ...turn, callId: 'third', ...prompt }],
    ['tool/ptc-dispatch-start', nested('fourth', prompt)],
    ['tool/result', success('third')],
    ['tool/ptc-dispatch', nested('fourth', { ...prompt, meta: meta('fourth') })],
    ['tool/result', { ...turn, message: { toolCallId: 'program' } }],
    ['turn/end', { ...turn, reason: { kind: 'completed' } }],
  ].map(([type, data], index) => ({ type, data, seq: index + 1, time: 1000 + index }))
  const inputs = { header: {}, events, writing: null }
  for (const agentCommands of [true, false]) {
    const raw = buildSessionRowParts(inputs, { sessionId: 'one', agentCommands })
    assert.deepEqual(raw.committed.filter(row => row.kind === 'generated-image').map(row => row.callId), ['first', 'second', 'third', 'fourth'])
    const rows = groupGeneratedImageRows(raw)
    const output = rows.committed.filter(row => row.kind === 'generated-image')
    assert.deepEqual(output.map(row => row.galleryRows.map(image => image.callId)), [['first', 'second'], ['third', 'fourth']])
    assert.deepEqual(output.map(row => row.galleryRows.map(image => image.status)), [['complete', 'complete'], ['complete', 'complete']])
    if (agentCommands) {
      const sections = buildAgentTurnSections({ ...rows, events, sessionId: 'one' })
      const items = sections.flatMap(section => section.items ?? [section])
      assert.deepEqual(items.filter(item => item.row.kind === 'generated-image').map(item => item.process), [false, false])
    }
  }
})
