import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { X_MODEL, X_RESPONSES_URL, X_SEARCH_CONNECTOR, X_SEARCH_TOOL, buildXSearchRequest, searchX } from '../src/host/x-search.js'
import { fakeContext } from './fake-ctx.js'

test('builds an explicit x_search request with bounded filters', () => {
  assert.deepEqual(buildXSearchRequest({ query: 'news', allowedHandles: ['SpaceX'], fromDate: '2026-01-01', toDate: '2026-02-01', maxTurns: 2 }), {
    model: X_MODEL,
    input: 'news',
    tools: [{ type: 'x_search', allowed_x_handles: ['SpaceX'], from_date: '2026-01-01', to_date: '2026-02-01' }],
    max_turns: 2,
    max_output_tokens: 4096,
    store: false,
  })
  assert.throws(() => buildXSearchRequest({ query: 'x', allowedHandles: ['a'], excludedHandles: ['b'] }), /cannot be used together/)
  assert.throws(() => buildXSearchRequest({ query: 'x', maxTurns: 9 }), /maxTurns/)
  assert.throws(() => buildXSearchRequest({ query: 'x', fromDate: '2026-02-30' }), /valid/)
})

test('calls only the fixed xAI Responses origin and returns public X citations', async () => {
  let called
  const result = await searchX({ query: 'SpaceX', enableVideoUnderstanding: true }, {
    apiKey: 'test-key',
    fetch: async (url, init) => {
      called = { url, init }
      return new Response(JSON.stringify({
        output_text: 'A public answer',
        output: [{ type: 'custom_tool_call', name: 'x_keyword_search' }, { type: 'message', content: [{ type: 'output_text', text: 'A public answer', annotations: [{ type: 'url_citation', url: 'https://x.com/SpaceX/status/1', title: 'Post' }] }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(called.url, X_RESPONSES_URL)
  assert.equal(called.init.redirect, 'error')
  assert.equal(JSON.parse(called.init.body).tools[0].enable_video_understanding, true)
  assert.match(result, /A public answer/)
  assert.match(result, /https:\/\/x\.com\/SpaceX\/status\/1/)
})

test('does not present unsourced model output as X Search', async () => {
  const mock = output => searchX({ query: 'Public posts' }, { apiKey: 'fixture-key', fetch: async () => Response.json({ output }) })
  const link = url => ({ type: 'message', content: [{ type: 'output_text', text: 'A result', annotations: [{ type: 'url_citation', url }] }] })
  assert.match(await mock([link('https://x.com/example/status/1')]), /did not report running/)
  assert.match(await mock([{ type: 'custom_tool_call', name: 'x_user_search' }, link('https://www.x.com.example.test/1')]), /no public X sources/)
})

test('only a connected, permitted team Bot can call X Search, including through a stale tool', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-x-search-'))
  const ctx = fakeContext()
  const bot = (id, extra = {}) => ({ id, sessionId: id, name: id, role: '', instructions: '', createdAt: 1, ...extra })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, mainBotIds: ['public'],
    bots: { public: bot('public'), private: bot('private', { private: true }) },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  let calls = 0
  const rt = createRuntime(ctx, { home, github: false, xSearchFetch: async (url, options) => {
    calls += 1
    assert.equal(url, X_RESPONSES_URL)
    assert.equal(options.headers.Authorization, 'Bearer fixture-only')
    return Response.json({ output: [{ type: 'custom_tool_call', name: 'x_keyword_search' }, { type: 'message', content: [{
      type: 'output_text', text: 'Seen on X', annotations: [{ type: 'url_citation', url: 'https://x.com/example/status/1' }],
    }] }] })
  } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const toolOf = () => rt.teamTools.find(entry => entry.name === X_SEARCH_TOOL)
  const entryOf = () => rt.connectorsView().connectors.find(entry => entry.id === X_SEARCH_CONNECTOR)
  assert.equal(entryOf().state, 'off')
  assert.equal(toolOf(), undefined)

  await rt.connectorEndpoint('connector-connect', { id: X_SEARCH_CONNECTOR, key: 'fixture-only' })
  assert.equal(entryOf().state, 'ready')
  assert.equal(entryOf().tools, 1)
  assert.equal(rt.connectorsInternals.mounts.has(X_SEARCH_CONNECTOR), false)
  assert.equal(calls, 0)
  const captured = toolOf()
  const runAs = (id, query = 'Public news') => captured.execute({ query }, { agent: { id } })
  assert.deepEqual(rt.connectorOffFor('private'), ['mcp__x-search__'])
  assert.match(await runAs('private'), /not available/)
  assert.match(await runAs('unknown'), /not available/)
  assert.match(await runAs('public', 'Can you find fixture-only?'), /sensitive data/)
  assert.equal(calls, 0)
  assert.match(await runAs('public'), /Seen on X/)
  assert.equal(calls, 1)

  await rt.connectorEndpoint('connector-set', { id: X_SEARCH_CONNECTOR, offFor: ['public'] })
  assert.deepEqual(rt.connectorOffFor('public'), ['mcp__x-search__'])
  assert.match(await runAs('public'), /not available/)
  await rt.connectorEndpoint('connector-disconnect', { id: X_SEARCH_CONNECTOR })
  assert.equal(toolOf(), undefined)
  assert.match(await runAs('public'), /not available/)
  assert.equal(calls, 1)
})
