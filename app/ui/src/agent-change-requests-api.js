import { readEventStream } from './event-stream.js'

export const FORGE_BUNDLE = '@deepseek-ai/dsh-experimental-forge-bundle'
export const FORGE_DRAFT_LIMIT = 12_000

const english = (text, params) => text.replace(/\{(\w+)\}/g, (key, name) => params?.[name] ?? key)
const sideName = side => side === 'old' ? 'Before changes' : 'After changes'
const oneLine = value => String(value ?? '').replace(/\p{Cc}/gu, ' ').trim()
const quote = text => text.split('\n').map(line => `> ${line}`).join('\n')

export function numberForgeHunk(hunk, limit = hunk.lines.length) {
  let old = hunk.oldStart
  let next = hunk.newStart
  return hunk.lines.slice(0, limit).map(text => ({
    text,
    old: text[0] === ' ' || text[0] === '-' ? old++ : null,
    next: text[0] === ' ' || text[0] === '+' ? next++ : null,
  }))
}

const validLine = line => Number.isSafeInteger(line) && line > 0

export function forgeLineRange(first, last) {
  if ((first?.side !== 'old' && first?.side !== 'next') || first.side !== last?.side
    || first.hunk !== last.hunk || !validLine(first.line) || !validLine(last.line)) return null
  return { side: first.side, startLine: Math.min(first.line, last.line), endLine: Math.max(first.line, last.line) }
}

export function forgeLineLocation(anchor, translate = english) {
  if (!validLine(anchor?.startLine)) return ''
  const lines = anchor.endLine > anchor.startLine ? `${anchor.startLine}–${anchor.endLine}` : String(anchor.startLine)
  const side = anchor.side === 'old' || anchor.side === 'next' ? ` (${translate(sideName(anchor.side))})` : ''
  return `${lines}${side}`
}

export function formatForgeDraft({ url, headSha, checkout, scope, base, path, anchor, comments }, translate = english) {
  let remaining = FORGE_DRAFT_LIMIT
  const bodies = []
  for (const comment of comments ?? []) {
    const body = typeof comment?.body === 'string' ? comment.body.trim() : ''
    if (!body) continue
    const author = oneLine(comment.author?.login).slice(0, 256)
    const linked = safeForgeLink(comment.url)
    const label = [author, linked].filter(Boolean).join(' · ')
    const block = label ? `${label}\n${body}` : body
    bodies.push(quote(block.slice(0, remaining)))
    remaining -= block.length
    if (remaining <= 0) break
  }
  if (bodies.length === 0 || !path) return null
  const lines = [translate('Review this feedback and propose a fix:')]
  const source = safeForgeLink(url)
  const head = oneLine(headSha ?? checkout?.commit)
  if (source) lines.push(`${source}${head ? ` @ ${head}` : ''}`)
  else if (checkout || scope) {
    const branch = oneLine(checkout?.branch) || translate('Detached HEAD')
    lines.push(`${translate('Local checkout')}: ${branch}${head ? ` @ ${head}` : ''}`)
    if (scope) lines.push(oneLine(scope))
    if (base) lines.push(translate('Compared with {base}', { base: oneLine(base) }))
  }
  const location = forgeLineLocation(anchor, translate)
  const lineCommit = oneLine(anchor?.commit)
  lines.push(`${oneLine(path)}${location ? `:${location}` : ''}${lineCommit && lineCommit !== head ? ` @ ${lineCommit}` : ''}`)
  return `${lines.join('\n')}\n\n${bodies.join('\n\n')}`
}

// A poll can change a check without changing the PR's own updatedAt. Ignore unrelated panel state.
export function forgeDetailsVersion(view, entry) {
  const snapshot = entry?.snapshot
  if (!snapshot) return null
  if (view === 'review') return JSON.stringify([snapshot.updatedAt, snapshot.reviewDecision,
    snapshot.unresolvedThreads, snapshot.threadsTruncated, entry.reviewRevision])
  if (view === 'checks') return JSON.stringify([snapshot.updatedAt, snapshot.checksRollup, snapshot.checksTruncated,
    snapshot.checks?.map(({ name, state, url, workflow, startedAt, completedAt }) => [name, state, url, workflow, startedAt, completedAt])])
  return null
}

export function safeForgeLink(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null
  let parsed
  try { parsed = new URL(value) } catch { return null }
  if (parsed.username || parsed.password) return null
  return parsed.href
}

function followError(error, status) {
  return Object.assign(new Error(error?.message ?? 'Change requests are unavailable.'), { code: error?.code ?? 'bot/forge-connect', status })
}

export async function followAgentChangeRequests(sessionId, signal, onFrame, fetcher = globalThis.fetch) {
  const response = await fetcher(`api/bot/workspace-forge?${new URLSearchParams({ id: sessionId })}`, { signal, cache: 'no-store' })
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw followError(data?.error, response.status)
  }
  if (response.body === null) throw followError()
  await readEventStream(response.body, (event, data) => {
    if (signal.aborted) return false
    if (event === 'frame') onFrame(data)
    else if (event === 'error') throw followError(data)
  })
}
