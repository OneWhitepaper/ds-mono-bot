import { useCallback, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { contentParts } from '../../../ds-bot/src/client/user-message.js'
import { isUserPhoto } from '../../../ds-bot/src/shared/generated-image.js'
import { CORRUPT_SESSION_CODE } from '../../../ds-bot/src/shared/session-corruption.js'
import { addPage, applyFrame, emptyLog, pageBefore, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { openSessionFollow } from './api.js'
import { claimPrefetchedSessionFollow } from './boot-prefetch.js'

const PAGE_SIZE = 40
const MAX_SESSION_LOG_CACHE = 8
const MAX_CACHED_SESSION_EVENTS = 250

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
  if (cache.has(key)) cache.delete(key)
  cache.set(key, entry)
  if (cache.size > MAX_SESSION_LOG_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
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

function userSummaryOf(event) {
  const { text, attachments } = contentParts(event?.data?.content)
  return { text, ...sessionAttachmentCounts(attachments), promptIds: sessionPromptIds(event?.data) }
}

function collectUserEvents(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') out.push(event)
  }
  return out
}

// Recover reasoning start time from an activeAttempt's compact stream on reconnect,
// falling back to `now` when live chunks arrive without a prior baseline timestamp.
function reasoningStartFrom(log, existing, now) {
  const writing = log.writing
  if (!writing) return Object.keys(existing).length === 0 ? existing : {}
  const attemptId = writing.attemptId ?? 'live'
  if (attemptId in existing) return existing
  for (const record of Array.isArray(writing.base) ? writing.base : []) {
    if (record?.type === 'reasoning-chunks' && Number.isFinite(record.time0)) {
      return { ...existing, [attemptId]: record.time0 }
    }
    if (record?.type === 'chunk' && record.chunk?.type === 'block-start' && record.chunk?.blockType === 'reasoning' && Number.isFinite(record.time)) {
      return { ...existing, [attemptId]: record.time }
    }
  }
  const blocks = writingBlocks(log)
  if (blocks.some(block => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '')) {
    return { ...existing, [attemptId]: now }
  }
  return existing
}

function initialFollowState(cache, followKey, enabled) {
  const cached = readCachedSessionLog(cache, followKey)
  return {
    cache,
    followKey,
    log: cached?.log ?? emptyLog(),
    thinkingAt: cached?.thinkingAt ?? {},
    loading: !cached && enabled,
    paging: false,
    failed: false,
    pageFailed: false,
    terminalError: null,
    historyReloaded: false,
    quietSeq: cached?.quietSeq ?? -1,
    reloadEpoch: 0,
  }
}

/**
 * Follows one Bot's current Session via `api/bot/session` and pages older records
 * via `session-page`, keeping `SessionLog` in sync across reconnects and read-only updates.
 */
export function useSessionFollow({ sessionId, parent, mode, enabled, feed, readOnly, readOnlyUpdatedAt, onUserMessage, onTitle, onClassicStats, keep, openFollow = openSessionFollow }) {
  const localCacheRef = useRef(null)
  const cache = getSessionLogCache(feed, localCacheRef)
  const followKey = enabled && sessionId ? JSON.stringify([sessionId, parent, mode]) : ''
  const [state, setState] = useState(() => initialFollowState(cache, followKey, enabled))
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
  const readOnlyRevision = useRef({})
  const onUserRef = useRef(onUserMessage)
  onUserRef.current = onUserMessage
  const onTitleRef = useRef(onTitle)
  onTitleRef.current = onTitle
  const openFollowRef = useRef(openFollow)
  openFollowRef.current = openFollow

  useEffect(() => {
    const myGen = ++genRef.current
    gapGenRef.current += 1
    pagingRef.current = false
    openedRef.current = false
    resyncRef.current = false
    const initial = initialFollowState(cache, followKey, enabled)
    seenUserSeqsRef.current = new Set()
    logRef.current = initial.log
    thinkingAtRef.current = initial.thinkingAt
    quietSeqRef.current = initial.quietSeq
    flushFramesRef.current = null
    reopenFollowRef.current = null
    setState(initial)
    if (!enabled || !sessionId) return undefined

    const fillGap = async (myGapGen, prevLastSeq, openingFirstSeq, snapshotCursor, snapshotHasMore) => {
      const isCurrent = () => genRef.current === myGen && gapGenRef.current === myGapGen
      const fallbackToOpening = () => {
        if (!isCurrent()) return
        flushFramesRef.current?.()
        const cur = logRef.current
        const kept = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const replaced = { ...cur, events: kept, hasMore: snapshotHasMore, revision: cur.revision + 1 }
        logRef.current = replaced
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
        for (const userEv of collectUserEvents(gapEvents)) {
          if (seenUserSeqsRef.current.has(userEv.seq)) continue
          seenUserSeqsRef.current.add(userEv.seq)
          const summary = userSummaryOf(userEv)
          onUserRef.current?.(summary.text, userEv.time, false, summary)
        }
        const head = cur.events.filter(ev => ev.seq <= prevLastSeq)
        const tail = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const spliced = { ...cur, events: [...head, ...gapEvents, ...tail], revision: cur.revision + 1 }
        logRef.current = spliced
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
        const before = logRef.current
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
        if (!next.reopen && next.log !== before) {
          if (data?.type === 'snapshot') {
            const projected = data.projections?.values?.title
            const titleEvent = data.records?.map(record => record.event).findLast(event => event?.type === 'session/title')
            const title = typeof projected === 'string' ? projected : projected?.title ?? titleEvent?.data?.title
            if (typeof title === 'string' && title.trim()) {
              // A projection covers titles whose event is outside the opening page.
              onTitleRef.current?.({ sessionId, title, seq: data.projections?.asOfSeq ?? data.cursor })
            }
          } else if (data?.type === 'event' && data.event?.type === 'session/title') {
            onTitleRef.current?.({ sessionId, title: data.event.data?.title, seq: data.event.seq })
          }
        }
        // Notify new user messages so optimistic pending bubbles clear one-for-one without
        // matching historical duplicates or dropping messages on a gap-reopen frame.
        if (data?.type === 'snapshot') {
          anySnapshot = true
          const initial = !openedRef.current
          openedRef.current = true
          const users = collectUserEvents(data.records?.map(record => record.event))
          for (const userEv of users) {
            if (seenUserSeqsRef.current.has(userEv.seq)) continue
            seenUserSeqsRef.current.add(userEv.seq)
            const summary = userSummaryOf(userEv)
            onUserRef.current?.(summary.text, userEv.time, initial, summary)
          }
        } else if (!next.reopen && data?.type === 'event' && data.event?.type === 'user/message' && data.event.data?.source?.kind === 'user') {
          if (!seenUserSeqsRef.current.has(data.event.seq)) {
            seenUserSeqsRef.current.add(data.event.seq)
            const summary = userSummaryOf(data.event)
            onUserRef.current?.(summary.text, data.event.time, false, summary)
          }
        }
        if (reloaded) anyReloaded = true
        if (next.reopen) {
          needReopen = true
          break
        }
      }
      const committedLog = logRef.current
      const now = Date.now()
      const nextCursor = Number.isFinite(committedLog.cursor) ? committedLog.cursor : -1
      setState((current) => {
        const nextThinkingAt = reasoningStartFrom(committedLog, current.thinkingAt, now)
        const nextHistoryReloaded = current.historyReloaded || anyReloaded
        const nextReloadEpoch = anyReloaded ? current.reloadEpoch + 1 : current.reloadEpoch
        const nextQuietSeq = anyReloaded
          ? Math.max(0, nextCursor)
          : (anySnapshot ? Math.max(current.quietSeq, nextCursor) : current.quietSeq)
        thinkingAtRef.current = nextThinkingAt
        quietSeqRef.current = nextQuietSeq
        if (
          current.log === committedLog
          && current.thinkingAt === nextThinkingAt
          && !current.loading
          && !current.failed
          && current.terminalError === null
          && current.historyReloaded === nextHistoryReloaded
          && current.reloadEpoch === nextReloadEpoch
          && current.quietSeq === nextQuietSeq
        ) return current
        return {
          ...current,
          log: committedLog,
          thinkingAt: nextThinkingAt,
          loading: false,
          failed: false,
          terminalError: null,
          historyReloaded: nextHistoryReloaded,
          reloadEpoch: nextReloadEpoch,
          quietSeq: nextQuietSeq,
        }
      })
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
        setState(current => ({
          ...current,
          loading: false,
          failed: !terminal && !openedRef.current,
          terminalError: terminal ? data : current.terminalError,
        }))
      } else if (event === 'lost') {
        if (pendingFrames.length > 0) flushFrames()
        setState(current => (openedRef.current ? current : { ...current, failed: true, loading: false }))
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
      if (followKey && logRef.current?.header && logRef.current.writing === null) {
        writeCachedSessionLog(cache, followKey, {
          log: logRef.current,
          thinkingAt: thinkingAtRef.current,
          quietSeq: quietSeqRef.current,
        })
      }
      if (genRef.current === myGen) genRef.current += 1
      gapGenRef.current += 1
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
  }, [cache, followKey, sessionId, parent, mode, enabled, onClassicStats])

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
    const previous = readOnlyRevision.current
    readOnlyRevision.current = { cache, followKey, updatedAt: readOnlyUpdatedAt }
    if (!readOnly || !followKey || previous.cache !== cache || previous.followKey !== followKey) return
    if (Number.isFinite(readOnlyUpdatedAt) && Number.isFinite(previous.updatedAt) && readOnlyUpdatedAt > previous.updatedAt) {
      reopenFollowRef.current?.()
    }
  }, [cache, followKey, readOnly, readOnlyUpdatedAt])

  const loadEarlier = useCallback(async (scroller) => {
    if (!enabled || !sessionId || pagingRef.current) return
    const beforeSeq = pageBefore(logRef.current)
    if (beforeSeq === undefined) return
    const myGen = genRef.current
    pagingRef.current = true
    setState(current => ({ ...current, paging: true, pageFailed: false }))
    try {
      const page = await call('session-page', {
        sessionId,
        ...(parent ? { parent } : {}),
        ...(mode ? { mode } : {}),
        beforeSeq,
        maxMessages: PAGE_SIZE,
      })
      if (genRef.current !== myGen) return
      flushFramesRef.current?.()
      const prev = logRef.current
      const records = Array.isArray(page?.records) ? page.records : []
      let next = addPage(prev, page)
      if (next !== prev) {
        for (const userEv of collectUserEvents(records.map(record => record.event))) {
          seenUserSeqsRef.current.add(userEv.seq)
        }
        // Only anchor scroll when the page actually prepended onto the active log.
        if (scroller && keep) keep.current = scroller.scrollHeight - scroller.scrollTop
        logRef.current = next
      } else if (pageBefore(prev) === beforeSeq && records.length === 0 && page?.hasMore === false) {
        // Exhausted current segment with zero older records: clear `hasMore` so `Load earlier`
        // does not stay stuck and `EarlierParts` can mount for previous parts.
        next = { ...prev, hasMore: false, revision: prev.revision + 1 }
        logRef.current = next
      }
      setState(current => ({ ...current, log: next, paging: false, pageFailed: next === prev && pageBefore(next) === beforeSeq }))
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

  // Effects reset the stream after render; old facts must never reach a new Session.
  const view = state.cache === cache && state.followKey === followKey
    ? state
    : initialFollowState(cache, followKey, enabled)
  return {
    log: view.log,
    loading: view.loading,
    paging: view.paging,
    failed: view.failed,
    pageFailed: view.pageFailed,
    terminalError: view.terminalError,
    historyReloaded: view.historyReloaded,
    quietSeq: view.quietSeq,
    reloadEpoch: view.reloadEpoch,
    hasMore: pageBefore(view.log) !== undefined,
    thinkingAt: view.thinkingAt,
    loadEarlier,
    retry,
  }
}
