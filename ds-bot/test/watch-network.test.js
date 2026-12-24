import assert from 'node:assert/strict'
import test from 'node:test'
import { githubWatchPath, observeWatchNetwork, publicWatchUrl } from '../src/host/watch-network.js'

test('public HTTPS watches validate input and pin to public addresses before fetching', async () => {
  for (const raw of ['http://example.org', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://wiki.local', 'https://example.org:8443', 'https://id:pass@example.org', 'https://example.org/?token=secret',
    'https://example.org/#section']) assert.equal(publicWatchUrl(raw), undefined)
  const rule = { source: 'http', url: 'https://example.org/notice', httpMode: 'content' }
  const result = await observeWatchNetwork(rule, { request: async (url, opts) => {
    assert.equal(url, rule.url)
    assert.equal(opts.method, 'GET')
    assert.equal(opts.rejectAddress('192.168.10.10'), true)
    assert.equal(opts.rejectAddress('::1'), true)
    assert.equal(opts.rejectAddress('8.8.8.8'), false)
    assert.equal(opts.acceptType('text/html; charset=utf-8'), true)
    assert.equal(opts.acceptType('audio/mpeg'), false)
    assert.ok(opts.signal instanceof AbortSignal)
    return { status: 200, text: 'public content', etag: '"example"' }
  } })
  assert.match(result.sample, /^[0-9a-f]{64}$/)
  const cached = await observeWatchNetwork({ ...rule, baseline: result.sample, networkTag: result.tag }, { request: async (_url, opts) => {
    assert.equal(opts.extraHeaders['If-None-Match'], '"example"')
    return { status: 304, text: '' }
  } })
  assert.deepEqual(cached, result)
  await assert.rejects(observeWatchNetwork(rule, { request: async () => ({ status: 302, location: 'https://example.org/other' }) }), /unavailable/)
})

test('health probes use HEAD and compare HTTP status', async () => {
  const result = await observeWatchNetwork({ source: 'http', url: 'https://example.org/health', httpMode: 'health' }, {
    request: async (_url, opts) => {
      assert.equal(opts.method, 'HEAD')
      return { status: 503 }
    },
  })
  assert.deepEqual(result, { sample: '503' })
})

test('combined HTTP checks retain status through outages and compare recovery with content', async () => {
  const rule = { source: 'http', url: 'https://example.org/health', httpMode: 'both' }
  const check = response => observeWatchNetwork(rule, { request: async (_url, opts) => {
    assert.equal(opts.method, 'GET')
    assert.equal(opts.statusOnlyOnError, true)
    return response
  } })
  const failed = await check({ status: 503 })
  assert.deepEqual(JSON.parse(failed.sample), [503, null])
  const recovered = await check({ status: 200, text: 'online' })
  assert.match(JSON.parse(recovered.sample)[1], /^[0-9a-f]{64}$/)
  assert.notDeepEqual(await check({ status: 200, text: 'new public content' }), recovered)
})

test('RSS and Atom checks hash stable item IDs and reject document types and malformed input', async () => {
  const rule = { source: 'http', url: 'https://example.org/feed.xml', httpMode: 'rss' }
  const check = text => observeWatchNetwork(rule, { request: async () => ({ status: 200, text }) })
  const items = await check('<rss><channel><item><guid>id1</guid><title>draft</title></item></channel></rss>')
  assert.deepEqual(await check('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>id1</id><title>edited</title></entry></feed>'), items)
  assert.equal(JSON.parse(items.sample).length, 1)
  assert.doesNotMatch(items.sample, /id1|draft/)
  await assert.rejects(check('<!DOCTYPE rss><rss/>'), /document type/)
  await assert.rejects(check('<rss><channel/></feed>'))
})

test('GitHub probes construct fixed public issue, pull, CI, and review paths and compare metadata', async () => {
  const repository = 'Owner/project-name'
  assert.equal(githubWatchPath({ repository: '../bad', githubMode: 'issues' }), undefined)
  assert.equal(githubWatchPath({ repository: 'Owner/..', githubMode: 'issues' }), undefined)
  assert.equal(githubWatchPath({ repository, githubMode: 'reviews', pullNumber: 0 }), undefined)
  assert.match(githubWatchPath({ repository, githubMode: 'pulls' }), /\/pulls\?/)
  assert.match(githubWatchPath({ repository, githubMode: 'runs' }), /\/actions\/runs\?/)
  assert.match(githubWatchPath({ repository, githubMode: 'reviews', pullNumber: 3 }), /\/pulls\/3\/reviews\?/)
  const rule = { source: 'github', repository, githubMode: 'issues' }
  async function check(rows) {
    return observeWatchNetwork(rule, { request: async (url, opts) => {
      assert.equal(url, `https://api.github.com/repos/${repository}/issues?state=all&sort=updated&direction=desc&per_page=10`)
      assert.equal(opts.accept, 'application/vnd.github+json')
      assert.equal(opts.extraHeaders.Authorization, undefined)
      return { status: 200, text: JSON.stringify(rows) }
    } })
  }
  const open = { id: 1, state: 'open', title: 'issue' }
  const first = await check([open])
  assert.deepEqual(await check([{ ...open, title: 'different text', body: 'external input' }, { id: 2, pull_request: {} }]), first)
  assert.notDeepEqual(await check([{ ...open, state: 'closed' }]), first)
})

test('GitHub repository events and checks on a specific pull use fixed, read-only API paths', async () => {
  const repository = 'Owner/project'
  const root = 'https://api.github.com/repos/Owner/project'
  const events = await observeWatchNetwork({ source: 'github', repository, githubMode: 'events' }, {
    request: async url => {
      assert.equal(url, root + '/events?per_page=10')
      return { status: 200, text: '[{"id":"100","type":"PushEvent"}]' }
    },
  })
  assert.match(events.sample, /^[0-9a-f]{64}$/)
  const sha = 'a'.repeat(40)
  const requested = []
  const run = await observeWatchNetwork({ source: 'github', repository, githubMode: 'runs', pullNumber: 42, networkTag: '"old"' }, {
    request: async (url, options) => {
      requested.push(url)
      assert.equal(options.method, 'GET')
      assert.equal(options.extraHeaders['If-None-Match'], undefined)
      const data = requested.length === 1 ? { head: { sha } } : { check_runs: [{ id: 1, status: 'completed', conclusion: 'success' }] }
      return { status: 200, text: JSON.stringify(data), etag: '"new"' }
    },
  })
  assert.deepEqual(requested, [root + '/pulls/42', root + '/commits/' + sha + '/check-runs?per_page=10'])
  assert.match(run.sample, /^[0-9a-f]{64}$/)
  assert.equal(run.tag, undefined)
})
