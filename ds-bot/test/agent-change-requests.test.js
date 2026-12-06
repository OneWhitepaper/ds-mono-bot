import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installAgentChangeRequests, isForgeRead } from '../src/host/agent-change-requests.js'

const session = { id: 'agent' }
const url = 'https://github.com/example/project/pull/2'
const headSha = 'deadbeef'.repeat(5)

function harness({ desktop = true, service, part = session, readOnly } = {}) {
  const calls = []
  const disposers = []
  let route
  const rt = {
    ctx: {
      get: key => key === 'forgePanel' ? service : undefined,
      effect(effect) { disposers.push(effect()) },
      connection: { fetch: { register(value) { route = value } } },
    },
    load: async () => {},
    readOnly: () => readOnly,
    agentOf: id => id === 'agent' ? { id: 'record' } : undefined,
    resolveAgent: async (id) => { calls.push(id); return { session: part } },
  }
  const { endpoint } = installAgentChangeRequests(rt, desktop)
  const open = (id = 'agent', signal) => route.fetch(new Request(`http://127.0.0.1/api/bot/workspace-forge?id=${id}`, { signal }))
  return { endpoint, open, calls, dispose: () => { for (const stop of disposers) stop?.() }, route }
}

function pendingAndReady(observe, hold = false) {
  return async function* follow(target, signal) {
    observe(target, signal)
    yield { checkout: { state: 'pending' } }
    yield { checkout: { state: 'ready', checkout: { branch: 'dev' } } }
    if (hold && !signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
}

test('forge follows only an owned agent session in the desktop app', async () => {
  const forged = { follow() { assert.fail('Forge should not start') } }
  const nonDesktop = harness({ desktop: false, service: forged })
  assert.equal(nonDesktop.route, undefined)
  await assert.rejects(nonDesktop.endpoint('refresh', { sessionId: 'agent' }), { code: 'bot/refused' })
  const desktop = harness({ service: forged })
  await assert.rejects(desktop.endpoint('refresh', { sessionId: 'agent' }, undefined, true), { code: 'bot/refused' })
  await assert.rejects(desktop.endpoint('refresh', { sessionId: 'bot' }), { code: 'bot/refused' })
  assert.equal((await desktop.open('bot')).status, 403)
  assert.deepEqual(desktop.calls, [])

  const subagent = harness({ service: forged, part: { ...session, header: { origin: 'subagent' } } })
  assert.equal((await subagent.open()).status, 403)
})

test('a disabled forge panel can point the user to Plugins without resolving the Session', async () => {
  const { open, endpoint, calls } = harness()
  const response = await open()
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error.code, 'bot/forge-off')
  await assert.rejects(endpoint('refresh', { sessionId: 'agent' }), { code: 'bot/forge-off' })
  assert.deepEqual(calls, [])
})

test('follow forwards snapshots after pending and cancels the Harness read on disconnect', async () => {
  const signal = new AbortController()
  let downstream
  const service = {
    follow: pendingAndReady((target, requestSignal) => {
      assert.equal(target, session)
      downstream = requestSignal
    }, true),
  }
  const { open, dispose } = harness({ service })
  const response = await open('agent', signal.signal)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  assert.match(decoder.decode((await reader.read()).value), /event: frame\ndata:.*"state":"pending"/)
  assert.match(decoder.decode((await reader.read()).value), /event: frame\ndata:.*"state":"ready".*"branch":"dev"/)
  signal.abort()
  assert.equal(downstream.aborted, true)
  assert.equal((await reader.read()).done, true)
  dispose()
})

test('forge delegates read-only operations to the pinned service and validates their arguments', async () => {
  const observed = []
  const service = Object.fromEntries(['refresh', 'localDiff', 'changeRequestChecks', 'changeRequestReview', 'changeRequestDiff'].map(name => [name, (...args) => {
    observed.push([name, ...args]); return Promise.resolve({ name, headSha })
  }]))
  const { endpoint } = harness({ service })
  const signal = new AbortController().signal
  const body = { sessionId: 'agent', url, headSha }
  await endpoint('refresh', body, signal)
  await endpoint('local-diff', { ...body, scope: 'branch' }, signal)
  await endpoint('local-diff', { ...body, scope: 'staged' }, signal)
  await endpoint('checks', body, signal)
  await endpoint('review', { ...body, fresh: true }, signal)
  await endpoint('diff', body, signal)
  assert.deepEqual(observed.map(call => call.slice(0, -1)), [
    ['refresh', 'agent'],
    ['localDiff', session, { kind: 'branch', base: null, commits: null }],
    ['localDiff', session, { kind: 'staged' }],
    ['changeRequestChecks', session, url, headSha],
    ['changeRequestReview', session, url, headSha, true],
    ['changeRequestDiff', session, url, null],
  ])
  assert.ok(observed.every(call => call.at(-1) instanceof AbortSignal && !call.at(-1).aborted))
  await assert.rejects(endpoint('local-diff', { ...body, scope: 'unknown' }, signal), { code: 'bot/invalid' })
  await assert.rejects(endpoint('checks', { ...body, url: 'file:///private/one' }, signal), { code: 'bot/invalid' })
  await assert.rejects(endpoint('review', { ...body, headSha: '' }, signal), { code: 'bot/invalid' })
  await assert.rejects(endpoint('merge', body, signal), { code: 'bot/not-found' })
  assert.equal(observed.length, 6)
})

test('a worktree is requested through Harness before its Session starts and can be recovered by its owner', async () => {
  const observed = []
  const hooks = ['worktreeBases', 'requestWorktree', 'cancelWorktree', 'stopCreation', 'retryWorktree', 'restoreWorktree', 'continueInProject']
  const service = Object.fromEntries(hooks.map(name => [name, (...args) => { observed.push([name, ...args]); return Promise.resolve({ name }) }]))
  const { endpoint } = harness({ service })
  const body = { sessionId: session.id }
  const request = { ...body, from: 'refs/remotes/origin/main', name: 'momo-fix' }
  assert.deepEqual(await endpoint('worktree-bases', { ...body, query: 'main' }), { name: 'worktreeBases' })
  assert.equal(await endpoint('worktree-request', request), true)
  assert.equal(await endpoint('worktree-request', { ...body, from: null, name: null }), true)
  assert.equal(await endpoint('worktree-cancel', body), true)
  assert.equal(await endpoint('worktree-stop', body), true)
  assert.equal(await endpoint('worktree-retry', { ...body, fetch: false }), true)
  assert.equal(await endpoint('worktree-restore', body), true)
  assert.equal(await endpoint('worktree-continue', body), true)
  assert.deepEqual(observed.map(call => call.slice(0, -1)), [
    ['worktreeBases', session, 'main'],
    ['requestWorktree', session, request.from, request.name],
    ['requestWorktree', session, null, null],
    ['cancelWorktree', session],
    ['stopCreation', session],
    ['retryWorktree', session, false],
    ['restoreWorktree', session],
    ['continueInProject', session],
  ])
  const busy = harness({ service: { requestWorktree() { throw Object.assign(new Error('Already started'), { code: 'forgePanel/session-started' }) } } })
  await assert.rejects(busy.endpoint('worktree-request', request), { code: 'forgePanel/session-started' })
})

test('worktree changes are never permitted remotely, in read-only mode, on a Bot, or with malformed selections', async () => {
  const unexpected = () => assert.fail('The request must be rejected before calling Harness')
  const service = { requestWorktree: unexpected, retryWorktree: unexpected, continueInProject: unexpected }
  const { endpoint } = harness({ service })
  const body = { sessionId: session.id, from: 'refs/heads/main', name: 'demo' }
  await assert.rejects(endpoint('worktree-request', body, undefined, true), { code: 'bot/refused' })
  await assert.rejects(endpoint('worktree-request', { ...body, sessionId: 'bot' }), { code: 'bot/refused' })
  await assert.rejects(endpoint('worktree-request', { ...body, from: 'HEAD' }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('worktree-request', { ...body, name: 'demo\n' }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('worktree-retry', { ...body, fetch: 'false' }), { code: 'bot/invalid' })
  const locked = harness({ service, readOnly: 'This profile is read-only' })
  await assert.rejects(locked.endpoint('worktree-continue', body), { code: 'bot/read-only' })
  assert.equal(isForgeRead('workspace-forge-worktree-bases'), true)
  assert.equal(isForgeRead('workspace-forge-worktree-continue'), false)
})

test('tracking changes only the Session binding and does not permit foreign or credential-bearing requests', async () => {
  const tracked = []
  const service = {
    async track(target, url) { tracked.push(['track', target, url]) },
    async dismiss(target, url) { tracked.push(['dismiss', target, url]) },
  }
  const { endpoint } = harness({ service })
  const body = { sessionId: session.id, url }
  await assert.rejects(endpoint('track', { ...body, url: 'https://name:secret@github.com/example/project/pull/2' }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('untrack', { ...body, sessionId: 'bot' }), { code: 'bot/refused' })
  await assert.rejects(endpoint('track', body, undefined, true), { code: 'bot/refused' })
  assert.equal(isForgeRead('workspace-forge-track'), false)
  assert.equal(await endpoint('track', body), true)
  assert.equal(await endpoint('untrack', body), true)
  assert.deepEqual(tracked, [['track', session, url], ['dismiss', session, url]])
})

test('a changed pull request head is rejected instead of showing another commit as selected', async () => {
  const changed = 'ace00bee'.repeat(5)
  const { endpoint } = harness({ service: { changeRequestDiff: async () => ({ files: [], headSha: changed }) } })
  await assert.rejects(endpoint('diff', { sessionId: 'agent', url, headSha }), { code: 'forgePanel/stale-head' })
})

test('local branches, commit ranges and staging use the public Forge controller with stale checkout protection', async () => {
  const observed = []
  const part = { id: 'agent', header: { cwd: '/work/current' } }
  const service = Object.fromEntries(['localDiff', 'diffBases', 'localCommits', 'localWrite'].map(name => [name, (...args) => {
    observed.push([name, ...args]); return Promise.resolve({ name })
  }]))
  const { endpoint } = harness({ service, part })
  const head = 'refs/heads/feature'
  const base = 'refs/remotes/origin/main'
  const commits = { from: 'a'.repeat(40), to: 'b'.repeat(40) }
  await endpoint('local-diff', { sessionId: part.id, scope: { kind: 'branch', head, base, commits } })
  await endpoint('local-bases', { sessionId: part.id, head, query: 'main' })
  await endpoint('local-commits', { sessionId: part.id, head, base })
  const write = { kind: 'stage', files: [{ path: 'src/main.js', digest: 'sha256:fixture' }] }
  assert.deepEqual(await endpoint('local-write', { sessionId: part.id, directory: part.header.cwd, write }), { name: 'localWrite' })
  assert.deepEqual(observed.map(args => args.slice(0, -1)), [
    ['localDiff', part, { kind: 'branch', head, base, commits }],
    ['diffBases', part, head, 'main'], ['localCommits', part, head, base], ['localWrite', part, write],
  ])
  await assert.rejects(endpoint('local-write', { sessionId: part.id, directory: '/work/old', write }), { code: 'forgePanel/local-stale' })
  await assert.rejects(endpoint('local-write', { sessionId: part.id, directory: part.header.cwd, write: { kind: 'restore', files: write.files } }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('local-write', { sessionId: part.id, directory: part.header.cwd, write: { kind: 'unstage', paths: ['../outside'] } }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('local-diff', { sessionId: part.id, scope: { kind: 'branch', head: 'HEAD' } }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('local-diff', { sessionId: part.id, scope: { kind: 'staged', commits } }), { code: 'bot/invalid' })
  assert.equal(isForgeRead('workspace-forge-local-bases'), true)
  assert.equal(isForgeRead('workspace-forge-local-commits'), true)
  assert.equal(isForgeRead('workspace-forge-local-write'), false)
  const locked = harness({ service, part, readOnly: 'Read only' })
  await assert.rejects(locked.endpoint('local-write', { sessionId: part.id, directory: part.header.cwd, write }), { code: 'bot/read-only' })
  assert.equal(observed.length, 4)
})

test('real Forge stages exact changes, refuses stale files and compares another worktree without changing this checkout', async t => {
  const [{ execFileSync }, { mkdtemp, writeFile, rm, realpath }, { tmpdir }, { join, normalize }, { Context }, deps, subprocess, sandbox, policy, forge, bindings, panelModule, sessionModule] = await Promise.all([
    import('node:child_process'), import('node:fs/promises'), import('node:os'), import('node:path'), import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-agent-loop-testkit'), import('@deepseek-ai/dsh-subprocess-local'), import('@deepseek-ai/dsh-sandbox'),
    import('@deepseek-ai/dsh-sandbox-policy'), import('@deepseek-ai/dsh-experimental-forge'), import('@deepseek-ai/dsh-experimental-forge-session'),
    import('@deepseek-ai/dsh-experimental-client-ui-forge'), import('@deepseek-ai/dsh-session'),
  ])
  const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-forge-public-')))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=MoMo test', '-c', 'user.email=momo-test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim()
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  git(root, 'init', '--initial-branch=main')
  await writeFile(join(root, 'one.txt'), 'base\n')
  git(root, 'add', '--', 'one.txt')
  git(root, 'commit', '-m', 'Initial fixture')
  git(root, 'remote', 'add', 'origin', 'https://example.invalid/momo-fixture.git')
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const other = join(root, 'linked')
  git(root, 'worktree', 'add', '-b', 'feature', other)
  await writeFile(join(other, 'two.txt'), 'other worktree\n')
  git(other, 'add', '--', 'two.txt')
  git(other, 'commit', '-m', 'Feature fixture')
  await writeFile(join(other, 'two.txt'), 'other worktree changed\n')
  await deps.mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(subprocess.default)
  class FixtureSandbox extends sandbox.SandboxProvider {
    async confine(argv) { return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] } }
  }
  await ctx.plugin(FixtureSandbox)
  await ctx.plugin(policy.default, { mode: 'workspace-write', workspaceRoot: root })
  await ctx.plugin(forge.default)
  await ctx.plugin(bindings.default)
  await ctx.plugin(panelModule.default)
  const part = await deps.createLiveSession(ctx, { id: sessionModule.SessionId('agent'), meta: { cwd: root } })
  const bridgeCtx = { get: name => ctx.get(name), effect: () => {}, connection: { fetch: { register: () => {} } } }
  const rt = { ctx: bridgeCtx, load: async () => {}, readOnly: () => undefined, agentOf: id => id === part.id ? {} : undefined, resolveAgent: async () => ({ session: part }) }
  const { endpoint } = installAgentChangeRequests(rt, true)
  const payload = { sessionId: part.id }
  await writeFile(join(root, 'one.txt'), 'edited\n')
  const unstaged = await endpoint('local-diff', { ...payload, scope: 'unstaged' })
  const file = unstaged.files.find(item => item.path === 'one.txt')
  assert.ok(file?.digest)
  await writeFile(join(root, 'one.txt'), 'edited again\n')
  await assert.rejects(endpoint('local-write', { ...payload, directory: root, write: { kind: 'stage', files: [{ path: file.path, digest: file.digest }] } }), { code: 'forgePanel/local-stale' })
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '')
  const fresh = (await endpoint('local-diff', { ...payload, scope: 'unstaged' })).files.find(item => item.path === 'one.txt')
  await endpoint('local-write', { ...payload, directory: root, write: { kind: 'stage', files: [{ path: fresh.path, digest: fresh.digest }] } })
  assert.equal(git(root, 'diff', '--cached', '--name-only'), 'one.txt')
  await endpoint('local-write', { ...payload, directory: root, write: { kind: 'unstage', paths: ['one.txt'] } })
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '')
  const bases = await endpoint('local-bases', payload)
  assert.equal(normalize(bases.local.find(item => item.ref === 'refs/heads/feature')?.worktree), other)
  const listed = await endpoint('local-commits', { ...payload, head: 'refs/heads/feature', base: 'refs/heads/main' })
  assert.equal(listed.commits.length, 1)
  const selected = await endpoint('local-diff', { ...payload, scope: { kind: 'branch', head: 'refs/heads/feature', base: 'refs/heads/main', commits: { from: listed.commits[0].sha, to: listed.commits[0].sha } } })
  assert.equal(selected.files[0].path, 'two.txt')
  const otherDiff = await endpoint('local-diff', { ...payload, scope: { kind: 'unstaged', head: 'refs/heads/feature' } })
  assert.equal(normalize(otherDiff.worktree), other)
  assert.equal(otherDiff.files[0].path, 'two.txt')
  assert.equal(git(root, 'branch', '--show-current'), 'main')
})
