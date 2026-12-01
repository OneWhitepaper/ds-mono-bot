import { ROUTE } from './constants.js'

export const AGENT_FORGE_PREFIX = 'workspace-forge-'
const FOLLOW_PATH = `${ROUTE}/workspace-forge`
const KEEPALIVE_MS = 20_000
const MAX_QUEUED = 16
const READ_TIMEOUT_MS = 35_000
const WORKTREE_TIMEOUT_MS = 120_000
const READS = new Set(['refresh', 'local-diff', 'local-bases', 'local-commits', 'checks', 'review', 'diff', 'worktree-bases'])
const WRITES = new Set(['local-write', 'track', 'untrack', 'worktree-request', 'worktree-cancel', 'worktree-stop', 'worktree-retry', 'worktree-restore', 'worktree-continue'])
const SESSION_ID = /^[\w-]{1,128}$/
const HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const SCOPES = new Set(['branch', 'uncommitted', 'unstaged', 'staged'])
export const isForgeRead = endpoint => endpoint.startsWith(AGENT_FORGE_PREFIX) && READS.has(endpoint.slice(AGENT_FORGE_PREFIX.length))
const failure = (code, message) => Object.assign(new Error(message), { code })
const refused = message => failure('bot/refused', message)
const invalid = message => failure('bot/invalid', message)
const desktopError = () => refused('Change requests are available in the desktop window.')
const sessionError = () => refused('Choose an ordinary MoMo agent session.')
const forgeOff = () => failure('bot/forge-off', 'Enable Change requests and worktrees in Plugins.')

function requestUrl(url) {
  if (typeof url !== 'string' || url.length > 4096 || url !== url.trim() || /\s/.test(url)) {
    throw invalid('A change request URL is required.')
  }
  let parsed
  try { parsed = new URL(url) } catch { throw invalid('A change request URL is required.') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw invalid('A change request URL is required.')
  }
  return url
}

function branchRef(value) {
  if (value == null) return null
  if (typeof value !== 'string' || value.length > 1024 || !/^refs\/(?:heads|remotes)\/\S+$/u.test(value) || /\p{Cc}/u.test(value)) {
    throw invalid('Choose a full local or remote branch reference.')
  }
  return value
}

function sourceOf(scope) {
  const selected = typeof scope === 'string' ? { kind: scope } : scope
  if (selected === null || typeof selected !== 'object' || !SCOPES.has(selected.kind)) throw invalid('Choose a local comparison.')
  const head = branchRef(selected.head)
  const result = { kind: selected.kind, ...(head ? { head } : {}) }
  if (selected.kind !== 'branch') {
    if (selected.base != null || selected.commits != null) throw invalid('Only branch comparisons can select a base or commits.')
    return result
  }
  const base = branchRef(selected.base)
  const commits = selected.commits ?? null
  if (commits !== null && (typeof commits !== 'object' || typeof commits.from !== 'string' || typeof commits.to !== 'string'
    || !HEAD_SHA.test(commits.from) || !HEAD_SHA.test(commits.to))) {
    throw invalid('Choose a consecutive range of listed commits.')
  }
  return { ...result, base, commits: commits === null ? null : { from: commits.from, to: commits.to } }
}

function localWriteOf(write) {
  const pathOf = path => {
    if (typeof path !== 'string' || !path || path.length > 4096 || /\p{Cc}/u.test(path) || path.startsWith('/') || path.startsWith('\\')
      || /^[a-z]:/i.test(path) || path.split(/[\\/]/u).some(part => part === '..')) throw invalid('Choose a file inside the current checkout.')
    return path
  }
  if (write?.kind === 'stage' && Array.isArray(write.files) && write.files.length > 0 && write.files.length <= 500) {
    return { kind: 'stage', files: write.files.map(file => {
      if (typeof file?.digest !== 'string' || !file.digest || file.digest.length > 256 || /\p{Cc}/u.test(file.digest)) throw invalid('Refresh the file changes before staging.')
      return { path: pathOf(file.path), digest: file.digest }
    }) }
  }
  if (write?.kind === 'unstage' && Array.isArray(write.paths) && write.paths.length > 0 && write.paths.length <= 500) {
    return { kind: 'unstage', paths: write.paths.map(pathOf) }
  }
  throw invalid('Choose files to stage or unstage.')
}

function worktreeRequest(body) {
  const { from, name } = body
  if (from !== null && (typeof from !== 'string' || from.length > 1024 || !/^refs\/(?:heads|remotes)\/\S+$/u.test(from) || /\p{Cc}/u.test(from))) {
    throw invalid('Choose a worktree base branch.')
  }
  if (name !== null && (typeof name !== 'string' || name.length > 255 || name.trim() === '' || /\p{Cc}/u.test(name))) {
    throw invalid('Choose a valid new branch name.')
  }
  return { from, name }
}

export function installAgentChangeRequests(rt, desktop = process.env.DS_BOT_APP === '1') {
  const { ctx } = rt

  async function targetOf(id, signal) {
    signal.throwIfAborted()
    if (typeof id !== 'string' || !SESSION_ID.test(id)) throw invalid('A Session id is needed')
    await rt.load()
    if (rt.agentOf(id) === undefined) throw sessionError()
    const panel = ctx.get?.('forgePanel')
    if (panel === undefined || panel === null) throw forgeOff()
    const { session } = await rt.resolveAgent(id)
    signal.throwIfAborted()
    if (session?.id !== id || session.header?.origin === 'subagent' || rt.agentOf(id) === undefined) throw sessionError()
    return { session, panel }
  }

  async function endpoint(name, body, requestSignal, remote = false) {
    if (!desktop || remote) throw desktopError()
    const write = WRITES.has(name)
    if (!write && !READS.has(name)) throw failure('bot/not-found', 'Unknown change request action.')
    const readOnly = write ? rt.readOnly?.() : undefined
    if (readOnly != null) throw failure('bot/read-only', readOnly)
    const timeout = AbortSignal.timeout(write ? WORKTREE_TIMEOUT_MS : READ_TIMEOUT_MS)
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout
    const scope = name === 'local-diff' ? sourceOf(body.scope) : null
    const localWrite = name === 'local-write' ? localWriteOf(body.write) : null
    const head = name === 'local-bases' || name === 'local-commits' ? branchRef(body.head) : null
    const base = name === 'local-commits' ? branchRef(body.base) : null
    const worktree = name === 'worktree-request' ? worktreeRequest(body) : null
    const query = body.query ?? ''
    if ((name === 'worktree-bases' || name === 'local-bases') && (typeof query !== 'string' || query.length > 256 || /\p{Cc}/u.test(query))) {
      throw invalid('Enter valid branch search text.')
    }
    if (name === 'worktree-retry' && typeof body.fetch !== 'boolean') throw invalid('Choose how to retry creating the worktree.')
    let url, headSha
    const readsChangeRequest = name === 'checks' || name === 'review' || name === 'diff'
    if (name === 'track' || name === 'untrack' || readsChangeRequest) url = requestUrl(body.url)
    if (readsChangeRequest) {
      headSha = body.headSha
      if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha)) throw invalid('A change request head commit is required.')
    }
    const { session, panel } = await targetOf(body.sessionId, signal)
    if (write) {
      const reason = rt.readOnly?.()
      if (reason != null) throw failure('bot/read-only', reason)
    }
    switch (name) {
      case 'refresh':
        await panel.refresh(session.id, signal)
        return true
      case 'local-diff': return panel.localDiff(session, scope, signal)
      case 'local-bases': return panel.diffBases(session, head, query, signal)
      case 'local-commits': return panel.localCommits(session, head, base, signal)
      case 'local-write': {
        const directory = ctx.get?.('workingDirectory')?.get?.(session) ?? session.header?.cwd
        if (typeof body.directory !== 'string' || !body.directory || directory !== body.directory) {
          throw failure('forgePanel/local-stale', 'The session checkout changed. Refresh and try again.')
        }
        return panel.localWrite(session, localWrite, signal)
      }
      case 'checks': return panel.changeRequestChecks(session, url, headSha, signal)
      case 'review': return panel.changeRequestReview(session, url, headSha, body.fresh === true, signal)
      case 'diff': {
        const result = await panel.changeRequestDiff(session, url, null, signal)
        if (result.headSha !== headSha) throw failure('forgePanel/stale-head', 'The change request head moved. Refresh and try again.')
        return result
      }
      case 'track': await panel.track(session, url, signal); break
      case 'untrack': await panel.dismiss(session, url, signal); break
      case 'worktree-bases': return panel.worktreeBases(session, query, signal)
      case 'worktree-request': await panel.requestWorktree(session, worktree.from, worktree.name, signal); break
      case 'worktree-cancel': await panel.cancelWorktree(session, signal); break
      case 'worktree-stop': await panel.stopCreation(session, signal); break
      case 'worktree-retry': await panel.retryWorktree(session, body.fetch, signal); break
      case 'worktree-restore': await panel.restoreWorktree(session, signal); break
      case 'worktree-continue': await panel.continueInProject(session, signal); break
    }
    return true
  }

  if (desktop) {
    const encoder = new TextEncoder()
    const readers = new Set()
    ctx.effect(() => {
      const remove = ctx.connection.fetch.register({
        path: FOLLOW_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
          let target
          try { target = await targetOf(new URL(request.url).searchParams.get('id'), request.signal) }
          catch (error) {
            const code = error?.code ?? 'bot/refused'
            const status = code === 'bot/forge-off' ? 409 : code === 'bot/invalid' ? 400 : code === 'session/not-found' ? 404 : 403
            return Response.json({ ok: false, error: { code, message: error?.message ?? 'Change requests are unavailable.' } }, { status })
          }
          const stop = new AbortController()
          const abort = () => stop.abort()
          request.signal.addEventListener('abort', abort, { once: true })
          if (request.signal.aborted) abort()
          readers.add(abort)
          const body = new ReadableStream({
            async start(stream) {
              const write = (text) => {
                if (stop.signal.aborted) return
                if ((stream.desiredSize ?? -MAX_QUEUED) <= -MAX_QUEUED) { abort(); return }
                try { stream.enqueue(encoder.encode(text)) } catch { abort() }
              }
              const event = (name, data) => write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
              const keepalive = setInterval(() => write(': keepalive\n\n'), KEEPALIVE_MS)
              keepalive.unref?.()
              try {
                for await (const state of target.panel.follow(target.session, stop.signal)) {
                  if (stop.signal.aborted) break
                  event('frame', state)
                }
              } catch (error) {
                if (!stop.signal.aborted) event('error', { code: error?.code ?? 'bot/refused', message: error?.message ?? 'Change requests are unavailable.' })
              } finally {
                clearInterval(keepalive)
                readers.delete(abort)
                request.signal.removeEventListener('abort', abort)
                try { stream.close() } catch { /* reader disconnected */ }
              }
            },
            cancel: abort,
          })
          return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } })
        },
      })
      return () => {
        for (const abort of readers) abort()
        return remove?.()
      }
    }, 'ds-bot: follow change requests')
  }
  return { endpoint }
}
