import { inboxConversations, inboxReadMarker } from './inbox-model.js'
import { inboxCoversChat } from './inbox-state.js'

// Persist only existing inbox read boundaries. DSH still owns normal chat read
// behavior; this keeps an explicit inbox unread/read choice in sync when viewed.
export function watchInboxReads({ roster, sessions, statuses, ui, actions, delay = 120 }) {
  const sent = new Map()
  const inFlight = new Set()
  const active = new Map()
  let timer
  let scheduled = ''
  let stopped = false
  const visible = () => {
    const snap = ui?.getSnapshot?.()
    return !inboxCoversChat(snap) && !snap?.chatCovered && !snap?.newChat && !snap?.settings && !snap?.exchange
      && (typeof document === 'undefined' || (document.hidden !== true && document.visibilityState !== 'hidden' && document.hasFocus?.() !== false))
  }
  const candidates = () => {
    if (!visible() || roster.getSnapshot()?.readOnly || typeof actions?.inboxMarkRead !== 'function') { active.clear(); return [] }
    const team = roster.getSnapshot()
    const list = sessions.getSnapshot()
    const target = ui?.getSnapshot?.()?.inboxTarget
    if (typeof target === 'string' && target !== '' && (list.byId?.[target]?.retainedBy?.mainView ?? 0) <= 0) { active.clear(); return [] }
    const rows = inboxConversations({ roster: team, list, statuses: statuses?.getSnapshot() })
    const known = new Set(rows.map(row => row.sessionId))
    for (const id of sent.keys()) if (!known.has(id)) sent.delete(id)
    for (const id of active.keys()) if (!known.has(id) || (list.byId?.[id]?.retainedBy?.mainView ?? 0) <= 0) active.delete(id)
    return rows.flatMap((row) => {
      if ((list.byId?.[row.sessionId]?.retainedBy?.mainView ?? 0) <= 0) return []
      const marker = inboxReadMarker(team, row.sessionId)
      const unreadKey = marker?.unread === true ? JSON.stringify([marker.turn, marker.at]) : null
      if (!active.has(row.sessionId)) {
        active.set(row.sessionId, { unreadKey })
        sent.delete(row.sessionId)
      } else if (unreadKey === null) active.get(row.sessionId).unreadKey = null
      // Marking the currently visible chat unread is an explicit choice. Only
      // returning to it (or revealing it again) counts as a new reading visit.
      if (unreadKey !== null && active.get(row.sessionId).unreadKey !== unreadKey) return []
      if (inFlight.has(row.sessionId)) return []
      if (!marker || (marker.unread !== true && !(Number.isInteger(row.turn) && row.turn > marker.turn))) return []
      const key = JSON.stringify([row.sessionId, row.turn ?? null, marker.turn, marker.at, marker.unread === true])
      return sent.get(row.sessionId) === key ? [] : [{ row, key }]
    })
  }
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    scheduled = ''
  }
  const sync = () => {
    if (stopped) return
    const next = candidates()
    const key = next.map(entry => entry.key).join('|')
    if (next.length === 0) { cancel(); return }
    if (timer !== undefined && key === scheduled) return
    cancel()
    scheduled = key
    timer = setTimeout(() => {
      timer = undefined
      scheduled = ''
      if (stopped) return
      const ready = candidates()
      if (ready.length === 0) return
      for (const entry of ready) {
        sent.set(entry.row.sessionId, entry.key)
        inFlight.add(entry.row.sessionId)
      }
      void Promise.resolve().then(() => { if (!stopped) return actions.inboxMarkRead(ready.map(entry => entry.row)) })
        .catch(error => actions.reportError?.(error, 'inbox-read'))
        .finally(() => {
          for (const entry of ready) inFlight.delete(entry.row.sessionId)
          sync()
        })
    }, delay)
  }
  const offs = [roster.subscribe(sync), sessions.subscribe(sync), statuses?.subscribe(sync), ui?.subscribe?.(sync)]
  if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', sync)
  if (typeof window !== 'undefined') {
    window.addEventListener?.('focus', sync)
    window.addEventListener?.('blur', sync)
  }
  sync()
  return () => {
    stopped = true
    cancel()
    for (const off of offs) off?.()
    if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', sync)
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('focus', sync)
      window.removeEventListener?.('blur', sync)
    }
    sent.clear()
    active.clear()
  }
}
