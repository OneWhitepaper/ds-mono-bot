// Start the first roster request alongside locale loading. When it identifies an opening
// conversation, warm the chat view and start the Bot's session stream in parallel.
import { call } from '../../../ds-bot/src/client/api.js'
import { conversationsOf } from '../../../ds-bot/src/client/sources.js'
import { readMode } from '../../../ds-bot/src/client/surface.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'

const PREFETCH_SESSION_TTL_MS = 5_000
const INITIAL_SESSION_PAGE_SIZE = 40
const MAX_PREFETCH_FRAMES = 512

let pendingState = null
let prefetchedSession = null

function predictInitialDmSession(state) {
  const bots = Array.isArray(state?.bots) ? state.bots : []
  const main = state?.mainBotId ? bots.find(bot => bot?.id === state.mainBotId) : bots[0]
  if (!main) return null
  return conversationsOf(main).find(row => row.id === main.id)?.sessionId ?? currentPart(main)
}

function startSessionPrefetch(sessionId, openFollow) {
  if (!sessionId || prefetchedSession !== null || typeof openFollow !== 'function') return
  const buffer = []
  let listener = null
  let afterFn = null
  let closed = false
  let timer = null
  let entry = null
  const handle = openFollow({
    sessionId,
    max: INITIAL_SESSION_PAGE_SIZE,
    after: () => afterFn?.(),
  }, (event, data) => {
    if (closed) return
    if (listener) {
      listener(event, data)
      return
    }
    if (buffer.length >= MAX_PREFETCH_FRAMES) {
      entry?.dispose()
      return
    }
    buffer.push([event, data])
  })
  entry = {
    sessionId,
    handle,
    buffer,
    claim(onEvent, after) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      afterFn = after ?? null
      listener = onEvent
      const queued = buffer.splice(0, buffer.length)
      return { handle, queued }
    },
    dispose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      if (!closed && !listener) {
        closed = true
        buffer.length = 0
        handle.close()
      }
    },
  }
  timer = setTimeout(() => entry.dispose(), PREFETCH_SESSION_TTL_MS)
  prefetchedSession = entry
}

export function startInitialStatePrefetch(locale, openFollow, preloadChat) {
  if (pendingState !== null) return pendingState.promise
  const entry = { locale: locale || 'en', promise: null, discarded: false }
  const promise = call('state', {
    since: -1,
    models: '',
    live: undefined,
    locale: entry.locale,
    avatars: 'ref',
  })
  entry.promise = promise
  promise.then((value) => {
    if (entry.discarded) return
    if (readMode() === 'agent') {
      if (value?.agents?.[0]?.sessions?.length > 0) void preloadChat?.()
    } else {
      const sid = predictInitialDmSession(value)
      if (!sid) return
      void preloadChat?.()
      startSessionPrefetch(sid, openFollow)
    }
  }, () => {})
  pendingState = entry
  return promise
}

export function consumeInitialStatePrefetch(locale) {
  if (pendingState === null) return null
  const entry = pendingState
  pendingState = null
  if (entry.locale !== (locale || 'en')) {
    entry.discarded = true
    prefetchedSession?.dispose()
    return null
  }
  return entry.promise
}

export function claimPrefetchedSessionFollow(sessionId, { parent, mode, onEvent, after }) {
  if (!prefetchedSession || parent || mode) return null
  if (prefetchedSession.sessionId !== sessionId) {
    prefetchedSession.dispose()
    return null
  }
  return prefetchedSession.claim(onEvent, after)
}
