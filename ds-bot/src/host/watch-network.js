import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { SaxesParser } from 'saxes'
import { isPrivateHost, isPrivateIP } from '../../web-fetch.js'
import { httpsGetPinned } from './plugins/catalog.js'

const MAX_BYTES = 512 * 1024
const GITHUB_API = 'https://api.github.com'
const VALID_ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{0,196}"$/
const DOCUMENT = /^(?:text\/(?:plain|html|xml|csv)|application\/(?:json|xml|atom\+xml|rss\+xml|[^;]+\+json))(?:\s*;|$)/i

export const HTTP_WATCH_MODES = ['content', 'health', 'both', 'rss']
export const GITHUB_WATCH_MODES = ['issues', 'pulls', 'runs', 'reviews', 'events']

export function publicWatchUrl(value) {
  if (typeof value !== 'string' || value.length > 1_000) return undefined
  let url
  try { url = new URL(value) } catch { return undefined }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash
      || !host.includes('.') || isIP(host) || isPrivateHost(host)) return undefined
  return url.href
}

export function githubWatchPath(config) {
  const { repository, githubMode, pullNumber } = config
  if (typeof repository !== 'string' || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)
      || repository.endsWith('/.') || repository.endsWith('/..') || !GITHUB_WATCH_MODES.includes(githubMode)) return undefined
  const root = `/repos/${repository}`
  const validPull = Number.isSafeInteger(pullNumber) && pullNumber > 0
  if (githubMode === 'reviews') return validPull ? `${root}/pulls/${pullNumber}/reviews?per_page=10` : undefined
  if (githubMode === 'events') return `${root}/events?per_page=10`
  if (pullNumber !== undefined) {
    if (!validPull || (githubMode !== 'pulls' && githubMode !== 'runs')) return undefined
    return `${root}/pulls/${pullNumber}`
  }
  if (githubMode === 'runs') return `${root}/actions/runs?per_page=10`
  return `${root}/${githubMode}?state=all&sort=updated&direction=desc&per_page=10`
}

const digest = data => createHash('sha256').update(data).digest('hex')

function githubFingerprint(body, kind, pullNumber) {
  const rows = kind === 'runs' ? body.workflow_runs ?? body.check_runs
    : kind === 'pulls' && pullNumber !== undefined ? [body] : body
  if (!Array.isArray(rows)) throw new Error('GitHub returned an invalid watch response.')
  const items = rows.filter(row => row && (Number.isSafeInteger(row.id) || kind === 'events' && /^\d{1,24}$/.test(row.id))
    && (kind !== 'issues' || !row.pull_request))
    .map(row => [String(row.id), row.state, row.status, row.conclusion, row.updated_at, row.submitted_at, row.merged_at, row.completed_at])
  return JSON.stringify(items.sort(([left], [right]) => left.localeCompare(right)))
}

function feedSnapshot(text) {
  const parser = new SaxesParser({ xmlns: true })
  const names = []
  const ids = new Set()
  let kind
  let item
  let field
  let count = 0
  parser.on('doctype', () => { throw new Error('The watched feed contains a document type declaration.') })
  parser.on('opentag', tag => {
    const name = tag.local
    names.push(name)
    if (names.length === 1) {
      if (name !== 'rss' && name !== 'feed' && name !== 'RDF') throw new Error('The watched URL did not return an RSS or Atom feed.')
      kind = name
    }
    if (names.length > 32) throw new Error('The watched feed contains too many nested elements.')
    const start = kind === 'feed' ? names.length === 2 && name === 'entry'
      : name === 'item' && (kind === 'RDF' ? names.length === 2 : names.length === 3 && names[1] === 'channel')
    if (start) {
      if (++count > 1_000) throw new Error('The watched feed contains too many items.')
      item = { depth: names.length }
    } else if (item && names.length === item.depth + 1 && ['id', 'guid', 'link', 'title'].includes(name)) {
      field = name
      const href = tag.attributes.href?.value
      if (name === 'link' && typeof href === 'string' && href.trim()) item.link ||= href.trim().slice(0, 1_000)
    }
  })
  const append = value => {
    if (item && field && names.length === item.depth + 1) item[field] = ((item[field] ?? '') + value).slice(0, 1_000)
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    if (item && names.length === item.depth + 1) field = undefined
    if (item && names.length === item.depth) {
      const id = [item.id, item.guid, item.link, item.title].find(value => value?.trim())
      if (id) ids.add(digest(id.trim()))
      item = undefined
    }
    names.pop()
  })
  parser.write(text).close()
  return JSON.stringify([...ids].sort())
}

export async function observeWatchNetwork(rule, { request = httpsGetPinned, signal = AbortSignal.timeout(8_000), githubHeaders } = {}) {
  const github = rule.source === 'github'
  const path = github ? githubWatchPath(rule) : undefined
  const url = github ? (path && GITHUB_API + path) : publicWatchUrl(rule.url)
  if (!url) throw new Error('Choose a public HTTPS source.')
  const health = !github && rule.httpMode === 'health'
  const both = !github && rule.httpMode === 'both'
  const perPullChecks = github && rule.githubMode === 'runs' && rule.pullNumber !== undefined
  const previous = perPullChecks ? undefined : rule.networkTag
  const options = {
    method: health ? 'HEAD' : 'GET',
    maxBytes: MAX_BYTES,
    signal,
    rejectAddress: isPrivateIP,
    accept: github ? 'application/vnd.github+json' : 'text/plain, text/html, application/json, application/xml, application/rss+xml, application/atom+xml',
    acceptType: type => typeof type === 'string' && DOCUMENT.test(type),
    statusOnlyOnError: both,
    extraHeaders: {
      'User-Agent': 'MoMo-bot-Watch/1',
      ...(github && githubHeaders?.Authorization ? { Authorization: githubHeaders.Authorization } : {}),
      ...(previous && VALID_ETAG.test(previous) ? { 'If-None-Match': previous } : {}),
    },
  }
  const response = await request(url, options)
  if (health) return { sample: String(response.status) }
  if (response.status === 304 && typeof rule.baseline === 'string') return { sample: rule.baseline, tag: previous }
  if (response.status < 200 || response.status >= 300) {
    if (both) return { sample: JSON.stringify([response.status, null]) }
    throw new Error('The watched HTTPS page is unavailable.')
  }
  let sample
  if (github) {
    let data = JSON.parse(response.text)
    if (perPullChecks) {
      const sha = data.head?.sha
      if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha)) throw new Error('GitHub did not return a pull request commit.')
      const checks = await request(`${GITHUB_API}/repos/${rule.repository}/commits/${sha}/check-runs?per_page=10`, options)
      if (checks.status < 200 || checks.status >= 300) throw new Error('The GitHub checks are unavailable.')
      data = JSON.parse(checks.text)
    }
    sample = digest(githubFingerprint(data, rule.githubMode, rule.pullNumber))
  } else if (rule.httpMode === 'rss') sample = feedSnapshot(response.text)
  else sample = both ? JSON.stringify([response.status, digest(response.text)]) : digest(response.text)
  return { sample, ...(!perPullChecks && typeof response.etag === 'string' && VALID_ETAG.test(response.etag) ? { tag: response.etag } : {}) }
}
