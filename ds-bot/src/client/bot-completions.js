import { turnOutlineOf } from './text.js'
import { conversationsOf } from './sources.js'
import { inboxCoversChat } from './inbox-state.js'
import { inboxConversations, inboxReadMarker } from './inbox-model.js'

export function watchBotCompletions({ roster, sessions, statuses, unread, ui, onReconcile }) {
  const seen = new Map()
  const markers = new Map()
  const seenTimes = new Map()
  let lastTarget = null
  let pendingTarget = null
  const sync = () => {
    const team = roster.getSnapshot()
    const list = sessions.getSnapshot()
    const statusMap = statuses?.getSnapshot()
    const uiSnap = ui?.getSnapshot?.()
    const inboxOpen = uiSnap?.inbox === true
    const covered = inboxCoversChat(uiSnap) || uiSnap?.chatCovered === true
    const rawTarget = typeof uiSnap?.inboxTarget === 'string' && uiSnap.inboxTarget !== '' ? uiSnap.inboxTarget : null
    if (inboxOpen) {
      lastTarget = null
      pendingTarget = null
    } else if (rawTarget !== lastTarget) {
      lastTarget = rawTarget
      pendingTarget = rawTarget
    }
    if (pendingTarget !== null && (list.byId[pendingTarget]?.retainedBy?.mainView ?? 0) > 0) pendingTarget = null
    const previous = unread.getSnapshot()
    const cold = new Map(inboxConversations({ roster: team, statuses: statusMap, completions: {} }).map(row => [row.sessionId, row]))
    const next = {}
    const parts = new Set()
    for (const conversation of team.bots.flatMap(conversationsOf)) {
      const id = conversation.sessionId
      parts.add(id)
      const row = list.byId[id]
      const active = (row?.retainedBy?.mainView ?? 0) > 0 && !covered && (pendingTarget === null || pendingTarget === id)
      const status = statusMap?.get(id)
      const hidden = team.exchangeTurns?.[id] ?? []
      const marker = inboxReadMarker(team, id)
      const previousMarker = markers.get(id)
      if (marker && (previousMarker?.turn !== marker.turn || previousMarker?.at !== marker.at)) {
        seen.set(id, Math.max(seen.get(id) ?? -1, marker.turn))
        seenTimes.set(id, Math.max(seenTimes.get(id) ?? 0, marker.at || 0))
        markers.set(id, marker)
      } else if (!marker) markers.delete(id)
      const metadata = cold.get(id)
      const facts = team.inbox?.conversations?.[id]
      if (active) {
        if (Number.isInteger(metadata?.turn)) seen.set(id, Math.max(seen.get(id) ?? -1, metadata.turn))
        if (Number.isFinite(facts?.lastBotAt)) seenTimes.set(id, Math.max(seenTimes.get(id) ?? 0, facts.lastBotAt))
      } else if (marker?.unread === true) next[id] = true
      const coldUnread = !active && marker && metadata?.unread === true && (
        (Number.isInteger(metadata.turn) && metadata.turn > (seen.get(id) ?? -1))
        || (Number.isFinite(facts?.lastBotAt) && facts.lastBotAt > (seenTimes.get(id) ?? 0)))
      const outline = turnOutlineOf(list, id)
      if (!Array.isArray(outline)) {
        const acknowledged = marker && (!row?.updatedAt || row.updatedAt <= marker.at)
        const unknown = !seen.has(id) || (marker && row?.updatedAt > marker.at)
        if (!active && !acknowledged && (previous[id] === true || (unknown && hidden.length === 0 && status?.completionUnread === true))) next[id] = true
        if (coldUnread) next[id] = true
        continue
      }
      const latest = outline.at(-1)
      const running = status?.running === true || row?.running === true
      const end = running && !latest?.response ? outline.length - 2 : outline.length - 1
      const closed = outline[end]?.turn ?? -1
      // A read made before its outline loaded still covers the old snapshot.
      // Adopt that boundary once; a later completion has a newer updatedAt.
      if (marker?.turn === -1 && Number.isFinite(row?.updatedAt) && row.updatedAt <= marker.at) {
        seen.set(id, Math.max(seen.get(id) ?? -1, closed))
      }
      if (active) {
        seen.set(id, Math.max(seen.get(id) ?? -1, closed))
        continue
      }
      // A retained desktop projection may still be synthetic or behind the
      // Host's actual turn numbers even though its idle status already exists.
      if (coldUnread) next[id] = true
      if (!seen.has(id)) {
        const unreadLatest = status?.completionUnread === true
          && end === outline.length - 1 && !hidden.includes(closed)
        seen.set(id, unreadLatest ? (outline[end - 1]?.turn ?? -1) : closed)
      }
      // DSH clears its flag when any new turn starts. Keep the read boundary
      // instead, so later private completions cannot erase an earlier reply.
      for (let i = end; i >= 0 && outline[i].turn > seen.get(id); i -= 1) {
        if (hidden.includes(outline[i].turn)) continue
        next[id] = true
        break
      }
    }
    for (const id of seen.keys()) if (!parts.has(id)) seen.delete(id)
    for (const id of markers.keys()) if (!parts.has(id)) markers.delete(id)
    for (const id of seenTimes.keys()) if (!parts.has(id)) seenTimes.delete(id)
    if (Object.keys(next).length !== Object.keys(previous).length || Object.keys(next).some(id => previous[id] !== true)) unread.set(next)
  }
  const offRoster = roster.subscribe(sync)
  const offSessions = sessions.subscribe(sync)
  const offStatus = statuses?.subscribe(sync)
  const offUi = ui?.subscribe?.(sync)
  const offReconcile = typeof onReconcile === 'function'
    ? onReconcile((sessionId, maxTurn) => {
      if (!seen.has(sessionId) || !Number.isInteger(maxTurn)) return
      if (seen.get(sessionId) > maxTurn) {
        seen.set(sessionId, maxTurn)
        sync()
      }
    })
    : null
  sync()
  return () => { offRoster(); offSessions(); offStatus?.(); offUi?.(); offReconcile?.() }
}
