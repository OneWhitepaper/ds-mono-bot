import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { CompassIcon, GearIcon, GlobeIcon, PaletteIcon, SpinnerIcon, StarLineIcon } from '../../../ds-bot/src/client/icons.js'
import { inkFill } from '../../../ds-bot/src/client/inks.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { canViewSubagent, subagentPath } from './classic-session-data.js'

const EMPTY_SUBAGENTS = Object.freeze([])
const AVATARS = [
  ['violet', GearIcon], ['cyan', GlobeIcon], ['orange', CompassIcon],
  ['rose', StarLineIcon], ['blue', PaletteIcon], ['green', SpinnerIcon],
]
const REFRESH_INTERVAL = 7000

export function groupAgentSubagents(rows) {
  const active = [], finished = [], unavailable = []
  for (const row of rows) {
    if (!canViewSubagent(row) || !['running', 'inactive'].includes(row.status)) unavailable.push(row)
    else if (row.status === 'running') active.push(row)
    else finished.push(row)
  }
  return { active, finished, unavailable }
}

export function agentSubagentPath(rows, sessionId, id) {
  if (!sessionId || !id || id === sessionId) return []
  const path = subagentPath(rows, id)
  // A diagnostic, missing ancestor, or cycle can leave subagentPath without the root.
  return path[0]?.parentSessionId === sessionId ? path : []
}

export function agentSubagentAddress(rows, sessionId, id) {
  const path = agentSubagentPath(rows, sessionId, id)
  if (!path.length) return null
  const target = path.at(-1)
  const ancestors = path.length > 1
    ? [{ sessionId }, ...path.slice(0, -1).map(entry => ({ sessionId: entry.sessionId, ...(entry.mode ? { mode: entry.mode } : {}) }))]
    : undefined
  return { ...target, ancestors }
}

export const agentSubagentTitle = row => row.title || row.agentName || row.id

export function SubagentRobotIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('rect', { x: 4, y: 6, width: 12, height: 9.5, rx: 2.5 }),
    h('path', { d: 'M10 6V3.25m-8 7.5h2m12 0h2m-10.4-.45v1.05m4.8-1.05v1.05' }))
}

export function SubagentAvatar({ row }) {
  let hash = 0
  for (const char of String(row?.id ?? '')) hash = ((hash * 31) + char.codePointAt(0)) >>> 0
  const [ink, Icon] = AVATARS[hash % AVATARS.length]
  return h('span', { className: 'dsb-subagents-avatar', style: { '--dsb-subagent-ink': inkFill(ink) }, 'aria-hidden': true }, h(Icon))
}

export function useAgentSubagents({ sessionId, data, team, enabled, live = enabled }) {
  const [catalog, setCatalog] = useState(null)
  const refreshRef = useRef(null)
  const queueRef = useRef(null)
  const cursor = data?.cursor
  const feed = team?.chat
  const refresh = useCallback(() => { refreshRef.current?.() }, [])

  useEffect(() => {
    if (!enabled || !sessionId) return
    let request, timer, lastStartedAt = 0, disposed = false, pending = false

    const run = () => {
      if (disposed) return
      if (request) { pending = true; return }
      const current = new AbortController()
      request = current
      lastStartedAt = Date.now()
      setCatalog(previous => previous?.sessionId === sessionId
        ? previous.error ? { ...previous, error: false, loading: true } : previous
        : { sessionId, rows: EMPTY_SUBAGENTS, loading: true, error: false })
      void call('session-subagents', { sessionId }, current.signal).then(value => {
        if (current.signal.aborted) return
        if (value?.sessionId !== sessionId || !Array.isArray(value.descendants)) throw new Error('Invalid subagent catalog')
        setCatalog(previous => previous?.sessionId === sessionId && !previous.loading && !previous.error
          && deepEqual(previous.rows, value.descendants) ? previous
          : { sessionId, rows: value.descendants, loading: false, error: false })
      }).catch(() => {
        if (current.signal.aborted) return
        setCatalog(previous => ({ sessionId, rows: previous?.sessionId === sessionId ? previous.rows : EMPTY_SUBAGENTS, loading: false, error: true }))
      }).finally(() => {
        if (disposed) return
        request = null
        if (pending) { pending = false; queue() }
      })
    }
    const queue = () => {
      if (disposed || timer) return
      timer = setTimeout(() => { timer = null; run() }, 350)
    }
    const retry = () => { clearTimeout(timer); timer = null; run() }
    const queuePoll = () => { if (Date.now() - lastStartedAt >= 1000) queue() }

    refreshRef.current = retry
    queueRef.current = queuePoll
    const unsubscribe = cursor?.subscribe(queue)
    const off = feed?.on?.((event, payload) => {
      if (event === 'revision' || (event === 'hello' && payload?.resumed !== true)) queue()
    })
    run()
    return () => {
      disposed = true
      request?.abort()
      clearTimeout(timer)
      unsubscribe?.()
      off?.()
      if (refreshRef.current === retry) refreshRef.current = null
      if (queueRef.current === queuePoll) queueRef.current = null
    }
  }, [cursor, enabled, feed, sessionId])

  useEffect(() => {
    if (!enabled || !live || !sessionId) return
    // Residency may change outside the parent transcript and the team feed.
    const poll = () => { if (globalThis.document?.hidden !== true) queueRef.current?.() }
    poll()
    const interval = setInterval(poll, REFRESH_INTERVAL)
    return () => clearInterval(interval)
  }, [enabled, live, sessionId])

  const current = sessionId && catalog?.sessionId === sessionId ? catalog : null
  return useMemo(() => ({
    sessionId, rows: current?.rows ?? EMPTY_SUBAGENTS, loading: current?.loading ?? Boolean(sessionId && enabled),
    error: current?.error ?? false, refresh,
  }), [current, enabled, refresh, sessionId])
}
