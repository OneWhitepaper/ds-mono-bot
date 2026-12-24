const MAX_COOLDOWN = 7 * 24 * 60 * 60_000
const DEFAULT_COOLDOWNS = [5 * 60_000, 15 * 60_000, 30 * 60_000]
const durationUnits = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }
const asPositiveNumber = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

function retryAfter(error, now) {
  const explicit = asPositiveNumber(error?.providerRetryAfterMs ?? error?.retryAfterMs)
  if (explicit !== undefined) return explicit
  const message = String(error?.message ?? '')
  const duration = /\b(?:reset(?:s)?|retry|try again|available)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*){1,4})(?![a-z0-9])/i.exec(message)?.[1]
  if (duration !== undefined) {
    const ms = [...duration.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])[a-z]*/gi)]
      .reduce((total, [, value, unit]) => total + Number(value) * durationUnits[unit.toLowerCase()], 0)
    if (ms > 0) return ms
  }
  const time = /\b(?:resets?(?:\s+at)?|until|after)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(message)?.[1]
  return asPositiveNumber(Date.parse(time) - now)
}

export class QuotaCooldowns {
  constructor(now = Date.now) {
    this.now = now
    this.routes = new Map()
  }

  until(route) {
    const until = this.routes.get(route)?.until
    return until > this.now() ? until : undefined
  }

  record(route, error) {
    const now = this.now()
    const previous = this.routes.get(route)
    const failures = previous === undefined || previous.until + MAX_COOLDOWN < now
      ? 0
      : Math.min(previous.failures + 1, DEFAULT_COOLDOWNS.length - 1)
    const delay = retryAfter(error, now) ?? DEFAULT_COOLDOWNS[failures]
    const until = now + Math.min(MAX_COOLDOWN, Math.max(1_000, delay))
    this.routes.set(route, { recordedAt: now, until: Math.max(until, previous?.until ?? 0), failures })
  }

  observe(route, quota) {
    if (quota?.status !== 'ok' || quota.stale === true || typeof quota.fetchedAt !== 'number') return
    const prior = this.routes.get(route)
    const windows = quota.groups.flatMap(group => group.windows)
      .filter(window => !window.disabled && typeof window.remainingFraction === 'number')
    if (windows.length === 0 || quota.fetchedAt <= (prior?.recordedAt ?? -Infinity)) return
    if (windows.every(window => window.remainingFraction > 0)) {
      this.clear(route)
    } else if (windows.every(window => window.remainingFraction === 0 && window.resetAt > this.now())) {
      this.routes.set(route, {
        recordedAt: quota.fetchedAt,
        until: Math.min(...windows.map(window => window.resetAt)),
        failures: prior?.failures ?? 0,
      })
    }
  }

  clear(route) {
    this.routes.delete(route)
  }
}
