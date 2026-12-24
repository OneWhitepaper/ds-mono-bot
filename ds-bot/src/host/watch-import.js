import { isAbsolute, relative } from 'node:path'
import { WATCH_SIGNALS } from './watch-signals.js'

const NETWORK = new Set(['http', 'github', 'mail'])
const MODES = ['notify', 'context', 'wake']
const GITHUB = { pr_ci: 'runs', pr_review: 'reviews', pr_state: 'pulls', issues: 'issues', events: 'events' }
const MAX_TEXT = 128 * 1_024

const list = value => Array.isArray(value) ? value.slice(0, 24) : value === undefined ? [] : [value]
const textList = value => list(value).filter(entry => typeof entry === 'string').join(', ')
const int = (value, min, max, fallback) => Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback
const modeOf = mode => mode === 'drive' ? 'wake' : MODES.includes(mode) ? mode : undefined

function workBot(rt, ref) {
  const db = rt.existingCoordDb?.()
  return (db?.getWork?.(ref) ?? db?.getWorkByRef?.(ref))?.botId
}

function formatSource(rt, kind, config, keyId) {
  if (kind === 'push') {
    const match = config.match ?? config
    if (match.sourceKind && match.sourceKind !== 'api') return []
    return list(match.eventTypes ?? match.eventType).map(eventType => ({
      keyId, eventType, pushSource: match.sourceId, pushThreadKey: match.threadKey, pushKeywords: textList(match.keywords),
    }))
  }
  if (kind === 'http') return [{ url: config.url, httpMode: config.mode === 'change' ? 'content' : config.mode ?? 'content' }]
  if (kind === 'github') {
    const modes = list(config.watch ?? ['pr_ci', 'pr_review', 'pr_state'])
    const pullNumbers = list(config.prNumbers ?? config.prs ?? config.prNumber)
    return modes.flatMap(mode => {
      const githubMode = GITHUB[mode]
      if (!githubMode) return []
      const numbers = ['runs', 'reviews', 'pulls'].includes(githubMode) ? pullNumbers : []
      if (githubMode === 'reviews' && numbers.length === 0) return []
      return (numbers.length > 0 ? numbers : [undefined]).map(pullNumber => ({ repository: config.repo, githubMode, pullNumber }))
    })
  }
  if (kind === 'folder') {
    if (typeof config.path !== 'string') return []
    const root = rt.teamFolder?.()
    const selected = isAbsolute(config.path) && root ? relative(root, config.path) : config.path
    return [{ path: selected || '.', extensions: textList(config.extensions), ignoredEntries: textList(config.ignore),
      maxDepth: int(config.maxDepth, 0, 8, 8), maxEntries: int(config.maxFiles, 1, 1_000, 1_000) }]
  }
  if (kind === 'mail') {
    const accounts = rt.mailView?.().accounts ?? []
    const accountId = accounts.find(row => [row.id, row.address].includes(config.account))?.id
      ?? (!config.account && accounts.length === 1 ? accounts[0].id : undefined)
    return [{ accountId, mailFolder: config.folder, mailFrom: config.from, mailSubject: config.subject, mailUnreadOnly: config.unreadOnly !== false }]
  }
  if (kind === 'watchdog' || WATCH_SIGNALS[kind]) {
    const workRef = config.workId ?? config.workRef
    const sourceBotId = config.botId ?? (workRef ? workBot(rt, String(workRef).replace(/^#/, '')) : undefined)
    const events = list(config.events)
    return (events.length > 0 ? events : [undefined]).map(signal => ({
      sourceBotId, roomId: config.roomId, workRef, signal, staleAfterSec: int(config.staleAfterSec, 60, 86_400, 900),
    }))
  }
  return []
}

export function watchImportRows(body) {
  if (typeof body.document !== 'string' || Buffer.byteLength(body.document, 'utf8') > MAX_TEXT) return undefined
  let document
  try { document = JSON.parse(body.document) } catch { return undefined }
  const rows = Array.isArray(document) ? document : document?.watches ?? document?.subscriptions
  return Array.isArray(rows) && rows.length <= 100 ? rows : undefined
}

export function watchImportForms(rt, entry, keyId) {
  if (!entry || typeof entry !== 'object') return []
  const config = entry.config && typeof entry.config === 'object' ? entry.config : { match: entry.match }
  const source = entry.kind ?? 'push'
  const destinations = list(entry.targets ?? entry.target)
  if (destinations.length === 0 || destinations.some(target => !['bot', 'room', 'group'].includes(target?.kind))) return []
  const targets = destinations.map(target => ({
    ...(target.kind === 'bot' ? { botId: target.botId ?? target.id, conversationId: target.conversationId }
      : { targetRoomId: target.roomId ?? target.groupId ?? target.id }),
    mode: modeOf(target.mode) ?? modeOf(entry.mode) ?? 'wake',
  }))
  const siteConfig = entry.fastPath ?? config.fastPath ?? {}
  const quiet = siteConfig.quietHours
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 80) : 'Imported watch'
  const forms = formatSource(rt, source, config, keyId)
  return forms.map(form => ({
    ...targets[0], destinations: targets.slice(1), ...form,
    name: rt.redactSecrets?.(name) ?? name,
    source, active: false, intervalSec: int(entry.intervalSec, NETWORK.has(source) ? 300 : 30, 86_400, NETWORK.has(source) ? 300 : 60),
    once: entry.persistent === false || config.once === true,
    coalesceSec: int(Math.ceil((siteConfig.coalesceMs ?? 0) / 1_000), 0, 3_600, 0),
    maxPerHour: int(siteConfig.maxPerHour, 1, 4, 4),
    ...(quiet?.start && quiet?.end && quiet.start !== quiet.end
      ? { quietStart: quiet.start, quietEnd: quiet.end, quietTimeZone: quiet.tz || 'UTC', quietAction: quiet.action } : {}),
  }))
}
