import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XQAAAAASUVORK5CYII=',
  'base64',
)

const TEAM = {
  version: 1,
  mainBotIds: ['b1'],
  revision: 1,
  bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Helper', role: 'Assistant', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  questions: {},
}

test('image endpoint previews original edit references from the user inbox and session history', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-reference-preview-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { b1: { ...TEAM.bots.b1, segments: [{ sessionId: 'bot-earlier', endedAt: 20 }] } },
    agents: { a1: { id: 'a1', name: 'Agent', sessions: ['agent-session'], createdAt: 1 } },
  }))
  const file = (attachmentId, name = 'momo-image-reference-1.png', bytes = TINY_PNG.length) => ({
    type: 'file', attachment: { attachmentId, name, bytes },
  })
  const user = content => ({ source: { kind: 'user' }, content })
  const item = (seq, content, type = 'user/message') => ({ event: { seq, type, data: user(content) } })
  const read = []
  const ctx = fakeContext({ services: {
    agents: new Map([['agent-session', { inbox: { nextTurn: [user([file('queue')])] } }]]),
    attachments: {
      readImage: async () => assert.fail('verbatim attachments must use readFileStream'),
      async *readFileStream(ref) {
        read.push(ref.attachmentId)
        if (ref.attachmentId === 'missing') throw new Error('Attachment no longer exists')
        const bytes = ref.attachmentId === 'bad' ? Buffer.alloc(TINY_PNG.length) : TINY_PNG
        yield bytes.subarray(0, 16)
        yield bytes.subarray(16)
      },
    },
  } })
  ctx.sessionController = { page: async ({ address }) => ({ hasMore: false, records: {
    'bot-earlier': [item(1, [file('earlier')])],
    'agent-session': [
      item(1, [file('agent'), file('notes', 'notes.png'), file('bad'), file('short', 'momo-image-reference-2.png', TINY_PNG.length + 1), file('missing'), file('big', 'momo-image-reference-4.png', 11 * 1024 * 1024)]),
      item(2, [file('tool')], 'tool/result'),
    ],
  }[address.sessionId] ?? [] }) }
  t.after(() => { ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let fetch
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') fetch = options.fetch
    return register(options)
  }
  apply(ctx, { home })
  const image = async (sessionId, attachmentId, preview) => {
    const res = await fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({
      endpoint: 'image', payload: { sessionId, attachmentId, preview },
    }) }))
    return res.json()
  }
  for (const [sessionId, attachmentId] of [['agent-session', 'queue'], ['agent-session', 'agent'], ['bot-earlier', 'earlier']]) {
    for (const preview of [true, false]) {
      const result = await image(sessionId, attachmentId, preview)
      assert.equal(result.ok, true, `${attachmentId}: ${JSON.stringify(result.error)}`)
      assert.deepEqual(result.value, { mime: 'image/png', data: TINY_PNG.toString('base64') })
    }
  }
  for (const id of ['notes', 'bad', 'short', 'missing', 'big', 'tool']) {
    const result = await image('agent-session', id, true)
    assert.equal(result.ok, false, id)
    assert.equal(result.error.code, 'bot/not-found', id)
  }
  assert.equal((await image('b1', 'agent', true)).error.code, 'bot/not-found')
  assert.equal((await image('unknown', 'agent', true)).error.code, 'bot/not-found')
  assert.deepEqual(read, ['queue', 'queue', 'agent', 'agent', 'earlier', 'earlier', 'bad', 'short', 'missing'])
})

test('image endpoint loads generated native and PTC image references', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-generated-img-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services: { attachments: { readImage: async () => ({ data: TINY_PNG }) } } })
  ctx.sessionController = { page: async () => ({ hasMore: false, records: [
    { event: { seq: 1, type: 'tool/result', data: { meta: { kind: 'momo-image-generation', source: 'cloud', image: { attachmentId: 'att-generated', mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length } } } } },
    { event: { seq: 2, type: 'tool/ptc-dispatch', data: { meta: { kind: 'momo-image-generation', source: 'custom', image: { attachmentId: 'att-generated-ptc', mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length } } } } },
  ] }) }
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { routes[options.path] = options; return register(options) }
  apply(ctx, { home })
  try {
    for (const attachmentId of ['att-generated', 'att-generated-ptc']) {
      const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
        method: 'POST', body: JSON.stringify({ endpoint: 'image', payload: { sessionId: 'b1', attachmentId } }),
      }))
      const result = await response.json()
      assert.equal(result.ok, true, attachmentId)
      assert.equal(result.value.data, TINY_PNG.toString('base64'))
    }
  } finally { ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
})

test('compact Bot and Agent history shows saved image results with their original session IDs', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-image-history-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { b1: { ...TEAM.bots.b1, segments: [{ sessionId: 'bot-earlier', endedAt: 20 }] } },
    agents: { a1: { id: 'a1', name: 'Agent', sessions: ['agent-session'], createdAt: 1 } },
    exchangeTurns: { 'bot-earlier': [2], 'agent-session': [2] },
  }))
  const result = (sessionId, seq, type, turn) => ({
    seq, time: seq, type, data: { turn, meta: {
      kind: 'momo-image-generation', source: type === 'tool/result' ? 'cloud' : 'custom',
      image: { attachmentId: `${sessionId}-${seq}`, mediaType: 'image/png', name: 'result.png', width: 1, height: 1, bytes: TINY_PNG.length },
    } },
  })
  const ctx = fakeContext({ services: { attachments: { readImage: async () => ({ data: TINY_PNG }) } } })
  ctx.sessionController = {
    page: async ({ address: { sessionId }, beforeSeq }) => ({
      hasMore: false,
      records: (sessionId === 'b1' ? [] : [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        result(sessionId, 2, 'tool/result', 1),
        result(sessionId, 3, 'tool/ptc-dispatch', 1),
        { seq: 4, type: 'turn/start', data: { turn: 2 } },
        result(sessionId, 5, 'tool/result', 2),
      ]).filter(event => beforeSeq === undefined || event.seq < beforeSeq).map(event => ({ event })),
    }),
  }
  t.after(() => { ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let fetch
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') fetch = options.fetch
    return register(options)
  }
  apply(ctx, { home })
  const call = async (endpoint, payload) => {
    const res = await fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    const message = await res.json()
    assert.equal(message.ok, true, `${endpoint}: ${JSON.stringify(message.error)}`)
    return message.value
  }
  const bot = await call('chat', { botId: 'b1', cursor: { part: 0 }, steps: true })
  const agent = await call('agent-chat', { agentId: 'a1', steps: true })
  assert.equal(bot.sessionId, 'b1')
  for (const [page, sessionId] of [[bot, 'bot-earlier'], [agent, 'agent-session']]) {
    assert.deepEqual(page.items.filter(item => item.imageRefs), [2, 3].map(seq => ({
      kind: 'bot', text: '', seq, turn: 1, time: seq, sessionId,
      imageRefs: [{ attachmentId: `${sessionId}-${seq}`, mime: 'image/png', name: 'result.png' }],
    })))
    const { attachmentId } = page.items.find(item => item.imageRefs).imageRefs[0]
    assert.equal((await call('image', { sessionId, attachmentId })).data, TINY_PNG.toString('base64'))
  }
})

test('image endpoint loads tool/result images (event.data.message.content) and subagent child images', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tool-img-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const pagedAddresses = []
  const ctx = fakeContext({
    services: {
      attachments: {
        readImage: async () => ({ data: TINY_PNG }),
      },
    },
  })
  ctx.sessionController = {
    page: async ({ address }) => {
      pagedAddresses.push(address)
      if (address.kind === 'session' && address.sessionId === 'b1') {
        return {
          hasMore: false,
          records: [
            {
              event: {
                seq: 3,
                type: 'tool/result',
                data: {
                  callId: 'call-read-img',
                  message: {
                    content: [
                      { type: 'text', text: 'Read image diagram.png' },
                      {
                        type: 'image',
                        attachment: { attachmentId: 'att-tool-1', mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length },
                      },
                    ],
                  },
                },
              },
            },
          ],
        }
      }
      if (address.kind === 'subagent' && address.parentSessionId === 'b1' && address.childSessionId === 'sub-9') {
        return {
          hasMore: false,
          records: [
            {
              event: {
                seq: 2,
                type: 'tool/result',
                data: {
                  callId: 'call-sub-img',
                  message: {
                    content: [
                      {
                        type: 'image',
                        attachment: { attachmentId: 'att-sub-1', mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length },
                      },
                    ],
                  },
                },
              },
            },
          ],
        }
      }
      if (address.kind === 'subagent' && address.parentSessionId === 'sub-9' && address.childSessionId === 'sub-nested-2') {
        return {
          hasMore: false,
          records: [
            {
              event: {
                seq: 1,
                type: 'tool/result',
                data: {
                  callId: 'call-nested-img',
                  message: {
                    content: [
                      {
                        type: 'image',
                        attachment: { attachmentId: 'att-nested-1', mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length },
                      },
                    ],
                  },
                },
              },
            },
          ],
        }
      }
      if (address.kind === 'subagent') {
        throw Object.assign(new Error('Unauthorized subagent'), { code: 'subagent/unauthorized' })
      }
      return { hasMore: false, records: [] }
    },
  }

  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }

  apply(ctx, { home })
  const callApi = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  try {
    const res1 = await callApi('image', { sessionId: 'b1', attachmentId: 'att-tool-1', preview: true })
    assert.equal(res1.ok, true)
    assert.equal(res1.value.mime, 'image/png')
    assert.equal(res1.value.data, TINY_PNG.toString('base64'))

    const res2 = await callApi('image', { sessionId: 'sub-9', parent: 'b1', mode: 'one-shot', attachmentId: 'att-sub-1', preview: false })
    assert.equal(res2.ok, true)
    assert.equal(res2.value.mime, 'image/png')
    assert.equal(res2.value.data, TINY_PNG.toString('base64'))
    assert.deepEqual(pagedAddresses.at(-1), {
      kind: 'subagent',
      parentSessionId: 'b1',
      childSessionId: 'sub-9',
      mode: 'one-shot',
    })

    const badParent = await callApi('image', { sessionId: 'sub-9', parent: 'unknown-parent', attachmentId: 'att-sub-1' })
    assert.equal(badParent.ok, false)
    assert.equal(badParent.error.code, 'bot/not-found')

    // Nested subagent (b1 -> sub-9 -> sub-nested-2) succeeds when verified ancestors chain up to known root b1.
    const nestedRes = await callApi('image', {
      sessionId: 'sub-nested-2',
      parent: 'sub-9',
      mode: 'one-shot',
      ancestors: [{ sessionId: 'b1' }, { sessionId: 'sub-9', mode: 'one-shot' }],
      attachmentId: 'att-nested-1',
      preview: false,
    })
    assert.equal(nestedRes.ok, true)
    assert.equal(nestedRes.value.mime, 'image/png')

    // Forged ancestor hop is rejected by passive DSH hop verification.
    const forgedNested = await callApi('image', {
      sessionId: 'sub-nested-2',
      parent: 'sub-forged',
      ancestors: [{ sessionId: 'b1' }, { sessionId: 'sub-forged', mode: 'one-shot' }],
      attachmentId: 'att-nested-1',
    })
    assert.equal(forgedNested.ok, false)
    assert.equal(forgedNested.error.code, 'bot/not-found')
  } finally {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})
