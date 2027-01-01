import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { contentParts } from '../../../ds-bot/src/client/user-message.js'
import { isUserPhoto } from '../../../ds-bot/src/shared/generated-image.js'
import { CORRUPT_SESSION_CODE } from '../../../ds-bot/src/shared/session-corruption.js'
import { addPage, applyFrame, emptyLog, pageBefore, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { openSessionFollow } from './api.js'
import { claimPrefetchedSessionFollow } from './boot-prefetch.js'
import { primeEarlierPages } from '../../../ds-bot/src/client/earlier-cache.js'
import { resolvePendingInboxUsers } from './session-transcript.js'

const PAGE_SIZE = 40
export const EMPTY_AUTO_FILL_PAGE_SIZE = 200
const MAX_SESSION_LOG_CACHE = 6
const MAX_CACHED_SESSION_EVENTS = 250
const MAX_SESSION_LOG_CACHE_BYTES = 16 * 1024 * 1024

function estimateValueBytes(value, depth = 0) {
  if (value === null || value === undefined) return 8
  const type = typeof value
  if (type === 'string') return value.length * 2 + 16
  if (type === 'number' || type === 'boolean') return 8
  if (depth >= 4 || type !== 'object') return 32
  let total = 32
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) total += estimateValueBytes(value[i], depth + 1)
    return total
  }
  for (const key in value) {
    if (Object.hasOwn(value, key)) total += key.length * 2 + estimateValueBytes(value[key], depth + 1)
  }
  return total
}

function estimateSessionLogBytes(log) {
  const events = log?.events
  if (!Array.isArray(events)) return 1024
  let total = 1024
  for (let i = 0; i < events.length; i += 1) total += estimateValueBytes(events[i], 0)
  return total
}

// Scoped per `feed` instance so different sessions/tests never share cached logs,
// while switching Bots or visiting Settings and returning paints instantaneously.
const feedSessionLogCaches = new WeakMap()
function getSessionLogCache(feed, fallbackRef) {
  if (feed && typeof feed === 'object') {
    let cache = feedSessionLogCaches.get(feed)
    if (!cache) {
      cache = new Map()
      feedSessionLogCaches.set(feed, cache)
    }
    return cache
  }
  if (!fallbackRef || !(fallbackRef.current instanceof Map)) {
    const map = new Map()
    if (fallbackRef) fallbackRef.current = map
    return map
  }
  return fallbackRef.current
}

function readCachedSessionLog(cache, key) {
  if (!cache || !key || !cache.has(key)) return null
  const entry = cache.get(key)
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

function writeCachedSessionLog(cache, key, entry) {
  if (!cache || !key || !entry?.log?.header) return
  if (entry.log.events.length > MAX_CACHED_SESSION_EVENTS) {
    cache.delete(key)
    return
  }
  const bytes = estimateSessionLogBytes(entry.log)
  if (bytes > MAX_SESSION_LOG_CACHE_BYTES) {
    cache.delete(key)
    return
  }
  if (cache.has(key)) cache.delete(key)
  cache.set(key, { ...entry, _bytes: bytes })
  let totalBytes = 0
  for (const item of cache.values()) totalBytes += item._bytes ?? 0
  while (cache.size > MAX_SESSION_LOG_CACHE || (cache.size > 1 && totalBytes > MAX_SESSION_LOG_CACHE_BYTES)) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    totalBytes -= cache.get(oldest)?._bytes ?? 0
    cache.delete(oldest)
  }
}

function snapshotMatchesCachedLog(cached, frame) {
  if (!cached?.header?.id || !deepEqual(cached.header, frame?.header)) return false
  if (cached.cursor !== frame.cursor) return false
  if (cached.writing !== null || frame.assistantStream?.activeAttempt !== undefined) return false
  if ((cached.streamRevision ?? null) !== (frame.assistantStream?.revision ?? null)) return false
  if (!deepEqual(cached.projections ?? null, frame.projections ?? null)) return false
  const records = Array.isArray(frame.records) ? frame.records : []
  if (records.length === 0) return cached.events.length === 0
  if (cached.events.length < records.length) return false
  const tailStart = cached.events.length - records.length
  if (cached.events[tailStart]?.seq !== records[0]?.event?.seq) return false
  if (cached.events[cached.events.length - 1]?.seq !== records[records.length - 1]?.event?.seq) return false
  if (tailStart === 0 && cached.hasMore !== Boolean(frame.hasMore)) return false
  return true
}

export function sessionAttachmentCounts(attachments) {
  let images = 0
  let files = 0
  for (const block of attachments) {
    // Image edits admit the original bytes as a session file, even on text-only chat models.
    if (isUserPhoto(block)) images += 1
    else if (block?.type === 'file') files += 1
  }
  return { images, files }
}

export function sessionPromptIds(message) {
  return [message?.source?.rpcId, message?.id, message?.message?.id].filter(id => typeof id === 'string' && id !== '')
}

export function userMessageSummary(data) {
  const { text, attachments } = contentParts(data?.content)
  let images = 0
  let files = 0
  const imageList = []
  const fileList = []
  for (const block of attachments) {
    if (isUserPhoto(block)) {
      images += 1
      imageList.push({
        name: typeof block.attachment?.name === 'string' ? block.attachment.name : '',
        mediaType: block.attachment?.mediaType ?? block.attachment?.mime ?? block.attachment?.mimeType ?? '',
        bytes: Number.isFinite(block.attachment?.bytes) ? block.attachment.bytes : null,
      })
    } else if (block?.type === 'file') {
      files += 1
      fileList.push({
        name: typeof block.attachment?.name === 'string' ? block.attachment.name : '',
        mediaType: block.attachment?.mediaType ?? block.attachment?.mime ?? block.attachment?.mimeType ?? '',
        bytes: Number.isFinite(block.attachment?.bytes) ? block.attachment.bytes : null,
      })
    }
  }
  const requestId = typeof data?.source?.rpcId === 'string' && data.source.rpcId.trim() !== ''
    ? data.source.rpcId.trim()
    : undefined
  return {
    text,
    images,
    files,
    imageList,
    fileList,
    promptIds: sessionPromptIds(data),
    ...(data?.id !== undefined ? { id: data.id } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

function userSummaryOf(event, sessionId) {
  return {
    ...userMessageSummary(event?.data),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
    ...(Number.isSafeInteger(event?.seq) ? { seq: event.seq } : {}),
    ...(event?.durable === true ? { durable: true } : {}),
  }
}

function collectUserEvents(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') out.push(event)
  }
  return out
}

function stepStartTimeOf(events, turn, step) {
  if (!Array.isArray(events) || !Number.isInteger(turn)) return undefined
  let hasEarlierAssistant = false
  let turnStart
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (
      event?.type === 'step/start'
      && event.data?.turn === turn
      && event.data?.step === step
      && Number.isFinite(event.time)
      && event.time > 0
    ) {
      return event.time
    }
    if (event?.type === 'assistant/message' && event.data?.turn === turn && event.data?.step !== step) {
      hasEarlierAssistant = true
    }
    if (event?.type === 'turn/start' && event.data?.turn === turn) {
      if (Number.isFinite(event.time) && event.time > 0) turnStart = event.time
      break
    }
  }
  return !hasEarlierAssistant ? turnStart : undefined
}

// Recover reasoning start time from server timestamps (live chunks, activeAttempt's
// compact stream on reconnect, or the step/turn start event), falling back to `now`
// only when no server timestamp exists.
export function reasoningStartFrom(log, existing, now) {
  const writing = log.writing
  if (!writing) return Object.keys(existing).length === 0 ? existing : {}
  const attemptId = writing.attemptId ?? 'live'
  let serverStart = Number.isFinite(writing.reasoningStartedAt) && writing.reasoningStartedAt > 0
    ? writing.reasoningStartedAt
    : undefined
  if (serverStart === undefined) {
    for (const record of Array.isArray(writing.base) ? writing.base : []) {
      if (record?.type === 'reasoning-chunks' && Number.isFinite(record.time0) && record.time0 > 0) {
        serverStart = record.time0
        break
      }
      if (
        record?.type === 'chunk'
        && Number.isFinite(record.time)
        && record.time > 0
        && (
          (record.chunk?.type === 'block-start' && record.chunk?.blockType === 'reasoning')
          || record.chunk?.type === 'reasoning-delta'
        )
      ) {
        serverStart = record.time
        break
      }
    }
  }
  if (serverStart !== undefined) {
    return existing[attemptId] === serverStart ? existing : { ...existing, [attemptId]: serverStart }
  }
  if (attemptId in existing) return existing
  const blocks = writingBlocks(log)
  if (blocks.some(block => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '')) {
    const stepStart = stepStartTimeOf(log.events, writing.turn, writing.step)
    return { ...existing, [attemptId]: stepStart ?? now }
  }
  return existing
}

/**
 * Follows one Bot's current Session via `api/bot/session` and pages older records
 * via `session-page`, keeping `SessionLog` in sync across reconnects and read-only updates.
 */
const ROLLOVER_PRELOAD_TIMEOUT_MS = 1500
const sameFollowState = (a, b) => a.log === b.log
  && a.displaySessionId === b.displaySessionId
  && a.thinkingAt === b.thinkingAt
  && a.loading === b.loading
  && a.paging === b.paging
  && a.failed === b.failed
  && a.pageFailed === b.pageFailed
  && a.terminalError === b.terminalError
  && a.historyReloaded === b.historyReloaded
  && a.quietSeq === b.quietSeq
  && a.reloadEpoch === b.reloadEpoch
const makeFollowState = (sessionId, cached, enabled) => ({
  log: cached ? cached.log : emptyLog(),
  displaySessionId: sessionId,
  thinkingAt: cached ? cached.thinkingAt : {},
  loading: cached ? false : enabled,
  paging: false,
  failed: false,
  pageFailed: false,
  terminalError: null,
  historyReloaded: false,
  quietSeq: cached ? cached.quietSeq : -1,
  reloadEpoch: 0,
})

export function useSessionFollow({ sessionId, parent, mode, enabled, feed, readOnly, readOnlyUpdatedAt, onUserMessage, onTitle, onPendingInboxIdsChange, onClassicStats, keep, openFollow = openSessionFollow, ownerKey = null, preloadEarlier = null }) {
  const localCacheRef = useRef(null)
  const cacheKey = enabled && sessionId ? `${sessionId}\0${parent ?? ''}\0${mode ?? ''}` : ''
  const [followState, setState] = useState(() => makeFollowState(
    sessionId,
    cacheKey ? readCachedSessionLog(getSessionLogCache(feed, localCacheRef), cacheKey) : null,
    enabled,
  ))
  const prevTargetRef = useRef({ ownerKey, sessionId, parent, mode, enabled, feed })
  const previous = prevTargetRef.current
  const sameStream = previous.feed === feed && previous.parent === parent && previous.mode === mode && previous.enabled === enabled
  const rollover = Boolean(sameStream && enabled && ownerKey && previous.ownerKey === ownerKey && previous.sessionId && previous.sessionId !== sessionId)
  // Keep the preceding segment only for a rollover within the same conversation.
  const state = (sameStream && previous.sessionId === sessionId) || rollover
    ? followState
    : makeFollowState(sessionId, cacheKey ? readCachedSessionLog(getSessionLogCache(feed, localCacheRef), cacheKey) : null, enabled)
  const logRef = useRef(state.log)
  const thinkingAtRef = useRef(state.thinkingAt)
  const quietSeqRef = useRef(state.quietSeq)
  const followRef = useRef(null)
  const flushFramesRef = useRef(null)
  const reopenFollowRef = useRef(null)
  const genRef = useRef(0)
  const gapGenRef = useRef(0)
  const pagingRef = useRef(false)
  const openedRef = useRef(false)
  const resyncRef = useRef(false)
  const seenUserSeqsRef = useRef(new Set())
  const seenDurableUserSeqsRef = useRef(new Set())
  const seenInboxKeysRef = useRef(new Set())
  const pendingIdsSigRef = useRef('')
  const readOnlyUpdatedAtRef = useRef(readOnlyUpdatedAt)
  const holdingRolloverRef = useRef(false)
  const onUserRef = useRef(onUserMessage)
  onUserRef.current = onUserMessage
  const onTitleRef = useRef(onTitle)
  onTitleRef.current = onTitle
  const onPendingIdsRef = useRef(onPendingInboxIdsChange)
  onPendingIdsRef.current = onPendingInboxIdsChange
  const openFollowRef = useRef(openFollow)
  openFollowRef.current = openFollow
  const feedRef = useRef(feed)
  feedRef.current = feed
  const preloadEarlierRef = useRef(preloadEarlier)
  preloadEarlierRef.current = preloadEarlier

  useEffect(() => {
    const myGen = ++genRef.current
    gapGenRef.current += 1
    pagingRef.current = false
    openedRef.current = false
    resyncRef.current = false
    readOnlyUpdatedAtRef.current = readOnlyUpdatedAt
    const cache = getSessionLogCache(feedRef.current, localCacheRef)
    const key = enabled && sessionId ? `${sessionId}\0${parent ?? ''}\0${mode ?? ''}` : ''
    const cached = key ? readCachedSessionLog(cache, key) : null
    const sameOwnerRollover = rollover && !cached
    prevTargetRef.current = { ownerKey, sessionId, parent, mode, enabled, feed }
    holdingRolloverRef.current = sameOwnerRollover
    const initialLog = cached ? cached.log : emptyLog()
    const initialThinkingAt = cached ? cached.thinkingAt : {}
    const initialQuietSeq = cached ? cached.quietSeq : -1
    seenUserSeqsRef.current = new Set()
    seenDurableUserSeqsRef.current = new Set()
    seenInboxKeysRef.current = new Set()
    logRef.current = initialLog
    thinkingAtRef.current = initialThinkingAt
    quietSeqRef.current = initialQuietSeq
    flushFramesRef.current = null
    reopenFollowRef.current = null
    let rolloverPreloadDone = !sameOwnerRollover
    let rolloverPreloadPromise = null
    let rolloverTimer = null
    const clearRolloverTimer = () => {
      if (rolloverTimer !== null) {
        clearTimeout(rolloverTimer)
        rolloverTimer = null
      }
    }
    if (sameOwnerRollover && typeof preloadEarlierRef.current === 'function') {
      const preload = preloadEarlierRef.current
      const preloadPages = async () => {
        const entries = []
        let cursor
        let itemCount = 0
        for (let i = 0; i < 3; i += 1) {
          if (genRef.current !== myGen) return
          const page = await Promise.resolve(preload(sessionId, cursor, true))
          if (genRef.current !== myGen || !page) break
          entries.push({ page, cursorUsed: cursor })
          itemCount += Array.isArray(page.items) ? page.items.length : 0
          cursor = page.cursor
          if (!cursor || itemCount >= 12) break
        }
        if (genRef.current === myGen && entries.length > 0) primeEarlierPages(sessionId, entries)
      }
      rolloverPreloadPromise = Promise.race([
        preloadPages().catch(() => {}),
        new Promise((resolve) => { rolloverTimer = setTimeout(resolve, ROLLOVER_PRELOAD_TIMEOUT_MS) }),
      ]).finally(() => {
        clearRolloverTimer()
        rolloverPreloadDone = true
      })
    } else {
      rolloverPreloadDone = true
    }
    if (!sameOwnerRollover) {
      const nextState = makeFollowState(sessionId, cached, enabled)
      nextState.log = initialLog
      nextState.thinkingAt = initialThinkingAt
      nextState.quietSeq = initialQuietSeq
      setState(current => (sameFollowState(current, nextState) ? current : nextState))
    }
    // A new part can report a received message while the previous part is visible.
    let heldUsers = []
    const notifyUser = (...args) => {
      if (holdingRolloverRef.current) heldUsers.push(args)
      else onUserRef.current?.(...args)
    }
    const releaseRollover = () => {
      holdingRolloverRef.current = false
      const users = heldUsers
      heldUsers = []
      for (const args of users) onUserRef.current?.(...args)
    }
    const syncPendingIds = (entries) => {
      let sig = ''
      if (entries.length > 0) {
        const ids = []
        for (const { message } of entries) {
          if (typeof message?.id === 'string' && message.id !== '') ids.push(message.id)
          if (typeof message?.source?.rpcId === 'string' && message.source.rpcId !== '') ids.push(message.source.rpcId)
        }
        sig = ids.join('\0')
      }
      if (sig === pendingIdsSigRef.current) return
      pendingIdsSigRef.current = sig
      onPendingIdsRef.current?.(sig === '' ? null : new Set(sig.split('\0')))
    }

    if (!enabled || !sessionId) {
      syncPendingIds([])
      return undefined
    }
    syncPendingIds(cached ? resolvePendingInboxUsers(cached.log) : [])

    const notifyUserEvents = (events, isInitial, eventSessionId) => {
      const sid = eventSessionId ?? logRef.current?.header?.id ?? sessionId
      for (const userEv of collectUserEvents(events)) {
        const alreadySeen = seenUserSeqsRef.current.has(userEv.seq)
        const newlyDurable = userEv.durable === true && !seenDurableUserSeqsRef.current.has(userEv.seq)
        if (alreadySeen && !newlyDurable) continue
        seenUserSeqsRef.current.add(userEv.seq)
        if (userEv.durable === true) seenDurableUserSeqsRef.current.add(userEv.seq)
        const summary = userSummaryOf(userEv, sid)
        notifyUser(
          summary.text,
          userEv.time,
          isInitial,
          alreadySeen
            ? { ...summary, committed: true, pendingAlreadyCleared: true }
            : { ...summary, committed: true },
        )
      }
    }

    const notifyPendingInbox = (nextLog, isInitial) => {
      const entries = resolvePendingInboxUsers(nextLog)
      syncPendingIds(entries)
      const claims = new Set()
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        const summary = userMessageSummary(entry.message)
        const claimed = entry.status === 'claimed'
        const stage = claimed && summary.requestId ? 'claimed:' : ''
        const key = stage + (entry.message?.id ? `id:${entry.message.id}`
          : (summary.requestId ? `rpc:${summary.requestId}` : `anon:${entry.origin}:${i}:${entry.time ?? ''}:${summary.text}`))
        if (stage) claims.add(key)
        if (seenInboxKeysRef.current.has(key)) continue
        seenInboxKeysRef.current.add(key)
        const time = isInitial && !summary.requestId && !Number.isFinite(entry.time) ? 0 : entry.time
        notifyUser(summary.text, time, isInitial, {
          ...summary, sessionId, claimed, attachments: contentParts(entry.message?.content).attachments,
        })
      }
      for (const key of seenInboxKeysRef.current) {
        if (key.startsWith('claimed:') && !claims.has(key)) seenInboxKeysRef.current.delete(key)
      }
    }

    const fillGap = async (myGapGen, prevLastSeq, openingFirstSeq, snapshotCursor, snapshotHasMore) => {
      const isCurrent = () => genRef.current === myGen && gapGenRef.current === myGapGen
      const fallbackToOpening = () => {
        if (!isCurrent()) return
        flushFramesRef.current?.()
        const cur = logRef.current
        const kept = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const replaced = { ...cur, events: kept, hasMore: snapshotHasMore, revision: cur.revision + 1 }
        logRef.current = replaced
        notifyPendingInbox(replaced, false)
        setState(current => ({
          ...current,
          log: replaced,
          historyReloaded: true,
          pageFailed: false,
          reloadEpoch: current.reloadEpoch + 1,
          quietSeq: Number.isFinite(replaced.cursor) ? Math.max(0, replaced.cursor) : current.quietSeq,
        }))
      }
      const pages = []
      let beforeSeq = openingFirstSeq
      let bridged = false
      try {
        for (;;) {
          const page = await call('session-page', {
            sessionId,
            ...(parent ? { parent } : {}),
            ...(mode ? { mode } : {}),
            beforeSeq,
            throughSeq: snapshotCursor,
            maxMessages: PAGE_SIZE,
          })
          if (!isCurrent()) return
          const events = (page?.records ?? []).map(record => record.event).filter(ev => Number.isSafeInteger(ev?.seq))
          if (events.length === 0) break
          pages.unshift(events)
          const oldest = events[0].seq
          if (oldest >= beforeSeq) break
          if (oldest <= prevLastSeq + 1) {
            bridged = true
            break
          }
          if (!page?.hasMore) break
          beforeSeq = oldest
        }
      } catch {
        // Never leave a permanent silent hole in the middle of the transcript when gap paging fails.
        fallbackToOpening()
        return
      }
      if (!isCurrent()) return
      if (bridged) {
        flushFramesRef.current?.()
        const cur = logRef.current
        const gapEvents = pages.flat().filter(ev => ev.seq > prevLastSeq && ev.seq < openingFirstSeq)
        notifyUserEvents(gapEvents, false, cur.header?.id ?? sessionId)
        const head = cur.events.filter(ev => ev.seq <= prevLastSeq)
        const tail = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const spliced = { ...cur, events: [...head, ...gapEvents, ...tail], revision: cur.revision + 1 }
        logRef.current = spliced
        notifyPendingInbox(spliced, false)
        setState(current => ({ ...current, log: spliced, pageFailed: false, quietSeq: Math.max(current.quietSeq, openingFirstSeq - 1) }))
      } else {
        // The durable log genuinely no longer reaches the earlier prefix; fall back cleanly.
        fallbackToOpening()
      }
    }

    // Buffer high-frequency `assistant-stream` frames and commit state at most once per
    // animation frame in the foreground. While hidden/minimized/occluded (when Chromium
    // suspends rAF), a low-frequency fallback timer keeps buffering bounded and lossless,
    // and returning to visible flushes immediately. Authoritative `snapshot` frames and
    // any reopen/end clear stale buffered stream frames so old chunks can never drop a
    // fresh snapshot or leak across reconnects.
    const BACKGROUND_FLUSH_MS = 250
    const pendingFrames = []
    let rafId = null
    let timerId = null
    let microScheduled = false
    const cancelScheduled = () => {
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        clearTimeout(timerId)
        timerId = null
      }
      microScheduled = false
    }
    const clearPending = () => {
      cancelScheduled()
      pendingFrames.length = 0
    }
    const reopenFollow = () => {
      clearPending()
      followRef.current?.reopen()
    }
    reopenFollowRef.current = reopenFollow
    const flushFrames = () => {
      cancelScheduled()
      if (genRef.current !== myGen || pendingFrames.length === 0) {
        pendingFrames.length = 0
        return
      }
      const rawBatch = pendingFrames.splice(0, pendingFrames.length)
      // An authoritative snapshot carries the full cursor and active stream state, so drop
      // any older buffered frames preceding the latest snapshot in the same batch.
      let startIndex = 0
      for (let i = rawBatch.length - 1; i >= 0; i -= 1) {
        if (rawBatch[i]?.type === 'snapshot') { startIndex = i; break }
      }
      const batch = startIndex > 0 ? rawBatch.slice(startIndex) : rawBatch
      let anySnapshot = false
      let anyReloaded = false
      let needReopen = false
      for (const data of batch) {
        if (data?.type === 'snapshot') gapGenRef.current += 1
        const resyncing = data?.type === 'snapshot' && resyncRef.current
        let next
        let reloaded = false
        if (resyncing) {
          resyncRef.current = false
          const prev = logRef.current
          const opening = Array.isArray(data.records) ? data.records.map(record => record.event) : []
          const prevLastSeq = prev.events.length > 0 ? prev.events.at(-1).seq : undefined
          const openingFirstSeq = opening.length > 0 ? opening[0].seq : undefined
          const sameSession = prev.header?.id !== undefined && prev.header.id === data.header?.id
          const rewound = Number.isSafeInteger(data.cursor) && data.cursor < prev.cursor
          if (!sameSession || rewound) {
            next = applyFrame(emptyLog(), data)
            reloaded = true
          } else if (opening.length === 0 || prevLastSeq === undefined || prevLastSeq >= openingFirstSeq - 1) {
            next = applyFrame(prev, data)
          } else {
            // Preserve already-loaded earlier pages across a forward stale gap and page in only the gap.
            const myGapGen = gapGenRef.current
            const freshSnap = applyFrame(emptyLog(), data)
            next = {
              log: {
                ...freshSnap.log,
                events: [...prev.events, ...opening],
                hasMore: prev.hasMore,
                revision: prev.revision + 1,
              },
              reopen: false,
            }
            void fillGap(myGapGen, prevLastSeq, openingFirstSeq, data.cursor, data.hasMore === true)
          }
        } else if (data?.type === 'snapshot' && !openedRef.current && snapshotMatchesCachedLog(logRef.current, data)) {
          next = { log: logRef.current, reopen: false }
        } else {
          next = applyFrame(logRef.current, data)
        }
        logRef.current = next.log
        // Notify new user messages and host-authoritative pending inbox rows (steered / claimed)
        // so optimistic "Sending…" bubbles hand off one-for-one without duplication or gaps.
        if (data?.type === 'snapshot') {
            const projected = data.projections?.values?.title
            const titleEvent = data.records?.map(record => record.event).findLast(event => event?.type === 'session/title')
            const title = typeof projected === 'string' ? projected : projected?.title ?? titleEvent?.data?.title
            if (typeof title === 'string' && title.trim()) {
              // A projection covers titles whose event is outside the opening page.
              onTitleRef.current?.({ sessionId, title, seq: data.projections?.asOfSeq ?? data.cursor })
            }
          anySnapshot = true
          const initial = !openedRef.current
          openedRef.current = true
          notifyUserEvents(data.records?.map(record => record.event), initial, data.header?.id ?? logRef.current?.header?.id ?? sessionId)
          notifyPendingInbox(next.log, initial)
        } else if (!next.reopen && data?.type === 'event') {
          const evType = data.event?.type
          if (evType === 'session/title') {
            onTitleRef.current?.({ sessionId, title: data.event.data?.title, seq: data.event.seq })
          }
          if (evType === 'user/message') notifyUserEvents([data.event], false, logRef.current?.header?.id ?? sessionId)
          if (evType === 'agent/inbox/spliced' || pendingIdsSigRef.current !== '') notifyPendingInbox(next.log, false)
        }
        if (reloaded) anyReloaded = true
        if (next.reopen) {
          needReopen = true
          break
        }
      }
      const commitLogState = () => {
        const committedLog = logRef.current
        const now = Date.now()
        const nextCursor = Number.isFinite(committedLog.cursor) ? committedLog.cursor : -1
        setState((current) => {
          const rolled = current.displaySessionId !== sessionId
          const nextThinkingAt = reasoningStartFrom(committedLog, rolled ? {} : current.thinkingAt, now)
          const nextQuietSeq = (rolled || anyReloaded)
            ? Math.max(0, nextCursor)
            : (anySnapshot ? Math.max(current.quietSeq, nextCursor) : current.quietSeq)
          thinkingAtRef.current = nextThinkingAt
          quietSeqRef.current = nextQuietSeq
          const nextState = {
            ...current,
            log: committedLog,
            displaySessionId: sessionId,
            thinkingAt: nextThinkingAt,
            loading: false,
            paging: rolled ? false : current.paging,
            failed: false,
            pageFailed: rolled ? false : current.pageFailed,
            terminalError: null,
            historyReloaded: rolled ? anyReloaded : (current.historyReloaded || anyReloaded),
            reloadEpoch: rolled ? (anyReloaded ? 1 : 0) : (anyReloaded ? current.reloadEpoch + 1 : current.reloadEpoch),
            quietSeq: nextQuietSeq,
          }
          return sameFollowState(current, nextState) ? current : nextState
        })
      }
      if (holdingRolloverRef.current) {
        if (!openedRef.current) {
          if (needReopen) reopenFollow()
          return
        }
        if (!rolloverPreloadDone && rolloverPreloadPromise) {
          void rolloverPreloadPromise.then(() => {
            if (genRef.current !== myGen || !holdingRolloverRef.current) return
            releaseRollover()
            commitLogState()
          })
          if (needReopen) reopenFollow()
          return
        }
        releaseRollover()
      }
      commitLogState()
      if (needReopen) reopenFollow()
    }
    flushFramesRef.current = flushFrames
    const scheduleFlush = () => {
      if (rafId !== null || timerId !== null || microScheduled) return
      const hidden = typeof document !== 'undefined' && document.hidden === true
      if (hidden) {
        timerId = setTimeout(() => {
          timerId = null
          flushFrames()
        }, BACKGROUND_FLUSH_MS)
        return
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null
          flushFrames()
        })
        // Fallback timer for occluded windows (e.g. macOS) where rAF is suspended even
        // while `document.hidden` remains false; cancelled on every foreground rAF tick.
        timerId = setTimeout(() => {
          timerId = null
          flushFrames()
        }, BACKGROUND_FLUSH_MS)
      } else {
        microScheduled = true
        queueMicrotask(() => {
          if (microScheduled) flushFrames()
        })
      }
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden && pendingFrames.length > 0) {
        flushFrames()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    const afterCursor = () => (resyncRef.current || !openedRef.current ? undefined : logRef.current.cursor)
    const onFollowEvent = (event, data) => {
      if (genRef.current !== myGen) return
      if (event === 'frame') {
        if (data?.type === 'snapshot') {
          clearPending()
          pendingFrames.push(data)
          flushFrames()
        } else if (data?.type === 'assistant-stream') {
          pendingFrames.push(data)
          scheduleFlush()
        } else {
          pendingFrames.push(data)
          flushFrames()
        }
      } else if (event === 'classic-stats') {
        if (!parent) onClassicStats?.(data)
      } else if (event === 'end') {
        clearPending()
      } else if (event === 'error') {
        if (data?.code === 'bot/stale' && !resyncRef.current) {
          // The durable log no longer reaches this window's cursor. Reopen once without
          // `after` and keep any already-loaded earlier pages by paging only the missing gap.
          resyncRef.current = true
          reopenFollow()
          return
        }
        if (pendingFrames.length > 0) flushFrames()
        const terminal = data?.code === 'bot/not-found'
          || data?.code === 'bot/refused'
          || data?.code === 'bot/invalid'
          || data?.code === 'bot/stale'
          || data?.code === 'bot/stream-overflow'
          || data?.code === CORRUPT_SESSION_CODE
        releaseRollover()
        setState(current => ({
          ...current,
          displaySessionId: sessionId,
          loading: false,
          failed: !terminal && !openedRef.current,
          terminalError: terminal ? data : current.terminalError,
        }))
      } else if (event === 'lost') {
        if (pendingFrames.length > 0) flushFrames()
        releaseRollover()
        setState(current => (openedRef.current ? current : { ...current, displaySessionId: sessionId, failed: true, loading: false }))
      }
    }
    const prefetched = openFollowRef.current === openSessionFollow && !onClassicStats
      ? claimPrefetchedSessionFollow(sessionId, { parent, mode, onEvent: onFollowEvent, after: afterCursor })
      : null
    const handle = prefetched
      ? prefetched.handle
      : openFollowRef.current({
        sessionId,
        ...(parent ? { parent } : {}),
        ...(mode ? { mode } : {}),
        max: PAGE_SIZE,
        after: afterCursor,
        ...(onClassicStats && !parent ? { stats: true } : {}),
      }, onFollowEvent)
    followRef.current = handle
    if (prefetched && prefetched.queued.length > 0) {
      for (const [ev, data] of prefetched.queued) onFollowEvent(ev, data)
    }
    return () => {
      if (key && logRef.current?.header && logRef.current.writing === null) {
        writeCachedSessionLog(cache, key, {
          log: logRef.current,
          thinkingAt: thinkingAtRef.current,
          quietSeq: quietSeqRef.current,
        })
      }
      if (genRef.current === myGen) genRef.current += 1
      gapGenRef.current += 1
      clearRolloverTimer()
      clearPending()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (flushFramesRef.current === flushFrames) flushFramesRef.current = null
      if (reopenFollowRef.current === reopenFollow) reopenFollowRef.current = null
      handle.close()
      if (!parent) onClassicStats?.(null)
      if (followRef.current === handle) followRef.current = null
    }
  }, [sessionId, parent, mode, enabled, feed, onClassicStats, ownerKey])

  // Read-only windows only receive the opening snapshot from DSH (host/session-follow.js):
  // reopen when the team live feed reports a revision/unresumed reconnect, or when the
  // catalog reports a newer updatedAt for this same segment written by another process.
  useEffect(() => {
    if (!enabled || !sessionId || !feed) return undefined
    return feed.on((event, data) => {
      if (readOnly && (event === 'revision' || (event === 'hello' && data?.resumed !== true))) reopenFollowRef.current?.()
    })
  }, [enabled, sessionId, parent, mode, feed, readOnly])

  useEffect(() => {
    const prev = readOnlyUpdatedAtRef.current
    readOnlyUpdatedAtRef.current = readOnlyUpdatedAt
    if (!enabled || !readOnly || !sessionId) return
    if (Number.isFinite(readOnlyUpdatedAt) && Number.isFinite(prev) && readOnlyUpdatedAt > prev) {
      reopenFollowRef.current?.()
    }
  }, [enabled, readOnly, sessionId, readOnlyUpdatedAt])

  const loadEarlier = useCallback(async (scroller, options) => {
    if (!enabled || !sessionId || pagingRef.current) return
    const beforeSeq = pageBefore(logRef.current)
    if (beforeSeq === undefined) return
    const requestedMax = Number.isInteger(options?.maxMessages) && options.maxMessages > 0
      ? options.maxMessages
      : PAGE_SIZE
    const myGen = genRef.current
    pagingRef.current = true
    setState(current => ({ ...current, paging: true, pageFailed: false }))
    try {
      const page = await call('session-page', {
        sessionId,
        ...(parent ? { parent } : {}),
        ...(mode ? { mode } : {}),
        beforeSeq,
        maxMessages: requestedMax,
      })
      if (genRef.current !== myGen) return
      flushFramesRef.current?.()
      const currentFirst = pageBefore(logRef.current)
      const records = Array.isArray(page?.records) ? page.records : []
      let next = addPage(logRef.current, page)
      if (next !== logRef.current) {
        for (const userEv of collectUserEvents(records.map(record => record.event))) {
          seenUserSeqsRef.current.add(userEv.seq)
        }
        // Only anchor scroll when the page actually prepended onto the active log.
        if (scroller && keep) keep.current = scroller.scrollHeight - scroller.scrollTop
        logRef.current = next
      } else if (currentFirst === beforeSeq && records.length === 0 && page?.hasMore === false) {
        // Exhausted current segment with zero older records: clear `hasMore` so `Load earlier`
        // does not stay stuck and `EarlierParts` can mount for previous parts.
        next = { ...logRef.current, hasMore: false, revision: logRef.current.revision + 1 }
        logRef.current = next
      }
      setState(current => ({ ...current, log: next, paging: false, pageFailed: false }))
    } catch {
      if (genRef.current !== myGen) return
      setState(current => ({ ...current, paging: false, pageFailed: true }))
    } finally {
      if (genRef.current === myGen) pagingRef.current = false
    }
  }, [enabled, sessionId, parent, mode, keep])

  const retry = useCallback(() => {
    setState(current => ({ ...current, loading: true, failed: false, terminalError: null }))
    reopenFollowRef.current?.()
  }, [])

  return {
    log: state.log,
    displaySessionId: state.displaySessionId,
    loading: state.loading,
    paging: state.paging,
    failed: state.failed,
    pageFailed: state.pageFailed,
    terminalError: state.terminalError,
    historyReloaded: state.historyReloaded,
    quietSeq: state.quietSeq,
    reloadEpoch: state.reloadEpoch,
    hasMore: pageBefore(state.log) !== undefined,
    thinkingAt: state.thinkingAt,
    loadEarlier,
    retry,
  }
}
